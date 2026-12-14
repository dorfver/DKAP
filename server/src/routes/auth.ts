import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, settingNum, tx } from '../db.js';
import { config } from '../config.js';
import { audit } from '../lib/audit.js';
import { sendMail } from '../lib/mail.js';
import {
  SESSION_COOKIE, checkPassword, hashPassword, loadSession, newOtp, newSecret,
  passwordProblems, sameHash, sha256,
} from '../lib/auth.js';

const WRONG = 'User ID or password is wrong';

export async function issueSetPasswordLink(db: { query: typeof pool.query }, userId: number, loginId: string, why: 'INVITE' | 'RESET') {
  const hours = await settingNum(db, 'setpw_link_hours');
  const secret = newSecret();
  await db.query(`UPDATE auth_token SET consumed_at = now() WHERE app_user_id=$1 AND purpose='SETPW' AND consumed_at IS NULL`, [userId]);
  await db.query(
    `INSERT INTO auth_token(app_user_id, purpose, secret_hash, expires_at) VALUES ($1,'SETPW',$2, now() + make_interval(hours => $3))`,
    [userId, sha256(secret), hours]);
  const link = `${config.baseUrl}/set-password?token=${secret}`;
  const subject = why === 'INVITE' ? 'Your Dorf Ketal AP Portal account' : 'Reset your Dorf Ketal AP Portal password';
  const body = `${why === 'INVITE' ? 'An account has been created for you on the Dorf Ketal AP Portal.' : 'A password reset was requested for your account.'}\n\n` +
    `User ID: ${loginId}\nSet your password here (valid ${hours} hours, single use):\n${link}\n\n` +
    `If you did not expect this e-mail, ignore it and tell the Dorf Ketal AP team.`;   // v48d (4.19 E01: the old address was wrong)
  await sendMail(db, loginId, subject, body, true);
}

