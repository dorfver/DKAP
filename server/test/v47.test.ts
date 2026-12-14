// v47 / v47a (Mitesh 03-Dec 19:12 "finalized - both together", Decision Log 3.46 - 3.56, 3.58): Auditor role (A8), advances - repeat-advance
// control, application through package v3.6 with its read-back, closing; GSTR-2B upload, match and the GST hold of option A1 with the
// paid-in-full alert; portal <-> Oracle reconciliation (A5); Stores contacts and Flag to buyer.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import ExcelJS from 'exceljs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { gstinCheckDigit } from '../src/lib/kyc.js';
import { advanceReminderTick, oldAdvanceDigest, overdueAdvances, suggest } from '../src/lib/advances.js';
import { gstHoldTick, match2b, normDocNum, parse2b } from '../src/lib/gstr2b.js';
import { reconExceptions } from '../src/lib/recon.js';
import { syncWork } from '../src/lib/work.js';
import { storesContact, teamEmail } from '../src/lib/po.js';
import { freshApp, makeUser, signIn, PW } from './helpers.js';

const calls: { proc: string; binds: any }[] = [];
setOracleSource({
  async select(sql: string) {
    if (/xxdk_ap_portal_po_buyer_v/.test(sql)) return [{ email_address: 'buyer.one@dorfketal.com' }];
    if (/MAX\(agent_id\)/.test(sql)) return [{ agent_id: 77 }];
    return [];
  },
  async call(plsql, binds) {
    const proc = plsql.match(/xxdk_ap_portal_pkg\.(\w+)/)![1];
    calls.push({ proc, binds });
    throw new Error('unexpected ' + proc);
  },
});

const PAN = 'ZZZCD0047K';
const gst = (st: string) => { const g = st + PAN + '1Z'; return g + gstinCheckDigit(g); };
let app: FastifyInstance; let fin1: string; let fin2: string; let apm: string; let tax: string; let req1: string; let caseId: number;
let finId: number; let gstSite: number; let taloja: number; let dkGstin: string; let apprId: number; let reqId: number; let apmId: number; let avpId: number;
const inj = (c: string, method: any, url: string, payload?: any) => app.inject({ method, url, payload, headers: { cookie: c } });

const bill = async (o: any) => Number((await pool.query(`INSERT INTO invoice(case_id, submitted_by, kind, doc_type, invoice_num, invoice_date, sup_gst_site_id, ou_location_id, org_id,
    taxable_total, gst_total, invoice_total, status, oracle_invoice_id, reviewed_by, po_number, po_header_id)
  VALUES ($1,$2,$3,'Tax Invoice',$4,$5,$6,$7,722,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
  [caseId, finId, o.kind ?? 'NONPO', o.num, o.date ?? '2026-11-10', gstSite, taloja, o.taxable ?? 10000, o.gst ?? 1800, (o.taxable ?? 10000) + (o.gst ?? 1800),
   o.status ?? 'IN_ORACLE', o.oracleId ?? null, finId, o.po ?? null, o.poHeader ?? null])).rows[0].id);
const oraInv = (id: number, o: any = {}) => pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_type, vendor_id, invoice_amount, amount_paid, amount_remaining, first_due_date, validation_status, payment_status_flag, source)
  VALUES ($1,722,$2,'STANDARD',5113947,$3,$4,$5,$6,'APPROVED',$7,'DK_AP_PORTAL') ON CONFLICT (invoice_id) DO UPDATE SET amount_paid=EXCLUDED.amount_paid, amount_remaining=EXCLUDED.amount_remaining, payment_status_flag=EXCLUDED.payment_status_flag, first_due_date=EXCLUDED.first_due_date`,
  [id, o.num ?? `ORA${id}`, o.amount ?? 11800, o.paid ?? 0, o.remaining ?? 11800, o.due ?? '2026-12-01', o.flag ?? 'N']);

beforeAll(async () => {
  app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json)`, [ou]);
  const t = (await pool.query(`SELECT id, dk_gstin FROM ou_location WHERE org_id=722 AND inv_org_id=726`)).rows[0];
  taloja = Number(t.id); dkGstin = String(t.dk_gstin).toUpperCase();
  finId = await makeUser('fin1@dorfketal.com', ['AP_FINANCE']); await makeUser('fin2@dorfketal.com', ['AP_FINANCE']);
  apmId = await makeUser('apm@dorfketal.com', ['AP_MANAGER']); avpId = await makeUser('avp@dorfketal.com', ['AVP_FINANCE']);
  await makeUser('tax@dorfketal.com', ['GST_TAX']);
  apprId = await makeUser('appr47@dorfketal.com', ['APPROVER']);
  reqId = await makeUser('req47@dorfketal.com', ['REQUESTER']);
  await pool.query(`INSERT INTO employee(code, name, email, reporting_manager_code) VALUES ('E47','Req 47','req47@dorfketal.com',NULL), ('A47','Appr 47','appr47@dorfketal.com',NULL),
                     ('F47','Fin 47','fin1@dorfketal.com','M47'), ('M47','Boss 47','boss47@dorfketal.com',NULL) ON CONFLICT DO NOTHING`);
  await pool.query(`UPDATE app_user SET employee_code='E47' WHERE id=$1`, [reqId]); await pool.query(`UPDATE app_user SET employee_code='A47' WHERE id=$1`, [apprId]);
  await pool.query(`UPDATE app_user SET employee_code='F47' WHERE id=$1`, [finId]);
  await pool.query(`INSERT INTO advance_requester(employee_code, org_id, approver_code, value_limit_inr, valid_from) VALUES ('E47',722,'A47',1000000,'2026-01-01')`);
  caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE','ADVANCE TEST 47 PVT LTD','adv47@example.com','{722}','x','x','x',$1,5113947,'47047',$2) RETURNING id`, [finId, PAN])).rows[0].id);
  gstSite = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered',$2,'27','THANE') RETURNING id`, [caseId, gst('27')])).rows[0].id);
  await pool.query(`INSERT INTO supplier_oracle_site(case_id, gst_site_id, org_id, site_code, tds_section, vendor_site_id, oracle_status) VALUES ($1,$2,722,'THANE-194C','Sec. 194(C)',5809347,'DONE')`, [caseId, gstSite]);
  fin1 = await signIn(app, 'fin1@dorfketal.com'); fin2 = await signIn(app, 'fin2@dorfketal.com'); apm = await signIn(app, 'apm@dorfketal.com');
  tax = await signIn(app, 'tax@dorfketal.com'); req1 = await signIn(app, 'req47@dorfketal.com');
});
afterAll(async () => { await app.close(); setOracleSource(null); });

