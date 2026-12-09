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
    expect(r.statusCode).toBe(200); a = r.json().id; expect(r.json().ref).toMatch(/^EM\d{8}$/); expect(r.json().status).toBe('READING');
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
    // v47f (3.69 point 3): the same rule as the invoice screen - taxable / GST add up to the printed total and match the lines, so ✓ Verified, nothing to look at
    expect(v.fields.filter((f: any) => f.needs).map((f: any) => f.key)).toEqual([]);
    expect(v.fields.filter((f: any) => f.verified).map((f: any) => f.key)).toEqual(expect.arrayContaining(['taxable', 'gst', 'total']));
    expect(v.toLook).toBe(0);
    expect(v.candidates[0]).toMatchObject({ id: caseId, how: 'GSTIN' });
    expect(v.checks.find((c: any) => c.check.startsWith('Invoice total')).result).toBe('PASS');
  });

  it('link the supplier and create the bill through the supplier path', async () => {
    // v46j (3.44 point 6): one GSTIN match - linked by the portal when the item was opened
    expect((await call('GET', `/api/indexer/items/${a}`)).json()).toMatchObject({ caseId, supplierBy: 'AUTO_GSTIN' });
    expect((await call('PUT', `/api/indexer/items/${a}/supplier`, { caseId })).statusCode).toBe(200);
    const s = (await call('GET', `/api/indexer/items/${a}/setup`)).json();
    expect(s.gstSites[0].id).toBe(gstSite);
    const draft = { docType: 'Tax Invoice', invoiceNum: 'MT/0091', invoiceDate: '2026-11-10', supGstSiteId: gstSite, ouLocationId: Number(taloja.id), reverseCharge: false, roundOff: 0,
      requesterId: apprId, fieldSources: { invoiceNum: 'QR', invoiceDate: 'QR', supplierGstin: 'QR', dkGstin: 'QR', total: 'QR' }, confirmedFields: [],
      lines: [{ description: 'Freight', hsnSac: '996511', qty: 1, rate: 1000, gstType: 'CGST+SGST', gstRate: 18, salesDocNo: 'DOM/1' }] };
    // v47e (3b): amounts that add up and match the lines need no tick - so a line that does not match the printed amounts makes the bad case
    const bad = await call('POST', `/api/indexer/items/${a}/submit`, { draft: { ...draft, lines: [{ ...draft.lines[0], rate: 999 }] } });
    expect(bad.statusCode).toBe(400);   // taxable / GST not confirmed (R4)
    const r = await call('POST', `/api/indexer/items/${a}/submit`, { draft: { ...draft, confirmedFields: ['taxable', 'gst'] } });
    if (r.statusCode !== 200) throw new Error(r.body);
    const inv = (await pool.query(`SELECT source, index_item_id, case_id, reading_id FROM invoice WHERE id=$1`, [r.json().id])).rows[0];
    expect(inv).toMatchObject({ source: 'EMAIL', index_item_id: String(a), case_id: String(caseId) });
    const v = (await call('GET', `/api/indexer/items/${a}`)).json();
    expect(v.status).toBe('SENT'); expect(v.portalRef).toMatch(/^IN\d{8}$/);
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

describe('v47e Indexer: two sources agree (3b), Save kept on the queue item (5 / 6)', () => {
  let e: number;
  const draft = (o: any = {}) => ({ docType: 'Tax Invoice', invoiceNum: 'MT/0200', invoiceDate: '2026-11-12', supGstSiteId: gstSite, ouLocationId: Number(taloja.id), reverseCharge: false, roundOff: 0,
    requesterId: apprId, readingId: o.readingId, fieldSources: { invoiceNum: 'TEXT+AI', invoiceDate: 'TEXT+AI', supplierGstin: 'AI', dkGstin: 'AI', taxable: 'AI', gst: 'AI', total: 'AI', ...(o.src ?? {}) },
    confirmedFields: [], docsOnInvoice: ['Lorry receipt (LR) / consignment note'],
    lines: [{ description: 'Freight', hsnSac: '996511', qty: 1, rate: 1000, gstType: 'CGST+SGST', gstRate: 18 }], ...o.d });
  it('fields read the same by the PDF text and the AI, GSTINs of the master and amounts that add up need no tick', async () => {
    e = (await call('POST', '/api/indexer/items', { file: pdf('e'), source: 'EMAIL' })).json().id;
    await done(e, { seller_name: 'Mailed Transport', seller_gstin: gst('27'), buyer_gstin: taloja.dk_gstin, invoice_number: 'MT/0200', invoice_date: '2026-11-12',
      taxable_amount: 1000, cgst: 90, sgst: 90, total_amount: 1180, currency: 'INR', lines: [{ description: 'Freight', amount: 1000, quantity: 1, gst_rate_percent: 18 }] },
      { invoice_number: 'TEXT+AI', invoice_date: 'TEXT+AI', seller_gstin: 'AI', buyer_gstin: 'AI', taxable_amount: 'AI', total_amount: 'AI' });
    const v = (await call('GET', `/api/indexer/items/${e}`)).json(); expect(v.caseId).toBe(caseId);
    const rid = v.readingId;
    const pv = (await call('POST', `/api/indexer/items/${e}/preview`, { draft: draft({ readingId: rid }) })).json();
    expect(Object.keys(pv.verified).sort()).toEqual(['dkGstin', 'gst', 'invoiceDate', 'invoiceNum', 'supplierGstin', 'taxable', 'total']);
    expect(pv.checks.find((c: any) => c.check === 'Fields confirmed against the image').result).toBe('PASS');
    // typed over, or the lines no longer give the printed total: a tick is needed again
    const pv2 = (await call('POST', `/api/indexer/items/${e}/preview`, { draft: draft({ readingId: rid, src: { invoiceNum: 'TYPED' }, d: { invoiceNum: 'MT/0201',
      lines: [{ description: 'Freight', hsnSac: '996511', qty: 1, rate: 1100, gstType: 'CGST+SGST', gstRate: 18 }] } }) })).json();
    expect(pv2.verified.invoiceNum).toBeUndefined(); expect(pv2.verified.total).toBeUndefined();
    expect(pv2.checks.find((c: any) => c.check === 'Fields confirmed against the image').message).toMatch(/Invoice number.*Taxable value.*GST amount.*Invoice total/);
  });
  it('Save keeps the values and ticks on the item: "Saved – in progress", no longer "To index"; reopening brings them back', async () => {
    const before = (await call('GET', '/api/indexer/items')).json().counts;
    const data = { d: draft({ d: { invoiceNum: 'MT/0200-X' } }), confirmed: ['taxable', 'gst'], init: { invoiceNum: 'MT/0200' } };
    expect((await call('PUT', `/api/indexer/items/${e}/saved`, { data })).statusCode).toBe(200);
    expect((await call('PUT', `/api/indexer/items/${e}/saved`, { data })).statusCode).toBe(200);   // one saved copy, replaced
    const after = (await call('GET', '/api/indexer/items')).json();
    expect(after.counts.SAVED).toBe(1); expect(after.counts.TO_INDEX ?? 0).toBe((before.TO_INDEX ?? 0) - 1);
    expect(after.items.find((x: any) => x.id === e)).toMatchObject({ status: 'TO_INDEX', savedBy: expect.any(String) });
    expect((await call('GET', '/api/indexer/items?status=SAVED')).json().items.map((x: any) => x.id)).toEqual([e]);
    expect((await call('GET', '/api/indexer/items?status=TO_INDEX')).json().items.map((x: any) => x.id)).not.toContain(e);
    const v = (await call('GET', `/api/indexer/items/${e}`)).json();
    expect(v.saved.data).toMatchObject({ confirmed: ['taxable', 'gst'], d: { invoiceNum: 'MT/0200-X', docsOnInvoice: ['Lorry receipt (LR) / consignment note'] } });
    expect((await call('PUT', `/api/indexer/items/${e}/saved`, { data }, sup)).statusCode).toBe(403);
  });
});

describe('v47f Indexer list = invoice screen (3.69 points 3 / 4 / 5)', () => {
  it('the list counts only fields not from the QR, not ✓ Verified and not ticked (saved ticks too); the supplier is linked when the reading is done', async () => {
    const f = (await call('POST', '/api/indexer/items', { file: pdf('f1'), source: 'EMAIL' })).json().id;
    // the AI's own number differs from the PDF text: not two sources; amounts do not add up: still to look
    await done(f, { seller_name: 'Mailed Transport', seller_gstin: gst('27'), buyer_gstin: taloja.dk_gstin, invoice_number: 'MT/0300', invoice_date: '2026-11-14',
      taxable_amount: 1000, cgst: 90, sgst: 90, total_amount: 1200, currency: 'INR', lines: [{ description: 'Freight', amount: 1000, quantity: 1, gst_rate_percent: 18 }] },
      { invoice_number: 'TEXT', invoice_date: 'TEXT', seller_gstin: 'AI', buyer_gstin: 'AI', taxable_amount: 'AI', total_amount: 'AI' });
    await pool.query(`UPDATE doc_reading SET ai_result=$2 WHERE id=(SELECT reading_id FROM index_item WHERE id=$1)`, [f, JSON.stringify({ invoice_number: 'MT/0300', invoice_date: '2026-11-15' })]);
    const row = () => call('GET', '/api/indexer/items').then(r => r.json().items.find((x: any) => x.id === f));
    let x = await row();
    expect(x.caseId).toBe(caseId); expect(x.supplierBy).toBe('AUTO_GSTIN');                     // linked without opening the item
    const look = (y: any) => y.fields.filter((r: any) => r.needs).map((r: any) => r.key);
    // number: PDF text = AI's own value (✓ Verified); date: they differ; GSTINs of the master: ✓ Verified; amounts do not add up
    expect(look(x)).toEqual(['invoiceDate', 'taxable', 'gst', 'total']); expect(x.toLook).toBe(4);
    // ticks saved on the item count as done
    await call('PUT', `/api/indexer/items/${f}/saved`, { data: { d: { invoiceNum: 'MT/0300', invoiceDate: '2026-11-14', supGstSiteId: gstSite, ouLocationId: Number(taloja.id), roundOff: 0,
      lines: [{ description: 'Freight', qty: 1, rate: 1000, gstType: 'CGST+SGST', gstRate: 18 }] }, confirmed: ['invoiceDate', 'total'] } });
    x = await row(); expect(look(x)).toEqual(['taxable', 'gst']); expect(x.toLook).toBe(2);
    expect((await call('GET', `/api/indexer/items/${f}`)).json().toLook).toBe(2);                 // the item says the same
  });
  it('GSTR-2B as the second source: the supplier filed the same number, date and taxable value', async () => {
    const g = (await call('POST', '/api/indexer/items', { file: pdf('g1'), source: 'EMAIL' })).json().id;
    await done(g, { seller_name: 'Mailed Transport', seller_gstin: gst('27'), buyer_gstin: taloja.dk_gstin, invoice_number: 'MT-0400', invoice_date: '2026-11-16',
      taxable_amount: 2000, cgst: 180, sgst: 180, total_amount: 2360, currency: 'INR', lines: [{ description: 'Freight', amount: 2000, quantity: 1, gst_rate_percent: 18 }] },
      { invoice_number: 'AI', invoice_date: 'AI', seller_gstin: 'AI', buyer_gstin: 'AI', taxable_amount: 'AI', total_amount: 'AI' });
    const before = (await call('GET', '/api/indexer/items')).json().items.find((x: any) => x.id === g);
    expect(before.fields.filter((r: any) => r.needs).map((r: any) => r.key)).toEqual(['invoiceNum', 'invoiceDate']);
    const uid = (await pool.query(`SELECT id FROM app_user ORDER BY id LIMIT 1`)).rows[0].id;
    const up = Number((await pool.query(`INSERT INTO gstr2b_upload(file_name, sha256, uploaded_by) VALUES ('t.xlsx','x',$1) RETURNING id`, [uid])).rows[0].id);
    await pool.query(`INSERT INTO gstr2b_row(upload_id, dk_gstin, doc_key, period, supplier_gstin, doc_type, doc_num, doc_num_norm, doc_date, taxable, igst, cgst, sgst, itc_available)
      VALUES ($1,$2,'T|1','2026-11',$3,'INVOICE','MT/0400','MT0400','2026-11-16',2000,0,180,180,true)`, [up, String(taloja.dk_gstin).toUpperCase(), gst('27')]);
    const after = (await call('GET', '/api/indexer/items')).json().items.find((x: any) => x.id === g);
    expect(after.toLook).toBe(0);
    expect(after.fields.find((r: any) => r.key === 'invoiceNum').verified).toMatch(/GSTR-2B/);
  });
  it('Read again puts the item back to reading; the supplier link stays', async () => {
    const h = (await call('POST', '/api/indexer/items', { file: pdf('h1'), source: 'EMAIL' })).json().id;
    await done(h, { seller_name: 'Mailed Transport', seller_gstin: gst('27'), invoice_number: 'MT/0500', invoice_date: '2026-11-17' });
    await call('GET', '/api/indexer/items');
    expect((await call('POST', `/api/indexer/items/${h}/reread`, {}, sup)).statusCode).toBe(403);
    expect((await call('POST', `/api/indexer/items/${h}/reread`, {})).statusCode).toBe(200);
    const r = (await pool.query(`SELECT i.status, i.case_id, d.status AS rs, d.reread_note FROM index_item i JOIN doc_reading d ON d.id=i.reading_id WHERE i.id=$1`, [h])).rows[0];
    expect(r).toMatchObject({ status: 'READING', case_id: String(caseId), rs: 'QUEUED' }); expect(r.reread_note).toMatch(/again by user/);
    expect((await call('POST', `/api/indexer/items/${h}/reread`, {})).statusCode).toBe(400);    // being read already
  });
});
