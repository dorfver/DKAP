import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { actorStore, pool, settingNum, type Q } from '../db.js';

export const SESSION_COOKIE = 'dkap_sid';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const newSecret = () => randomBytes(32).toString('base64url');
export const newOtp = () => String(randomInt(0, 1_000_000)).padStart(6, '0');
export const hashPassword = (p: string) => bcrypt.hash(p, 12);
export const checkPassword = (p: string, h: string) => bcrypt.compare(p, h);

export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Password policy (TSD s.4): length, mixed character kinds, not the login id, not recently used. */
export async function passwordProblems(db: Q, userId: number, loginId: string, pw: string): Promise<string[]> {
  const min = await settingNum(db, 'password_min_length');
  const problems: string[] = [];
  if (pw.length < min) problems.push(`at least ${min} characters`);
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(r => r.test(pw)).length;
  if (kinds < 3) problems.push('at least three of: lower case, upper case, digit, symbol');
  if (pw.toLowerCase().includes(loginId.split('@')[0].toLowerCase())) problems.push('must not contain your user ID');
  const keep = await settingNum(db, 'password_history');
  const hist = await db.query(
    'SELECT password_hash FROM password_history WHERE app_user_id=$1 ORDER BY created_at DESC LIMIT $2', [userId, keep]);
  for (const h of hist.rows) if (await checkPassword(pw, h.password_hash)) { problems.push(`must not be one of your last ${keep} passwords`); break; }
  return problems;
}

export type SessionUser = {
  id: number; loginId: string; fullName: string; userType: 'STAFF' | 'SUPPLIER';
  roles: { role: string; orgId: number | null }[]; mustChangePassword: boolean; sessionId: string; theme: 'GREEN' | 'BLUE';
  /** v47 (ITGC A8, 3.48): an Auditor sees every Dorf Ketal page and changes nothing */
  readOnly?: boolean; grantedRoles?: { role: string; orgId: number | null }[];
};
/** v47: the staff roles an Auditor may look through (read-only); never the supplier's own pages. */
export const AUDITOR_VIEW_ROLES = ['REQUESTER', 'APPROVER', 'AP_FINANCE', 'MASTER_DATA', 'ADMIN', 'INDEXER', 'DIRECT_TAX', 'CFO', 'AP_MANAGER', 'AVP_FINANCE', 'GST_TAX'];
/** Requests an Auditor may still send that change nothing of the business data. */
export const auditorMayPost = (url: string) => /^\/api\/(auth\/|about\/seen)/.test(url) || /\/preview$/.test(url.split('?')[0]);

declare module 'fastify' {
  interface FastifyRequest { user?: SessionUser }
}

/** Loads the session from the cookie; ends it when idle too long. */
export async function loadSession(req: FastifyRequest): Promise<SessionUser | undefined> {
  const raw = req.cookies?.[SESSION_COOKIE];
  if (!raw) return undefined;
  const idle = await settingNum(pool, 'idle_minutes');
  const maxAge = await settingNum(pool, 'password_max_age_days');
  const r = await pool.query(
    `SELECT s.id sid, s.last_seen_at, u.id, u.login_id, u.full_name, u.user_type, u.status, u.password_set_at, u.theme
       FROM user_session s JOIN app_user u ON u.id = s.app_user_id
      WHERE s.token_hash = $1 AND s.ended_at IS NULL`, [sha256(raw)]);
  if (!r.rowCount) return undefined;
  const s = r.rows[0];
  if (s.status !== 'ACTIVE' || Date.now() - new Date(s.last_seen_at).getTime() > idle * 60_000) {
    await pool.query('UPDATE user_session SET ended_at = now() WHERE id = $1', [s.sid]);
    return undefined;
  }
  await pool.query('UPDATE user_session SET last_seen_at = now() WHERE id = $1', [s.sid]);
  const g = await pool.query(
    `SELECT role_code, org_id FROM role_grant WHERE app_user_id = $1 AND status = 'ACTIVE'`, [s.id]);
  const a = actorStore.getStore(); if (a) a.userId = Number(s.id);
  const granted = g.rows.map(x => ({ role: x.role_code as string, orgId: x.org_id as number | null }));
  const readOnly = granted.some(x => x.role === 'AUDITOR');
  return {
    id: Number(s.id), loginId: s.login_id, fullName: s.full_name, userType: s.user_type, sessionId: s.sid, theme: s.theme ?? 'GREEN',
    // v47: an Auditor looks through every staff role, all units; requireUser refuses anything but reading
    roles: readOnly ? [...granted, ...AUDITOR_VIEW_ROLES.map(role => ({ role, orgId: null }))] : granted,
    readOnly, grantedRoles: granted,
    mustChangePassword: !s.password_set_at || Date.now() - new Date(s.password_set_at).getTime() > maxAge * 86_400_000,
  };
}

export const hasRole = (u: SessionUser | undefined, ...roles: string[]) =>
  !!u && u.roles.some(r => roles.includes(r.role));

/** Route guard: signed in, password current, and (optionally) one of the roles. */
export function requireUser(...roles: string[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    req.user = await loadSession(req);
    if (!req.user) return reply.code(401).send({ error: 'Please sign in' });
    if (req.user.mustChangePassword) return reply.code(403).send({ error: 'Please change your password first', code: 'PASSWORD_CHANGE' });
    if (req.user.readOnly && !['GET', 'HEAD'].includes(req.method) && !auditorMayPost(req.url))
      return reply.code(403).send({ error: 'Auditor access is view only: nothing can be changed with it', code: 'READ_ONLY' });
    // v48f (tracker row 36): an advance with DBK claimed by Dorf Ketal is reviewed by the EXIM Team instead of AP Finance.
    // On such a bill the EXIM Team acts with AP Finance's rights, and AP Finance alone may only look.
    const billId = /^\/api\/invoices\/(\d+)(\/|$|\?)/.exec(req.url)?.[1];
    if (billId && roles.includes('AP_FINANCE')) {
      const team = (await pool.query(`SELECT review_team FROM invoice WHERE id=$1`, [Number(billId)])).rows[0]?.review_team;
      if (team === 'EXIM') {
        if (hasRole(req.user, 'EXIM_TEAM')) { if (!hasRole(req.user, 'AP_FINANCE')) req.user.roles = [...req.user.roles, ...req.user.roles.filter(r => r.role === 'EXIM_TEAM').map(r => ({ role: 'AP_FINANCE', orgId: r.orgId }))]; return; }
        if (!['GET', 'HEAD'].includes(req.method) && hasRole(req.user, 'AP_FINANCE') && !hasRole(req.user, ...roles.filter(r => r !== 'AP_FINANCE')))
          return reply.code(403).send({ error: 'This advance is reviewed by the EXIM Team (duty drawback claimed by Dorf Ketal), not AP Finance' });
      }
    }
    if (roles.length && !hasRole(req.user, ...roles)) return reply.code(403).send({ error: 'Your role does not allow this' });
  };
}