describe('v47 Auditor (ITGC A8)', () => {
  let audId: number; let aud: string;
  it('needs an end date and holds no other role; two Admins grant it', async () => {
    await makeUser('admin1@dorfketal.com', ['ADMIN']); await makeUser('admin2@dorfketal.com', ['ADMIN']);
    const a1 = await signIn(app, 'admin1@dorfketal.com'); const a2 = await signIn(app, 'admin2@dorfketal.com');
    audId = await makeUser('auditor@kpmg.example', []);
    const r0 = await inj(a1, 'POST', `/api/users/${audId}/roles`, { role: 'AUDITOR', reason: 'Statutory audit FY26' });
    expect(r0.statusCode).toBe(400); expect(r0.json().error).toMatch(/end date/);
    await pool.query(`UPDATE app_user SET valid_until=CURRENT_DATE + 30 WHERE id=$1`, [audId]);
    const r1 = await inj(a1, 'POST', `/api/users/${audId}/roles`, { role: 'AUDITOR', reason: 'Statutory audit FY26' });
    expect(r1.statusCode, r1.body).toBe(200);
    expect((await inj(a1, 'POST', `/api/role-grants/${r1.json().id}/approve`, {})).statusCode).toBe(403);   // the requester cannot approve
    expect((await inj(a2, 'POST', `/api/role-grants/${r1.json().id}/approve`, {})).statusCode).toBe(200);
    const r2 = await inj(a1, 'POST', `/api/users/${audId}/roles`, { role: 'AP_FINANCE', reason: 'second role test', orgId: null });
    expect(r2.statusCode).toBe(400); expect(r2.json().error).toMatch(/not combined/);
    aud = await signIn(app, 'auditor@kpmg.example');
  });
  it('sees the Dorf Ketal pages and lists, changes nothing', async () => {
    const me = (await inj(aud, 'GET', '/api/auth/me')).json();
    expect(me.readOnly).toBe(true); expect(me.grantedRoles.map((g: any) => g.role)).toEqual(['AUDITOR']);
    expect((await inj(aud, 'GET', '/api/invoices?scope=all')).statusCode).toBe(200);
    expect((await inj(aud, 'GET', '/api/audit?limit=5')).statusCode).not.toBe(403);
    expect((await inj(aud, 'GET', '/api/recon/daily')).statusCode).toBe(200);
    const w = await inj(aud, 'POST', '/api/masters/work_owner/requests', { action: 'CREATE', values: { work_type: 'AP_REVIEW', location: 'Taloja', bill_kind: 'PO' }, reason: 'x' });
    expect(w.statusCode).toBe(403); expect(w.json().code).toBe('READ_ONLY');
    expect((await inj(aud, 'GET', '/api/supplier/payments')).statusCode).toBe(403);   // never the supplier's own pages
    expect((await inj(aud, 'POST', '/api/auth/logout', {})).statusCode).toBe(200);
  });
});

describe('v47 repeat-advance control (3.50 / 3.51 / 3.53)', () => {
  it('the expected invoice date is required', async () => {
    const r = await inj(req1, 'POST', '/api/advances/preview', { caseId, orgId: 722, against: 'NONPO', amount: 5000, description: 'Advance for freight' });
    expect(r.json().checks.find((c: any) => c.check === 'Expected invoice date').result).toBe('FAIL');
  });
  it('an advance paid before the portal counts with prepayment date + 120 days; a new request then goes to the AP Manager and the AVP / VP Finance', async () => {
    await pool.query(`INSERT INTO ora_open_prepay(invoice_id, org_id, invoice_num, vendor_id, invoice_amount, amount_paid, gl_date, left_to_apply, source)
                      VALUES (900001, 722, 'OLD-ADV-1', 5113947, 50000, 50000, CURRENT_DATE - 150, 50000, 'Manual Invoice Entry')`);
    const od = await overdueAdvances(pool, 5113947);
    expect(od).toHaveLength(1); expect(od[0].expectedFrom).toBe('OLD_ADVANCE'); expect(od[0].daysOverdue).toBe(30);
    const body = { caseId, orgId: 722, against: 'NONPO', amount: 5000, description: 'Advance for freight', expectedInvoiceDate: '2099-01-31', proforma: undefined };
    const pv = (await inj(req1, 'POST', '/api/advances/preview', body)).json();
    expect(pv.checks.find((c: any) => c.check === 'Earlier advance overdue').result).toBe('WARN');
    expect(pv.route).toMatch(/AP Manager.*AVP \/ VP Finance/);
    const r = await inj(req1, 'POST', '/api/advances', body);
    expect(r.statusCode, r.body).toBe(200);
    const i = (await pool.query(`SELECT approval_chain, expected_invoice_date::text d, adv_overdue_ok FROM invoice WHERE id=$1`, [r.json().id])).rows[0];
    expect(i.approval_chain.map((c: any) => c.userId)).toEqual([apprId, apmId, avpId]);
    expect(i.d).toBe('2099-01-31'); expect(i.adv_overdue_ok[0].prepayment).toBe('OLD-ADV-1');
    // approver, then AP Manager, then AVP / VP Finance; then AP review
    const appr = await signIn(app, 'appr47@dorfketal.com'); const avp = await signIn(app, 'avp@dorfketal.com');
    expect((await inj(appr, 'POST', `/api/invoices/${r.json().id}/approve`, { note: 'ok' })).statusCode).toBe(200);
    expect((await inj(avp, 'POST', `/api/invoices/${r.json().id}/approve`, { note: 'ok' })).statusCode).toBe(403);   // not yet
    expect((await inj(apm, 'GET', '/api/invoices?scope=approvals')).json().map((x: any) => x.id)).toContain(r.json().id);
    expect((await inj(apm, 'POST', `/api/invoices/${r.json().id}/approve`, { note: 'old advance being closed' })).statusCode).toBe(200);
    expect((await inj(avp, 'POST', `/api/invoices/${r.json().id}/approve`, { note: 'ok' })).statusCode).toBe(200);
    expect((await pool.query(`SELECT status FROM invoice WHERE id=$1`, [r.json().id])).rows[0].status).toBe('AP_REVIEW');
  });
  it('closing an advance by write-off needs the AP Manager, not the AP user who asked', async () => {
    const r = await inj(fin1, 'POST', '/api/advances/close', { prepayInvoiceId: 900001, how: 'WRITE_OFF', amount: 50000, note: 'Supplier closed down' });
    expect(r.statusCode, r.body).toBe(200);
    await syncWork(pool);
    expect((await pool.query(`SELECT owner_role FROM work_item WHERE work_type='ADVANCE_CLOSE' AND status='OPEN'`)).rows[0].owner_role).toBe('AP_MANAGER');
    expect((await inj(fin2, 'POST', `/api/advance-close/${r.json().id}/approve`, {})).statusCode).toBe(403);
    expect((await inj(apm, 'POST', `/api/advance-close/${r.json().id}/approve`, { note: 'ok' })).statusCode).toBe(200);
    expect(await overdueAdvances(pool, 5113947)).toHaveLength(0);
  });
});

