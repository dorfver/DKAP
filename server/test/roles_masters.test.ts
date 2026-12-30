import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { disableInactiveUsers, endExpiredUsers } from '../src/routes/users.js';
import { freshApp, makeUser, resetDb, signIn } from './helpers.js';

let app: FastifyInstance;
let admin: string, admin2: string, fin1: string, fin2: string;
let userId: number;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); });
beforeEach(async () => {
  await resetDb();
  await makeUser('admin@dorfketal.com', ['ADMIN']);
  await makeUser('admin2@dorfketal.com', ['ADMIN']);
  await pool.query(`INSERT INTO employee(code,name,unit,location,department,status) VALUES
     ('E9001','Ravi Kumar','Taloja','DK Tower #1','Purchase','ACTIVE'), ('E9002','Sunita Rao','Taloja','DK Tower #1','Finance & Accounts','ACTIVE'),
     ('E9003','Amit Shah','Taloja','DK Tower #1','Purchase','ACTIVE')`);
  await makeUser('fin1@dorfketal.com', ['AP_FINANCE', 'AP_ADMIN']);
  await makeUser('fin2@dorfketal.com', ['AP_FINANCE', 'AP_ADMIN']);
  userId = await makeUser('staff@dorfketal.com');
  [admin, admin2, fin1, fin2] = [await signIn(app, 'admin@dorfketal.com'), await signIn(app, 'admin2@dorfketal.com'),
                                  await signIn(app, 'fin1@dorfketal.com'), await signIn(app, 'fin2@dorfketal.com')];
});

const post = (url: string, cookie: string, payload: object = {}) => app.inject({ method: 'POST', url, headers: { cookie }, payload });

