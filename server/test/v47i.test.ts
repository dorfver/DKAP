// v47i (Decision Log 3.78 / 3.79, Mitesh 08-Dec 18:09 "finalized"): update note since last seen; Submit time limits (DK references late);
// Agreement row; suppliers see nothing internal; Pending with; Sending to Oracle card; TDS of the site and AP's confirmation.
// Screen points (version line, Next for approval, Refresh) are checked by test/ui-smoke.ts in the browser.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { notesSince } from '../src/routes/about.js';
import { supplierChecks } from '../src/routes/invoices.js';
import { refChecks, clearRefCache } from '../src/lib/dkRefs.js';
import { pendingWith } from '../src/lib/pending.js';
import { invoiceChecks } from '../src/lib/invoices.js';
import { freshApp, makeUser, signIn } from './helpers.js';

setOracleSource({ async select() { return []; }, async call(p: string) { throw new Error('unexpected ' + p); } });
let app: FastifyInstance; let fin: string; let finId: number; let apr: number; let caseId: number; let taloja: number; let gstSite: number;
const bill = async (o: any) => Number((await pool.query(`INSERT INTO invoice(case_id, submitted_by, kind, doc_type, invoice_num, invoice_date, sup_gst_site_id, ou_location_id, org_id,
    taxable_total, gst_total, invoice_total, status, current_approver_id, oracle_step, vendor_site_id)
  VALUES ($1,$2,'NONPO','Tax Invoice',$3,'2026-11-30',$4,$5,722,12967,0,12967,$6,$7,$8,$9) RETURNING id`,
  [caseId, finId, o.num, gstSite, taloja, o.status, o.approver ?? null, o.step ?? null, o.site ?? null])).rows[0].id);

beforeAll(async () => {
  app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json)`, [ou]);
  taloja = Number((await pool.query(`SELECT id FROM ou_location WHERE org_id=722 AND inv_org_id=726`)).rows[0].id);
  finId = await makeUser('fin47i@dorfketal.com', ['AP_FINANCE']); apr = await makeUser('apr47i@dorfketal.com', ['APPROVER']);
  await pool.query(`UPDATE app_user SET full_name='Manoj Approver' WHERE id=$1`, [apr]);
  fin = await signIn(app, 'fin47i@dorfketal.com');
  caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE','WOWTRUCK TEST LTD','w@example.com','{722}','x','x','x',$1,5114700,'29934','AAECE0871E') RETURNING id`, [finId])).rows[0].id);
  gstSite = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered','27AAECE0871E1ZV','27','MUMBAI') RETURNING id`, [caseId])).rows[0].id);
  await pool.query(`INSERT INTO supplier_oracle_site(case_id, gst_site_id, org_id, tds_section, tds_name, site_code, vendor_site_id) VALUES ($1,$2,722,'SEC. 194(J)','TDS Professional','MUMBAI-27-194J',777001)`, [caseId, gstSite]);
});
afterAll(async () => { await app.close(); });

describe('v47i update note (3.78 point 1)', () => {
  const notes = ['v47i (Decision Log 3.78): a', 'v47i: b', 'v47h (3.75): c', 'v47h: d', 'v47g: e'];
  it('shows only the versions since the note was last closed', () => {
    expect(notesSince(notes, 'v47h', 'v47i')).toEqual(['v47i (Decision Log 3.78): a', 'v47i: b']);
    expect(notesSince(notes, 'v47g', 'v47i')).toEqual(notes.slice(0, 4));
    expect(notesSince(notes, null, 'v47i')).toEqual(notes.slice(0, 2));          // never closed one: this version only
    expect(notesSince(notes, 'v47i', 'v47i')).toEqual([]);
  });
});

describe('v47i suppliers see nothing internal (3.79 point 6)', () => {
  it('drops routing, the agreement note, TDS review and lane rates; keeps the supplier and PO match rows', () => {
    const cs: any[] = [{ area: 'Header', check: 'Invoice number', result: 'PASS', owner: 'Supplier' }, { area: 'Routing', check: 'Approval matrix', result: 'PASS', owner: 'Finance' },
      { area: 'Agreement', check: 'Agreement / rate card', result: 'WARN', owner: 'Finance' }, { area: 'TDS', check: 'TDS section of the Oracle site', result: 'WARN', owner: 'Finance' },
      { area: 'Agreement', check: 'Line 1 lane rate', result: 'WARN', owner: 'Finance' }, { area: 'PO match', check: 'PO 1 line 1: price', result: 'PASS', owner: 'Finance' }];
    expect(supplierChecks(cs).map(c => c.check)).toEqual(['Invoice number', 'PO 1 line 1: price']);
  });
});

