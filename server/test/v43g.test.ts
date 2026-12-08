// v43g (Mitesh review of v43e, Document2, 24-Nov): one access request per user change; saved forms; document expiry; Direct Tax review
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { docExpiryAlerts } from '../src/routes/suppliers.js';
import { runChecks } from '../src/lib/onboarding.js';
import { freshApp, lastMail, makeUser, signIn } from './helpers.js';

let app: FastifyInstance; let a1: string; let a2: string; let f1: string; let dt: string; let uid: number;
const inj = (cookie: string, method: string, url: string, payload?: any) => app.inject({ method: method as any, url, headers: { cookie }, payload });
beforeAll(async () => {
  app = await freshApp();
  await makeUser('admin1@dorfketal.com', ['ADMIN']); await makeUser('admin2@dorfketal.com', ['ADMIN']);
  await makeUser('fin1@dorfketal.com', ['AP_FINANCE']); await makeUser('tax1@dorfketal.com', ['DIRECT_TAX']);
  uid = await makeUser('sharda@dorfketal.com', []);
  await pool.query(`UPDATE app_user SET ou_access='{722}' WHERE id=$1`, [uid]);
  a1 = await signIn(app, 'admin1@dorfketal.com'); a2 = await signIn(app, 'admin2@dorfketal.com'); f1 = await signIn(app, 'fin1@dorfketal.com'); dt = await signIn(app, 'tax1@dorfketal.com');
});
afterAll(async () => { await app.close(); });

describe('user access in one form, one request (points 5, 6)', () => {
  it('adds OU access and roles for two OUs as ONE request; a second Admin approves it all', async () => {
    const r = await inj(a1, 'POST', `/api/users/${uid}/access`, { ouAccess: [722, 1801], reason: 'Mundra AP team', add: [{ role: 'AP_FINANCE', orgId: 722 }, { role: 'AP_FINANCE', orgId: 1801 }, { role: 'INDEXER', orgId: 722 }] });
    expect(r.statusCode, r.body).toBe(200);
    const q = (await inj(a2, 'GET', '/api/access-requests')).json();
    expect(q).toHaveLength(1);
    expect(q[0].asked).toHaveLength(3);
    expect(q[0].ouBefore).toEqual([722]); expect(q[0].ouAfter).toEqual([722, 1801]);
    expect((await inj(a1, 'POST', `/api/access-requests/${q[0].id}/approve`, {})).statusCode).toBe(403);   // own request
    expect((await inj(a2, 'POST', `/api/access-requests/${q[0].id}/approve`, {})).json().roles).toBe(3);
    expect((await pool.query(`SELECT count(*)::int n FROM role_grant WHERE app_user_id=$1 AND status='ACTIVE'`, [uid])).rows[0].n).toBe(3);
  });
  it('removes a role at once and refuses one already held', async () => {
    const g = (await pool.query(`SELECT id FROM role_grant WHERE app_user_id=$1 AND role_code='INDEXER'`, [uid])).rows[0].id;
    expect((await inj(a1, 'POST', `/api/users/${uid}/access`, { ouAccess: [722, 1801], reason: 'no longer indexes', remove: [Number(g)] })).json().removed).toBe(1);
    expect((await inj(a1, 'POST', `/api/users/${uid}/access`, { ouAccess: [722, 1801], reason: 'x y z', add: [{ role: 'AP_FINANCE', orgId: 722 }] })).statusCode).toBe(409);
    // taking an OU away removes its roles
    expect((await inj(a1, 'POST', `/api/users/${uid}/access`, { ouAccess: [722], reason: 'Mundra moved' })).json().removed).toBe(1);
  });
});

describe('saved forms (points 20, 25)', () => {
  it('saves, lists for the user only, updates and deletes', async () => {
    const s = await inj(f1, 'PUT', '/api/drafts', { form: 'debit_note', title: 'LD · Wowtruck', data: { amount: '200' } });
    expect(s.statusCode).toBe(200);
    expect((await inj(f1, 'PUT', '/api/drafts', { id: s.json().id, form: 'debit_note', title: 'LD · Wowtruck · ₹300', data: { amount: '300' } })).json().id).toBe(s.json().id);
    const l = (await inj(f1, 'GET', '/api/drafts?form=debit_note')).json();
    expect(l).toHaveLength(1); expect(l[0].data.amount).toBe('300');
    expect((await inj(a1, 'GET', '/api/drafts?form=debit_note')).json()).toHaveLength(0);
    expect((await inj(a1, 'DELETE', `/api/drafts/${s.json().id}`)).statusCode).toBe(404);
    expect((await inj(f1, 'DELETE', `/api/drafts/${s.json().id}`)).statusCode).toBe(200);
  });
});

