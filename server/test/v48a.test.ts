// v48a (Decision Log 3.96 - 4.08, Mitesh 09-Dec 23:07 "Finalized"): role removals wait for a second Admin (10), SoD warnings (11),
// Department <-> cost centre master (12), Department HOD duplicates (13), every invitation approved by a second Finance user (15),
// "Where it is now" (17), Pre-loaded suppliers tab (25), MSME days on the India calendar (5).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { refreshPreloadSnapshot } from '../src/lib/preloadView.js';
import { todayIst } from '../src/lib/advances.js';
import { freshApp, makeUser, signIn } from './helpers.js';

let app: FastifyInstance; let a1: string, a2: string, f1: string, f2: string;
const inj = (cookie: string, method: string, url: string, payload?: any) => app.inject({ method: method as any, url, headers: { cookie }, payload });
const ask = (cookie: string, entity: string, values: any, action = 'CREATE', key?: string) => inj(cookie, 'POST', `/api/masters/${entity}/requests`, { action, key, values, reason: 'v48a test' });

beforeAll(async () => {
  app = await freshApp();
  await makeUser('adm1@dorfketal.com', ['ADMIN']); await makeUser('adm2@dorfketal.com', ['ADMIN']);
  await makeUser('fin1@dorfketal.com', ['AP_FINANCE', 'AP_ADMIN']); await makeUser('fin2@dorfketal.com', ['AP_FINANCE', 'AP_ADMIN']);
  [a1, a2, f1, f2] = await Promise.all(['adm1', 'adm2', 'fin1', 'fin2'].map(u => signIn(app, `${u}@dorfketal.com`)));
});
afterAll(async () => { await app.close(); });

describe('v48a point 10 / 11: removing a role waits for a second Admin; SoD pairs warn', () => {
  let uid: number; let grant: number;
  it('a removal keeps the role (to remove – waiting) until the second Admin approves', async () => {
    uid = await makeUser('anita.test@dorfketal.com', ['AP_FINANCE']);
    await pool.query(`UPDATE app_user SET ou_access='{722,102}' WHERE id=$1`, [uid]);
    grant = Number((await pool.query(`SELECT id FROM role_grant WHERE app_user_id=$1`, [uid])).rows[0].id);
    const r = await inj(a1, 'POST', `/api/users/${uid}/access`, { ouAccess: [722, 102], reason: 'Moved to Dahej team', add: [], remove: [grant] });
    expect(r.statusCode).toBe(200); expect(r.json()).toMatchObject({ removed: 1 });
    expect((await pool.query(`SELECT status, remove_request_id FROM role_grant WHERE id=$1`, [grant])).rows[0]).toMatchObject({ status: 'ACTIVE' });
    const list = (await inj(a1, 'GET', '/api/users')).json();
    expect((Array.isArray(list) ? list : list.rows).find((u: any) => Number(u.id) === uid).roles[0].status).toBe('PENDING_REMOVE');
    const req = (await inj(a2, 'GET', '/api/access-requests')).json().find((g: any) => g.userId === uid);
    expect(req.removing).toEqual([expect.objectContaining({ grantId: grant, role: 'AP_FINANCE' })]);
    expect((await inj(a1, 'POST', `/api/access-requests/${req.id}/approve`, {})).statusCode).toBe(403);   // own request
    expect((await inj(a2, 'POST', `/api/access-requests/${req.id}/approve`, {})).statusCode).toBe(200);
    expect((await pool.query(`SELECT status FROM role_grant WHERE id=$1`, [grant])).rows[0].status).toBe('REVOKED');
    expect((await pool.query(`SELECT count(*)::int n FROM audit_event WHERE action='ROLE_REMOVAL_REQUESTED' AND entity_key=$1`, [String(grant)])).rows[0].n).toBe(1);
  });
  it('× in the list asks for the removal; the second Admin can keep the role', async () => {
    const g2 = Number((await pool.query(`INSERT INTO role_grant(app_user_id, role_code, org_id, status, requested_by, decided_by) VALUES ($1,'APPROVER',722,'ACTIVE',$1,$1) RETURNING id`, [uid])).rows[0].id);
    const r = await inj(a1, 'POST', `/api/role-grants/${g2}/revoke`, {});
    expect(r.json()).toMatchObject({ waiting: true });
    expect((await inj(a1, 'POST', `/api/role-grants/${g2}/revoke`, {})).statusCode).toBe(409);
    expect((await inj(a2, 'POST', `/api/role-grants/${g2}/reject`, { note: 'still approves Taloja bills' })).statusCode).toBe(200);
    expect((await pool.query(`SELECT status, remove_request_id FROM role_grant WHERE id=$1`, [g2])).rows[0]).toEqual({ status: 'ACTIVE', remove_request_id: null });
  });
  it('AP Finance + Approver in one request shows a warning but can be approved', async () => {
    const u = await makeUser('harsh.test@dorfketal.com', ['AP_FINANCE']);
    await pool.query(`UPDATE app_user SET ou_access='{722}' WHERE id=$1`, [u]);
    expect((await inj(a1, 'POST', `/api/users/${u}/access`, { ouAccess: [722], reason: 'UAT', add: [{ role: 'APPROVER', orgId: 722 }], remove: [] })).statusCode).toBe(200);
    const req = (await inj(a2, 'GET', '/api/access-requests')).json().find((g: any) => g.userId === u);
    expect(req.sod.join(' ')).toMatch(/^Warning – AP_FINANCE with APPROVER \(asked now\)/);
    expect((await inj(a2, 'POST', `/api/access-requests/${req.id}/approve`, {})).statusCode).toBe(200);
  });
});