describe('v47i Agreement row (3.78 / 3.79 point 5)', () => {
  it('says the rate is not checked, and names an agreement that is not yet Active', async () => {
    const d: any = { kind: 'NONPO', docType: 'Tax Invoice', invoiceNum: 'WT1', invoiceDate: '2026-11-30', ouLocationId: taloja, supGstSiteId: gstSite, lines: [], hasDoc: true };
    let row = (await invoiceChecks(pool, caseId, d, undefined, { preview: true })).find(c => c.check === 'Agreement / rate card');
    expect(row).toMatchObject({ result: 'WARN', owner: 'Finance' });
    expect(row!.message).toMatch(/No Active agreement or rate card for this supplier in .*: the rate is not checked/);
    await pool.query(`INSERT INTO agreement(supplier_number, org_id, agreement_no, title, valid_from, status) VALUES ('29934',722,'AGR-WT-1','Transport','2026-04-01','DRAFT')`);
    row = (await invoiceChecks(pool, caseId, d, undefined, { preview: true })).find(c => c.check === 'Agreement / rate card');
    expect(row!.message).toMatch(/Agreement AGR-WT-1 is draft, not yet Active/);
  });
});

describe('v47i Submit does not wait for slow Oracle look-ups (3.78 point 3)', () => {
  it('gives up after the limit, hands back the running look-up, which then finishes', async () => {
    clearRefCache();
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    const slow = { async select() { await gate; return []; }, async call() { return null; } } as any;
    const late: any = { submit: true };
    const t0 = Date.now();
    const out = await refChecks(pool, [{ lineNo: 1, salesDocNo: 'MPRE/26-27/1823' }], true, slow, 150, late);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(out[0]).toMatchObject({ check: 'Oracle lookup', result: 'WARN' });
    expect(out[0].message).toMatch(/added to the checks of this bill/);
    expect(late.p).toBeInstanceOf(Promise);
    release();
    const rest = await late.p;
    expect(rest.some((c: any) => /MPRE\/26-27\/1823/.test(c.check))).toBe(true);   // "Not found in Oracle" row, now complete
  });
});

describe('v47i Pending with (3.78 / 3.79 point 6)', () => {
  it('names the approver, the AP owner and the Oracle batch; the bill view and the list carry it', async () => {
    const a = await bill({ num: 'PW-1', status: 'PENDING_APPROVAL', approver: apr });
    const b = await bill({ num: 'PW-2', status: 'AP_REVIEW' });
    const c = await bill({ num: 'PW-3', status: 'POSTING', step: 'QUEUED' });
    const pw = await pendingWith(pool, [a, b, c]);
    expect(pw.get(a)).toMatchObject({ who: 'Manoj Approver', role: 'Approval, level 1' });
    expect(pw.get(b)!.role).toBe('AP review');
    expect(pw.get(c)).toMatchObject({ who: 'Portal' }); expect(pw.get(c)!.role).toMatch(/^Sending to Oracle/);
    const list = (await app.inject({ method: 'GET', url: '/api/invoices?scope=all', headers: { cookie: fin } })).json();
    expect(list.find((r: any) => r.id === a).pendingWith).toMatchObject({ who: 'Manoj Approver' });
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${b}`, headers: { cookie: fin } })).json();
    expect(v.pendingWith.role).toBe('AP review');
  });
});

describe('v47i Sending to Oracle card (3.78 point 7)', () => {
  it('counts queued, importing, errors and in Oracle today for the user\'s units', async () => {
    await bill({ num: 'SO-1', status: 'POSTING', step: 'LOAD' });
    await bill({ num: 'SO-2', status: 'ORACLE_ERROR' });
    await bill({ num: 'SO-3', status: 'IN_ORACLE' });
    const r = (await app.inject({ method: 'GET', url: '/api/home/oracle-sending', headers: { cookie: fin } })).json();
    expect(r).toMatchObject({ queued: 1, running: 1, errors: 1, today: 1 });
    expect(r.units[0]).toMatchObject({ orgId: 722, ou: 'Taloja / Mumbai' });
  });
});

describe('v47i TDS of the site (3.78 / 3.79 point 9)', () => {
  it('a freight bill on a 194(J) site: a check row for AP and the approver, and Send needs a reason', async () => {
    const id = await bill({ num: 'TDS-1', status: 'AP_REVIEW', site: 777001 });
    await pool.query(`INSERT INTO invoice_line(invoice_id, line_no, description, qty, rate, taxable, gst_type, gst_rate, gst_amount) VALUES ($1,1,'Freight transport Mundra to Hind Terminals',1,12967,12967,'NONE',0,0)`, [id]);
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.tds).toMatchObject({ siteSection: 'SEC. 194(J)', mismatch: true });
    expect(v.checks.find((c: any) => c.check === 'TDS section of the Oracle site')).toMatchObject({ result: 'WARN', owner: 'Finance' });
    const r = await app.inject({ method: 'POST', url: `/api/invoices/${id}/send`, payload: {}, headers: { cookie: fin } });
    expect(r.statusCode).toBe(400); expect(r.json().tdsConfirmNeeded).toBe(true);
    await app.inject({ method: 'POST', url: `/api/invoices/${id}/send`, payload: { tdsConfirm: 'Lower deduction certificate is for 194(J)' }, headers: { cookie: fin } });
    expect((await pool.query(`SELECT new_value FROM audit_event WHERE action='INVOICE_TDS_CONFIRMED' AND entity_key=$1`, [String(id)])).rows[0].new_value)
      .toMatchObject({ siteSection: 'SEC. 194(J)', looksLike: ['194(C)'], reason: 'Lower deduction certificate is for 194(J)' });
  });
});
