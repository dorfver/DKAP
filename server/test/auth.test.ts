import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { PW, freshApp, resetDb, lastMail, makeUser, signIn } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); });
beforeEach(async () => {
  await resetDb();
});

describe('login with password and e-mail code', () => {
  it('signs in with password + OTP and returns the user', async () => {
    await makeUser('a.user@dorfketal.com', ['AP_FINANCE']);
    const cookie = await signIn(app, 'a.user@dorfketal.com');
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().roles).toEqual([{ role: 'AP_FINANCE', orgId: null }]);
    const a = await pool.query(`SELECT action FROM audit_event ORDER BY id`);
    expect(a.rows.map(r => r.action)).toContain('LOGIN');
  });

  it('gives the same message for unknown user and wrong password', async () => {
    await makeUser('b@dorfketal.com');
    const x = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { loginId: 'nobody@dorfketal.com', password: PW } });
    const y = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { loginId: 'b@dorfketal.com', password: 'wrong' } });
    expect(x.statusCode).toBe(401); expect(y.statusCode).toBe(401);
    expect(x.json().error).toBe(y.json().error);
  });

  it('locks after 5 wrong passwords', async () => {
    await makeUser('c@dorfketal.com');
    let last = 0;
    for (let i = 0; i < 5; i++)
      last = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { loginId: 'c@dorfketal.com', password: 'bad' } })).statusCode;
    expect(last).toBe(423);
    const ok = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { loginId: 'c@dorfketal.com', password: PW } });
    expect(ok.statusCode).toBe(423);
  });

  it('rejects a wrong code and kills the code after 5 tries', async () => {
    await makeUser('d@dorfketal.com');
    const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { loginId: 'd@dorfketal.com', password: PW } });
    const id = r.json().challengeId;
    const code = (await lastMail('d@dorfketal.com')).match(/code is (\d{6})/)![1];
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: '/api/auth/verify', payload: { challengeId: id, code: wrong } });
    const v = await app.inject({ method: 'POST', url: '/api/auth/verify', payload: { challengeId: id, code } });
    expect(v.statusCode).toBe(401);
  });

  it('ends an idle session after 30 minutes', async () => {
    await makeUser('e@dorfketal.com');
    const cookie = await signIn(app, 'e@dorfketal.com');
    await pool.query(`UPDATE user_session SET last_seen_at = now() - interval '31 minutes'`);
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(401);
  });

  it('forces a password change after 90 days', async () => {
    await makeUser('f@dorfketal.com', ['AP_FINANCE']);
    const cookie = await signIn(app, 'f@dorfketal.com');
    await pool.query(`UPDATE app_user SET password_set_at = now() - interval '91 days'`);
    const r = await app.inject({ method: 'GET', url: '/api/users', headers: { cookie } });
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe('PASSWORD_CHANGE');
  });
});

describe('set-password link and password rules', () => {
  it('admin creates a user; the link sets a password once; weak and reused passwords are refused', async () => {
    await makeUser('admin@dorfketal.com', ['ADMIN']);
    // v48k (review E1): the user ID is the employee master's e-mail
    await pool.query(`INSERT INTO employee(code,name,unit,status,email) VALUES ('E7001','New Person','Taloja','ACTIVE','New.Person@dorfketal.com')`);
    const cookie = await signIn(app, 'admin@dorfketal.com');
    const c = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie },
      payload: { employeeCode: 'E7001', loginId: 'New.Person@dorfketal.com', ouAccess: [722], requestRef: 'HR mail 19-Nov' } });
    expect(c.statusCode).toBe(200);
    const token = (await lastMail('new.person@dorfketal.com')).match(/token=([\w-]+)/)![1];

    const weak = await app.inject({ method: 'POST', url: '/api/auth/set-password', payload: { token, password: 'short' } });
    expect(weak.statusCode).toBe(400);
    const hasId = await app.inject({ method: 'POST', url: '/api/auth/set-password', payload: { token, password: 'New.Person#2026x' } });
    expect(hasId.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/api/auth/set-password', payload: { token, password: PW } });
    expect(ok.statusCode).toBe(200);
    const again = await app.inject({ method: 'POST', url: '/api/auth/set-password', payload: { token, password: 'An0ther!Passw0rd' } });
    expect(again.statusCode).toBe(400);

    const user = await signIn(app, 'new.person@dorfketal.com');
    const reuse = await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: { cookie: user },
      payload: { current: PW, password: PW } });
    expect(reuse.statusCode).toBe(400);
    expect(reuse.json().error).toMatch(/last 5/);
  });

  it('refuses non-company e-mail for staff', async () => {
    await makeUser('admin@dorfketal.com', ['ADMIN']);
    const cookie = await signIn(app, 'admin@dorfketal.com');
    const c = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie },
      payload: { employeeCode: 'E7001', loginId: 'someone@gmail.com', ouAccess: [722], requestRef: 'HR mail' } });
    expect(c.statusCode).toBe(400);
  });

  it('forgot-password answers the same for unknown users', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/forgot', payload: { loginId: 'ghost@dorfketal.com' } });
    expect(r.statusCode).toBe(200);
    expect(await lastMail('ghost@dorfketal.com')).toBe('');
  });
});

describe('test mailbox', () => {
  it('does not exist outside the local test version', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/dev/mail' });
    expect(r.statusCode).toBe(404);
  });
});