describe('role grants need a second user', () => {
  it('Admin requests a role, a second Admin approves; AP Finance has no access to users (19-Nov)', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/users', headers: { cookie: fin1 } })).statusCode).toBe(403);
    expect((await post(`/api/users/${userId}/roles`, fin1, { role: 'APPROVER', reason: 'x y z' })).statusCode).toBe(403);
    const r = await post(`/api/users/${userId}/roles`, admin, { role: 'APPROVER', orgId: 722, reason: 'Taloja approver' });
    expect(r.statusCode).toBe(200);
    const id = r.json().id;
    expect((await post(`/api/role-grants/${id}/approve`, admin)).statusCode).toBe(403);   // own request
    expect((await post(`/api/role-grants/${id}/approve`, fin2)).statusCode).toBe(403);    // not an Admin
    expect((await post(`/api/role-grants/${id}/approve`, admin2)).statusCode).toBe(200);
    const g = (await pool.query('SELECT status, decided_by FROM role_grant WHERE id=$1', [id])).rows[0];
    expect(g.status).toBe('ACTIVE');
    const actions = (await pool.query('SELECT action FROM audit_event ORDER BY id')).rows.map(x => x.action);
    expect(actions).toEqual(expect.arrayContaining(['ROLE_REQUESTED', 'ROLE_GRANTED']));
  });

  it('blocks Admin combined with AP Finance, and Supplier role on staff', async () => {
    const finId = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='fin1@dorfketal.com'`)).rows[0].id);
    expect((await post(`/api/users/${finId}/roles`, admin, { role: 'ADMIN', reason: 'test' })).statusCode).toBe(400);
    expect((await post(`/api/users/${userId}/roles`, admin, { role: 'SUPPLIER', reason: 'test' })).statusCode).toBe(400);
  });

  it('UAT setting ADMIN_WITH_FINANCE lets Admin hold AP Finance, but still not Approver (19-Nov)', async () => {
    const finId = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='fin1@dorfketal.com'`)).rows[0].id);
    const adminId = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='admin@dorfketal.com'`)).rows[0].id);
    config.adminWithFinance = true;
    try {
      const r = await post(`/api/users/${finId}/roles`, admin, { role: 'ADMIN', reason: 'UAT tester' });
      expect(r.statusCode).toBe(200);
      expect((await post(`/api/role-grants/${r.json().id}/approve`, admin2)).statusCode).toBe(200);
      expect((await post(`/api/users/${adminId}/roles`, admin2, { role: 'APPROVER', reason: 'test' })).statusCode).toBe(400);
    } finally { config.adminWithFinance = false; }
  });

  it('an Admin cannot decide a role for themselves', async () => {
    const a2 = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='admin2@dorfketal.com'`)).rows[0].id);
    const r = await post(`/api/users/${a2}/roles`, admin, { role: 'REQUESTER', reason: 'extra' });
    expect((await post(`/api/role-grants/${r.json().id}/approve`, admin2)).statusCode).toBe(403);
  });

  it('Add user takes the name from the employee master and needs OU access and a reference', async () => {
    await pool.query(`UPDATE employee SET email='ravi.kumar@dorfketal.com' WHERE code='E9001'`);   // v48k (E1): user ID = employee master e-mail
    const bad = await post('/api/users', admin, { employeeCode: 'E9001', loginId: 'ravi.kumar@dorfketal.com', ouAccess: [], requestRef: 'HR mail 19-Nov' });
    expect(bad.statusCode).toBe(400);
    const notEmp = await post('/api/users', admin, { employeeCode: 'X0000', loginId: 'x@dorfketal.com', ouAccess: [722], requestRef: 'HR mail' });
    expect(notEmp.statusCode).toBe(400);
    const ok = await post('/api/users', admin, { employeeCode: 'E9001', loginId: 'ravi.kumar@dorfketal.com', ouAccess: [722, 102],
      validUntil: '2027-03-31', mobile: '9820000000', requestRef: 'HR mail 19-Nov' });
    expect(ok.statusCode).toBe(200);
    const u = (await pool.query(`SELECT full_name, ou_access, valid_until::text FROM app_user WHERE login_id='ravi.kumar@dorfketal.com'`)).rows[0];
    expect(u).toEqual({ full_name: 'Ravi Kumar', ou_access: [722, 102], valid_until: '2027-03-31' });
    const twice = await post('/api/users', admin, { employeeCode: 'E9001', loginId: 'ravi.kumar.test@dorfketal.com', ouAccess: [722], requestRef: 'again' });
    expect(twice.statusCode).toBe(409);
    // v48k (E1): another user ID than the employee master e-mail only for a test login
    expect((await post('/api/users', admin, { employeeCode: 'E9001', loginId: 'ravi2@dorfketal.com', ouAccess: [722], requestRef: 'again' })).json().error).toMatch(/employee master/);
    expect((await post('/api/users', fin1, { employeeCode: 'E9002', loginId: 's@dorfketal.com', ouAccess: [722], requestRef: 'x y' })).statusCode).toBe(403);
  });

  it('v26: a user created at install links an employee code once, then appears in the requester list', async () => {
    const id = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='fin1@dorfketal.com'`)).rows[0].id);
    await pool.query(`INSERT INTO role_grant(app_user_id, role_code, status, requested_by, decided_by) VALUES ($1,'REQUESTER','ACTIVE',$1,$1)`, [id]);
    const lov = async () => (await app.inject({ method: 'GET', url: '/api/lov/user_requester', headers: { cookie: fin1 } })).json();
    expect(await lov()).toEqual([]);
    const body = { ouAccess: [722], reason: 'Link for advance test', employeeCode: 'E9002' };
    expect((await post(`/api/users/${id}/details`, admin, { ...body, employeeCode: 'X0000' })).statusCode).toBe(400);
    expect((await post(`/api/users/${id}/details`, admin, body)).statusCode).toBe(200);
    expect((await lov()).map((x: any) => x.code)).toEqual(['E9002']);
    expect((await pool.query('SELECT full_name FROM app_user WHERE id=$1', [id])).rows[0].full_name).toBe('Sunita Rao');
    expect((await post(`/api/users/${id}/details`, admin, { ...body, employeeCode: 'E9003' })).statusCode).toBe(400);   // only once
    const own = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='admin@dorfketal.com'`)).rows[0].id);
    expect((await post(`/api/users/${own}/details`, admin, { ...body, employeeCode: 'E9003' })).statusCode).toBe(400);  // not your own
  });

  // v45 A4: supplier requests are never deleted any more, so this one-time 26-Nov clean-up (applied long ago) cannot run again
  it.skip('v26 migration 012: removes test request S000001, frees its e-mail, returns other old-form requests', async () => {
    const inv = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='fin1@dorfketal.com'`)).rows[0].id);
    const sup = await makeUser('ob09@example.com', ['SUPPLIER'], 'SUPPLIER');
    const ins = (ref: string, name: string, user: number | null) => pool.query(
      `INSERT INTO supplier_case(kind,status,legal_name,contact_email,ou_ids,purpose,sponsor,justification,app_user_id,invited_by,data,portal_ref)
       VALUES ('NEW','SUBMITTED',$2,'x@example.com','{722}','Test','Finance','Test',$3,$4,'{"legal_name":"old shape"}'::jsonb,$1) RETURNING id`, [ref, name, user, inv]);
    const a = Number((await ins('S000001', 'DK PORTAL TEST OB09', sup)).rows[0].id);
    const b = Number((await ins('S000002', 'OTHER OLD FORM', null)).rows[0].id);
    await pool.query(`INSERT INTO sanction_hit(subject,name,context,list_code,entry_ref,entry_name,score,status)
                      SELECT 'CASE:' || $1, 'X', 'Onboarding', code, 'r1', 'X', 90, 'POSSIBLE' FROM sanction_list LIMIT 1`, [a]).catch(() => {});
    const { readFileSync } = await import('node:fs');
    await pool.query(readFileSync('db/migrations/012_remove_old_form_cases.sql', 'utf8'));
    expect((await pool.query('SELECT 1 FROM supplier_case WHERE id=$1', [a])).rowCount).toBe(0);
    expect((await pool.query(`SELECT 1 FROM sanction_hit WHERE subject=$1`, ['CASE:' + a])).rowCount).toBe(0);
    const u = (await pool.query('SELECT login_id, status FROM app_user WHERE id=$1', [sup])).rows[0];
    expect(u).toEqual({ login_id: 'ob09@example.com#removed-S000001', status: 'ENDED' });
    expect((await pool.query(`SELECT 1 FROM app_user WHERE login_id='ob09@example.com'`)).rowCount).toBe(0);
    expect((await pool.query(`SELECT status FROM supplier_case WHERE id=$1`, [b])).rows[0].status).toBe('RETURNED');
    expect((await pool.query(`SELECT 1 FROM audit_event WHERE action='SUPPLIER_CASE_REMOVED' AND entity_key='S000001'`)).rowCount).toBe(1);
  });

  it('ends a login after its valid-until date', async () => {
    await pool.query(`UPDATE app_user SET valid_until = CURRENT_DATE - 1 WHERE id=$1`, [userId]);
    expect(await endExpiredUsers()).toBe(1);
    expect((await pool.query('SELECT status FROM app_user WHERE id=$1', [userId])).rows[0].status).toBe('ENDED');
  });

  it('ending a user revokes roles and sessions', async () => {
    const s = await signIn(app, 'staff@dorfketal.com');
    expect((await post(`/api/users/${userId}/end`, admin, { endDate: '2026-11-30', reason: 'Left company' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: s } })).statusCode).toBe(401);
  });

  it('disables users not seen for 90 days', async () => {
    await pool.query(`UPDATE app_user SET last_login_at = now() - interval '91 days' WHERE id=$1`, [userId]);
    expect(await disableInactiveUsers()).toBe(1);
    expect((await pool.query('SELECT status FROM app_user WHERE id=$1', [userId])).rows[0].status).toBe('DISABLED');
  });
});

describe('master changes go through maker-checker', () => {
  const emp = (code: string) => ({ code, name: 'Emp ' + code, unit: 'Taloja', location: 'DK Tower #1', department: 'Purchase',
    seg_company: '11', seg_product: '9951', seg_client: '1201', seg_cost_centre: '201', seg_location: '101',
    seg_intercompany: '00', seg_future1: '0000', seg_future2: '000' });

  it('create, approve by second user, then update with before/after audit', async () => {
    const r = await post('/api/masters/employee/requests', fin1, { action: 'CREATE', values: emp('E1001'), reason: 'New joiner' });
    expect(r.statusCode).toBe(200);
    expect((await post(`/api/change-requests/${r.json().id}/approve`, fin1)).statusCode).toBe(403);
    expect((await post(`/api/change-requests/${r.json().id}/approve`, fin2)).statusCode).toBe(200);
    expect((await pool.query(`SELECT name FROM employee WHERE code='E1001'`)).rowCount).toBe(1);

    const u = await post('/api/masters/employee/requests', fin2, { action: 'UPDATE', key: 'E1001', values: { department: 'Finance & Accounts' }, reason: 'Transfer' });
    expect((await post('/api/masters/employee/requests', fin1, { action: 'UPDATE', key: 'E1001', values: { department: 'X' }, reason: 'dup' })).statusCode).toBe(409);
    expect((await post(`/api/change-requests/${u.json().id}/approve`, fin1)).statusCode).toBe(200);
    expect((await pool.query(`SELECT department FROM employee WHERE code='E1001'`)).rows[0].department).toBe('Finance & Accounts');
    const a = (await pool.query(`SELECT old_value, new_value FROM audit_event WHERE action='CHANGE_APPROVED' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(a.old_value.department).toBe('Purchase');
    expect(a.new_value.department).toBe('Finance & Accounts');
  });

  it('rejects bad segment values and self-approving advance requesters', async () => {
    const bad = await post('/api/masters/employee/requests', fin1, { action: 'CREATE', values: { ...emp('E2'), seg_cost_centre: 'ABCD' }, reason: 'x y' });
    expect(bad.statusCode).toBe(400);
    // requester and approver must be portal users holding the Requester / Approver role (19-Nov)
    const rq = await makeUser('ravi@dorfketal.com', ['REQUESTER']); const ap = await makeUser('sunita@dorfketal.com', ['APPROVER']);
    await pool.query(`UPDATE app_user SET employee_code='E9001', ou_access='{722}' WHERE id=$1`, [rq]);
    await pool.query(`UPDATE app_user SET employee_code='E9002' WHERE id=$1`, [ap]);
    const v = { employee_code: 'E9001', org_id: 722, location: 'Taloja', purpose: 'Freight', approver_code: 'E9002', valid_from: '2026-12-01' };
    const self = await post('/api/masters/advance_requester/requests', fin1, { action: 'CREATE', reason: 'test', values: { ...v, approver_code: 'E9001' } });
    expect(self.statusCode).toBe(400);
    const noUser = await post('/api/masters/advance_requester/requests', fin1, { action: 'CREATE', reason: 'test', values: { ...v, approver_code: 'E9003' } });
    expect(noUser.statusCode).toBe(400);                       // E9003 is an employee but not a portal approver
    const wrongOu = await post('/api/masters/advance_requester/requests', fin1, { action: 'CREATE', reason: 'test', values: { ...v, org_id: 102 } });
    expect(wrongOu.statusCode).toBe(400);                      // requester has access to 722 only
    const ok = await post('/api/masters/advance_requester/requests', fin1, { action: 'CREATE', reason: 'test', values: v });
    expect(ok.statusCode).toBe(200);
    expect((await post(`/api/change-requests/${ok.json().id}/approve`, fin2)).statusCode).toBe(200);
    expect((await pool.query('SELECT count(*)::int n FROM advance_requester')).rows[0].n).toBe(1);
  });

  it('values must come from the Oracle lists (GL product, OU, GSTIN) and the unit must match the company', async () => {
    const badProd = await post('/api/masters/business_line_map/requests', fin1, { action: 'CREATE', reason: 'test', values: { business_line: 'New BL', product_code: '9999' } });
    expect(badProd.statusCode).toBe(400);
    expect((await post('/api/masters/business_line_map/requests', fin1, { action: 'CREATE', reason: 'test', values: { business_line: 'New BL', product_code: '1011' } })).statusCode).toBe(200);
    const badCo = await post('/api/masters/employee/requests', fin1, { action: 'CREATE', values: { ...emp('E2002'), seg_company: '12' }, reason: 'x y' });
    expect(badCo.statusCode).toBe(400);
    const ou = { org_id: 722, ou_name: 'DKCT Taloja OU', company_segment: '11', inv_org_id: 726, location_id: 19207, location_code: 'TALOJA PLANT',
      dashboard_location: 'Taloja', dk_gstin: '27AAACD3819P1ZB', state_code: '27', location_segment: '103', sez: false, isd: false };
    expect((await post('/api/masters/ou_location/requests', fin1, { action: 'CREATE', reason: 'test', values: ou })).statusCode).toBe(200);
    const badGst = await post('/api/masters/ou_location/requests', fin1, { action: 'CREATE', reason: 'test', values: { ...ou, dk_gstin: '24AAACD3819P1ZH', state_code: '24' } });
    expect(badGst.statusCode).toBe(400);                      // Jamnagar GSTIN is not registered on inv org 726
    const hsnNoList = await post('/api/masters/ineligible_hsn/requests', fin1, { action: 'CREATE', reason: 'test', values: { code: '87032100', kind: 'HSN' } });
    expect(hsnNoList.statusCode).toBe(400);                   // government list not loaded in this test
  });

  it('settings change needs approval and takes effect', async () => {
    const r = await post('/api/masters/setting/requests', admin, { action: 'UPDATE', key: 'otp_valid_minutes', values: { value: 5 }, reason: 'Shorter code life' });
    expect(r.statusCode).toBe(200);
    // v48e (4.32): otp_valid_minutes is an IT setting - a second IT Admin approves, not AP Finance
    expect((await post(`/api/change-requests/${r.json().id}/approve`, fin1)).statusCode).toBe(403);
    expect((await post(`/api/change-requests/${r.json().id}/approve`, admin2)).statusCode).toBe(200);
    expect((await pool.query(`SELECT value FROM setting WHERE key='otp_valid_minutes'`)).rows[0].value).toBe(5);
  });

  it('staff without a role cannot read masters or audit', async () => {
    const s = await signIn(app, 'staff@dorfketal.com');
    expect((await app.inject({ method: 'GET', url: '/api/masters/employee', headers: { cookie: s } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/audit', headers: { cookie: s } })).statusCode).toBe(403);
  });

  it('review 20-Nov: several OUs in one role request, audit partial search with dates and paging, record history', async () => {
    const r = await post(`/api/users/${userId}/roles`, admin, { role: 'REQUESTER', orgIds: [722, 1801], reason: 'Two plants' });
    expect(r.statusCode).toBe(200);
    expect(r.json().ids).toHaveLength(2);
    expect((await post(`/api/users/${userId}/roles`, admin, { role: 'REQUESTER', orgIds: [1801], reason: 'again' })).statusCode).toBe(409);
    expect((await post(`/api/users/${userId}/roles`, admin, { role: 'REQUESTER', orgIds: [102], reason: 'third plant' })).statusCode).toBe(200);
    const get = (url: string, c = admin) => app.inject({ method: 'GET', url, headers: { cookie: c } });
    const a = (await get('/api/audit?action=role_req&who=ADMIN@&limit=2')).json();
    expect(a.total).toBe(3);
    expect(a.rows).toHaveLength(2);
    expect(a.rows.every((x: any) => x.action === 'ROLE_REQUESTED')).toBe(true);
    expect((await get('/api/audit?action=role_req&offset=2')).json().rows).toHaveLength(1);
    expect((await get('/api/audit?action=role_req&from=2000-01-01&to=2000-01-02')).json().total).toBe(0);
    const today = new Date().toISOString().slice(0, 10);
    expect((await get(`/api/audit?action=role_req&from=${today}&to=${today}`)).json().total).toBe(3);
    const h = (await get('/api/history/app_user/staff@dorfketal.com')).json();
    expect(h.filter((x: any) => x.action === 'ROLE_REQUESTED')).toHaveLength(3);
    expect((await get('/api/history/app_user/staff@dorfketal.com', fin1)).statusCode).toBe(403);
    const cr = await post('/api/masters/employee/requests', fin1, { action: 'UPDATE', key: 'E9001', values: { department: 'Finance & Accounts' }, reason: 'moved' });
    expect(cr.statusCode).toBe(200);
    expect((await post(`/api/change-requests/${cr.json().id}/approve`, fin2)).statusCode).toBe(200);
    const eh = (await get('/api/history/employee/E9001', fin2)).json();
    expect(eh.map((x: any) => x.action)).toEqual(expect.arrayContaining(['CHANGE_APPROVED', 'CHANGE_REQUESTED', 'ROW_UPDATE']));
    // v45 A2: the field change itself is in the trail, old -> new, with the approver as the actor
    const fc = (await pool.query(`SELECT a.old_value, a.new_value, u.login_id FROM audit_event a LEFT JOIN app_user u ON u.id=a.actor_id
                                   WHERE a.action='ROW_UPDATE' AND a.entity='employee' AND a.entity_key='E9001'`)).rows[0];
    expect(fc).toMatchObject({ old_value: { department: expect.anything() }, new_value: { department: 'Finance & Accounts' }, login_id: 'fin2@dorfketal.com' });
    expect((await get('/api/audit?key=e900')).json().total).toBeGreaterThanOrEqual(2);
  });
});

