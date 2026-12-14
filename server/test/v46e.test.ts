// v46e (Mitesh 30-Nov 22:43 "Finalized"; Decision Log 3.33) point 4: wrong requester chosen by the supplier.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { freshApp, lastMail, makeUser, signIn } from './helpers.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setOracleSource } from '../src/lib/oracle.js';
import { batchTick, invoiceTick } from '../src/lib/invoices.js';

// fake Oracle for the batch send (package v3.4)
const calls: { proc: string; binds: any }[] = []; let oraId = 9100001; const byRef = new Map<string, number>();
setOracleSource({
  async select(sql: string) { return /all_procedures/.test(sql) ? [{ procedure_name: 'SUBMIT_BATCH_IMPORT' }] : []; },
  async call(plsql: string, binds: any) {
    const proc = plsql.match(/xxdk_ap_portal_pkg\.(\w+)/)![1];
    calls.push({ proc, binds });
    if (proc === 'load_invoice') return binds.submit_import === 'N' ? { request_id: 0, status: 'S', message: `Loaded in group ${binds.batch_group}` } : { request_id: 601, status: 'S', message: 'Loaded, import request 601' };
    if (proc === 'submit_batch_import') return { request_id: 501, status: 'S', message: 'Import request 501' };
    if (proc === 'submit_batch_validation') return { request_id: 502, status: 'S', message: 'Validation request 502' };
    if (proc === 'submit_invoice_validation') return { request_id: 602, status: 'S', message: 'Validation request 602' };
    if (proc === 'request_status') return { phase: 'C', status: 'C', completion_text: 'Normal' };
    if (proc === 'invoice_result') { const r = String(binds.portal_ref); if (!byRef.has(r)) byRef.set(r, oraId++);
      return { res_clob: JSON.stringify({ interfaceStatus: 'PROCESSED', invoiceId: byRef.get(r), invoiceNum: r, validationStatus: 'APPROVED', openHolds: [], rejections: [] }) }; }
    throw new Error('unexpected ' + proc);
  },
});

let app: FastifyInstance; let fin: string; let appA: string; let A: number; let B: number; let finId: number;
const inj = (cookie: string, url: string, payload?: any) => app.inject({ method: 'POST', url, headers: { cookie }, payload });
let caseId: number; let n = 0;

async function bill(msme = false) {
  n++;
  return Number((await pool.query(`INSERT INTO invoice(case_id, kind, doc_type, invoice_num, invoice_date, org_id, status, taxable_total, gst_total, invoice_total, msme, msme_due,
      requester_id, current_approver_id, approval_chain, checks)
    VALUES ($1,'NONPO','Tax Invoice',$2,current_date,722,'PENDING_APPROVAL',1000,180,1180,$3, CASE WHEN $3 THEN current_date + 45 END, $4, $4,
      $5, '[]') RETURNING id`,
    [caseId, `WR-${n}`, msme, A, JSON.stringify([{ level: 1, name: 'Approver A', email: 'appr.a@dorfketal.com', userId: A, status: 'PENDING' }])])).rows[0].id);
}