export default async function authRoutes(app: FastifyInstance) {
  const loginBody = z.object({ loginId: z.string().trim().toLowerCase().min(3).max(200), password: z.string().min(1).max(200) });

  app.post('/api/auth/login', { config: { rateLimit: { max: config.authRateMax, timeWindow: '1 minute' } } }, async (req, reply) => {
    const p = loginBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: WRONG });
    const { loginId, password } = p.data;
    const u = (await pool.query('SELECT * FROM app_user WHERE login_id = $1', [loginId])).rows[0];
    if (!u || !u.password_hash) {
      await audit(pool, { actorId: null, action: 'LOGIN_FAILED', entity: 'app_user', entityKey: loginId, ip: req.ip });
      return reply.code(401).send({ error: WRONG });
    }
    if (u.status === 'LOCKED' && u.locked_until && new Date(u.locked_until) <= new Date()) {
      await pool.query(`UPDATE app_user SET status='ACTIVE', failed_attempts=0, locked_until=NULL WHERE id=$1`, [u.id]);
      u.status = 'ACTIVE';
    }
    if (u.status === 'LOCKED') return reply.code(423).send({ error: 'Account locked after too many wrong tries. Try again later.' });
    if (u.status !== 'ACTIVE') return reply.code(401).send({ error: WRONG });

    if (!(await checkPassword(password, u.password_hash))) {
      const max = await settingNum(pool, 'login_max_attempts');
      const lockMin = await settingNum(pool, 'lock_minutes');
      const fails = u.failed_attempts + 1;
      if (fails >= max) {
        await pool.query(`UPDATE app_user SET failed_attempts=$2, status='LOCKED', locked_until=now() + make_interval(mins => $3) WHERE id=$1`, [u.id, fails, lockMin]);
        await audit(pool, { actorId: null, action: 'ACCOUNT_LOCKED', entity: 'app_user', entityKey: loginId, ip: req.ip });
        return reply.code(423).send({ error: 'Account locked after too many wrong tries. Try again later.' });
      }
      await pool.query('UPDATE app_user SET failed_attempts=$2 WHERE id=$1', [u.id, fails]);
      await audit(pool, { actorId: null, action: 'LOGIN_FAILED', entity: 'app_user', entityKey: loginId, ip: req.ip });
      return reply.code(401).send({ error: WRONG });
    }

    // password correct: send a one-time login code to the user's e-mail
    const code = newOtp();
    const mins = await settingNum(pool, 'otp_valid_minutes');
    const id = await tx(async c => {
      await c.query(`UPDATE auth_token SET consumed_at = now() WHERE app_user_id=$1 AND purpose='OTP' AND consumed_at IS NULL`, [u.id]);
      const r = await c.query(
        `INSERT INTO auth_token(app_user_id, purpose, secret_hash, expires_at) VALUES ($1,'OTP',$2, now() + make_interval(mins => $3)) RETURNING id`,
        [u.id, sha256(code), mins]);
      await sendMail(c, u.login_id, 'Your AP Portal login code',
        `Your login code is ${code}. It is valid for ${mins} minutes. Never share it with anyone.`, true);
      return r.rows[0].id as string;
    });
    return { challengeId: id, sentTo: maskEmail(u.login_id) };
  });

  const verifyBody = z.object({ challengeId: z.string().uuid(), code: z.string().regex(/^\d{6}$/) });
  app.post('/api/auth/verify', { config: { rateLimit: { max: config.authRateMax, timeWindow: '1 minute' } } }, async (req, reply) => {
    const p = verifyBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Enter the 6-digit code' });
    const t = (await pool.query(
      `SELECT t.*, u.login_id, u.status FROM auth_token t JOIN app_user u ON u.id = t.app_user_id
        WHERE t.id=$1 AND t.purpose='OTP'`, [p.data.challengeId])).rows[0];
    const maxTries = await settingNum(pool, 'otp_max_attempts');
    if (!t || t.consumed_at || new Date(t.expires_at) < new Date() || t.attempts >= maxTries || t.status !== 'ACTIVE')
      return reply.code(401).send({ error: 'This code has expired. Sign in again.' });
    if (!sameHash(sha256(p.data.code), t.secret_hash)) {
      await pool.query('UPDATE auth_token SET attempts = attempts + 1 WHERE id=$1', [t.id]);
      return reply.code(401).send({ error: 'Wrong code' });
    }
    const secret = newSecret();
    await tx(async c => {
      await c.query('UPDATE auth_token SET consumed_at = now() WHERE id=$1', [t.id]);
      await c.query('INSERT INTO user_session(token_hash, app_user_id, ip) VALUES ($1,$2,$3)', [sha256(secret), t.app_user_id, req.ip]);
      await c.query('UPDATE app_user SET failed_attempts=0, last_login_at=now() WHERE id=$1', [t.app_user_id]);
      await audit(c, { actorId: Number(t.app_user_id), action: 'LOGIN', entity: 'app_user', entityKey: t.login_id, ip: req.ip });
    });
    reply.setCookie(SESSION_COOKIE, secret, { path: '/', httpOnly: true, sameSite: 'strict', secure: config.cookieSecure });
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const u = await loadSession(req);
    if (u) {
      await pool.query('UPDATE user_session SET ended_at = now() WHERE id=$1', [u.sessionId]);
      await audit(pool, { actorId: u.id, action: 'LOGOUT', entity: 'app_user', entityKey: u.loginId, ip: req.ip });
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', async (req, reply) => {
    const u = await loadSession(req);
    if (!u) return reply.code(401).send({ error: 'Please sign in' });
    const { sessionId, ...pub } = u;
    return pub;
  });

  // v44a: the user's colours (green / blue), kept with the user so they follow to any device
  app.put('/api/auth/me/theme', async (req, reply) => {
    const u = await loadSession(req);
    if (!u) return reply.code(401).send({ error: 'Please sign in' });
    const t = String((req.body as any)?.theme ?? '').toUpperCase();
    if (!['GREEN', 'BLUE'].includes(t)) return reply.code(400).send({ error: 'Theme is GREEN or BLUE' });
    await pool.query('UPDATE app_user SET theme=$2 WHERE id=$1', [u.id, t]);
    return { theme: t };
  });

  // v44 (item 1, Mitesh 26-Nov): an invited SUPPLIER proves the mailbox with an e-mail code before the registration opens
  const isSupplierInvite = async (userId: number) => (await pool.query(
    `SELECT 1 FROM app_user u WHERE u.id=$1 AND u.status='INVITED' AND EXISTS (SELECT 1 FROM supplier_case c WHERE c.app_user_id=u.id)`, [userId])).rowCount! > 0;
  app.post('/api/auth/invite-code', { config: { rateLimit: { max: config.authRateMax, timeWindow: '1 minute' } } }, async (req, reply) => {
    const token = String((req.body as any)?.token ?? '');
    const t = (await pool.query(`SELECT t.*, u.login_id, u.status FROM auth_token t JOIN app_user u ON u.id=t.app_user_id WHERE t.secret_hash=$1 AND t.purpose='SETPW'`, [sha256(token)])).rows[0];
    if (!t || t.consumed_at || new Date(t.expires_at) < new Date()) return reply.code(400).send({ error: 'This link has expired or was already used. Ask for a new one.' });
    if (!(await isSupplierInvite(Number(t.app_user_id)))) return { needed: false };
    const code = newOtp(); const mins = await settingNum(pool, 'otp_valid_minutes');
    await tx(async c => {
      await c.query(`UPDATE auth_token SET consumed_at = now() WHERE app_user_id=$1 AND purpose='INVITE_OTP' AND consumed_at IS NULL`, [t.app_user_id]);
      await c.query(`INSERT INTO auth_token(app_user_id, purpose, secret_hash, expires_at) VALUES ($1,'INVITE_OTP',$2, now() + make_interval(mins => $3))`, [t.app_user_id, sha256(code), mins]);
      await sendMail(c, t.login_id, 'Your Dorf Ketal supplier portal code', `Your code to open the supplier registration is ${code}. It is valid for ${mins} minutes. Never share it with anyone.`, true);
      await audit(c, { actorId: Number(t.app_user_id), action: 'INVITE_CODE_SENT', entity: 'app_user', entityKey: t.login_id, ip: req.ip });
    });
    return { needed: true, sentTo: maskEmail(t.login_id) };
  });

  const setBody = z.object({ token: z.string().min(20).max(100), password: z.string().min(1).max(200), code: z.string().regex(/^\d{6}$/).optional() });
  app.post('/api/auth/set-password', { config: { rateLimit: { max: config.authRateMax, timeWindow: '1 minute' } } }, async (req, reply) => {
    const p = setBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Invalid request' });
    const t = (await pool.query(
      `SELECT t.*, u.login_id, u.status FROM auth_token t JOIN app_user u ON u.id=t.app_user_id
        WHERE t.secret_hash=$1 AND t.purpose='SETPW'`, [sha256(p.data.token)])).rows[0];
    if (!t || t.consumed_at || new Date(t.expires_at) < new Date() || ['DISABLED', 'ENDED'].includes(t.status))
      return reply.code(400).send({ error: 'This link has expired or was already used. Ask for a new one.' });
    if (await isSupplierInvite(Number(t.app_user_id))) {
      const o = (await pool.query(`SELECT * FROM auth_token WHERE app_user_id=$1 AND purpose='INVITE_OTP' AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1`, [t.app_user_id])).rows[0];
      const maxTries = await settingNum(pool, 'otp_max_attempts');
      if (!p.data.code) return reply.code(400).send({ error: 'Enter the 6-digit code sent to your e-mail' });
      if (!o || new Date(o.expires_at) < new Date() || o.attempts >= maxTries) return reply.code(400).send({ error: 'The code has expired. Send a new code.' });
      if (!sameHash(sha256(p.data.code), o.secret_hash)) { await pool.query('UPDATE auth_token SET attempts = attempts + 1 WHERE id=$1', [o.id]); return reply.code(400).send({ error: 'Wrong code' }); }
      await pool.query('UPDATE auth_token SET consumed_at = now() WHERE id=$1', [o.id]);
    }
    const problems = await passwordProblems(pool, Number(t.app_user_id), t.login_id, p.data.password);
    if (problems.length) return reply.code(400).send({ error: 'Password needs: ' + problems.join('; ') });
    const h = await hashPassword(p.data.password);
    await tx(async c => {
      await c.query('UPDATE auth_token SET consumed_at = now() WHERE id=$1', [t.id]);
      await c.query(`UPDATE app_user SET password_hash=$2, password_set_at=now(), failed_attempts=0, locked_until=NULL,
                       status = CASE WHEN status IN ('INVITED','LOCKED') THEN 'ACTIVE' ELSE status END WHERE id=$1`, [t.app_user_id, h]);
      await c.query('INSERT INTO password_history(app_user_id, password_hash) VALUES ($1,$2)', [t.app_user_id, h]);
      await c.query('UPDATE user_session SET ended_at=now() WHERE app_user_id=$1 AND ended_at IS NULL', [t.app_user_id]);
      await audit(c, { actorId: Number(t.app_user_id), action: 'PASSWORD_SET', entity: 'app_user', entityKey: t.login_id, ip: req.ip });
    });
    return { ok: true };
  });

  const changeBody = z.object({ current: z.string().min(1).max(200), password: z.string().min(1).max(200) });
  app.post('/api/auth/change-password', async (req, reply) => {
    const u = await loadSession(req);
    if (!u) return reply.code(401).send({ error: 'Please sign in' });
    const p = changeBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Invalid request' });
    const row = (await pool.query('SELECT password_hash FROM app_user WHERE id=$1', [u.id])).rows[0];
    if (!(await checkPassword(p.data.current, row.password_hash))) return reply.code(400).send({ error: 'Current password is wrong' });
    const problems = await passwordProblems(pool, u.id, u.loginId, p.data.password);
    if (problems.length) return reply.code(400).send({ error: 'Password needs: ' + problems.join('; ') });
    const h = await hashPassword(p.data.password);
    await tx(async c => {
      await c.query('UPDATE app_user SET password_hash=$2, password_set_at=now() WHERE id=$1', [u.id, h]);
      await c.query('INSERT INTO password_history(app_user_id, password_hash) VALUES ($1,$2)', [u.id, h]);
      await c.query('UPDATE user_session SET ended_at=now() WHERE app_user_id=$1 AND id<>$2 AND ended_at IS NULL', [u.id, u.sessionId]);
      await audit(c, { actorId: u.id, action: 'PASSWORD_CHANGED', entity: 'app_user', entityKey: u.loginId, ip: req.ip });
    });
    return { ok: true };
  });

  const forgotBody = z.object({ loginId: z.string().trim().toLowerCase().min(3).max(200) });
  app.post('/api/auth/forgot', { config: { rateLimit: { max: Math.max(1, Math.floor(config.authRateMax / 2)), timeWindow: '1 minute' } } }, async (req) => {
    const p = forgotBody.safeParse(req.body);
    if (p.success) {
      const u = (await pool.query(`SELECT id, login_id FROM app_user WHERE login_id=$1 AND status IN ('ACTIVE','LOCKED')`, [p.data.loginId])).rows[0];
      if (u) await tx(c => issueSetPasswordLink(c, Number(u.id), u.login_id, 'RESET'));
    }
    // same answer whether or not the user exists
    return { ok: true, message: 'If the user ID exists, a reset link has been sent to it.' };
  });
}

function maskEmail(e: string) {
  const [n, d] = e.split('@');
  return `${n.slice(0, 2)}${'*'.repeat(Math.max(1, n.length - 2))}@${d}`;
}