describe('v48a point 12 / 13: Department ↔ cost centre; Department HOD duplicates', () => {
  it('a cost centre of another department is refused once the department is mapped', async () => {
    const cc = (await pool.query(`SELECT code FROM lov_value WHERE set_code='gl_cost_centre' AND enabled AND code !~ '^0+$' ORDER BY code LIMIT 2`)).rows.map(r => r.code);
    await pool.query(`INSERT INTO employee(code, name, unit, department, seg_cost_centre, seg_company) VALUES ('P09001','Test One','Taloja','Finance & Accounts',$1,'11') ON CONFLICT DO NOTHING`, [cc[1]]);
    const r = await ask(f1, 'department_cost_centre', { department: 'Finance & Accounts', cost_centre: cc[0] });
    expect(r.statusCode).toBe(200);
    expect((await inj(f2, 'POST', `/api/change-requests/${r.json().id}/approve`, {})).statusCode).toBe(200);
    const chk = (await inj(f1, 'GET', '/api/masters-check/department-cost-centre')).json();
    expect(chk.wrong).toEqual([expect.objectContaining({ code: 'P09001', seg_cost_centre: cc[1], allowed: cc[0] })]);
    const bad = await ask(f1, 'employee', { seg_cost_centre: cc[1] }, 'UPDATE', 'P09001');
    expect(bad.statusCode).toBe(400); expect(bad.json().error).toMatch(new RegExp(`Cost centre ${cc[1]} is not a cost centre of Finance & Accounts \\(allowed: ${cc[0]}`));
    const ok = await ask(f1, 'employee', { seg_cost_centre: cc[0] }, 'UPDATE', 'P09001');
    expect(ok.json().error ?? '').toBe(''); expect(ok.statusCode).toBe(200);
    const lov = (await inj(f1, 'GET', `/api/lov/dept_cost_centre?parent=${encodeURIComponent('Finance & Accounts')}`)).json();
    expect((Array.isArray(lov) ? lov : lov.items).map((x: any) => x.code)).toEqual([cc[0]]);
  });
  it('an OU row with the same HOD as the All-OUs row is refused', async () => {
    const cc = (await pool.query(`SELECT code FROM lov_value WHERE set_code='gl_cost_centre' AND enabled AND code !~ '^0+$' ORDER BY code DESC LIMIT 1`)).rows[0].code;
    const r = await ask(f1, 'cost_centre_hod', { cost_centre: cc, hod_login: 'fin2@dorfketal.com' });
    expect(r.statusCode).toBe(200); expect((await inj(f2, 'POST', `/api/change-requests/${r.json().id}/approve`, {})).statusCode).toBe(200);
    const dup = await ask(f1, 'cost_centre_hod', { org_id: 102, cost_centre: cc, hod_login: 'fin2@dorfketal.com' });
    expect(dup.statusCode).toBe(400); expect(dup.json().error).toMatch(/Already covered: the All OUs row/);
    expect((await ask(f1, 'cost_centre_hod', { org_id: 102, cost_centre: cc, hod_login: 'fin1@dorfketal.com' })).statusCode).toBe(200);   // a different HOD is fine
  });
});