beforeAll(async () => {
  app = await freshApp();
  finId = await makeUser('fin1@dorfketal.com', ['AP_FINANCE']);
  A = await makeUser('appr.a@dorfketal.com', ['APPROVER']); B = await makeUser('appr.b@dorfketal.com', ['APPROVER']);
  fin = await signIn(app, 'fin1@dorfketal.com'); appA = await signIn(app, 'appr.a@dorfketal.com');
  caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, supplier_number, pan)
    VALUES ('NEW','ACTIVE','WRONG PICK LTD','wp@example.com','{722}','x','x','x',$1,'88001','ZZZWP0046K') RETURNING id`, [finId])).rows[0].id);
});
afterAll(async () => { await app.close(); setOracleSource(null); });

describe('Wrong requester (point 4)', () => {
  it('4.1 the approver returns the bill to AP; the supplier is told; AP sends it to the right person', async () => {
    const id = await bill();
    expect((await inj(appA, `/api/invoices/${id}/not-mine`, { reason: 'x' })).statusCode).toBe(400);
    const r = await inj(appA, `/api/invoices/${id}/not-mine`, { reason: 'Taloja maintenance, not mine', suggestedUserId: B });
    expect(r.statusCode, r.body).toBe(200);
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.status).toBe('ROUTING_FIX');
    expect(v.routingFix).toMatchObject({ suggestedName: 'appr.b@dorfketal.com', reason: 'Taloja maintenance, not mine' });
    expect(v.wrongRequester).toMatchObject({ count: 1, mayReturn: false });
    expect(await lastMail('wp@example.com')).toMatch(/has told us the bill is not theirs/);
    expect((await app.inject({ method: 'GET', url: '/api/invoices?scope=ap', headers: { cookie: fin } })).json().some((x: any) => Number(x.id) === id)).toBe(true);
    expect((await inj(fin, `/api/invoices/${id}/return-wrong-requester`, {})).statusCode).toBe(400);
    const f = await inj(fin, `/api/invoices/${id}/fix-routing`, { userId: B });
    expect(f.statusCode, f.body).toBe(200);
    expect(f.json()).toMatchObject({ status: 'PENDING_APPROVAL', currentApproverId: B, requesterId: B });
    expect((await pool.query(`SELECT outcome FROM wrong_requester WHERE invoice_id=$1`, [id])).rows[0].outcome).toBe('FIXED');
  });

  it('4.3 2nd time: warning; 3rd time: AP may return a non-MSME bill to the supplier', async () => {
    const id2 = await bill();
    await inj(appA, `/api/invoices/${id2}/not-mine`, { reason: 'not mine again' });
    expect(await lastMail('wp@example.com')).toMatch(/2nd time in 90 days[\s\S]*From the 3rd time/);
    const id3 = await bill();
    await inj(appA, `/api/invoices/${id3}/not-mine`, { reason: 'third time' });
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${id3}`, headers: { cookie: fin } })).json();
    expect(v.wrongRequester).toMatchObject({ count: 3, mayReturn: true, msme: false });
    const r = await inj(fin, `/api/invoices/${id3}/return-wrong-requester`, {});
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().status).toBe('QUERY');
    expect(await lastMail('wp@example.com')).toMatch(/pick the right person and submit it again/i);
  });

  it('4.3 MSME: never returned, unless the supplier is flagged "Return like non-MSME"', async () => {
    const id = await bill(true);
    await inj(appA, `/api/invoices/${id}/not-mine`, { reason: 'msme bill not mine' });
    expect(await lastMail('wp@example.com')).not.toMatch(/may return the bill/);
    let v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.wrongRequester).toMatchObject({ count: 4, msme: true, flagged: false, mayReturn: false, daysLeft: 45 });
    expect((await inj(fin, `/api/invoices/${id}/return-wrong-requester`, {})).json().error).toMatch(/MSME/);
    await pool.query(`INSERT INTO supplier_return_flag(supplier_number, supplier_name, note) VALUES ('88001','WRONG PICK LTD','many bills a year')`);
    v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.wrongRequester).toMatchObject({ flagged: true, mayReturn: true });
    expect((await inj(fin, `/api/invoices/${id}/return-wrong-requester`, {})).statusCode).toBe(200);
  });

  it('only the waiting approver can say "not mine", and AP cannot send it back to the same person', async () => {
    const id = await bill();
    const appB = await signIn(app, 'appr.b@dorfketal.com');
    expect((await inj(appB, `/api/invoices/${id}/not-mine`, { reason: 'not waiting for me' })).statusCode).toBe(403);
    await inj(appA, `/api/invoices/${id}/not-mine`, { reason: 'not mine' });
    expect((await inj(fin, `/api/invoices/${id}/fix-routing`, { userId: A })).json().error).toMatch(/returned this bill/);
  });
});

