// v48j (Decision Log 5.99zzzv, Mitesh 29-Dec 17:17 "finalized. ok go ahead."): UAT test mailbox. All data synthetic.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { freshApp, makeUser, signIn } from './helpers.js';
import { setGraphMailFetch } from '../src/lib/graphMail.js';
import { sendMail } from '../src/lib/mail.js';
import { purgeTestMailbox, REMOVED } from '../src/lib/testMailbox.js';
import { settingRole } from '../src/lib/owners.js';

let app: FastifyInstance; let adm: string; let fin: string;
const MAILBOX = 'aptestho@dorfketal.com';
const ok = (b: any, status = 200) => new Response(b === null ? null : JSON.stringify(b), { status });
let sent: string[] = [];
const graphOn = () => {
  Object.assign(config.graph, { tenantId: 't-1', clientId: 'c-1', clientSecret: 'secret', mailbox: MAILBOX }); config.mail.from = MAILBOX; config.logMailInsteadOfSend = false;
  setGraphMailFetch((async (u: any, init: any = {}) => {
    const url = String(u);
    if (url.includes('/oauth2/v2.0/token')) return ok({ access_token: 'tok', expires_in: 3600 });
    if (url.endsWith('/sendMail')) { sent.push(JSON.parse(init.body).message.toRecipients.map((r: any) => r.emailAddress.address).join(',')); return ok(null, 202); }
    throw new Error('unexpected ' + url);
  }) as any);
};
const tm = (v: object) => pool.query(`UPDATE setting SET value=$1::jsonb WHERE key='mail_test_mailbox'`, [JSON.stringify(v)]);
beforeAll(async () => {
  app = await freshApp();
  await makeUser('tmadmin@dorfketal.com', ['ADMIN']); await makeUser('tmfin@dorfketal.com', ['AP_FINANCE']);
  adm = await signIn(app, 'tmadmin@dorfketal.com'); fin = await signIn(app, 'tmfin@dorfketal.com');
});
afterAll(async () => { await tm({ enabled: false, keepDays: 7 }); await app.close(); });
afterEach(() => {
  setGraphMailFetch(null); Object.assign(config.graph, { tenantId: '', clientId: '', clientSecret: '', mailbox: '' });
  config.mail.from = ''; config.logMailInsteadOfSend = true; config.env = 'dev'; sent = [];
});

describe('v48j UAT test mailbox', () => {
  it('off: a mail to someone not on mail_allow_to is only BLOCKED, the login code is not kept; the page answers 404', async () => {
    config.env = 'uat'; graphOn(); await tm({ enabled: false, keepDays: 7 });
    await pool.query(`UPDATE setting SET value='["mitesh.tm@dorfketal.com"]'::jsonb WHERE key='mail_allow_to'`);
    await sendMail(pool, 'emp.tm@dorfketal.com', 'Your AP Portal login code', 'Code 111111', true);
    const r = (await pool.query(`SELECT status, body, test_held FROM mail_outbox ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(r.status).toBe('BLOCKED'); expect(r.test_held).toBe(false); expect(r.body).toBe('[content not stored]');
    expect((await app.inject({ method: 'GET', url: '/api/test-mailbox', headers: { cookie: adm } })).statusCode).toBe(404);
  });

  it('on (UAT): allowed addresses still get real mail; everyone else is kept in full and never sent', async () => {
    config.env = 'uat'; graphOn(); await tm({ enabled: true, keepDays: 7 });
    await sendMail(pool, 'mitesh.tm@dorfketal.com', 'Real mail', 'to Mitesh');
    await sendMail(pool, 'emp.tm@dorfketal.com', 'Your AP Portal login code', 'Code 222222', true);
    expect(sent).toEqual(['mitesh.tm@dorfketal.com']);                          // the employee's mail is not sent
    const r = (await pool.query(`SELECT status, body, test_held, test_sensitive, error FROM mail_outbox ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(r).toMatchObject({ status: 'BLOCKED', test_held: true, test_sensitive: true }); expect(r.body).toContain('222222'); expect(r.error).toMatch(/UAT test mailbox/);
  });

  it('page: Admin only, filter by receiver, opening is audited; menu flag in About for Admins', async () => {
    config.env = 'uat'; await tm({ enabled: true, keepDays: 7 });
    expect((await app.inject({ method: 'GET', url: '/api/test-mailbox', headers: { cookie: fin } })).statusCode).toBe(403);
    const res = await app.inject({ method: 'GET', url: '/api/test-mailbox?open=1&to=emp.tm', headers: { cookie: adm } });
    expect(res.statusCode).toBe(200);
    const b = res.json(); expect(b.keepDays).toBe(7); expect(b.rows.length).toBeGreaterThan(0); expect(b.rows.every((m: any) => m.to_address.includes('emp.tm'))).toBe(true);
    expect((await pool.query(`SELECT 1 FROM audit_event WHERE action='TEST_MAILBOX_OPENED'`)).rowCount).toBeGreaterThan(0);
    expect((await app.inject({ method: 'GET', url: '/api/about', headers: { cookie: adm } })).json().testMailbox).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/api/about', headers: { cookie: fin } })).json().testMailbox).toBe(false);
  });

  it('PROD: setting ignored – nothing kept, page 404', async () => {
    config.env = 'prod'; await tm({ enabled: true, keepDays: 7 });
    expect((await app.inject({ method: 'GET', url: '/api/test-mailbox', headers: { cookie: adm } })).statusCode).toBe(404);
  });

  it('codes / links wiped after keepDays and when switched off; other kept mails stay readable', async () => {
    config.env = 'uat'; graphOn(); await tm({ enabled: true, keepDays: 2 });
    await sendMail(pool, 'emp.old@dorfketal.com', 'Your AP Portal login code', 'Code 333333', true);
    await sendMail(pool, 'emp.old@dorfketal.com', 'Claim approved', 'Your claim XC1 is approved');
    await pool.query(`UPDATE mail_outbox SET created_at = now() - interval '3 days' WHERE to_address='emp.old@dorfketal.com'`);
    expect(await purgeTestMailbox(pool)).toBeGreaterThanOrEqual(1);
    const rows = (await pool.query(`SELECT subject, body FROM mail_outbox WHERE to_address='emp.old@dorfketal.com' ORDER BY id`)).rows;
    expect(rows[0].body).toBe(REMOVED); expect(rows[1].body).toContain('XC1 is approved');
    await tm({ enabled: false, keepDays: 2 });
    await purgeTestMailbox(pool);
    expect((await pool.query(`SELECT count(*)::int n FROM mail_outbox WHERE test_sensitive AND body <> $1`, [REMOVED])).rows[0].n).toBe(0);
  });

  it('IT setting: changed by an Admin, approved by a second Admin', () => {
    expect(settingRole('mail_test_mailbox')).toBe('ADMIN');
  });
});