describe('v47a open advances on a bill (3.52 / 3.60: shown and reminded, applied in Oracle by AP)', () => {
  let b1: number;
  it('suggestion order: a PO advance first on its own PO, its balance on other PO bills, never on a non-PO bill', () => {
    const adv = (id: number, left: number, po: string | null) => ({ prepayInvoiceId: id, prepayNum: `P${id}`, orgId: 722, vendorId: 1, glDate: `2026-0${id}-01`, amount: left, leftInOracle: left,
      pending: 0, closed: 0, left, advanceId: id, portalRef: null, poNumber: po, againstKind: po ? 'PO' : 'NONPO', expectedDate: null, expectedFrom: 'REQUEST' as const, requesterId: null });
    const t = [{ oracleInvoiceId: 10, invoiceNum: 'X', remaining: 1500, validated: true, paid: false, dueDate: null }];
    const s = suggest({ kind: 'PO', poNumber: '4500001' }, t, [adv(1, 1000, null), adv(2, 1000, '4500001'), adv(3, 1000, '4500002')]);
    expect(s.map(x => [x.prepayInvoiceId, x.amount])).toEqual([[2, 1000], [3, 500]]);
    const n = suggest({ kind: 'NONPO', poNumber: null }, t, [adv(2, 1000, '4500001'), adv(1, 1000, null)]);
    expect(n.map(x => [x.prepayInvoiceId, x.amount])).toEqual([[1, 1000]]);
  });
  it('the bill shows the open advances; My work reminds the AP user until Oracle shows an application; the portal applies nothing', async () => {
    await pool.query(`INSERT INTO ora_open_prepay(invoice_id, org_id, invoice_num, vendor_id, invoice_amount, amount_paid, gl_date, left_to_apply, source)
                      VALUES (900002, 722, 'PRE-4500777', 5113947, 3000, 3000, CURRENT_DATE - 10, 3000, 'DK_AP_PORTAL')`);
    b1 = await bill({ num: 'ADV47-1', oracleId: 800001 }); await oraInv(800001);
    await syncWork(pool);
    expect((await pool.query(`SELECT owner_id FROM work_item WHERE work_type='ADVANCE_APPLY' AND entity_id=$1 AND status='OPEN'`, [b1])).rows[0].owner_id).toBe(String(finId));
    const v = (await inj(fin1, 'GET', `/api/invoices/${b1}/advances`)).json();
    expect(v.ready).toBe(true); expect(v.advances[0]).toMatchObject({ prepayNum: 'PRE-4500777', left: 3000 });
    expect(v.suggestion).toEqual([{ oracleInvoiceId: 800001, prepayInvoiceId: 900002, amount: 3000, why: 'Advance paid before the portal' }]);
    expect((await inj(fin1, 'POST', `/api/invoices/${b1}/advances/apply`, { lines: [{ oracleInvoiceId: 800001, prepayInvoiceId: 900002, amount: 100 }] })).statusCode).toBe(404);
    expect(calls.some(c => c.proc === 'apply_prepay')).toBe(false);
    // AP applies it in the Workbench; the read-back (V55) shows it and the reminder closes
    await pool.query(`INSERT INTO ora_prepay_appl(invoice_id, line_number, org_id, prepay_invoice_id, amount, cancelled_flag) VALUES (800001, 2, 722, 900002, -1000, 'N')`);
    const v2 = (await inj(fin1, 'GET', `/api/invoices/${b1}/advances`)).json();
    expect(v2.applied).toMatchObject([{ prepayNum: 'PRE-4500777', amount: 1000 }]);
    await syncWork(pool);
    expect((await pool.query(`SELECT count(*)::int n FROM work_item WHERE work_type='ADVANCE_APPLY' AND entity_id=$1 AND status='OPEN'`, [b1])).rows[0].n).toBe(0);
  });
  it('AP may mark it not needed, with the reason', async () => {
    const b4 = await bill({ num: 'ADV47-4', oracleId: 800004 }); await oraInv(800004);
    expect((await inj(fin1, 'POST', `/api/invoices/${b4}/advances/not-now`, { note: '' })).statusCode).toBe(400);
    expect((await inj(fin1, 'POST', `/api/invoices/${b4}/advances/not-now`, { note: 'Advance is for the next PO' })).statusCode).toBe(200);
    await syncWork(pool);
    expect((await pool.query(`SELECT count(*)::int n FROM work_item WHERE work_type='ADVANCE_APPLY' AND entity_id=$1 AND status='OPEN'`, [b4])).rows[0].n).toBe(0);
  });
});

