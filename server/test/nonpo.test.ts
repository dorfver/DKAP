// Rest of the non-PO scope (Mitesh 22-Nov): credit / debit, late-GST credit note (D12), LD debit memo, advances (D32),
// delegation (D33), internal queries, documents added later, recurring bills, month-end provision (I26), supplier payments.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { gstTimeLimit, invoiceTick, lateGstTick } from '../src/lib/invoices.js';
import { recurringTick } from '../src/lib/nonpoExtras.js';
import { gstinCheckDigit } from '../src/lib/kyc.js';
import { freshApp, makeUser, signIn } from './helpers.js';

let payloads: any[] = []; let provPayloads: any[] = []; const jiGroups: number[] = []; let oraId = 7000001;
setOracleSource({
  async select(sql: string, binds?: any) {
    // V26: GST location of Oracle invoice 8800501 = Taloja Plant (722 / 726 / 19207)
    // V09: open PO 4500123 of the supplier (advance against a PO, v41)
    if (sql.includes('xxdk_ap_portal_po_v')) return [{ po_number: '4500123', currency: 'INR', auth: 'APPROVED', value: 60000, received_value: 40000, terms_name: '50% advance, 50% against delivery' }];
    // V29: Oracle invoice 8800601 booked against a GRN (PO matched), CGST + SGST 9% each
    if (sql.includes('xxdk_ap_portal_inv_dist_v') && Number(binds?.i) === 8800601) return [{ account: '11.621101.1311.1201.301.103.00.0000.000', amount: 50000, po_matched: 'Y', tax_codes: 'P CGST 9% - TAL:9,P SGST 9% - TAL:9' }];
    if (sql.includes('xxdk_ap_portal_inv_loc_v') && [8800501, 8800601].includes(Number(binds?.id))) return [{ invoice_id: 8800501, org_id: 722, inv_org_id: 726, location_id: 19207, dk_gstin: '27AAACD3819P1ZB', tax_lines: 2 }];
    return [];
  },
  async call(plsql, binds) {
    const proc = plsql.match(/xxdk_ap_portal_pkg\.(\w+)/)![1];
    if (proc === 'load_invoice') { payloads.push(JSON.parse(String(binds.payload))); return { request_id: 401, status: 'S', message: 'ok' }; }
    if (proc === 'request_status') return { phase: 'C', status: 'C', completion_text: 'Normal completion' };
    if (proc === 'submit_invoice_validation') return { request_id: 402, status: 'S', message: 'ok' };
    if (proc === 'invoice_result') { const p = payloads[payloads.length - 1]; return { res_clob: JSON.stringify({ interfaceStatus: 'PROCESSED', invoiceId: oraId++, invoiceNum: p.invoiceNum, amount: p.amount, validationStatus: 'APPROVED', openHolds: [], rejections: [] }) }; }
    if (proc === 'load_provision') { provPayloads.push(JSON.parse(String(binds.payload))); return { group_id: 900 + provPayloads.length, status: 'S', message: 'GL_INTERFACE rows inserted' }; }
    if (proc === 'submit_journal_import') { jiGroups.push(Number(binds.group_id)); return { request_id: 7700 + jiGroups.length, status: 'S', message: 'Journal Import request' }; }
    if (proc === 'provision_status') return { res_clob: JSON.stringify({ groupId: binds.group_id, rowsInInterface: 0, statuses: [],
      journals: [{ journal: 'AP portal provision', status: 'U', reverse: 'Y', reversePeriod: 'DEC-26-27', dr: 100, cr: 100 }] }) };
    throw new Error('unexpected ' + proc);
  },
});

const PAN = 'ZZZCD0013K';
const gst = (st: string) => { const g = st + PAN + '1Z'; return g + gstinCheckDigit(g); };
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF').toString('base64');
const file = { fileName: 'inv.pdf', mime: 'application/pdf', base64: PDF };
const ACCT = '11.622319.9951.1201.211.103.00.0000.000';