describe('Batch send to Oracle (point 18)', () => {
  it('queued bills of an OU go in one group with one import and one validation; Send now goes alone', async () => {
    const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
    await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
      SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
        FROM json_populate_recordset(NULL::ou_location, $1::json) ON CONFLICT DO NOTHING`, [ou]);
    await pool.query(`UPDATE supplier_case SET vendor_id=5113777 WHERE id=$1`, [caseId]);
    await pool.query(`UPDATE setting SET value='{"enabled":true,"minutes":15}' WHERE key='oracle_batch'`);
    const mk = async (num: string, doc = 'Tax Invoice', step = 'QUEUED') => {
      const id = Number((await pool.query(`INSERT INTO invoice(portal_ref, case_id, kind, doc_type, invoice_num, invoice_date, org_id, status, oracle_step, queued_at, taxable_total, gst_total, invoice_total,
          vendor_site_id, orig_invoice_num, orig_invoice_date, reviewed_by)
        VALUES ($1,$2,'NONPO',$3,$6,current_date,722,'POSTING',$4,now(),1000,0,1000,5809301, CASE WHEN $3::text='Credit Note' THEN 'X-1' END, CASE WHEN $3::text='Credit Note' THEN current_date END, $5) RETURNING id`,
        [num, caseId, doc, step, finId, num])).rows[0].id);
      await pool.query(`INSERT INTO invoice_line(invoice_id, line_no, description, qty, rate, taxable, gst_type, gst_rate, gst_amount, gl_account) VALUES ($1,1,'Service',1,1000,1000,'NONE',0,0,'11.622319.9951.1201.211.103.00.0000.000')`, [id]);
      return id;
    };
    const a = await mk('BT-1'), b = await mk('BT-2'), c = await mk('BT-CN', 'Credit Note'), d = await mk('BT-URGENT');
    // Send now (urgent) on a queued bill: alone, at once
    const r = await app.inject({ method: 'POST', url: `/api/invoices/${d}/send`, headers: { cookie: fin }, payload: { now: true } });
    expect(r.statusCode, r.body).toBe(200);
    expect(calls.filter(x => x.proc === 'load_invoice' && !x.binds.batch_group).length).toBe(1);
    const t = await batchTick(true);
    expect(t).toEqual({ batches: 1, bills: 3 });
    const loads = calls.filter(x => x.proc === 'load_invoice' && x.binds.batch_group);
    expect(loads.map(x => x.binds.submit_import)).toEqual(['N', 'N', 'N']);
    expect(new Set(loads.map(x => x.binds.batch_group)).size).toBe(1);
    expect(calls.filter(x => x.proc === 'submit_batch_import')).toHaveLength(1);
    await invoiceTick();                         // each bill reads its import result
    await batchTick();                           // one validation for the batch
    expect(calls.filter(x => x.proc === 'submit_batch_validation')).toHaveLength(1);
    await invoiceTick();
    const st = (await pool.query(`SELECT id, status, oracle_step FROM invoice WHERE id = ANY($1) ORDER BY id`, [[a, b, c]])).rows;
    expect(st.map(x => x.status)).toEqual(['IN_ORACLE', 'IN_ORACLE', 'IN_ORACLE']);
    await batchTick();
    expect((await pool.query(`SELECT status, invoices, loaded, import_req, validate_req FROM oracle_batch`)).rows[0]).toMatchObject({ status: 'DONE', invoices: 3, loaded: 3, import_req: '501', validate_req: '502' });
    // the urgent one was validated on its own
    expect(calls.filter(x => x.proc === 'submit_invoice_validation')).toHaveLength(1);
  });
});

describe('Oracle object versions (Mitesh 30-Nov 23:34)', () => {
  it('compares package / views versions', async () => {
    const { older } = await import('../src/lib/oracleVersion.js');
    expect(older('3.4a (01-Dec-2026)', '3.4a')).toBe(false);
    expect(older('3.4 (30-Nov-2026)', '3.4a')).toBe(true);
    expect(older('3.5', '3.4a')).toBe(false);
    expect(older(null, '3.4a')).toBe(true);
    expect(older('1.34', '1.34')).toBe(false);
    expect(older('1.33', '1.34')).toBe(true);
    expect(older('1.4', '1.34')).toBe(true);
  });
});

describe('Portal version and About (v46f)', () => {
  it('shows the version publicly, the notes once per user, and the TEST label', async () => {
    const pub = (await app.inject({ method: 'GET', url: '/api/about' })).json();
    expect(pub).toMatchObject({ version: expect.stringMatching(/^v4/), envLabel: 'TEST' });
    expect(pub.buildTime).toBeTruthy();
    expect(pub.notes).toBeUndefined();
    const a = (await app.inject({ method: 'GET', url: '/api/about', headers: { cookie: fin } })).json();
    expect(a.showNote).toBe(true);
    expect(a.migration.name).toMatch(/^0[456]\d_/);
    expect(a.notes.length).toBeGreaterThan(0);
    await app.inject({ method: 'POST', url: '/api/about/seen', headers: { cookie: fin }, payload: {} });
    expect((await app.inject({ method: 'GET', url: '/api/about', headers: { cookie: fin } })).json().showNote).toBe(false);
    await pool.query(`UPDATE setting SET value='{"showBuildTime":false,"envLabel":""}' WHERE key='portal_display'`);
    const live = (await app.inject({ method: 'GET', url: '/api/about' })).json();
    expect(live).toMatchObject({ buildTime: null, envLabel: null });
  });
});
