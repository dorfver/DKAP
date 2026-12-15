// v43b review (Mitesh 24-Nov): roles requested together with Add user; JSON settings (ai_reading) saved as JSON
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { freshApp, makeUser, signIn } from './helpers.js';

let app: FastifyInstance; let a1: string; let a2: string; let f1: string; let f2: string;
beforeAll(async () => {
  app = await freshApp();
  await makeUser('admin1@dorfketal.com', ['ADMIN']); await makeUser('admin2@dorfketal.com', ['ADMIN']);
  await makeUser('fin1@dorfketal.com', ['AP_FINANCE']); await makeUser('fin2@dorfketal.com', ['AP_FINANCE']);
  await pool.query(`INSERT INTO employee(code, name, unit) VALUES ('P01918','Sharda Narvekar','Taloja') ON CONFLICT DO NOTHING`);
  a1 = await signIn(app, 'admin1@dorfketal.com'); a2 = await signIn(app, 'admin2@dorfketal.com');
  f1 = await signIn(app, 'fin1@dorfketal.com'); f2 = await signIn(app, 'fin2@dorfketal.com');
});
afterAll(async () => { await app.close(); });

describe('Add user with roles', () => {
  it('creates the user and one pending request per role / OU; a second Admin approves', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: a1 }, payload: {
      employeeCode: 'P01918', loginId: 'sharda.test@dorfketal.com', ouAccess: [722, 1801], requestRef: 'for UAT',
      roles: [{ role: 'MASTER_DATA', orgIds: [] }, { role: 'INDEXER', orgIds: [722] }] } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().rolesRequested).toBe(2);
    const g = (await pool.query(`SELECT id, role_code, org_id, status FROM role_grant WHERE app_user_id=$1 ORDER BY role_code`, [r.json().id])).rows;
    expect(g.map(x => [x.role_code, x.org_id, x.status])).toEqual([['INDEXER', 722, 'PENDING'], ['MASTER_DATA', null, 'PENDING']]);
    expect((await app.inject({ method: 'POST', url: `/api/role-grants/${g[0].id}/approve`, headers: { cookie: a1 }, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/role-grants/${g[0].id}/approve`, headers: { cookie: a2 }, payload: {} })).statusCode).toBe(200);
  });
  it('refuses a role OU outside the user access and a non-DK e-mail', async () => {
    await pool.query(`INSERT INTO employee(code, name, unit) VALUES ('P00450','Limesh Bhatt','Taloja') ON CONFLICT DO NOTHING`);
    const r = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: a1 }, payload: {
      employeeCode: 'P00450', loginId: 'limesh.test@dorfketal.com', ouAccess: [722], requestRef: 'for UAT', roles: [{ role: 'AP_FINANCE', orgIds: [1801] }] } });
    expect(r.json().error).toMatch(/not in the user's OU access/);
    const e = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: a1 }, payload: { employeeCode: 'P00450', loginId: 'x@example.com', ouAccess: [722], requestRef: 'for UAT' } });
    expect(e.json().error).toMatch(/dorfketal\.com/);
  });
});

describe('JSON settings', () => {
  // v48e (4.32): ai_reading is an IT setting - an IT Admin asks, a second IT Admin approves; AP Finance may not
  it('ai_reading enabled true is accepted as JSON and applied after the second user approves', async () => {
    const cur = (await pool.query(`SELECT value FROM setting WHERE key='ai_reading'`)).rows[0].value;
    const no = await app.inject({ method: 'POST', url: '/api/masters/setting/requests', headers: { cookie: f1 },
      payload: { action: 'UPDATE', key: 'ai_reading', values: { key: 'ai_reading', value: { ...cur, enabled: true } }, reason: 'Enabled' } });
    expect(no.statusCode).toBe(403);
    const r = await app.inject({ method: 'POST', url: '/api/masters/setting/requests', headers: { cookie: a1 },
      payload: { action: 'UPDATE', key: 'ai_reading', values: { key: 'ai_reading', value: { ...cur, enabled: true } }, reason: 'Enabled' } });
    expect(r.statusCode, r.body).toBe(200);
    const id = r.json().id;
    expect((await app.inject({ method: 'POST', url: `/api/change-requests/${id}/approve`, headers: { cookie: f2 }, payload: {} })).statusCode).toBe(403);
    const ap = await app.inject({ method: 'POST', url: `/api/change-requests/${id}/approve`, headers: { cookie: a2 }, payload: {} });
    expect(ap.statusCode, ap.body).toBe(200);
    expect((await pool.query(`SELECT value FROM setting WHERE key='ai_reading'`)).rows[0].value.enabled).toBe(true);
  });
});

describe('a supplier sees only its own data (Mitesh 24-Nov 16:40)', () => {
  it('no other supplier\'s bills, documents, payments; no internal lists', async () => {
    const sa = await makeUser('sup.a@example.com', ['SUPPLIER'], 'SUPPLIER'); const sb = await makeUser('sup.b@example.com', ['SUPPLIER'], 'SUPPLIER');
    const mk = async (u: number, n: string, v: number) => Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, app_user_id, vendor_id, supplier_number)
       VALUES ('EXISTING','ACTIVE',$1,$2,'{722}','x','x','x',$3,$3,$4,$5) RETURNING id`, [n, `${n}@x.com`, u, v, String(v)])).rows[0].id);
    const ca = await mk(sa, 'SUP A', 9001); const cb = await mk(sb, 'SUP B', 9002);
    const ib = Number((await pool.query(`INSERT INTO invoice(portal_ref, case_id, kind, doc_type, invoice_num, invoice_date, org_id, taxable_total, gst_total, invoice_total, status)
       VALUES ('B0000901',$1,'NONPO','Tax Invoice','B-1','2026-11-01',722,100,18,118,'AP_REVIEW') RETURNING id`, [cb])).rows[0].id);
    const db = Number((await pool.query(`INSERT INTO invoice_doc(invoice_id, file_name, mime, size_bytes, sha256, content) VALUES ($1,'b.pdf','application/pdf',1,'x','\\x00') RETURNING id`, [ib])).rows[0].id);
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_date, invoice_type, vendor_id, invoice_amount) VALUES (77001,722,'ORA-B','2026-10-01','STANDARD',9002,500)`);
    const a = await signIn(app, 'sup.a@example.com');
    const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie: a } });
    expect((await get(`/api/supplier/invoices/${ib}`)).statusCode).toBe(404);
    expect((await get('/api/supplier/invoices')).json().map((x: any) => x.id)).not.toContain(ib);
    expect((await get(`/api/invoices/docs/${db}`)).statusCode).toBe(404);
    expect(JSON.stringify((await get('/api/supplier/payments')).json())).not.toContain('ORA-B');
    for (const set of ['supplier', 'supplier_site', 'employee', 'agreement', 'user_approver_email', 'gl_account', 'oracle_supplier'])
      expect((await get(`/api/lov/${set}`)).statusCode, set).toBe(403);
    expect((await get('/api/invoices')).statusCode).toBe(403);
    expect((await get('/api/agreements')).statusCode).toBe(403);
    expect((await get('/api/suppliers/cases')).statusCode).toBe(403);
    expect(ca).toBeGreaterThan(0);
  });
});