let app: FastifyInstance;
let sup: string, appr: string, appr2: string, req1: string, fin1: string, fin2: string;
let apprId: number, appr2Id: number, fin1Id: number, apmId: number, caseId: number, gstSite: number, taloja: number;
beforeAll(async () => {
  app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json)`, [ou]);
  const supId = await makeUser('ob13@example.com', ['SUPPLIER'], 'SUPPLIER');
  apprId = await makeUser('ravi@dorfketal.com', ['APPROVER']);
  appr2Id = await makeUser('neha@dorfketal.com', ['APPROVER']);
  const reqId = await makeUser('amit@dorfketal.com', ['REQUESTER']);
  fin1Id = await makeUser('fin1@dorfketal.com', ['AP_FINANCE']);
  await makeUser('fin2@dorfketal.com', ['AP_FINANCE']);
  apmId = await makeUser('rajesh@dorfketal.com', ['AP_MANAGER']);   // v48f row 5: 2nd approval of every advance
  await pool.query(`INSERT INTO employee(code, name) VALUES ('E100','Amit'),('E200','Ravi')`);
  await pool.query(`UPDATE app_user SET employee_code='E100' WHERE id=$1`, [reqId]);
  await pool.query(`UPDATE app_user SET employee_code='E200' WHERE id=$1`, [apprId]);
  await pool.query(`INSERT INTO advance_requester(employee_code, org_id, purpose, approver_code, value_limit_inr, valid_from) VALUES ('E100',722,'Transport advance','E200',100000,'2026-01-01')`);
  caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, app_user_id, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE','DK PORTAL TEST OB13 PRIVATE LIMITED','ob13@example.com','{722}','x','x','x',$1,$2,5113698,'33806',$3) RETURNING id`, [apprId, supId, PAN])).rows[0].id);
  gstSite = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered',$2,'27','THANE') RETURNING id`, [caseId, gst('27')])).rows[0].id);
  await pool.query(`INSERT INTO supplier_oracle_site(case_id, gst_site_id, org_id, site_code, tds_section, vendor_site_id, oracle_status) VALUES ($1,$2,722,'THANE-194J','Sec. 194(J)',5809300,'DONE')`, [caseId, gstSite]);
  // v43m: accounts come from the matrix only – the supplier's row for the account the tests use
  await pool.query(`INSERT INTO approval_matrix(org_id, supplier_number, expense_type, natural_account, product, client, cost_centre, location, approver1_name, approver1_email, value_to)
    VALUES (722,'33806','CONSULTANCY','622319','9951','1201','211','103','Ravi','ravi@dorfketal.com',NULL)`);
  taloja = Number((await pool.query(`SELECT id FROM ou_location WHERE org_id=722 AND inv_org_id=726`)).rows[0].id);
  sup = await signIn(app, 'ob13@example.com'); appr = await signIn(app, 'ravi@dorfketal.com'); appr2 = await signIn(app, 'neha@dorfketal.com');
  req1 = await signIn(app, 'amit@dorfketal.com'); fin1 = await signIn(app, 'fin1@dorfketal.com'); fin2 = await signIn(app, 'fin2@dorfketal.com');
});
afterAll(async () => { await app.close(); setOracleSource(null); });

const draft = (over: any = {}) => ({ docType: 'Tax Invoice', invoiceNum: 'OB13/0001', invoiceDate: new Date().toISOString().slice(0, 10),
  supGstSiteId: gstSite, ouLocationId: taloja, reverseCharge: false, roundOff: 0, requesterId: apprId,
  lines: [{ description: 'Professional consulting fees', hsnSac: '998311', qty: 1, rate: 10000, gstType: 'CGST+SGST', gstRate: 18 }], ...over });
const inj = (cookie: string, method: string, url: string, payload?: any) => app.inject({ method: method as any, url, headers: { cookie }, payload });
const code = (id: number) => inj(fin1, 'PUT', `/api/invoices/${id}/coding`, { vendorSiteId: 5809300, lines: [{ lineNo: 1, glAccount: ACCT }] });