/** A GSTR-2B Excel laid out like the GST portal's download: Read me, B2B (two header rows), B2B-CDNR. */
async function gstr2b(rows: { gstin: string; num: string; date: string; taxable: number; igst?: number; cgst?: number; sgst?: number; itc?: string }[], cdnr: any[] = []) {
  const wb = new ExcelJS.Workbook();
  const rm = wb.addWorksheet('Read me');
  rm.addRow(['Goods and Services Tax - GSTR-2B']); rm.addRow([]); rm.addRow(['Financial Year', '2026-27']); rm.addRow(['Tax Period', 'November']);
  rm.addRow(['GSTIN', dkGstin]); rm.addRow(['Legal Name', 'DORF KETAL CHEMICALS INDIA PRIVATE LIMITED']);
  const b = wb.addWorksheet('B2B');
  b.addRow(['Taxable inward supplies received from registered persons']); b.addRow([]); b.addRow([]); b.addRow([]);
  b.addRow(['GSTIN of supplier', 'Trade/Legal name', 'Invoice Details', '', '', '', 'Place of supply', 'Supply Attract Reverse Charge', 'Taxable Value (₹)', 'Tax Amount', '', '', '',
    'GSTR-1/IFF/GSTR-5 Period', 'GSTR-1/IFF/GSTR-5 Filing Date', 'ITC Availability', 'Reason', 'Applicable % of Tax Rate', 'Source', 'IRN', 'IRN Date']);
  b.addRow(['', '', 'Invoice number', 'Invoice type', 'Invoice Date', 'Invoice Value(₹)', '', '', '', 'Integrated Tax(₹)', 'Central Tax(₹)', 'State/UT Tax(₹)', 'Cess(₹)']);
  for (const r of rows) b.addRow([r.gstin, 'SUPPLIER', r.num, 'Regular', r.date, r.taxable + (r.igst ?? 0) + (r.cgst ?? 0) + (r.sgst ?? 0), 'Maharashtra', 'No', r.taxable,
    r.igst ?? 0, r.cgst ?? 0, r.sgst ?? 0, 0, 'Nov-2026', '11-12-2026', r.itc ?? 'Yes', '', '', 'e-Invoice', '', '']);
  const c = wb.addWorksheet('B2B-CDNR');
  c.addRow(['Debit/Credit notes (Original)']); c.addRow([]); c.addRow([]); c.addRow([]);
  c.addRow(['GSTIN of supplier', 'Trade/Legal name', 'Credit note/Debit note details', '', '', '', '', 'Place of supply', 'Supply Attract Reverse Charge', 'Taxable Value (₹)', 'Tax Amount', '', '', '', 'GSTR-1/IFF/GSTR-5 Period', 'GSTR-1/IFF/GSTR-5 Filing Date', 'ITC Availability', 'Reason']);
  c.addRow(['', '', 'Note number', 'Note type', 'Note Supply type', 'Note date', 'Note Value (₹)', '', '', '', 'Integrated Tax(₹)', 'Central Tax(₹)', 'State/UT Tax(₹)', 'Cess(₹)']);
  for (const r of cdnr) c.addRow([r.gstin, 'SUPPLIER', r.num, r.type ?? 'Credit Note', 'Regular', r.date, r.value, 'Maharashtra', 'No', r.taxable, 0, r.cgst, r.sgst, 0, 'Nov-2026', '11-12-2026', 'Yes', '']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('v47 GSTR-2B and the GST hold (D19, A1)', () => {
  let m1: number; let m2: number; let m3: number; let m4: number; let up: any;
  it('reads the GST portal\'s Excel (header on two rows, Read me with GSTIN and period, credit notes)', async () => {
    const x = await parse2b(await gstr2b([{ gstin: gst('27'), num: 'INV/0001', date: '10-11-2026', taxable: 10000, cgst: 900, sgst: 900 }],
      [{ gstin: gst('27'), num: 'CN-9', date: '12-11-2026', value: 1180, taxable: 1000, cgst: 90, sgst: 90 }]));
    expect(x.gstin).toBe(dkGstin);
    expect(x.rows).toHaveLength(2);
    expect(x.rows[0]).toMatchObject({ supplierGstin: gst('27'), docType: 'INVOICE', docNum: 'INV/0001', docDate: '2026-11-10', taxable: 10000, cgst: 900, sgst: 900, itcAvailable: true });
    expect(x.rows[1]).toMatchObject({ docType: 'CREDIT_NOTE', docNum: 'CN-9', docDate: '2026-11-12', taxable: 1000 });
    expect(normDocNum('inv/0001')).toBe(normDocNum('INV-0001')); expect(normDocNum('00123')).toBe('123');
  });
  it('upload by the Tax team; match: matched, amount differs, not in 2B, ITC not available; duplicates kept once', async () => {
    m1 = await bill({ num: 'INV/0001', oracleId: 810001 }); await oraInv(810001, { due: '2026-11-20' });
    m2 = await bill({ num: 'INV/0002', oracleId: 810002 }); await oraInv(810002, { due: '2026-11-20' });
    m3 = await bill({ num: 'INV/0003', oracleId: 810003 }); await oraInv(810003, { due: '2099-11-20' });
    m4 = await bill({ num: 'INV/0004', oracleId: 810004 });
    const buf = await gstr2b([{ gstin: gst('27'), num: 'INV0001', date: '10-11-2026', taxable: 10000, cgst: 900, sgst: 900 },
      { gstin: gst('27'), num: 'INV/0002', date: '10-11-2026', taxable: 10000, cgst: 500, sgst: 500 },
      { gstin: gst('27'), num: 'INV/0004', date: '10-11-2026', taxable: 10000, cgst: 900, sgst: 900, itc: 'No' },
      { gstin: gst('29'), num: 'OTHER-1', date: '05-11-2026', taxable: 500, cgst: 45, sgst: 45 }]);
    const body = { dkGstin, period: '2026-11', file: { fileName: 'GSTR2B_Nov.xlsx', base64: buf.toString('base64') } };
    expect((await inj(fin1, 'POST', '/api/gstr2b/upload', body)).statusCode).toBe(403);
    expect((await inj(tax, 'POST', '/api/gstr2b/upload', { ...body, period: '2026-10' })).json().error).toMatch(/not .*2026-10|November/);
    const r = await inj(tax, 'POST', '/api/gstr2b/upload', { ...body, period: '2026-11' });
    expect(r.statusCode, r.body).toBe(200); up = r.json();
    expect(up.upload).toMatchObject({ rows: 4, new: 4, duplicates: 0 });
    const st = async (id: number) => (await pool.query(`SELECT status, diff_note FROM gst_match WHERE invoice_id=$1`, [id])).rows[0];
    expect((await st(m1)).status).toBe('MATCHED');
    expect(await st(m2)).toMatchObject({ status: 'AMOUNT_DIFFERS' }); expect((await st(m2)).diff_note).toMatch(/GST ₹1,000.00 in 2B, ₹1,800.00 on the bill/);
    expect((await st(m3)).status).toBe('NOT_IN_2B'); expect((await st(m4)).status).toBe('ITC_NOT_AVAILABLE');
    expect((await inj(tax, 'POST', '/api/gstr2b/upload', body)).json().error).toMatch(/uploaded already/);
    const nb = (await inj(tax, 'GET', '/api/gstr2b/no-bill')).json();
    expect(nb.map((x: any) => x.docNum)).toEqual(['OTHER-1']);
  });
  it('due soon and not in 2B: AP decides; held -> the read-back must show a held instalment of the GST', async () => {
    await pool.query(`UPDATE ora_invoice SET first_due_date=CURRENT_DATE + 3 WHERE invoice_id=810003`);
    await gstHoldTick(pool);
    expect((await pool.query(`SELECT hold_state FROM gst_match WHERE invoice_id=$1`, [m3])).rows[0].hold_state).toBe('TO_DECIDE');
    await syncWork(pool);
    expect((await pool.query(`SELECT owner_id, step FROM work_item WHERE work_type='GST_HOLD' AND entity_id=$1 AND status='OPEN'`, [m3])).rows[0]).toMatchObject({ owner_id: String(finId), step: 'DECIDE' });
    expect((await inj(fin1, 'POST', `/api/invoices/${m3}/gst/hold`, { decision: 'NOT_HELD' })).statusCode).toBe(400);
    expect((await inj(fin1, 'POST', `/api/invoices/${m3}/gst/hold`, { decision: 'HELD' })).statusCode).toBe(200);
    await gstHoldTick(pool); await syncWork(pool);
    expect((await pool.query(`SELECT step FROM work_item WHERE work_type='GST_HOLD' AND entity_id=$1 AND status='OPEN'`, [m3])).rows[0].step).toBe('CHECK');
    await pool.query(`INSERT INTO ora_pay_sched(invoice_id, payment_num, org_id, gross_amount, amount_remaining, hold_flag, payment_status_flag) VALUES (810003,1,722,10000,10000,'N','N'), (810003,2,722,1800,1800,'Y','N')`);
    await gstHoldTick(pool); await syncWork(pool);
    expect((await pool.query(`SELECT held_seen_at IS NOT NULL AS seen FROM gst_match WHERE invoice_id=$1`, [m3])).rows[0].seen).toBe(true);
    expect((await pool.query(`SELECT count(*)::int n FROM work_item WHERE work_type='GST_HOLD' AND entity_id=$1 AND status='OPEN'`, [m3])).rows[0].n).toBe(0);
    // the supplier sees it in plain words
    expect((await pool.query(`SELECT status, hold_state FROM gst_match WHERE invoice_id=$1`, [m3])).rows[0]).toMatchObject({ status: 'NOT_IN_2B', hold_state: 'HELD' });
  });
  it('in 2B later: AP releases; the read-back confirms', async () => {
    const buf = await gstr2b([{ gstin: gst('27'), num: 'INV/0003', date: '10-11-2026', taxable: 10000, cgst: 900, sgst: 900 }]);
    const r = await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin, period: '2026-12', file: { fileName: 'GSTR2B_Dec.xlsx', base64: buf.toString('base64') } });
    // the Read me of the test file says November: the period must match the file
    expect(r.statusCode).toBe(400);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any); wb.getWorksheet('Read me')!.getCell('B4').value = 'December';
    const buf2 = Buffer.from(await wb.xlsx.writeBuffer());
    expect((await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin, period: '2026-12', file: { fileName: 'GSTR2B_Dec.xlsx', base64: buf2.toString('base64') } })).statusCode).toBe(200);
    await gstHoldTick(pool); await syncWork(pool);
    expect((await pool.query(`SELECT hold_state FROM gst_match WHERE invoice_id=$1`, [m3])).rows[0].hold_state).toBe('TO_RELEASE');
    expect((await pool.query(`SELECT count(*)::int n FROM work_item WHERE work_type='GST_RELEASE' AND entity_id=$1 AND status='OPEN'`, [m3])).rows[0].n).toBe(1);
    expect((await inj(fin1, 'POST', `/api/invoices/${m3}/gst/release`, {})).statusCode).toBe(200);
    await pool.query(`UPDATE ora_pay_sched SET hold_flag='N' WHERE invoice_id=810003`);
    await gstHoldTick(pool);
    expect((await pool.query(`SELECT hold_state FROM gst_match WHERE invoice_id=$1`, [m3])).rows[0].hold_state).toBe('RELEASED');
  });
  it('paid in full while not in 2B: the AP user, the reporting manager and the AP Manager are told; My work until AP records the follow-up', async () => {
    const p = await bill({ num: 'INV/0009', oracleId: 810009 }); await oraInv(810009, { paid: 11800, remaining: 0, flag: 'Y', due: '2026-11-20' });
    await match2b(pool);
    await pool.query(`DELETE FROM mail_outbox`);
    await gstHoldTick(pool);
    // v48d (4.19 E72): recorded at once, mailed in the one daily list (19:00 IST)
    expect((await pool.query(`SELECT count(*)::int n FROM mail_outbox WHERE subject LIKE 'Paid while not in GSTR-2B%'`)).rows[0].n).toBe(0);
    const { paidNotIn2bDigest } = await import('../src/lib/gstr2b.js');
    expect(await paidNotIn2bDigest(pool, new Date(Date.UTC(2030, 0, 5, 14, 0)))).toBe(3);
    const to = (await pool.query(`SELECT to_address FROM mail_outbox WHERE subject LIKE 'Paid while not in GSTR-2B%' ORDER BY 1`)).rows.map(r => r.to_address);
    expect(to).toEqual(['apm@dorfketal.com', 'boss47@dorfketal.com', 'fin1@dorfketal.com']);
    await syncWork(pool);
    expect((await pool.query(`SELECT owner_id FROM work_item WHERE work_type='GST_PAID_NOT_IN_2B' AND entity_id=$1 AND status='OPEN'`, [p])).rows[0].owner_id).toBe(String(finId));
    expect((await inj(fin1, 'POST', `/api/invoices/${p}/gst/paid-ack`, { note: 'Supplier asked to file GSTR-1 for November' })).statusCode).toBe(200);
    await gstHoldTick(pool); await syncWork(pool);
    expect((await pool.query(`SELECT count(*)::int n FROM work_item WHERE work_type='GST_PAID_NOT_IN_2B' AND entity_id=$1 AND status='OPEN'`, [p])).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT count(*)::int n FROM mail_outbox WHERE subject LIKE 'Paid while not in GSTR-2B%'`)).rows[0].n).toBe(3);   // once
  });
  it('the Tax team sees the results; AP cannot upload', async () => {
    const m = (await inj(tax, 'GET', '/api/gstr2b/match')).json();
    expect(m.find((x: any) => x.invoiceNum === 'INV/0002').status).toBe('AMOUNT_DIFFERS');
    expect((await inj(fin1, 'GET', `/api/invoices/${m3}/gst`)).json().gst.schedules).toHaveLength(2);
  });
});

describe('v47 reconciliation (ITGC A5)', () => {
  it('per OU and day, and the exceptions: stuck, Oracle error, amount differs, Oracle invoice without a portal bill', async () => {
    const s = await bill({ num: 'REC-1', status: 'POSTING' });
    await pool.query(`UPDATE invoice SET oracle_log=$2 WHERE id=$1`, [s, JSON.stringify([{ at: new Date(Date.now() - 30 * 3600_000).toISOString(), step: 'LOAD', status: 'OK', message: 'x' }])]);
    const e = await bill({ num: 'REC-2', status: 'ORACLE_ERROR' });
    await pool.query(`UPDATE invoice SET oracle_log=$2 WHERE id=$1`, [e, JSON.stringify([{ at: new Date().toISOString(), step: 'WAIT_IMPORT', status: 'ERROR', message: 'Payables import: REJECTED (INVALID PAY METHOD)' }])]);
    const d = await bill({ num: 'REC-3', oracleId: 820003 }); await oraInv(820003, { amount: 9999 });
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, source, invoice_amount, ora_created) VALUES (820099, 722, 'ORPHAN-1', 'DK_AP_PORTAL', 100, now() - interval '2 days')`);
    const x = await reconExceptions(pool, [722]);
    const kinds = (n: string) => x.filter(y => y.invoiceNum === n).map(y => y.kind);
    expect(kinds('REC-1')).toEqual(['STUCK']); expect(kinds('REC-2')).toEqual(['ORACLE_ERROR']); expect(kinds('REC-3')).toEqual(['AMOUNT_DIFFERS']);
    expect(kinds('ORPHAN-1')).toEqual(['NO_PORTAL_BILL']);
    expect(x.find(y => y.invoiceNum === 'REC-2')!.detail).toMatch(/INVALID PAY METHOD/);
    const r = (await inj(apm, 'GET', '/api/recon/daily')).json();
    expect(r.days.find((y: any) => y.orgId === 722).sent).toBeGreaterThan(0);
  });
});

