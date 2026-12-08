// v42 Indexer: e-mailed invoice uploaded, read, fields confirmed, supplier linked, bill created through the supplier path;
// import invoice (R7) confirmed for AP; duplicate file refused; reject needs a reason; supplier cannot use it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { gstinCheckDigit } from '../src/lib/kyc.js';
import { freshApp, makeUser, signIn } from './helpers.js';

const PAN = 'ZZZCD0015K';
const gst = (st: string) => { const g = st + PAN + '1Z'; return g + gstinCheckDigit(g); };
const pdf = (n: string) => ({ fileName: `${n}.pdf`, mime: 'application/pdf', base64: Buffer.from(`%PDF-1.4\n% ${n}\n%%EOF`).toString('base64') });
let app: FastifyInstance; let idx: string; let sup: string; let gstSite: number; let caseId: number; let apprId: number; let taloja: any;

const done = async (itemId: number, result: any, sources: any = {}) => {
  const rid = (await pool.query(`SELECT reading_id FROM index_item WHERE id=$1`, [itemId])).rows[0].reading_id;
  await pool.query(`UPDATE doc_reading SET status='DONE', result=$2, sources=$3, checks='[]' WHERE id=$1`, [rid, JSON.stringify(result), JSON.stringify(sources)]);
};

beforeAll(async () => {
  app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json) ON CONFLICT DO NOTHING`, [ou]);
  await makeUser('sudha@dorfketal.com', ['INDEXER']);
  const supId = await makeUser('mail-sup@example.com', ['SUPPLIER'], 'SUPPLIER');
  apprId = await makeUser('appr2@dorfketal.com', ['APPROVER']);
  caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, app_user_id, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE','MAILED TRANSPORT PVT LTD','mail-sup@example.com','{722}','x','x','x',$1,$2,5113900,'33950',$3) RETURNING id`, [apprId, supId, PAN])).rows[0].id);
  gstSite = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered',$2,'27','THANE') RETURNING id`, [caseId, gst('27')])).rows[0].id);
  await pool.query(`INSERT INTO supplier_oracle_site(case_id, gst_site_id, org_id, site_code, tds_section, vendor_site_id, oracle_status) VALUES ($1,$2,722,'THANE-194C','Sec. 194(C)',5809500,'DONE')`, [caseId, gstSite]);
  taloja = (await pool.query(`SELECT id, dk_gstin FROM ou_location WHERE org_id=722 AND inv_org_id=726`)).rows[0];
  idx = await signIn(app, 'sudha@dorfketal.com'); sup = await signIn(app, 'mail-sup@example.com');
});
afterAll(async () => { await app.close(); });
const call = (method: any, url: string, payload?: any, c = idx) => app.inject({ method, url, payload, headers: { cookie: c } });