describe('non-PO: credit / debit and the rest (22-Nov)', () => {
  it('late-GST cut-off: FY 2025-26 = 30-Sep-2026 (setting), other years 30-Sep after the FY end', () => {
    const set = { '2025-26': '2026-09-30' };
    expect(gstTimeLimit('2025-06-10', set)).toBe('2026-09-30');
    expect(gstTimeLimit('2026-02-10', set)).toBe('2026-09-30');
    expect(gstTimeLimit('2026-04-01', set)).toBe('2027-09-30');
    expect(gstTimeLimit('2024-05-10')).toBe('2025-09-30');
  });

  it('late GST applies to a supplier tax invoice of FY 2025-26 reaching the portal after 30-Sep-2026', async () => {
    const r = await inj(sup, 'POST', '/api/supplier/invoices', { draft: draft({ invoiceNum: 'OB13/2526/77', invoiceDate: '2026-03-20' }), file });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: 'SUPPLIER_CONFIRM', lateGst: true });
    expect(r.json().checks.find((c: any) => c.check === 'GST time limit').message).toMatch(/2026-09-30/);
    const no = await inj(sup, 'POST', `/api/supplier/invoices/${r.json().id}/late-gst`, { accept: false });
    expect(no.json().status).toBe('REJECTED');
  });

  it('late credit note: supplier confirms without GST, then it goes to Oracle as a negative CREDIT', async () => {
    const r = await inj(sup, 'POST', '/api/supplier/invoices', { draft: draft({ docType: 'Credit Note', invoiceNum: 'CN-13-01', origInvoiceNum: 'OB13/0000', origInvoiceDate: '2024-05-10',
      lines: [{ description: 'Rate difference', hsnSac: '998311', qty: 1, rate: 1000, gstType: 'CGST+SGST', gstRate: 18 }] }), file });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: 'SUPPLIER_CONFIRM', lateGst: true });
    expect((await inj(appr, 'GET', '/api/invoices?scope=approvals')).json()).toEqual([]);   // not with the approver yet
    const ok = await inj(sup, 'POST', `/api/supplier/invoices/${r.json().id}/late-gst`, { accept: true });
    expect(ok.json()).toMatchObject({ status: 'PENDING_APPROVAL', gst: 0, total: 1000 });
    const id = r.json().id;
    expect((await inj(appr, 'POST', `/api/invoices/${id}/approve`, {})).json().status).toBe('AP_REVIEW');
    await code(id);
    payloads = [];
    expect((await inj(fin1, 'POST', `/api/invoices/${id}/send`)).statusCode).toBe(200);
    expect(payloads[0]).toMatchObject({ type: 'CREDIT', amount: -1000, origInvoiceNum: 'OB13/0000' });
    expect(payloads[0].lines[0]).toMatchObject({ amount: -1000, taxes: [] });
  });

  it('late credit note not answered in time is rejected automatically', async () => {
    const r = await inj(sup, 'POST', '/api/supplier/invoices', { draft: draft({ docType: 'Credit Note', invoiceNum: 'CN-13-02', origInvoiceNum: 'OB13/0000', origInvoiceDate: '2024-05-10' }), file });
    await pool.query(`UPDATE invoice SET confirm_due = now() - interval '1 minute' WHERE id=$1`, [r.json().id]);
    await lateGstTick();
    expect((await inj(sup, 'GET', `/api/supplier/invoices/${r.json().id}`)).json().status).toBe('REJECTED');
  });

  it('LD debit memo against a portal invoice: details from the invoice, limit, maker-checker, DEBIT without GST', async () => {
    const setup = (await inj(fin1, 'GET', '/api/ld-memos/setup')).json();
    expect(setup.locations.find((l: any) => l.id === taloja).account).toBe('11.611214.9951.1201.211.103.00.0000.000');
    expect(setup.locations.find((l: any) => l.orgId === 1801).account).toBe('21.611214.9951.1201.211.105.00.0000.000');
    const mundra = setup.locations.find((l: any) => l.orgId === 1801).id;
    // the invoice the LD is against: approved, in AP review
    const inv = (await inj(sup, 'POST', '/api/supplier/invoices', { draft: draft({ invoiceNum: 'OB13/0005', lines: [{ description: 'Transport services', hsnSac: '996511', qty: 1, rate: 10000, gstType: 'CGST+SGST', gstRate: 18 }] }), file })).json();
    await inj(appr, 'POST', `/api/invoices/${inv.id}/approve`, {});
    const list = (await inj(fin1, 'GET', `/api/ld-memos/invoices?caseId=${caseId}`)).json();
    expect(list.find((x: any) => x.key === `P${inv.id}`)).toMatchObject({ invoiceNum: 'OB13/0005', cap: 10000, ldSoFar: 0 });
    const f = (await inj(fin1, 'GET', `/api/ld-memos/against/${caseId}/P${inv.id}`)).json();
    expect(f).toMatchObject({ orgId: 722, vendorSiteId: 5809300, ouLocationId: taloja, dkGstin: '27AAACD3819P1ZB', invoiceNum: 'OB13/0005' });
    expect((await inj(fin1, 'POST', '/api/ld-memos', { mode: 'AGAINST', caseId, against: `P${inv.id}`, ouLocationId: mundra, amount: 5000, reason: 'Delay of 10 days' })).statusCode).toBe(400);   // location of another OU
    const ho = setup.locations.find((l: any) => l.orgId === 722 && l.name.startsWith('Malad HO')).id;
    expect((await inj(fin1, 'POST', '/api/ld-memos', { mode: 'AGAINST', caseId, against: `P${inv.id}`, ouLocationId: ho, amount: 5000, reason: 'Delay of 10 days' })).json().error).toMatch(/cannot be changed/);   // same GSTIN, other location
    const r = await inj(fin1, 'POST', '/api/ld-memos', { mode: 'AGAINST', caseId, against: `P${inv.id}`, ouLocationId: taloja, amount: 5000, reason: 'Delay of 10 days, clause 12' });
    expect(r.statusCode).toBe(200);
    const id = r.json().id;
    expect((await inj(fin1, 'POST', '/api/ld-memos', { mode: 'AGAINST', caseId, against: `P${inv.id}`, ouLocationId: taloja, amount: 6000, reason: 'Second delay' })).json().error).toMatch(/more than its taxable value/);
    expect((await inj(fin1, 'GET', `/api/invoices/${inv.id}`)).json().ldMemos).toEqual([expect.objectContaining({ id, amount: 5000 })]);
    expect((await inj(fin1, 'GET', `/api/invoices/${id}`)).json().ldAgainst).toMatchObject({ mode: 'AGAINST', invoiceId: inv.id, invoiceNum: 'OB13/0005' });
    expect((await inj(fin1, 'POST', `/api/invoices/${id}/approve`, {})).statusCode).toBe(403);   // not the maker
    expect((await inj(fin2, 'GET', '/api/invoices?scope=ap')).json().map((x: any) => x.id)).toContain(id);
    expect((await inj(fin2, 'POST', `/api/invoices/${id}/query`, { note: 'why' })).statusCode).toBe(400);   // no supplier query on a DK bill
    expect((await inj(fin2, 'POST', `/api/invoices/${id}/approve`, {})).json().status).toBe('AP_REVIEW');
    expect((await inj(fin2, 'POST', `/api/invoices/${id}/send`)).statusCode).toBeGreaterThanOrEqual(400);   // the checker does not also send
    payloads = [];
    expect((await inj(fin1, 'POST', `/api/invoices/${id}/send`)).statusCode).toBe(200);
    expect(payloads[0]).toMatchObject({ type: 'DEBIT', amount: -5000, vendorSiteId: 5809300, origInvoiceNum: 'OB13/0005' });
    expect(payloads[0].lines[0]).toMatchObject({ amount: -5000, account: '11.611214.9951.1201.211.103.00.0000.000', taxes: [] });
    expect((await inj(sup, 'GET', '/api/supplier/invoices')).json().map((x: any) => x.id)).not.toContain(id);
  });

  it('LD against an Oracle invoice (not from the portal) and a standalone LD', async () => {
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_date, invoice_type, vendor_id, vendor_site_id, invoice_amount) VALUES (8800501,722,'ERS-7788','2026-10-15','STANDARD',5113698,5809300,20000)`);
    const list = (await inj(fin1, 'GET', `/api/ld-memos/invoices?caseId=${caseId}`)).json();
    expect(list.find((x: any) => x.key === 'O8800501')).toMatchObject({ source: 'Oracle', invoiceNum: 'ERS-7788', cap: 20000 });
    expect((await inj(fin1, 'GET', `/api/ld-memos/against/${caseId}/O8800501`)).json()).toMatchObject({ ouLocationId: taloja, dkGstin: '27AAACD3819P1ZB' });
    const a = await inj(fin1, 'POST', '/api/ld-memos', { mode: 'AGAINST', caseId, against: 'O8800501', ouLocationId: taloja, amount: 2000, poNumber: '4500999', reason: 'Late delivery against PO' });
    expect(a.statusCode).toBe(200);
    // an Oracle invoice without GST lines: AP picks the location, the LD carries a warning
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_date, invoice_type, vendor_id, vendor_site_id, invoice_amount) VALUES (8800502,722,'ERS-7789','2026-10-16','STANDARD',5113698,5809300,8000)`);
    expect((await inj(fin1, 'GET', `/api/ld-memos/against/${caseId}/O8800502`)).json().ouLocationId).toBeNull();
    const w = (await inj(fin1, 'POST', '/api/ld-memos', { mode: 'AGAINST', caseId, against: 'O8800502', ouLocationId: taloja, amount: 500, reason: 'Late delivery, no GST invoice' })).json();
    expect((await inj(fin1, 'GET', `/api/invoices/${w.id}`)).json().checks.find((c: any) => c.check === 'Location from the invoice GSTIN').result).toBe('WARN');
    expect((await inj(fin1, 'GET', `/api/invoices/${a.json().id}`)).json()).toMatchObject({ poNumber: '4500999', ldAgainst: { oracleInvoiceId: 8800501, invoiceNum: 'ERS-7788' } });
    const st = await inj(fin1, 'POST', '/api/ld-memos', { mode: 'STANDALONE', caseId, orgId: 722, vendorSiteId: 5809300, ouLocationId: taloja, amount: 1500, reason: 'Penalty under the annual contract' });
    expect(st.statusCode).toBe(200);
    const v = (await inj(fin1, 'GET', `/api/invoices/${st.json().id}`)).json();
    expect(v.ldAgainst).toMatchObject({ mode: 'STANDALONE', invoiceNum: null });
    expect(v.lines[0].glAccount).toBe('11.611214.9951.1201.211.103.00.0000.000');
  });

  it('debit note on supplier (v43, 10e-10i): non-PO original account with GST; GRN invoice price difference on 611201; maker-checker; DEBIT with GST', async () => {
    await pool.query(`INSERT INTO lov_value(set_code, code, meaning, parent, attrs, source) VALUES
      ('gst_rate','14140','P CGST 9% - TAL','722','{"taxRateId":14140,"type":"CGST","pct":9,"rcm":false}','test'),
      ('gst_rate','14164','P SGST 9% - TAL','722','{"taxRateId":14164,"type":"SGST","pct":9,"rcm":false}','test') ON CONFLICT DO NOTHING`);
    // non-PO bill coded by AP on ACCT
    const inv = (await inj(sup, 'POST', '/api/supplier/invoices', { draft: draft({ invoiceNum: 'OB13/0006' }), file })).json();
    await inj(appr, 'POST', `/api/invoices/${inv.id}/approve`, {});
    await code(inv.id);
    const f = (await inj(fin1, 'GET', `/api/ld-memos/against/${caseId}/P${inv.id}`)).json();
    expect(f.origin).toMatchObject({ grn: false, accounts: [{ account: ACCT, amount: 10000 }], gstType: 'CGST+SGST', gstRate: 18 });
    // an account that is not on the original invoice is refused
    const bad = await inj(fin1, 'POST', '/api/ld-memos', { reasonCode: 'PRICE', mode: 'AGAINST', caseId, against: `P${inv.id}`, ouLocationId: taloja, amount: 1000,
      reason: 'Rate charged above the agreed rate', accounts: [{ account: '11.611201.9951.1201.211.103.00.0000.000', amount: 1000 }] });
    expect(bad.json().error).toMatch(/not an account of invoice/);
    const r = await inj(fin1, 'POST', '/api/ld-memos', { reasonCode: 'PRICE', mode: 'AGAINST', caseId, against: `P${inv.id}`, ouLocationId: taloja, amount: 1000, reason: 'Rate charged above the agreed rate' });
    expect(r.statusCode, r.body).toBe(200);
    const v = (await inj(fin1, 'GET', `/api/invoices/${r.json().id}`)).json();
    expect(v).toMatchObject({ invoiceNum: expect.stringMatching(/^DN-/), gst: 180, total: 1180 });
    expect(v.lines[0]).toMatchObject({ glAccount: ACCT });
    expect((await inj(fin1, 'POST', `/api/invoices/${r.json().id}/approve`, {})).statusCode).toBe(403);   // maker
    expect((await inj(sup, 'GET', `/api/supplier/invoices/${inv.id}`)).json().deductions).toEqual([]);   // not before approval
    expect((await inj(fin2, 'POST', `/api/invoices/${r.json().id}/approve`, {})).json().status).toBe('AP_REVIEW');
    expect((await inj(sup, 'GET', `/api/supplier/invoices/${inv.id}`)).json().deductions[0]).toMatchObject({ reason: 'Price / rate difference', amount: 1000, gst: 180, total: 1180 });   // D5
    payloads = [];
    const sent = await inj(fin1, 'POST', `/api/invoices/${r.json().id}/send`);
    expect(sent.statusCode, sent.body).toBe(200);
    expect(payloads[0]).toMatchObject({ type: 'DEBIT', amount: -1180, origInvoiceNum: 'OB13/0006' });
    expect(payloads[0].lines[0].taxes.map((t: any) => t.amount)).toEqual([-90, -90]);
    // Oracle invoice booked against a GRN: price difference -> 611201 default combination, GST from V29
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_date, invoice_type, vendor_id, vendor_site_id, invoice_amount) VALUES (8800601,722,'FDC-0052603298','2026-10-20','STANDARD',5113698,5809300,59000)`);
    const g = (await inj(fin1, 'GET', `/api/ld-memos/against/${caseId}/O8800601`)).json();
    expect(g.origin).toMatchObject({ grn: true, gstType: 'CGST+SGST', gstRate: 18 });
    const q = await inj(fin1, 'POST', '/api/ld-memos', { reasonCode: 'QTY', mode: 'AGAINST', caseId, against: 'O8800601', ouLocationId: taloja, amount: 500, reason: 'Short supply 2 MT against GRN 56510187' });
    expect(q.statusCode, q.body).toBe(200);
    expect((await inj(fin1, 'GET', `/api/invoices/${q.json().id}`)).json().lines[0].glAccount).toBe('11.612605.9951.1201.211.103.00.0000.000');
    // GRN invoice, quality: the user picks the full account; a product 0 account is refused
    const z0 = await inj(fin1, 'POST', '/api/ld-memos', { reasonCode: 'QUALITY', mode: 'AGAINST', caseId, against: 'O8800601', ouLocationId: taloja, amount: 300, reason: 'Off-spec material',
      accounts: [{ account: '11.612605.0000.1201.211.103.00.0000.000', amount: 300 }] });
    expect(z0.statusCode).toBe(400);
    // standalone: GST type and rate are picked
    const st = await inj(fin1, 'POST', '/api/ld-memos', { reasonCode: 'OTHER', mode: 'STANDALONE', caseId, orgId: 722, vendorSiteId: 5809300, ouLocationId: taloja, amount: 200,
      reason: 'Handling charges recovered', accounts: [{ account: ACCT, amount: 200 }] });
    expect(st.json().error).toMatch(/GST type and rate/);
  });

  it('advance: against an open PO, checks before submit, proforma mandatory -> approver from the master -> AP -> PREPAYMENT', async () => {
    const adv = { caseId, orgId: 722, against: 'PO', poNumber: '4500123', amount: 25000, description: 'Advance for trucks', expectedInvoiceDate: '2099-12-31' };   // v47: mandatory
    expect((await inj(req1, 'POST', '/api/advances', { ...adv, amount: 200000, proforma: file })).json().error).toMatch(/limit/);
    // v48f row 13: at most the PO terms' advance % (50%) of the PO basic value 60,000 = 30,000
    expect((await inj(req1, 'POST', '/api/advances', { ...adv, amount: 35000, proforma: file })).json().error).toMatch(/within the PO terms.*50% of the PO basic value/);
    expect((await inj(req1, 'POST', '/api/advances', adv)).json().error).toMatch(/Proforma/);
    const pv = (await inj(req1, 'POST', '/api/advances/preview', { ...adv, hasProforma: true })).json();
    expect(pv.checks.find((c: any) => c.check === 'PO open and approved').result).toBe('PASS');
    expect(pv.checks.find((c: any) => c.check === 'GST').result).toBe('PASS');
    expect(pv.route).toMatch(/AP Manager\) → AP check/);
    const r = await inj(req1, 'POST', '/api/advances', { ...adv, proforma: file });
    expect(r.statusCode).toBe(200);
    const id = r.json().id;
    expect((await inj(appr, 'GET', '/api/invoices?scope=approvals')).json().map((x: any) => x.id)).toContain(id);
    expect((await inj(appr, 'POST', `/api/invoices/${id}/approve`, {})).json().status).toBe('PENDING_APPROVAL');   // v48f row 5: then the AP Manager
    const apm = await signIn(app, 'rajesh@dorfketal.com');
    expect((await inj(apm, 'POST', `/api/invoices/${id}/approve`, {})).json().status).toBe('AP_REVIEW');
    const v = (await inj(fin1, 'GET', `/api/invoices/${id}`)).json();
    expect(v).toMatchObject({ kind: 'ADVANCE', docType: 'Advance', invoiceNum: 'PRE-4500123', gst: 0, total: 25000 });
    await inj(fin1, 'PUT', `/api/invoices/${id}/coding`, { vendorSiteId: 5809300, lines: [{ lineNo: 1, glAccount: v.lines[0].glAccount }] });
    payloads = [];
    expect((await inj(fin1, 'POST', `/api/invoices/${id}/send`)).statusCode).toBe(200);
    expect(payloads[0]).toMatchObject({ type: 'PREPAYMENT', amount: 25000 });
    expect(payloads[0].lines[0].taxes).toEqual([]);
    await invoiceTick();
    const mine = (await inj(req1, 'GET', '/api/advances/mine')).json();
    expect(mine[0]).toMatchObject({ id, status: 'IN_ORACLE', against_kind: 'PO', po_number: '4500123' });
    expect((await inj(fin1, 'GET', '/api/advances/ap')).json().find((x: any) => x.id === id).tab).toBe('PAY');
    expect((await inj(fin1, 'GET', '/api/advances/ledger')).json().map((x: any) => x.id)).toContain(id);
    expect((await inj(sup, 'GET', '/api/supplier/advances')).json().map((x: any) => x.id)).toContain(id);
  });

  it('advance to an Oracle supplier not on the portal, Non-PO with the PI optional (Mitesh 24-Nov)', async () => {
    await pool.query(`INSERT INTO lov_value(set_code, code, meaning, attrs, source) VALUES ('oracle_supplier','29934','WOWTRUCK TECHNOLOGIES PVT. LTD.','{"vendorId":8800}','test'),
                      ('oracle_site','4743248','Mumbai-TDS · OU 722','{"orgId":722,"siteCode":"Mumbai-TDS","tds":"SEC. 194(C)","supplierNumber":"29934"}','test') ON CONFLICT DO NOTHING`);
    await pool.query(`UPDATE lov_value SET parent='29934' WHERE set_code='oracle_site' AND code='4743248'`);
    const s = (await inj(req1, 'GET', '/api/advances/setup')).json();
    expect(s.rights[0].ouName).toBeTruthy();
    const w = s.suppliers.find((x: any) => x.number === '29934');
    expect(w).toMatchObject({ key: 'O29934', portal: false, orgId: 722 });
    const adv = { caseId: null, supplierNumber: '29934', orgId: 722, against: 'NONPO', poNumber: 'PI-77', amount: 15000, description: 'Advance for the Mundra trip', expectedInvoiceDate: '2099-12-31' };
    const pv = (await inj(req1, 'POST', '/api/advances/preview', adv)).json();
    expect(pv.checks.find((c: any) => c.check === 'Proforma invoice (PI)').result).toBe('WARN');
    expect(pv.checks.find((c: any) => c.check === 'Supplier in Oracle').result).toBe('PASS');
    const r = await inj(req1, 'POST', '/api/advances', adv);
    expect(r.statusCode, r.body).toBe(200);
    const k = (await pool.query(`SELECT c.oracle_only, c.status, i.against_kind, i.description FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1`, [r.json().id])).rows[0];
    expect(k).toMatchObject({ oracle_only: true, status: 'ACTIVE', against_kind: 'NONPO', description: 'Advance for the Mundra trip (PI PI-77)' });
    expect((await inj(fin1, 'GET', '/api/suppliers/cases')).json().some((x: any) => x.supplierNumber === '29934')).toBe(false);   // not in the onboarding queue
  });

  it('out of office: the delegate approves on behalf of the approver', async () => {
    expect((await inj(appr, 'POST', '/api/delegations', { delegateId: appr2Id, from: '2026-01-01', to: '2027-12-31', reason: 'Leave' })).statusCode).toBe(200);
    const r = await inj(sup, 'POST', '/api/supplier/invoices', { draft: draft({ invoiceNum: 'OB13/0002' }), file });
    const id = r.json().id;
    expect((await inj(appr2, 'GET', '/api/invoices?scope=approvals')).json().map((x: any) => x.id)).toContain(id);
    expect((await inj(appr2, 'GET', `/api/invoices/${id}`)).json().canAct).toBe(true);
    const a = (await inj(appr2, 'POST', `/api/invoices/${id}/approve`, { note: 'ok' })).json();
    expect(a.status).toBe('AP_REVIEW');
    expect(a.chain.find((c: any) => c.status === 'APPROVED').note).toMatch(/On behalf of/);
    const d = (await inj(appr, 'GET', '/api/delegations')).json();
    await inj(appr, 'POST', `/api/delegations/${d[0].id}/end`, {});
  });

  it('internal question and a document added later; the supplier sees neither the question nor DK documents', async () => {
    const id = Number((await pool.query(`SELECT id FROM invoice WHERE invoice_num='OB13/0002'`)).rows[0].id);
    expect((await inj(fin1, 'POST', `/api/invoices/${id}/queries`, { toUserId: apprId, question: 'Was the work completed in October?' })).statusCode).toBe(200);
    const q = (await inj(appr, 'GET', '/api/invoice-queries')).json();
    expect(q[0]).toMatchObject({ invoice_id: id, answer: null });
    await inj(appr, 'POST', `/api/invoice-queries/${q[0].id}/answer`, { answer: 'Yes, completed 28-Oct' });
    expect((await inj(fin1, 'GET', `/api/invoices/${id}`)).json().queries[0].answer).toBe('Yes, completed 28-Oct');
    expect((await inj(fin1, 'POST', `/api/invoices/${id}/docs`, { ...file, docName: 'Work completion certificate' })).statusCode).toBe(200);
    expect((await inj(sup, 'POST', `/api/supplier/invoices/${id}/docs`, { ...file, docName: 'Timesheet' })).statusCode).toBe(200);
    const s = (await inj(sup, 'GET', `/api/supplier/invoices/${id}`)).json();
    expect(s.queries).toBeUndefined();
    expect(s.docs.map((d: any) => d.doc_name)).toEqual(expect.arrayContaining(['Timesheet']));
    expect(s.docs.map((d: any) => d.doc_name)).not.toContain('Work completion certificate');
    const f = (await inj(fin1, 'GET', `/api/invoices/${id}`)).json();
    expect(f.docs.length).toBe(3);
    expect(f.tdsHint).toContain('194(J)');
    expect(f.sec393).toEqual([expect.objectContaining({ vendorSiteId: 5809300, section: 'Sec. 194(J)', code: '1027' })]);
  });

  it('recurring bill: made once per month from the schedule, into AP review', async () => {
    await pool.query(`INSERT INTO recurring_schedule(supplier_number, org_id, ou_location_id, vendor_site_id, description, hsn_sac, amount, gst_type, gst_rate, reverse_charge, gl_account, day_of_month, valid_from, valid_to)
                      VALUES ('33806',722,$1,5809300,'Office rent Taloja','997212',50000,'CGST+SGST',18,false,$2,1,'2026-01-01','2027-12-31')`, [taloja, ACCT]);
    expect(await recurringTick(new Date('2026-11-05T00:00:00Z'))).toBe(1);
    expect(await recurringTick(new Date('2026-11-06T00:00:00Z'))).toBe(0);
    const rows = (await inj(fin1, 'GET', '/api/invoices?scope=all&kind=RECURRING')).json();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'AP_REVIEW', total: 59000, invoice_num: 'RB1-202611' });
  });

  it('month-end provision: lines, maker-checker, journal per OU to GL_INTERFACE', async () => {
    await pool.query(`INSERT INTO agreement(supplier_number, org_id, agreement_no, title, valid_from, valid_to, monthly_amount) VALUES ('33806',722,'AG-1','Housekeeping','2026-01-01','2027-03-31',20000)`);
    await pool.query(`UPDATE setting SET value='{"722":"11.225406.0000.0000.000.000.00.0000.000"}' WHERE key='provision_liability_account'`);
    const o = await inj(fin1, 'POST', '/api/provisions', { cutOff: '2026-11-30' });
    expect(o.statusCode).toBe(200);
    const v = o.json();
    expect(v.lines.some((l: any) => l.document === 'RB1-202611')).toBe(true);
    expect(v.lines.filter((l: any) => l.agreement_id).length).toBe(3);   // Sep, Oct, Nov not billed on AG-1
    const st1 = await inj(fin1, 'POST', `/api/provisions/${v.id}/step`, {});
    expect(st1.json().step).toBe(1);
    const ln = v.lines.find((l: any) => l.agreement_id);
    expect((await inj(fin1, 'POST', `/api/provisions/${v.id}/lines/${ln.id}`, { removed: true })).statusCode).toBe(400);   // reason needed
    await inj(fin1, 'POST', `/api/provisions/${v.id}/lines/${ln.id}`, { removed: true, reason: 'Billed outside the portal' });
    // a line with no coding and no matrix row: AP sets the account at review
    for (const l of v.lines.filter((x: any) => !x.account && x.id !== ln.id)) await inj(fin1, 'POST', `/api/provisions/${v.id}/lines/${l.id}`, { removed: false, account: ACCT });
    expect((await inj(fin1, 'POST', `/api/provisions/${v.id}/step`, {})).statusCode).toBe(403);   // another user finalises
    expect((await inj(fin2, 'POST', `/api/provisions/${v.id}/step`, {})).json().step).toBe(2);
    provPayloads = [];
    const sent = (await inj(fin2, 'POST', `/api/provisions/${v.id}/step`, {})).json();
    expect(sent.step).toBe(3);
    expect(sent.gl_groups).toEqual({ '722': 901 });
    const p = provPayloads[0];
    expect(p).toMatchObject({ ledgerId: 2042, accountingDate: '2026-11-30' });
    const dr = p.lines.reduce((a: number, l: any) => a + (l.dr ?? 0), 0), cr = p.lines.reduce((a: number, l: any) => a + (l.cr ?? 0), 0);
    expect(Math.round(dr * 100)).toBe(Math.round(cr * 100));
    expect(p.lines.some((l: any) => l.account === '11.225406.0000.0000.000.000.00.0000.000' && l.cr)).toBe(true);
    // v39: the portal submits Journal Import itself (package v2.7) for the OU group
    expect(jiGroups).toEqual([901]);
    expect(sent.gl_requests).toEqual({ '722': 7701 });
    const gl = (await inj(fin1, 'GET', `/api/provisions/${v.id}/gl`)).json()['722'];
    expect(gl).toMatchObject({ rowsInInterface: 0, request: { id: 7701, phase: 'C', status: 'C' } });
    expect(gl.journals[0]).toMatchObject({ status: 'U', reverse: 'Y' });
    // retry submits nothing when every group already has a request
    expect((await inj(fin1, 'POST', `/api/provisions/${v.id}/journal-import`, {})).json()).toMatchObject({ failed: [] });
    expect(jiGroups).toEqual([901]);
  });

  it('supplier payments & status shows Oracle invoices with UTR', async () => {
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_date, invoice_type, vendor_id, invoice_amount, amount_paid, amount_remaining, validation_status, payment_status_flag)
                      VALUES (8800001,722,'OB13/0099','2026-10-01','STANDARD',5113698,11800,11800,0,'APPROVED','Y')`);
    await pool.query(`INSERT INTO ora_payment(invoice_payment_id, invoice_id, org_id, amount_paid, check_id, check_number, check_date, payment_method, utr) VALUES (1,8800001,722,11800,55,'1001','2026-10-20','EFT','UTIBR52026102000001')`);
    const r = (await inj(sup, 'GET', '/api/supplier/payments')).json();
    const x = r.invoices.find((i: any) => i.invoiceNum === 'OB13/0099');
    expect(x).toMatchObject({ status: 'Paid', paid: 11800 });
    expect(x.payments[0].utr).toBe('UTIBR52026102000001');
    expect((await inj(sup, 'POST', '/api/supplier/documents', { kind: 'MSME certificate', ...file })).statusCode).toBe(200);
    expect((await inj(sup, 'GET', '/api/supplier/documents')).json().some((d: any) => d.pending)).toBe(true);
  });
});
