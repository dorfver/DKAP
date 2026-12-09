// v42: invoice submitted from a reading (R4 confirm ticks, PO number, DK internal reference, line references), product sold on a
// freight line from the DK sales document (V21 / V22, split by line value), employee on a travel line, duplicate warnings,
// and the split sent to Oracle as one line per product with its share of the GST.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { splitAmount } from '../src/lib/glsplit.js';
import { gstinCheckDigit } from '../src/lib/kyc.js';
import { freshApp, makeUser, signIn } from './helpers.js';

let lastPayload: any = null; const selects: string[] = [];
setOracleSource({
  async select(sql: string, binds?: any) {
    selects.push(sql);
    if (sql.includes('xxdk_ap_portal_sales_doc_v')) return String(binds?.n).toUpperCase() === 'DOM/26121183' ? [{ doc_type: 'GST_INVOICE', delivery_id: 7258441 }] : [];
    if (sql.includes('xxdk_ap_portal_sales_bl_v')) return [{ business_line: 'Refinery', currency: 'INR', value_inr: 60000 }, { business_line: 'Fuel Additives', currency: 'INR', value_inr: 40000 }];
    return [];
  },
  async call(plsql, binds) {
    const proc = plsql.match(/xxdk_ap_portal_pkg\.(\w+)/)![1];
    if (proc === 'load_invoice') { lastPayload = JSON.parse(String(binds.payload)); return { request_id: 501, status: 'S', message: 'ok' }; }
    throw new Error('unexpected ' + proc);
  },
});

const PAN = 'ZZZCD0014K';
const gst = (st: string) => { const g = st + PAN + '1Z'; return g + gstinCheckDigit(g); };
const PDFB = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF');
let app: FastifyInstance; let sup: string; let appr: string; let fin: string;
let supUserId: number, apprId: number, gstSite: number, taloja: number, readingId: number;

beforeAll(async () => {
  app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json)`, [ou]);
  supUserId = await makeUser('freight@example.com', ['SUPPLIER'], 'SUPPLIER');
  apprId = await makeUser('nitin@dorfketal.com', ['APPROVER']);
  await makeUser('apfin@dorfketal.com', ['AP_FINANCE']);
  await pool.query(`INSERT INTO employee(code, name, unit, seg_company, seg_product, seg_client, seg_cost_centre, seg_location) VALUES
                    ('P00203','Niteen Gaikwad','Taloja','11','1321','1201','203','103'), ('P00999','Nitin Jagtap','Taloja','11','9951','1201','301','103') ON CONFLICT DO NOTHING`);
  await pool.query(`UPDATE app_user SET employee_code='P00999' WHERE id=$1`, [apprId]);
  await pool.query(`INSERT INTO business_line_map(business_line, product_code) VALUES ('Refinery','1101'), ('Fuel Additives','1311') ON CONFLICT (business_line) DO UPDATE SET product_code=EXCLUDED.product_code`);
  const caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, app_user_id, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE','TEST FREIGHT LINES','freight@example.com','{722}','x','x','x',$1,$2,5113800,'33900',$3) RETURNING id`, [apprId, supUserId, PAN])).rows[0].id);
  gstSite = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered',$2,'27','THANE') RETURNING id`, [caseId, gst('27')])).rows[0].id);
  await pool.query(`INSERT INTO supplier_oracle_site(case_id, gst_site_id, org_id, site_code, tds_section, vendor_site_id, oracle_status) VALUES ($1,$2,722,'THANE-194C','Sec. 194(C)',5809400,'DONE')`, [caseId, gstSite]);
  await pool.query(`INSERT INTO approval_matrix(org_id, supplier_number, supplier_name, expense_type, natural_account, product, client, cost_centre, approver1_name, approver1_email, source)
                    VALUES (722,'33900','TEST FREIGHT LINES','FREIGHT OUTWARD','624214','BY_PRODUCT','1201','000','Nitin Jagtap','nitin@dorfketal.com','test')`);
  taloja = Number((await pool.query(`SELECT id FROM ou_location WHERE org_id=722 AND inv_org_id=726`)).rows[0].id);
  readingId = Number((await pool.query(`INSERT INTO doc_reading(purpose, owner_id, file_name, mime, size_bytes, sha256, content, status, result, sources)
     VALUES ('INVOICE',$1,'wow.pdf','application/pdf',$2,$3,$4,'DONE','{}','{"invoiceNum":"QR","invoiceDate":"QR","supplierGstin":"QR","dkGstin":"QR","total":"QR"}') RETURNING id`,
    [supUserId, PDFB.length, createHash('sha256').update(PDFB).digest('hex'), PDFB])).rows[0].id);
  sup = await signIn(app, 'freight@example.com'); appr = await signIn(app, 'nitin@dorfketal.com'); fin = await signIn(app, 'apfin@dorfketal.com');
});
afterAll(async () => { await app.close(); setOracleSource(null); });