describe('v42 Indexer', () => {
  let a: number, b: number;
  it('upload: one item per file; the same file twice is refused; suppliers have no access', async () => {
    const r = await call('POST', '/api/indexer/items', { file: pdf('a'), source: 'EMAIL', mailFrom: 'bills@mailed.example', mailSubject: 'Freight bill' });
    expect(r.statusCode).toBe(200); a = r.json().id; expect(r.json().ref).toMatch(/^EMI-\d{6}$/); expect(r.json().status).toBe('READING');
    expect((await call('POST', '/api/indexer/items', { file: pdf('a') })).statusCode).toBe(400);
    b = (await call('POST', '/api/indexer/items', { file: pdf('b') })).json().id;
    expect((await call('GET', '/api/indexer/items', undefined, sup)).statusCode).toBe(403);
  });

  it('after reading: to index, R4 fields flagged, supplier found by GSTIN', async () => {
    await done(a, { seller_name: 'Mailed Transport', seller_gstin: gst('27'), buyer_gstin: taloja.dk_gstin, invoice_number: 'MT/0091', invoice_date: '2026-11-10',
      taxable_amount: 1000, cgst: 90, sgst: 90, total_amount: 1180, currency: 'INR', lines: [{ description: 'Freight', amount: 1000, quantity: 1, gst_rate_percent: 18, sales_doc_no: 'DOM/1' }] },
      { invoice_number: 'QR', invoice_date: 'QR', seller_gstin: 'QR', buyer_gstin: 'QR', total_amount: 'QR' });
    const v = (await call('GET', `/api/indexer/items/${a}`)).json();
    expect(v.status).toBe('TO_INDEX');
    expect(v.fields.filter((f: any) => f.needs).map((f: any) => f.key)).toEqual(['taxable', 'gst']);
    expect(v.candidates[0]).toMatchObject({ id: caseId, how: 'GSTIN' });
    expect(v.checks.find((c: any) => c.check.startsWith('Invoice total')).result).toBe('PASS');
  });

  it('link the supplier and create the bill through the supplier path', async () => {
    expect((await call('GET', `/api/indexer/items/${a}/setup`)).statusCode).toBe(400);
    expect((await call('PUT', `/api/indexer/items/${a}/supplier`, { caseId })).statusCode).toBe(200);
    const s = (await call('GET', `/api/indexer/items/${a}/setup`)).json();
    expect(s.gstSites[0].id).toBe(gstSite);
    const draft = { docType: 'Tax Invoice', invoiceNum: 'MT/0091', invoiceDate: '2026-11-10', supGstSiteId: gstSite, ouLocationId: Number(taloja.id), reverseCharge: false, roundOff: 0,
      requesterId: apprId, fieldSources: { invoiceNum: 'QR', invoiceDate: 'QR', supplierGstin: 'QR', dkGstin: 'QR', total: 'QR' }, confirmedFields: [],
      lines: [{ description: 'Freight', hsnSac: '996511', qty: 1, rate: 1000, gstType: 'CGST+SGST', gstRate: 18, salesDocNo: 'DOM/1' }] };
    const bad = await call('POST', `/api/indexer/items/${a}/submit`, { draft });
    expect(bad.statusCode).toBe(400);   // taxable / GST not confirmed (R4)
    const r = await call('POST', `/api/indexer/items/${a}/submit`, { draft: { ...draft, confirmedFields: ['taxable', 'gst'] } });
    if (r.statusCode !== 200) throw new Error(r.body);
    const inv = (await pool.query(`SELECT source, index_item_id, case_id, reading_id FROM invoice WHERE id=$1`, [r.json().id])).rows[0];
    expect(inv).toMatchObject({ source: 'EMAIL', index_item_id: String(a), case_id: String(caseId) });
    const v = (await call('GET', `/api/indexer/items/${a}`)).json();
    expect(v.status).toBe('SENT'); expect(v.portalRef).toMatch(/^B/);
    // the supplier sees the bill raised from its e-mail
    expect((await call('GET', '/api/supplier/invoices', undefined, sup)).json().some((x: any) => x.invoice_num === 'MT/0091')).toBe(true);
  });

  it('import (R7): confirmed for AP; required fields enforced; duplicate invoice number flagged', async () => {
    await done(b, { seller_name: 'Acme Chemicals GmbH', supplier_country: 'Germany', invoice_number: 'MT/0091', invoice_date: '2026-11-01', total_amount: 5400, currency: 'EUR', is_import: true });
    const v = (await call('GET', `/api/indexer/items/${b}`)).json();
    expect(v.isImport).toBe(true);
    expect(v.fields.filter((f: any) => f.required).map((f: any) => f.key)).toEqual(['supplierName', 'supplierCountry', 'invoiceNum', 'invoiceDate', 'currency', 'total', 'poNumber']);
    expect(v.checks.find((c: any) => c.area === 'Duplicates').result).toBe('FAIL');
    expect((await call('POST', `/api/indexer/items/${b}/confirm`, { fields: { supplierName: 'Acme Chemicals GmbH' } })).statusCode).toBe(400);
    const ok = await call('POST', `/api/indexer/items/${b}/confirm`, { fields: { supplierName: 'Acme Chemicals GmbH', supplierCountry: 'Germany', invoiceNum: 'AC-77', invoiceDate: '2026-11-01',
      currency: 'EUR', total: '5400', poNumber: '4500999' } });
    expect(ok.statusCode).toBe(200);
    expect((await call('GET', '/api/indexer/items?status=NOT_IN_PORTAL')).json().items[0].confirmed.poNumber).toBe('4500999');
  });

  it('reject needs a reason', async () => {
    const c = (await call('POST', '/api/indexer/items', { file: pdf('c') })).json().id;
    expect((await call('POST', `/api/indexer/items/${c}/reject`, {})).statusCode).toBe(400);
    expect((await call('POST', `/api/indexer/items/${c}/reject`, { note: 'Not an invoice: delivery challan' })).statusCode).toBe(200);
  });
});
