// v48e (Decision Log 4.28 - 4.35, Mitesh 15-Dec 14:42 "finalized everything with v48e").
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { freshApp, makeUser, signIn } from './helpers.js';
import { syncWork, tickWork, WORK_ROLES } from '../src/lib/work.js';
import { approverRole, settingRole } from '../src/lib/owners.js';
import { storesContact } from '../src/lib/po.js';

let app: FastifyInstance;
let adm1: string, adm2: string, apa1: string, apa2: string, fin: string; let adm1Id: number;
beforeAll(async () => {
  app = await freshApp();
  adm1Id = await makeUser('adm1@dorfketal.com', ['ADMIN']); await makeUser('adm2@dorfketal.com', ['ADMIN']);
  await makeUser('apa1@dorfketal.com', ['AP_ADMIN']); await makeUser('apa2@dorfketal.com', ['AP_ADMIN']); await makeUser('fin@dorfketal.com', ['AP_FINANCE']);
  [adm1, adm2, apa1, apa2, fin] = [await signIn(app, 'adm1@dorfketal.com'), await signIn(app, 'adm2@dorfketal.com'), await signIn(app, 'apa1@dorfketal.com'),
    await signIn(app, 'apa2@dorfketal.com'), await signIn(app, 'fin@dorfketal.com')];
});
afterAll(async () => { await app.close(); });
const call = (cookie: string, method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload: payload ?? (method === 'POST' ? {} : undefined), headers: { cookie } });

describe('4.34 own role changes', () => {
  it('an Admin asks for a role for themselves; the other Admin approves; never themselves; marked Self-request', async () => {
    const r = await call(adm1, 'POST', `/api/users/${adm1Id}/access`, { ouAccess: [722], reason: 'Tax screens in UAT', add: [{ role: 'GST_TAX', orgId: 722 }] });
    expect(r.statusCode, r.body).toBe(200);
    const list = (await call(adm2, 'GET', '/api/access-requests')).json();
    const q = list.find((x: any) => x.id === r.json().requestId);
    expect(q.self).toBe(true);
    expect((await call(adm1, 'POST', `/api/access-requests/${q.id}/approve`)).statusCode).toBe(403);
    expect((await call(adm2, 'POST', `/api/access-requests/${q.id}/approve`)).statusCode).toBe(200);
    expect((await pool.query(`SELECT 1 FROM role_grant WHERE app_user_id=$1 AND role_code='GST_TAX' AND status='ACTIVE'`, [adm1Id])).rowCount).toBe(1);
  });
  it('removing an own role waits for the other Admin too', async () => {
    const g = (await pool.query(`SELECT id FROM role_grant WHERE app_user_id=$1 AND role_code='GST_TAX' AND status='ACTIVE'`, [adm1Id])).rows[0].id;
    const r = await call(adm1, 'POST', `/api/role-grants/${g}/revoke`);
    expect(r.statusCode, r.body).toBe(200); expect(r.json().waiting).toBe(true);
    expect((await call(adm1, 'POST', `/api/role-grants/${g}/approve`)).statusCode).toBe(403);
    expect((await call(adm2, 'POST', `/api/role-grants/${g}/approve`)).statusCode).toBe(200);
  });
});

