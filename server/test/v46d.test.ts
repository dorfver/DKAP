// v46d (Mitesh 30-Nov "upto 17, finalized for v46d"; Decision Log 3.32): Department HOD per OU + cost centre (point 5),
// routing re-check (B), role by role approval with SoD and reasons (17), sanction re-screen in the background (9), retry one list (8).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { hodOf } from '../src/lib/work.js';
import { recheckRouting } from '../src/lib/invoices.js';
import { freshApp, makeUser, signIn } from './helpers.js';

let app: FastifyInstance; let fin1: string; let fin2: string; let a1: string; let a2: string;
let userTaloja: number; let userMundra: number;
const inj = (cookie: string, method: string, url: string, payload?: any) => app.inject({ method: method as any, url, headers: { cookie }, payload });
const ask = (cookie: string, entity: string, values: any, action = 'CREATE', key?: string) => inj(cookie, 'POST', `/api/masters/${entity}/requests`, { action, key, values, reason: 'v46d test' });
const approve = async (id: number) => (await inj(fin2, 'POST', `/api/change-requests/${id}/approve`, {})).statusCode;

beforeAll(async () => {
  app = await freshApp();
  await makeUser('fin1@dorfketal.com', ['AP_FINANCE', 'AP_ADMIN']); await makeUser('fin2@dorfketal.com', ['AP_FINANCE', 'AP_ADMIN']);
  await makeUser('admin1@dorfketal.com', ['ADMIN']); await makeUser('admin2@dorfketal.com', ['ADMIN']);
  await makeUser('hod.all@dorfketal.com', ['APPROVER']); await makeUser('hod.taloja@dorfketal.com', ['APPROVER']);
  userTaloja = await makeUser('emp.taloja@dorfketal.com', ['REQUESTER']); userMundra = await makeUser('emp.mundra@dorfketal.com', ['REQUESTER']);
  await pool.query(`INSERT INTO employee(code, name, department, seg_company, seg_cost_centre) VALUES
    ('T0001','Taloja Person','Maintenance','11','330'), ('M0001','Mundra Person','Maintenance','21','330') ON CONFLICT DO NOTHING`);
  await pool.query(`UPDATE app_user SET employee_code='T0001' WHERE id=$1`, [userTaloja]);
  await pool.query(`UPDATE app_user SET employee_code='M0001' WHERE id=$1`, [userMundra]);
  await pool.query(`INSERT INTO lov_value(set_code, code, meaning, parent, attrs, source) VALUES
    ('ou','722','DKCT Taloja OU',NULL,'{"company":"11"}','t'), ('ou','1801','DKCT Mundra OU',NULL,'{"company":"21"}','t'),
    ('gl_cost_centre','330','Maintenance',NULL,'{}','t') ON CONFLICT DO NOTHING`);
  fin1 = await signIn(app, 'fin1@dorfketal.com'); fin2 = await signIn(app, 'fin2@dorfketal.com');
  a1 = await signIn(app, 'admin1@dorfketal.com'); a2 = await signIn(app, 'admin2@dorfketal.com');
});
afterAll(async () => { await app.close(); });

describe('Department HOD per OU + cost centre (point 5)', () => {
  it('an all-OUs row covers every OU; a row for one OU wins there', async () => {
    const r1 = await ask(fin1, 'cost_centre_hod', { cost_centre: '330', hod_login: 'hod.all@dorfketal.com' });
    expect(r1.statusCode, r1.body).toBe(200);
    expect(await approve(r1.json().id)).toBe(200);
    expect((await hodOf(pool, userTaloja))?.email).toBe('hod.all@dorfketal.com');
    expect((await hodOf(pool, userMundra))?.email).toBe('hod.all@dorfketal.com');
    const r2 = await ask(fin1, 'cost_centre_hod', { org_id: 722, cost_centre: '330', hod_login: 'hod.taloja@dorfketal.com' });
    expect(await approve(r2.json().id)).toBe(200);
    expect((await hodOf(pool, userTaloja))?.email).toBe('hod.taloja@dorfketal.com');
    expect((await hodOf(pool, userMundra))?.email).toBe('hod.all@dorfketal.com');
  });
  it('refuses a second active row for the same OU and cost centre', async () => {
    const r = await ask(fin1, 'cost_centre_hod', { cost_centre: '330', hod_login: 'hod.taloja@dorfketal.com' });
    expect(r.json().error).toMatch(/already have an HOD/);
  });
});