const today = new Date().toISOString().slice(0, 10);
const draft = (over: any = {}) => ({ docType: 'Tax Invoice', invoiceNum: 'WT/26-27/0718', invoiceDate: today, supGstSiteId: gstSite, ouLocationId: taloja,
  reverseCharge: false, roundOff: 0, requesterId: apprId, readingId, poNumber: '4500123', dkInternalRef: 'Sudha M/26-27/0138',
  fieldSources: { invoiceNum: 'QR', invoiceDate: 'QR', supplierGstin: 'QR', dkGstin: 'QR', total: 'QR' }, confirmedFields: [],
  lines: [{ description: 'Freight Taloja to JNPT', hsnSac: '996511', qty: 1, rate: 10000, gstType: 'CGST+SGST', gstRate: 18, salesDocNo: 'DOM/26121183', lrNo: 'LR-5521', vehicleNo: 'MH46AB1234' },
          { description: 'Driver stay, Niteen', hsnSac: '996311', qty: 1, rate: 1000, gstType: 'CGST+SGST', gstRate: 18, employeeCode: 'p00203' }], ...over });
const post = (c: string, url: string, payload: any, method: 'POST' | 'PUT' = 'POST') => app.inject({ method, url, payload, headers: { cookie: c } });

describe('v42 – reading, line references, product sold', () => {
  it('splitAmount keeps the total exact', () => {
    expect(splitAmount(100, [1, 1, 1])).toEqual([33.34, 33.33, 33.33]);
    expect(splitAmount(10000, [60000, 40000])).toEqual([6000, 4000]);
  });

  it('R4: fields not from the QR must be ticked; QR fields are not asked', async () => {
    const pv = (await post(sup, '/api/supplier/invoices/preview', { draft: draft() })).json();
    const c = pv.checks.find((x: any) => x.check === 'Fields confirmed against the image');
    expect(c.result).toBe('FAIL'); expect(c.message).toMatch(/Taxable value, GST amount/); expect(c.message).not.toMatch(/Invoice number/);
    // the reading's file counts as the invoice copy
    expect(pv.checks.find((x: any) => x.check === 'Invoice copy').result).toBe('PASS');
    const ok = (await post(sup, '/api/supplier/invoices/preview', { draft: draft({ confirmedFields: ['taxable', 'gst'] }) })).json();
    expect(ok.checks.find((x: any) => x.check === 'Fields confirmed against the image').result).toBe('PASS');
  });

  let id: number;
  it('submit keeps the PO number, DK reference and line references; the reading file is the invoice copy', async () => {
    const r = await post(sup, '/api/supplier/invoices', { draft: draft({ confirmedFields: ['taxable', 'gst'] }) });
    expect(r.statusCode).toBe(200);
    id = r.json().id;
    expect(r.json()).toMatchObject({ poNumber: '4500123', dkInternalRef: 'Sudha M/26-27/0138', readingId, total: 12980 });
    expect(r.json().lines[0]).toMatchObject({ salesDocNo: 'DOM/26121183', lrNo: 'LR-5521' });
    expect(r.json().lines[1].employeeCode).toBe('P00203');
    expect(r.json().docs[0].file_name).toBe('wow.pdf');
  });

  it('accounting is saved at submission (proposed, split by product), listed for AP and used line by line in the provision', async () => {
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.lines.map((l: any) => l.acctStatus)).toEqual(['PROPOSED', 'PROPOSED']);
    expect(v.savedParts.map((p: any) => [p.amount, p.account.split('.')[2]])).toEqual([[6000, '1101'], [4000, '1311']]);
    expect(v.lines[1].glAccount.split('.').slice(2, 5)).toEqual(['1321', '1201', '203']);
    const q = (await app.inject({ method: 'GET', url: '/api/accounting-pending', headers: { cookie: fin } })).json();
    expect(q.find((x: any) => x.id === id)).toMatchObject({ pending: 0, proposed: 2, status: 'PENDING_APPROVAL' });
    // provision (still with the approver): one line per part, on the proposed accounts
    const pr = (await post(fin, '/api/provisions', { cutOff: today })).json();
    const mine = pr.lines.filter((l: any) => Number(l.invoice_id) === id);
    expect(mine.map((l: any) => [l.line_ref, l.acct_status, Number(l.amount)])).toEqual([['line 1 part 1', 'PROPOSED', 6000], ['line 1 part 2', 'PROPOSED', 4000], ['line 2', 'PROPOSED', 1000]]);
    expect(pr.exceptions).toBe(0);
    // strict setting (later): proposed accounts become exceptions
    await pool.query(`UPDATE setting SET value='true' WHERE key='provision_requires_final_accounting'`);
    expect((await app.inject({ method: 'GET', url: `/api/provisions/${pr.id}`, headers: { cookie: fin } })).json().exceptions).toBe(3);
    await pool.query(`UPDATE setting SET value='false' WHERE key='provision_requires_final_accounting'`);
    await pool.query(`UPDATE provision_run SET cut_off='2000-01-31' WHERE id=$1`, [pr.id]);   // v45: runs are never deleted; moved out of the way
    // AP can finalise while the bill is still with the approver
    const c = await post(fin, `/api/invoices/${id}/coding`, { vendorSiteId: 5809400, lines: [{ lineNo: 2, glAccount: v.lines[1].glAccount }] }, 'PUT');
    expect(c.statusCode).toBe(200);
    expect(c.json().lines.map((l: any) => l.acctStatus)).toEqual(['PROPOSED', 'FINAL']);
    // 0 in cost centre is refused as final
    const z = v.lines[1].glAccount.split('.'); z[4] = '000';
    expect((await post(fin, `/api/invoices/${id}/coding`, { vendorSiteId: 5809400, lines: [{ lineNo: 2, glAccount: z.join('.') }] }, 'PUT')).json().lines[1].acctStatus).toBe('PENDING');
    await post(fin, `/api/invoices/${id}/coding`, { vendorSiteId: 5809400, lines: [{ lineNo: 2, glAccount: v.lines[1].glAccount }] }, 'PUT');
  });

  it('a second bill for the same DK sales document or LR is warned', async () => {
    const pv = (await post(sup, '/api/supplier/invoices/preview', { draft: draft({ invoiceNum: 'WT/26-27/0719', confirmedFields: ['taxable', 'gst'] }) })).json();
    const w = pv.checks.filter((x: any) => x.area === 'Duplicates' && x.result === 'WARN').map((x: any) => x.check);
    expect(w).toEqual(expect.arrayContaining(['Line 1 DK sales document', 'Line 1 LR number', 'Same amount within 7 days']));
  });

  it('AP sees the product split from V21/V22 and the employee account; the split goes to Oracle with its GST share', async () => {
    expect((await post(appr, `/api/invoices/${id}/approve`, {})).json().status).toBe('AP_REVIEW');
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    const l1 = v.lineProposals.find((x: any) => x.lineNo === 1), l2 = v.lineProposals.find((x: any) => x.lineNo === 2);
    expect(l1.parts.map((p: any) => [p.amount, p.account.split('.')[2]])).toEqual([[6000, '1101'], [4000, '1311']]);
    expect(l1.salesLookup.deliveries).toEqual([7258441]);
    expect(l2.parts[0].account.split('.').slice(2, 5)).toEqual(['1321', '1201', '203']);
    const coding = await post(fin, `/api/invoices/${id}/coding`, { vendorSiteId: 5809400, lines: [
      { lineNo: 1, parts: l1.parts }, { lineNo: 2, glAccount: l2.parts[0].account }] }, 'PUT');
    expect(coding.statusCode).toBe(200);
    expect(coding.json().savedParts.length).toBe(2);
    // a split that does not add up is refused
    expect((await post(fin, `/api/invoices/${id}/coding`, { vendorSiteId: 5809400, lines: [{ lineNo: 1, parts: [{ amount: 5000, account: l1.parts[0].account }, { amount: 100, account: l1.parts[1].account }] }] }, 'PUT')).statusCode).toBe(400);
    const sent = await post(fin, `/api/invoices/${id}/send`, {});
    if (sent.statusCode !== 200) throw new Error(sent.body);
    expect(lastPayload.lines.map((l: any) => [l.amount, l.account.split('.')[2]])).toEqual([[6000, '1101'], [4000, '1311'], [1000, '1321']]);
    const gstOf = (l: any) => l.taxes.reduce((a: number, t: any) => a + t.amount, 0);
    expect(gstOf(lastPayload.lines[0]) + gstOf(lastPayload.lines[1])).toBeCloseTo(1800, 2);
    expect(gstOf(lastPayload.lines[0])).toBeCloseTo(1080, 2);
    expect(selects.some(s => s.includes('xxdk_ap_portal_sales_bl_v'))).toBe(true);
  });
});