describe('document expiry (P5) and Direct Tax review (C5)', () => {
  let caseId: number; let inv: number;
  beforeAll(async () => {
    const supId = await makeUser('acme@example.com', ['SUPPLIER'], 'SUPPLIER');
    caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, app_user_id, supplier_number)
       VALUES ('NEW','ACTIVE','ACME GMBH','acme@example.com','{722}','x','x','x',$1,$1,'77001') RETURNING id`, [supId])).rows[0].id);
    await pool.query(`INSERT INTO supplier_doc(case_id, kind, file_name, mime, size_bytes, sha256, content, uploaded_by, valid_to) VALUES ($1,'TRC','trc.pdf','application/pdf',1,'x','x',$2, CURRENT_DATE + 10)`, [caseId, supId]);
    inv = Number((await pool.query(`INSERT INTO invoice(portal_ref, case_id, doc_type, invoice_num, invoice_date, org_id, taxable_total, gst_total, invoice_total, status, currency, is_import, dt_status)
       VALUES ('B9990001',$1,'Tax Invoice','AC-1',CURRENT_DATE,722,1000,0,1000,'AP_REVIEW','EUR',true,'PENDING') RETURNING id`, [caseId])).rows[0].id);
  });
  it('alerts the supplier and AP 30 days before expiry, once', async () => {
    expect(await docExpiryAlerts()).toBe(1);
    expect(await lastMail('acme@example.com')).toMatch(/tax residency certificate expires/);
    expect(await docExpiryAlerts()).toBe(0);
    expect((await inj(f1, 'GET', '/api/doc-expiry?days=30')).json()[0]).toMatchObject({ kind: 'TRC', daysLeft: 10 });
  });
  it('Direct Tax confirms section and rate; treaty needs TRC and Form 10F; then 15CA / 15CB', async () => {
    expect((await inj(f1, 'GET', '/api/direct-tax')).json().map((x: any) => x.id)).toContain(inv);
    expect((await inj(f1, 'POST', `/api/direct-tax/${inv}/review`, { decision: 'CONFIRMED', section: 'SEC. 195', rate: 10 })).statusCode).toBe(403);
    expect((await inj(dt, 'POST', `/api/direct-tax/${inv}/review`, { decision: 'CONFIRMED', section: 'SEC. 195', rate: 10, treaty: 'YES', trc: true })).json().error).toMatch(/10F/);
    expect((await inj(dt, 'POST', `/api/direct-tax/${inv}/review`, { decision: 'CONFIRMED', section: 'SEC. 195', rate: 10, treaty: 'YES', trc: true, form10f: true })).statusCode).toBe(200);
    expect((await inj(dt, 'POST', `/api/direct-tax/${inv}/form15`, { kind: '15CA_15CB', ackNo: '123456789', date: '2026-11-24' })).statusCode).toBe(200);
    const v = (await inj(f1, 'GET', `/api/invoices/${inv}`)).json();
    expect(v.directTax).toMatchObject({ status: 'CONFIRMED', form15: { kind: '15CA_15CB' } });
  });
});

describe('existing Oracle supplier adds a GST site (Wowtruck, 24-Nov 20:38)', () => {
  it('only the new site must be complete: company, bank and contacts are in Oracle', async () => {
    const inv = await makeUser('wow@example.com', ['SUPPLIER'], 'SUPPLIER');
    const id = Number((await pool.query(`INSERT INTO supplier_case(kind, status, change_kind, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, app_user_id, supplier_number, pan, data)
       VALUES ('EXISTING','SUBMITTED','ADD_SITE','Wowtruck Technologies Pvt. Ltd.','wow@example.com','{722}','x','x','x',$1,$1,'29934','AAECE0871E','{"legalName":"Wowtruck Technologies Pvt. Ltd.","pan":"AAECE0871E","domestic":"Domestic","currency":"INR"}') RETURNING id`, [inv])).rows[0].id);
    await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gst_registered, gstin, state_code, address_line1, city, pin, oracle_known) VALUES ($1,'Registered',true,'33AAECE0871E1Z2','33','Solaris 2','Mumbai City','400072',true)`, [id]);
    const s27 = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gst_registered, gstin, state_code, address_line1, city, pin) VALUES ($1,'Registered',true,'27AAECE0871E1ZV','27','410-412 Solaris 2','Mumbai','400072') RETURNING id`, [id])).rows[0].id);
    let c = (await runChecks(pool, id)).find(x => x.area === 'Form')!;
    expect(c).toMatchObject({ check: 'Mandatory fields (new sites)', result: 'FAIL' });
    expect(c.message).toMatch(/certificate/);
    await pool.query(`INSERT INTO supplier_doc(case_id, kind, ref_id, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,'GST',$2,'gst.pdf','application/pdf',1,'x','x',$3)`, [id, s27, inv]);
    c = (await runChecks(pool, id)).find(x => x.area === 'Form')!;
    expect(c.result).toBe('PASS');
  });
});