describe('Routing re-check (point B)', () => {
  it('says which part of the matrix key did not match, and who re-checked', async () => {
    const finId = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='fin1@dorfketal.com'`)).rows[0].id);
    const caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, supplier_number, pan)
      VALUES ('NEW','ACTIVE','RECHECK TEST LTD','rc@example.com','{722}','x','x','x',$1,'77001','ZZZRC0046K') RETURNING id`, [finId])).rows[0].id);
    const inv = Number((await pool.query(`INSERT INTO invoice(case_id, kind, doc_type, invoice_num, invoice_date, org_id, status, taxable_total, gst_total, invoice_total, checks)
      VALUES ($1,'NONPO','Tax Invoice','RC-1',current_date,722,'AP_REVIEW',50000,9000,59000,
      '[{"area":"Routing","check":"Approval matrix","result":"WARN","message":"No approval matrix row","owner":"Finance"},{"area":"GST","check":"x","result":"PASS","message":"ok","owner":"Finance"}]') RETURNING id`, [caseId])).rows[0].id);
    await pool.query(`INSERT INTO approval_matrix(org_id, supplier_number, supplier_name, expense_type, natural_account, client, approver1_email, value_to, status)
      VALUES (722,'77001','RECHECK TEST LTD','RENT','621101','1201','hod.all@dorfketal.com',10000,'ACTIVE')`);
    await recheckRouting(pool, inv, finId);
    let c = (await pool.query(`SELECT checks FROM invoice WHERE id=$1`, [inv])).rows[0].checks;
    const r = c.find((x: any) => x.area === 'Routing');
    expect(r.result).toBe('WARN');
    expect(r.message).toMatch(/no value band covers the taxable value ₹50,000/);
    expect(r.recheckedBy).toBeTruthy();
    expect(c.some((x: any) => x.area === 'GST')).toBe(true);
    await pool.query(`UPDATE approval_matrix SET value_to=NULL WHERE supplier_number='77001'`);
    const v = (await inj(fin1, 'GET', `/api/invoices/${inv}`)).json();          // AP opens the bill: re-checked
    c = v.checks.filter((x: any) => x.area === 'Routing');
    expect(c[0]).toMatchObject({ result: 'PASS', message: expect.stringMatching(/Matrix row: RENT/) });
  });
});

describe('Waiting for approval: role by role (point 17)', () => {
  it('shows the person, approves one role, rejects another only with a reason, and flags SoD', async () => {
    await pool.query(`INSERT INTO employee(code, name, unit, department, seg_cost_centre, reporting_manager, reporting_manager_code, email) VALUES
      ('P04601','Role Person','Taloja','Accounts','330','Boss Person','P04602','role.person@dorfketal.com'), ('P04602','Boss Person','Taloja','Accounts','330',NULL,NULL,'boss@dorfketal.com') ON CONFLICT DO NOTHING`);
    const r = await inj(a1, 'POST', '/api/users', { employeeCode: 'P04601', loginId: 'role.person@dorfketal.com', ouAccess: [722], requestRef: 'v46d',
      roles: [{ role: 'INDEXER', orgIds: [722] }, { role: 'MASTER_DATA', orgIds: [] }] });
    expect(r.statusCode, r.body).toBe(200);
    const list = (await inj(a2, 'GET', '/api/access-requests')).json();
    const g = list.find((x: any) => x.loginId === 'role.person@dorfketal.com');
    expect(g.person).toMatchObject({ employeeCode: 'P04601', department: 'Accounts', costCentre: '330', manager: 'Boss Person', managerEmail: 'boss@dorfketal.com' });
    expect(g.sod).toEqual([]);
    const idx = g.asked.find((a: any) => a.role === 'INDEXER').grantId, md = g.asked.find((a: any) => a.role === 'MASTER_DATA').grantId;
    expect((await inj(a2, 'POST', `/api/role-grants/${idx}/approve`, {})).statusCode).toBe(200);
    expect((await inj(a2, 'POST', `/api/role-grants/${md}/reject`, {})).json().error).toMatch(/reason/);
    expect((await inj(a2, 'POST', `/api/role-grants/${md}/reject`, { note: 'not in the Master Data team' })).statusCode).toBe(200);
    const a = (await pool.query(`SELECT new_value FROM audit_event WHERE action='ROLE_REJECTED' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(a.new_value.note).toBe('not in the Master Data team');
    expect((await inj(a2, 'GET', '/api/access-requests')).json().some((x: any) => x.loginId === 'role.person@dorfketal.com')).toBe(false);
  });
});

describe('Sanction screening (points 8, 9)', () => {
  it('re-screen runs in the background and says when it is already running', async () => {
    const r = (await inj(fin1, 'POST', '/api/sanctions/rescreen', {})).json();
    expect(r.started || r.running).toBe(true);
    await new Promise(res => setTimeout(res, 300));
    const again = (await inj(fin1, 'POST', '/api/sanctions/rescreen', {})).json();
    expect(again.started || again.running).toBe(true);
  });
  it('downloads one list again on its own', async () => {
    const r = await inj(fin1, 'POST', '/api/sanctions/download', { code: 'NO_SUCH_LIST' });
    expect(r.json().NO_SUCH_LIST).toMatchObject({ ok: false });
  });
});