describe('v47 Stores contacts and Flag to buyer (3.49 / 3.50)', () => {
  it('the Stores contacts master gives the GRN-fix e-mail (2nd owner when the 1st is away)', async () => {
    const s1 = await makeUser('stores1@dorfketal.com', ['REQUESTER']); const s2 = await makeUser('stores2@dorfketal.com', ['REQUESTER']);
    await pool.query(`INSERT INTO stores_contact(org_id, location, owner1_login, owner2_login) VALUES (722, 'Taloja', 'stores1@dorfketal.com', 'stores2@dorfketal.com')`);
    expect(await storesContact(pool, 722, 'Taloja')).toBe('stores1@dorfketal.com');
    await pool.query(`INSERT INTO delegation(user_id, delegate_id, from_date, to_date, status) VALUES ($1,$2,CURRENT_DATE - 1, CURRENT_DATE + 1, 'ACTIVE')`, [s1, s2]);
    expect(await teamEmail(pool, null, 'STORES', 722, 0, 'Taloja')).toBe('stores2@dorfketal.com');
    expect(await teamEmail(pool, null, 'TAX', 722, 0, 'Taloja')).toBe('stores2@dorfketal.com');   // v48d (4.19 E49): receipt tax goes to Stores
  });
  it('AP flags a GST rate issue to the PO buyer; My work until closed', async () => {
    const b = await bill({ kind: 'PO', num: 'PO-BILL-47', po: '4500047', poHeader: 47047, status: 'AP_REVIEW' });
    expect((await inj(fin1, 'POST', `/api/invoices/${b}/buyer-flags`, { issue: 'GST_RATE', note: 'x' })).statusCode).toBe(400);
    const r = await inj(fin1, 'POST', `/api/invoices/${b}/buyer-flags`, { issue: 'GST_RATE', note: 'PO line 1 has 12%, the bill and HSN 3824 need 18%' });
    expect(r.statusCode, r.body).toBe(200); expect(r.json().buyer_email).toBe('buyer.one@dorfketal.com');
    expect((await pool.query(`SELECT subject FROM mail_outbox WHERE to_address='buyer.one@dorfketal.com' ORDER BY id DESC LIMIT 1`)).rows[0].subject).toMatch(/GST rate on PO 4500047/);
    await syncWork(pool);
    expect((await pool.query(`SELECT count(*)::int n FROM work_item WHERE work_type='BUYER_FLAG' AND entity_id=$1 AND status='OPEN'`, [b])).rows[0].n).toBe(1);
    expect((await inj(fin1, 'POST', `/api/buyer-flags/${r.json().id}/close`, { note: 'Buyer revised PO to 18%' })).statusCode).toBe(200);
    await syncWork(pool);
    expect((await pool.query(`SELECT count(*)::int n FROM work_item WHERE work_type='BUYER_FLAG' AND entity_id=$1 AND status='OPEN'`, [b])).rows[0].n).toBe(0);
  });
});
describe('v47b old advances: no individual mails, one weekly consolidated mail to the AP Manager (3.64)', () => {
  it('an overdue advance paid before the portal mails neither AP nor the supplier one by one; Monday brings one digest with an Excel file', async () => {
    await pool.query(`INSERT INTO ora_open_prepay(invoice_id, org_id, invoice_num, vendor_id, invoice_amount, amount_paid, gl_date, left_to_apply, source)
                      VALUES (900009, 722, 'OLD-ADV-9', 5113947, 7000, 7000, CURRENT_DATE - 200, 7000, 'Manual Invoice Entry')`);
    await pool.query(`DELETE FROM mail_outbox`); await pool.query(`DELETE FROM advance_reminder`);
    const d = new Date(); const toMon = (8 - new Date(d.getTime() + 330 * 60_000).getUTCDay()) % 7 || 7;
    const tue = new Date(d.getTime() + (toMon + 1) * 86_400_000), mon = new Date(d.getTime() + toMon * 86_400_000);
    await advanceReminderTick(pool, tue);
    const sent = (await pool.query(`SELECT to_address, subject, body FROM mail_outbox ORDER BY id`)).rows;
    expect(sent.filter(m => /OLD-ADV-9|Old advances/.test(m.subject + m.body))).toHaveLength(0);
    expect(sent.filter(m => m.to_address === 'adv47@example.com')).toHaveLength(0);
    expect(await oldAdvanceDigest(pool, tue)).toBe(0);            // not the digest day
    expect(await oldAdvanceDigest(pool, mon)).toBe(1);            // one AP Manager
    const m = (await pool.query(`SELECT subject, body FROM mail_outbox WHERE to_address='apm@dorfketal.com' AND subject LIKE 'Old advances past their date%'`)).rows;
    expect(m).toHaveLength(1);
    expect(m[0].body).toMatch(/ADVANCE TEST 47 PVT LTD \(.*\): 1 advance\(s\), ₹ 7,000\.00/);   // v48d (4.19): ₹ 999,999,999.00
    expect(m[0].body).toMatch(/\[attached: DK_old_advances_\d{4}-\d{2}-\d{2}\.xlsx\]/);   // v48d (4.19 E68): Excel, not CSV
    expect(await oldAdvanceDigest(pool, mon)).toBe(0);            // once a day
    expect((await pool.query(`SELECT count(*)::int n FROM mail_outbox WHERE to_address='adv47@example.com'`)).rows[0].n).toBe(0);
  });
});
/** v47e: the consolidated GSTR-2B report as Dorf Ketal downloads it (one sheet, every DK GSTIN and month, Invoice Key). */
async function consolidated2b(rows: any[]) {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Sheet1');
  const H = ['Return Period', 'Recipient GSTIN', 'Supplier GSTIN', 'Supplier Name', 'Document Type', 'Supply Type', 'Document Number', 'Document Date', 'Taxable Value ', 'Tax Rate',
    'IGST Amount', 'CGST Amount', 'SGST Amount', 'CESS Amount', 'Invoice Value', 'POS', 'Original Document Number', 'Original Document Date', 'Reverse Charge Flag',
    'ITC Availability', 'Reason for ITC Unavailability', 'IMS Action', 'UniqueID', 'Invoice Key', 'Table Type'];
  ws.addRow(H);
  for (const r of rows) {
    const k = `${r.key ?? (r.type === 'C' ? 'CR' : r.type === 'D' ? 'DR' : 'INV')}|${r.dk}|${r.sup}|${r.date}|${r.num}`;
    ws.addRow([r.period, r.dk, r.sup, 'TEST SUPPLIER', r.type, '', r.num, r.date, r.taxable, 0, 0, r.cgst ?? 0, r.sgst ?? 0, 0, r.taxable + (r.cgst ?? 0) + (r.sgst ?? 0), '27',
      r.orig ?? '', r.origDate ?? '', 'N', r.itc ?? 'Y', '', 'N', `U${r.num}${r.period}`, k, r.table ?? (r.type === 'C' || r.type === 'D' ? 'CDN' : 'B2B')]);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
describe('v47e GSTR-2B consolidated report (3.68): Invoice Key, amendments, credit notes, no-GST documents, ISD GSTIN', () => {
  it('one upload for every GSTIN and month; kept once per Invoice Key; an amendment replaces the document; re-upload updates only what changed', async () => {
    const sup = gst('27');
    const c1 = await bill({ num: 'CON-1', date: '2026-09-05' });
    const c2 = await bill({ num: 'CON-2', date: '2026-09-06', gst: 0 });                    // SEZ without payment: no GST
    const c3 = await bill({ num: 'CON-3', date: '2026-09-07' });                            // amended in October
    const base = [
      { period: '092026', dk: dkGstin, sup, type: 'R', num: 'CON-1', date: '2026-09-05', taxable: 10000, cgst: 900, sgst: 900 },
      { period: '102026', dk: dkGstin, sup, type: 'C', num: 'CON-1', date: '2026-10-09', taxable: -10000, cgst: -900, sgst: -900 },   // credit note, same number
      { period: '092026', dk: dkGstin, sup, type: 'SEWOP', num: 'CON-2', date: '2026-09-06', taxable: 10000 },
      { period: '092026', dk: dkGstin, sup, type: 'R', num: 'CON-3', date: '2026-09-07', taxable: 5000, cgst: 450, sgst: 450 },
      { period: '102026', dk: dkGstin, sup, type: 'R', num: 'CON-3', date: '2026-09-07', taxable: 10000, cgst: 900, sgst: 900, key: 'RNV', table: 'B2BA', orig: 'CON-3', origDate: '2026-09-07' },
      { period: '102026', dk: '27AAACD3819P3Z9', sup, type: 'R', num: 'ISD-1', date: '2026-10-01', taxable: 100, cgst: 9, sgst: 9 },                // ISD: GSTR-6A
      { period: '102026', dk: '29AAACD3819P1ZX', sup, type: 'R', num: 'UNK-1', date: '2026-10-01', taxable: 100, cgst: 9, sgst: 9 },               // not in the master
    ];
    const buf = await consolidated2b(base);
    const p = await parse2b(buf);
    expect(p.layout).toBe('CONSOLIDATED'); expect(p.rows).toHaveLength(7);
    expect(p.rows[1]).toMatchObject({ docType: 'CREDIT_NOTE', taxable: -10000, period: '2026-10', dkGstin, docKey: `CR|${dkGstin}|${sup}|2026-10-09|CON-1` });
    const setup = (await inj(tax, 'GET', '/api/gstr2b/setup')).json();
    expect(setup.gstins.map((g: any) => g.gstin)).not.toContain('27AAACD3819P3Z9');
    const file = (b: Buffer, n: string) => ({ fileName: n, base64: b.toString('base64') });
    expect((await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin: '27AAACD3819P3Z9', file: file(buf, 'c.xlsx') })).json().error).toMatch(/ISD GSTIN.*6A/);
    const r = await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin: 'ALL', file: file(buf, 'GSTR-2B Consolidated Report upto Oct-26.xlsx') });
    expect(r.statusCode, r.body).toBe(200);
    const u = r.json().upload;
    expect(u).toMatchObject({ layout: 'CONSOLIDATED', rows: 7, new: 5, skipped: 2, amended: 1, periods: ['2026-09', '2026-10'] });
    expect(u.skipNote).toMatch(/ISD GSTIN/); expect(u.skipNote).toMatch(/not in the location master/);
    expect(u.gstins).toContain(dkGstin); expect(u.gstins).not.toContain('27AAACD3819P3Z9');
    const st = async (id: number) => (await pool.query(`SELECT m.status, m.diff_note, r.doc_type, r.table_type FROM gst_match m LEFT JOIN gstr2b_row r ON r.id=m.row_id WHERE m.invoice_id=$1`, [id])).rows[0];
    expect(await st(c1)).toMatchObject({ status: 'MATCHED', doc_type: 'INVOICE' });                 // not its credit note of the same number
    expect(await st(c2)).toMatchObject({ status: 'MATCHED' });                                       // no GST: presence only
    expect(await st(c3)).toMatchObject({ status: 'MATCHED', table_type: 'B2BA' }); expect((await st(c3)).diff_note).toMatch(/As amended in 2B 2026-10/);
    expect((await pool.query(`SELECT count(*)::int n FROM gstr2b_row WHERE doc_num='CON-3' AND amended_by IS NOT NULL`)).rows[0].n).toBe(1);
    const nb = (await inj(tax, 'GET', '/api/gstr2b/no-bill')).json().map((x: any) => `${x.docType} ${x.docNum}`);
    expect(nb).toContain('CREDIT_NOTE CON-1'); expect(nb).not.toContain('INVOICE CON-3');
    // the GST portal's own file cannot be uploaded as All
    expect((await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin: 'ALL', file: file(await gstr2b([{ gstin: sup, num: 'X1', date: '10-11-2026', taxable: 1, cgst: 0, sgst: 0 }]), 'p.xlsx') })).json().error).toMatch(/pick that GSTIN/);
    // a later report: the same documents again, CON-1 changed -> 1 updated, the rest unchanged
    const later = base.map(x => x.num === 'CON-1' && x.type === 'R' ? { ...x, taxable: 10500 } : x);
    const r2 = (await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin: 'ALL', file: file(await consolidated2b(later), 'upto Nov.xlsx') })).json().upload;
    expect(r2).toMatchObject({ new: 0, updated: 1, duplicates: 4 });
    expect(await st(c1)).toMatchObject({ status: 'AMOUNT_DIFFERS' });
    const log = (await pool.query(`SELECT change_log FROM gstr2b_row WHERE doc_key=$1`, [`INV|${dkGstin}|${sup}|2026-09-05|CON-1`])).rows[0].change_log;
    expect(log[0].changes[0]).toMatchObject({ field: 'taxable', now: 10500 });
    // no hold task on a bill without GST
    await pool.query(`UPDATE gst_match SET status='NOT_IN_2B' WHERE invoice_id=$1`, [c2]);
    await pool.query(`UPDATE invoice SET oracle_invoice_id=820002 WHERE id=$1`, [c2]); await oraInv(820002, { due: '2026-01-01' });
    await gstHoldTick(pool);
    expect((await pool.query(`SELECT hold_state FROM gst_match WHERE invoice_id=$1`, [c2])).rows[0].hold_state).toBe('NONE');
  });
});
describe('v47f GSTR-2B link by hand (3.69 point 1): Tax team only, with a reason; Match again keeps it; Unlink', () => {
  it('links a bill to a 2B row the portal could not pair, keeps it on rematch, refuses a second bill on the same row, unlinks', async () => {
    const sup = gst('27');
    const l1 = await bill({ num: 'ABC/77', date: '2026-10-15' }); const l2 = await bill({ num: 'ABC/78', date: '2026-10-15' });
    const buf = await consolidated2b([{ period: '102026', dk: dkGstin, sup, type: 'R', num: 'XYZ-77', date: '2026-10-16', taxable: 10000, cgst: 900, sgst: 900 }]);
    expect((await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin: 'ALL', file: { fileName: 'upto Oct v47f.xlsx', base64: buf.toString('base64') } })).statusCode).toBe(200);
    const st = async (id: number) => (await pool.query(`SELECT status, diff_note, manual_row, row_id FROM gst_match WHERE invoice_id=$1`, [id])).rows[0];
    expect((await st(l1)).status).toBe('NOT_IN_2B');
    expect((await inj(fin1, 'GET', `/api/gstr2b/link-rows/${l1}`)).statusCode).toBe(403);             // AP cannot link
    const lr = (await inj(tax, 'GET', `/api/gstr2b/link-rows/${l1}`)).json();
    expect(lr.rows[0]).toMatchObject({ docNum: 'XYZ-77', period: '2026-10', taxable: 10000 });
    const rowId = lr.rows[0].id;
    expect((await inj(tax, 'GET', `/api/gstr2b/link-bills/${rowId}`)).json().bills.map((b: any) => b.invoiceId)).toEqual(expect.arrayContaining([l1, l2]));
    expect((await inj(tax, 'POST', '/api/gstr2b/link', { invoiceId: l1, rowId, reason: '' })).statusCode).toBe(400);
    const ok = (await inj(tax, 'POST', '/api/gstr2b/link', { invoiceId: l1, rowId, reason: 'Supplier filed it as XYZ-77 in GSTR-1' })).json();
    expect(ok.status).toBe('MATCHED'); expect(ok.diff_note).toMatch(/Linked by hand by .* – Supplier filed it as XYZ-77/);
    await match2b(pool);
    expect(await st(l1)).toMatchObject({ status: 'MATCHED', manual_row: true, row_id: String(rowId) });
    expect((await inj(tax, 'POST', '/api/gstr2b/link', { invoiceId: l2, rowId, reason: 'try a second bill' })).json().error).toMatch(/already the match of/);
    const m = (await inj(tax, 'GET', '/api/gstr2b/match')).json().find((x: any) => x.invoiceId === l1);
    expect(m).toMatchObject({ manual: true, linkNote: 'Supplier filed it as XYZ-77 in GSTR-1', in2b: { docNum: 'XYZ-77', period: '2026-10', docType: 'INVOICE' } });
    expect((await inj(tax, 'POST', '/api/gstr2b/unlink', { invoiceId: l1, reason: 'no' })).statusCode).toBe(400);
    expect((await inj(tax, 'POST', '/api/gstr2b/unlink', { invoiceId: l1, reason: 'Linked to the wrong row' })).json().status).toBe('NOT_IN_2B');
    expect(await st(l1)).toMatchObject({ manual_row: false });
    const acts = (await pool.query(`SELECT action FROM audit_event WHERE entity='invoice' AND entity_key=$1 ORDER BY id`, [String(l1)])).rows.map(r => r.action);
    expect(acts).toEqual(expect.arrayContaining(['GSTR2B_LINKED_BY_HAND', 'GSTR2B_UNLINKED']));
  });
});
void PW;