describe('v48a point 15 / 17: every invitation waits for a second Finance user; where it is now', () => {
  it('a new supplier is not mailed until a second Finance user approves the invitation', async () => {
    const r = await inj(f1, 'POST', '/api/suppliers/invite', { kind: 'NEW', legalName: 'V48A Test Pvt Ltd', email: 'acc@v48a.example', ouIds: [722],
      purpose: 'PURCHASE & PAYMENT', sponsor: 'Finance', justification: 'v48a test' });
    expect(r.statusCode).toBe(200); expect(r.json().status).toBe('PENDING_INVITE');
    expect((await pool.query(`SELECT count(*)::int n FROM mail_outbox WHERE to_address='acc@v48a.example'`)).rows[0].n).toBe(0);
    const v = (await inj(f2, 'GET', `/api/suppliers/cases/${r.json().id}`)).json();
    expect(v.whereNow.stage).toBe('Invitation waiting for approval');
    expect(v.whereNow.people).toContain('fin2@dorfketal.com'); expect(v.whereNow.people).not.toContain('fin1@dorfketal.com');   // not the inviter
    expect((await inj(f2, 'GET', '/api/suppliers/cases')).json().find((x: any) => x.id === r.json().id).withWhom).toMatch(/AP Finance/);
    expect((await inj(f1, 'POST', `/api/suppliers/cases/${r.json().id}/approve-invite`, {})).statusCode).toBe(403);
    expect((await inj(f2, 'POST', `/api/suppliers/cases/${r.json().id}/approve-invite`, {})).json().status).toBe('INVITED');
    expect((await pool.query(`SELECT count(*)::int n FROM mail_outbox WHERE to_address='acc@v48a.example'`)).rows[0].n).toBe(1);
    expect((await inj(f2, 'GET', `/api/suppliers/cases/${r.json().id}`)).json().whereNow.with).toBe('Supplier');
  });
});

describe('v48a point 25: Pre-loaded suppliers tab', () => {
  it('lists every pre-loaded supplier with Oracle data from the copy, the pre-load and the portal status', async () => {
    await pool.query(`CREATE SCHEMA IF NOT EXISTS mx`); await pool.query(`DROP TABLE IF EXISTS mx.sup_v`);
    await pool.query(`CREATE TABLE IF NOT EXISTS mx.sup_v (vendor_id bigint, supplier_number text, vendor_name text, vendor_site_id bigint, vendor_site_code text, org_id bigint, pan text, gstin text, tds_section text,
                      address_line1 text, city text, state text, zip text, inactive_date timestamptz)`);
    await pool.query(`INSERT INTO mx.sup_v(vendor_id, supplier_number, vendor_name, vendor_site_id, vendor_site_code, org_id, pan, gstin, tds_section, address_line1, city, state, zip, inactive_date) VALUES (9001,'77001','PRELOAD ONE LTD',90011,'MUMBAI-TDS',722,'AAACP1234A','27AAACP1234A1Z5','SEC. 194(C)','Plot 1','Mumbai','MH','400001',NULL),
                                                  (9001,'77001','PRELOAD ONE LTD',90012,'BHARUCH',1193,'AAACP1234A','24AAACP1234A1Z1',NULL,'Plot 2','Bharuch','GJ','392001','2020-01-01')`);
    const p = Number((await pool.query(`INSERT INTO supplier_preload(file_name, numbers, plan, requested_by, status, loaded, loaded_at) VALUES ('RS7.xlsx','{77001}','{"load":["77001"]}',1,'LOADED',1,now()) RETURNING id`)).rows[0].id);
    await pool.query(`INSERT INTO supplier_case(kind, status, oracle_only, legal_name, contact_email, ou_ids, purpose, sponsor, justification, vendor_id, supplier_number, invited_by, ref_source, preload_id)
                      VALUES ('EXISTING','ACTIVE',true,'PRELOAD ONE LTD','', '{722,1193}','ONLY PAYMENT','Oracle reference','pre-load',9001,'77001',1,'PRELOAD',$1)`, [p]);
    expect(await refreshPreloadSnapshot(pool, { oracle: false })).toMatchObject({ suppliers: 1 });
    const d = (await inj(f1, 'GET', '/api/preload/suppliers')).json();
    expect(d.rows).toEqual([expect.objectContaining({ supplierNumber: '77001', name: 'PRELOAD ONE LTD', units: 'Taloja / Mumbai', activeSites: 1, oracleStatus: 'Active',
      pan: 'XXXXX1234X', portalStatus: 'Reference only (no login)' })]);
    expect(d.rows[0].gstins).toBe('27XXXXX1234A1Z5');
    expect(d.asOf).toBeTruthy();
  });
});

describe('v48a point 5: MSME days on the India calendar', () => {
  it('today is the IST date', () => {
    expect(todayIst(new Date('2026-12-09T19:00:00Z'))).toBe('2026-12-10');   // 00:30 IST on 10-Dec
    expect(todayIst(new Date('2026-12-09T18:00:00Z'))).toBe('2026-12-09');   // 23:30 IST on 9-Dec
  });
});