describe('4.31 reminders', () => {
  it('a role grant waiting is reminded to every Admin each day until decided, with no escalation', async () => {
    const u = await makeUser('newbie@dorfketal.com');
    const r = await call(adm2, 'POST', `/api/users/${u}/access`, { ouAccess: [722], reason: 'New joiner', add: [{ role: 'REQUESTER', orgId: 722 }] });
    expect(r.statusCode, r.body).toBe(200);
    await syncWork(pool);
    const w = (await pool.query(`SELECT * FROM work_item WHERE work_type='ROLE_GRANT' AND status='OPEN' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(w.owner_role).toBe('ADMIN');
    const sla = (await pool.query(`SELECT value->'ROLE_GRANT' v FROM setting WHERE key='work_sla'`)).rows[0].v;
    expect(sla).toMatchObject({ days: 1, esc1: null, daily: true });
    const day = (n: number) => new Date(new Date(w.due_at).getTime() + n * 86_400_000 + 3600_000);
    await tickWork(pool, day(0));
    const n1 = (await pool.query(`SELECT count(*)::int n FROM work_digest WHERE work_item_id=$1 AND kind='DUE'`, [w.id])).rows[0].n;
    expect(n1).toBeGreaterThanOrEqual(2);                                   // both Admins
    await tickWork(pool, day(0));                                           // same day: nothing more
    expect((await pool.query(`SELECT count(*)::int n FROM work_digest WHERE work_item_id=$1 AND kind='DUE'`, [w.id])).rows[0].n).toBe(n1);
    await tickWork(pool, day(1));                                           // next day: again
    expect((await pool.query(`SELECT count(*)::int n FROM work_digest WHERE work_item_id=$1 AND kind='DUE'`, [w.id])).rows[0].n).toBe(n1 * 2);
    expect((await pool.query(`SELECT count(*)::int n FROM work_digest WHERE work_item_id=$1 AND kind<>'DUE'`, [w.id])).rows[0].n).toBe(0);
  });
  it('a PO copy that could not be printed is Master Data work', () => {
    expect(WORK_ROLES.PO_COPY_FAILED).toEqual(['MASTER_DATA']);
  });
});

describe('4.32 AP Admin', () => {
  it('owners: IT settings to the IT Admin, the rest to AP Admin; AP Admin masters', () => {
    expect(settingRole('ai_reading')).toBe('ADMIN'); expect(settingRole('oracle_copy')).toBe('ADMIN'); expect(settingRole('password_min_length')).toBe('ADMIN');
    expect(settingRole('oracle_open_prepay_minutes')).toBe('AP_ADMIN'); expect(settingRole('work_sla')).toBe('AP_ADMIN'); expect(settingRole('customs_unit_ports')).toBe('AP_ADMIN');
    expect(approverRole('stores_contact')).toBe('AP_ADMIN'); expect(approverRole('employee')).toBe('AP_FINANCE');
  });
  it('a business setting: AP Finance may not, one AP Admin asks, a second AP Admin approves (not the IT Admin)', async () => {
    const body = { action: 'UPDATE', key: 'work_digest', values: { value: { time: '10:30' } }, reason: 'Later mail' };
    expect((await call(fin, 'POST', '/api/masters/setting/requests', body)).statusCode).toBe(403);
    const r = await call(apa1, 'POST', '/api/masters/setting/requests', body);
    expect(r.statusCode, r.body).toBe(200);
    const crs = (await call(apa2, 'GET', '/api/change-requests')).json();
    expect(crs.find((c: any) => c.id === r.json().id)).toMatchObject({ can_decide: true, approver_role: 'AP Admin' });
    expect((await call(apa1, 'POST', `/api/change-requests/${r.json().id}/approve`)).statusCode).toBe(403);
    expect((await call(adm1, 'POST', `/api/change-requests/${r.json().id}/approve`)).statusCode).toBe(403);
    expect((await call(apa2, 'POST', `/api/change-requests/${r.json().id}/approve`)).statusCode).toBe(200);
    expect((await pool.query(`SELECT value FROM setting WHERE key='work_digest'`)).rows[0].value).toEqual({ time: '10:30' });
  });
  it('settings meta for the forms: owners and My work activities in words', async () => {
    const m = (await call(fin, 'GET', '/api/settings/meta')).json();
    expect(m.owners.ai_reading).toBe('ADMIN'); expect(m.owners.po_match).toBe('AP_ADMIN');
    expect(m.workTypes.find((w: any) => w.code === 'ROLE_GRANT').label).toBe('Role grant request');
  });
  it('the AP Admin role exists; AP Admin with AP Finance is a warning, not a block', async () => {
    expect((await pool.query(`SELECT 1 FROM role WHERE code='AP_ADMIN'`)).rowCount).toBe(1);
    const u = await makeUser('both@dorfketal.com', ['AP_FINANCE']);
    const r = await call(adm1, 'POST', `/api/users/${u}/access`, { ouAccess: [722], reason: 'AP Admin', add: [{ role: 'AP_ADMIN', orgId: 722 }] });
    expect(r.statusCode, r.body).toBe(200);
    const q = (await call(adm2, 'GET', '/api/access-requests')).json().find((x: any) => x.id === r.json().requestId);
    expect(q.sod.join(' ')).toMatch(/Warning – AP_ADMIN with AP_FINANCE/);
  });
  it('unused keys removed', async () => {
    expect((await pool.query(`SELECT value ? 'tax' t FROM setting WHERE key='po_contacts'`)).rows[0].t).toBe(false);
    expect((await pool.query(`SELECT value ? 'oracleAlertDays' t FROM setting WHERE key='po_match'`)).rows[0].t).toBe(false);
  });
});

describe('4.29 Stores and QC contacts', () => {
  it('a QC row next to the Stores row of the same unit and location; each team found on its own', async () => {
    await makeUser('st@dorfketal.com'); await makeUser('qc@dorfketal.com');
    await pool.query(`INSERT INTO stores_contact(org_id, location, team, owner1_login) VALUES (722,'Taloja','STORES','st@dorfketal.com'), (722,'Taloja','QC','qc@dorfketal.com')`);
    expect(await storesContact(pool, 722, 'Taloja')).toBe('st@dorfketal.com');
    expect(await storesContact(pool, 722, 'Taloja', 'QC')).toBe('qc@dorfketal.com');
    expect(await storesContact(pool, 102, 'Dadra', 'QC')).toBeNull();
  });
});

describe('4.28 customs', () => {
  it('Read again all with check not OK queues every file of those documents (Admin only)', async () => {
    const d = Number((await pool.query(`INSERT INTO customs_doc(doc_type, doc_key, doc_no, copy, check_result, data) VALUES ('SB','SB/X/1/','1','FINAL','containers read 0 <> SB 1','{}') RETURNING id`)).rows[0].id);
    await pool.query(`INSERT INTO customs_file(sha256, file_name, size_bytes, content, source, status, doc_id) VALUES ('abc','a.pdf',1,'\\x00','UPLOAD','READ',$1)`, [d]);
    expect((await call(fin, 'POST', '/api/customs/reread-not-ok')).statusCode).toBe(403);
    const r = await call(adm1, 'POST', '/api/customs/reread-not-ok');
    expect(r.statusCode, r.body).toBe(200); expect(r.json().files).toBe(1);
    expect((await pool.query(`SELECT status FROM customs_file WHERE doc_id=$1`, [d])).rows[0].status).toBe('NEW');
  });
});
