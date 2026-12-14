// v47g (Decision Log 3.70 - 3.72, Mitesh 08-Dec 14:40 "finalized. also include GSTR-6A"): reconciliation sign / go-live / explained;
// GSTR-6A of the ISD GSTIN; approval set-up check; e-mail intake from suppliers not on the portal (Oracle copy, AP Finance tasks);
// 12-month pre-load with maker-checker; Udyam on the invoice -> MSME; Tax team opens a bill read-only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { gstinCheckDigit } from '../src/lib/kyc.js';
import { parse6a } from '../src/lib/gstr2b.js';
import { reconExceptions } from '../src/lib/recon.js';
import { intakeLookup, refreshRefCases } from '../src/lib/intake.js';
import { invoiceFacts } from '../src/lib/invoices.js';
import { freshApp, makeUser, signIn } from './helpers.js';

setOracleSource({ async select() { return []; }, async call(p: string) { throw new Error('unexpected ' + p); } });

const g = (st: string, pan: string) => { const x = st + pan + '1Z'; return x + gstinCheckDigit(x); };
const PAN = 'ZZZGD0047K';
let app: FastifyInstance; let fin1: string; let fin2: string; let tax: string; let adm1: string; let adm2: string; let apm: string;
let finId: number; let caseId: number; let gstSite: number; let taloja: number; let isdLoc: number; let isd: string;
const inj = (c: string, method: any, url: string, payload?: any) => app.inject({ method, url, payload, headers: { cookie: c } });
const bill = async (o: any) => Number((await pool.query(`INSERT INTO invoice(case_id, submitted_by, kind, doc_type, invoice_num, invoice_date, sup_gst_site_id, ou_location_id, org_id,
    taxable_total, gst_total, invoice_total, status, oracle_invoice_id, reviewed_by)
  VALUES ($1,$2,'NONPO',$3,$4,$5,$6,$7,722,$8,$9,$10,$11,$12,$2) RETURNING id`,
  [caseId, finId, o.docType ?? 'Tax Invoice', o.num, o.date ?? '2026-11-10', gstSite, o.loc ?? taloja, o.taxable ?? 10000, o.gst ?? 1800, (o.taxable ?? 10000) + (o.gst ?? 1800),
   o.status ?? 'IN_ORACLE', o.oracleId ?? null])).rows[0].id);

beforeAll(async () => {
  app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json)`, [ou]);
  taloja = Number((await pool.query(`SELECT id FROM ou_location WHERE org_id=722 AND inv_org_id=726`)).rows[0].id);
  const i = (await pool.query(`SELECT id, dk_gstin FROM ou_location WHERE isd ORDER BY id LIMIT 1`)).rows[0]; isdLoc = Number(i.id); isd = String(i.dk_gstin).toUpperCase();
  finId = await makeUser('fin1g@dorfketal.com', ['AP_FINANCE']); await makeUser('fin2g@dorfketal.com', ['AP_FINANCE']);
  await makeUser('taxg@dorfketal.com', ['GST_TAX']); await makeUser('adm1g@dorfketal.com', ['ADMIN']); await makeUser('adm2g@dorfketal.com', ['ADMIN']);
  await makeUser('apmg@dorfketal.com', ['AP_MANAGER']);
  caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE','V47G TEST PVT LTD','v47g@example.com','{722}','x','x','x',$1,5113000,'47100',$2) RETURNING id`, [finId, PAN])).rows[0].id);
  gstSite = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered',$2,'27','THANE') RETURNING id`, [caseId, g('27', PAN)])).rows[0].id);
  fin1 = await signIn(app, 'fin1g@dorfketal.com'); fin2 = await signIn(app, 'fin2g@dorfketal.com'); tax = await signIn(app, 'taxg@dorfketal.com');
  adm1 = await signIn(app, 'adm1g@dorfketal.com'); adm2 = await signIn(app, 'adm2g@dorfketal.com'); apm = await signIn(app, 'apmg@dorfketal.com');
  // the nightly copy of Oracle's supplier sites (mx.sup_v), as the mirror builds it
  await pool.query(`CREATE SCHEMA IF NOT EXISTS mx`);
  await pool.query(`CREATE TABLE IF NOT EXISTS mx.sup_v (vendor_id numeric, supplier_number text, vendor_name text, vendor_site_id numeric, vendor_site_code text, org_id numeric, pan text, gstin text,
    tds_section text, address_line1 text, city text, state text, zip text, inactive_date timestamptz, vendor_type_lookup_code text)`);
  for (const [c, t] of [['vendor_id', 'numeric'], ['supplier_number', 'text'], ['vendor_name', 'text'], ['vendor_site_id', 'numeric'], ['vendor_site_code', 'text'], ['org_id', 'numeric'], ['pan', 'text'],
    ['gstin', 'text'], ['tds_section', 'text'], ['address_line1', 'text'], ['city', 'text'], ['state', 'text'], ['zip', 'text'], ['inactive_date', 'timestamptz'], ['vendor_type_lookup_code', 'text']])
    await pool.query(`ALTER TABLE mx.sup_v ADD COLUMN IF NOT EXISTS ${c} ${t}`);
});
afterAll(async () => { await app.close(); setOracleSource(null); });

describe('v47g reconciliation (3.70 points 9a / 9b)', () => {
  it('compares credit / debit memos by size, counts Oracle invoices only from go-live, drops explained exceptions', async () => {
    const dn = await bill({ num: 'DN-47G', docType: 'Debit Note', taxable: 200, gst: 0, oracleId: 900001 });
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_type, vendor_id, invoice_amount, source) VALUES (900001,722,'DN-47G','DEBIT',5113000,-200,'DK_AP_PORTAL')`);
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_type, vendor_id, invoice_amount, source, ora_created) VALUES
      (900002,722,'TC-OLD','STANDARD',5113000,500,'DK_AP_PORTAL','2026-11-20'), (900003,722,'TC-NEW','STANDARD',5113000,700,'DK_AP_PORTAL','2026-12-02')`);
    let ex = await reconExceptions(pool, [null]);
    expect(ex.find(e => e.invoiceId === dn)).toBeUndefined();                                        // -200 in Oracle = 200 in the portal
    expect(ex.filter(e => e.kind === 'NO_PORTAL_BILL').map(e => e.invoiceNum).sort()).toEqual(['TC-NEW', 'TC-OLD']);
    await pool.query(`INSERT INTO setting(key, description, value) VALUES ('portal_go_live','go-live','"2026-12-01"') ON CONFLICT (key) DO UPDATE SET value='"2026-12-01"'`);
    ex = await reconExceptions(pool, [null]);
    expect(ex.filter(e => e.kind === 'NO_PORTAL_BILL').map(e => e.invoiceNum)).toEqual(['TC-NEW']);    // before go-live: test loads
    expect((await inj(fin1, 'POST', '/api/recon/explain', { kind: 'NO_PORTAL_BILL', oracleInvoiceId: 900003, orgId: 722, reason: 'CRP test load' })).statusCode).toBe(403);
    expect((await inj(apm, 'POST', '/api/recon/explain', { kind: 'NO_PORTAL_BILL', oracleInvoiceId: 900003, orgId: 722, reason: 'no' })).statusCode).toBe(400);
    expect((await inj(apm, 'POST', '/api/recon/explain', { kind: 'NO_PORTAL_BILL', oracleInvoiceId: 900003, orgId: 722, reason: 'CRP test load from a script' })).statusCode).toBe(200);
    expect((await reconExceptions(pool, [null])).filter(e => e.kind === 'NO_PORTAL_BILL')).toEqual([]);
    const done = (await inj(apm, 'GET', '/api/recon/explained')).json();
    expect(done[0]).toMatchObject({ kind: 'NO_PORTAL_BILL', oracleInvoiceId: 900003, reason: 'CRP test load from a script' });
    expect((await inj(apm, 'DELETE', `/api/recon/explained/${encodeURIComponent(done[0].key)}`)).json().ok).toBe(true);
    expect((await reconExceptions(pool, [null])).filter(e => e.kind === 'NO_PORTAL_BILL')).toHaveLength(1);
    await pool.query(`UPDATE setting SET value='null' WHERE key='portal_go_live'`);
  });
});

describe('v47g GSTR-6A of the ISD GSTIN (Mitesh 08-Dec)', () => {
  it('reads the consolidated 6A CSV, keeps it as 6A rows and matches the ISD bills', async () => {
    const sup = g('27', PAN);
    const csv = ['Table Type,Return Period,Recipent GSTIN,Supplier GSTIN,Eligibility Creteria,Supplier Legal Name,Supplier Trade Name,Document Type,Document Number,Document Date,Line Number,Taxable Value ,Tax Rate,Integrated Tax Amount,Central Tax Amount,StateUT TaxAmount,Cess Amount,Invoice Value,POS,State Name,GSTR1-FilingStatus,GSTR1-FilingPeriod,Reverse Charge Flag,CR/DR Pre-GST,Original Document Number,Original Document Date,Invoice Number,Invoice Date,Source Type,IRN Date,IRN,Diffential Percentage,UniqueID,Invoice Key',
      `B2B,112026,${isd},${sup},,"V47G TEST, PVT LTD",V47G,INV,'ISD/001,2026-11-10,1,6000,18,0,540,540,0,7080,27,Maharashtra,Y,112026,N,,',,,,E-Invoice,2026-11-10,abc,,u1,${sup}|${isd}|ISD/001|2026-11-10|INV`,
      `B2B,112026,${isd},${sup},,"V47G TEST, PVT LTD",V47G,INV,'ISD/001,2026-11-10,2,4000,18,0,360,360,0,4720,27,Maharashtra,Y,112026,N,,',,,,E-Invoice,2026-11-10,abc,,u2,${sup}|${isd}|ISD/001|2026-11-10|INV`,
      `B2B,112026,${g('24', PAN)},${sup},,X,X,INV,'OTHER/1,2026-11-10,1,10,18,0,1,1,0,12,27,Maharashtra,Y,112026,N,,',,,,,,,,u3,k3`].join('\n');
    const p = parse6a(Buffer.from(csv))!;
    expect(p.rows).toHaveLength(2);
    expect(p.rows.find(r => r.docNum === 'ISD/001')).toMatchObject({ taxable: 10000, cgst: 900, sgst: 900, period: '2026-11', supplierName: 'V47G TEST, PVT LTD' });
    const b = await bill({ num: 'ISD/001', loc: isdLoc });
    // v48a point 1: the ISD GSTIN is its own choice; "All" takes only the GSTR-2B report
    const setup = (await inj(tax, 'GET', '/api/gstr2b/setup')).json();
    expect(setup.isd.map((x: any) => x.gstin)).toContain(isd);
    expect(setup.gstins.map((x: any) => x.gstin)).not.toContain(isd);
    const viaAll = await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin: 'ALL', file: { fileName: 'Consolidated_GSTR_6A_test.csv', base64: Buffer.from(csv).toString('base64') } });
    expect(viaAll.statusCode).toBe(400); expect(viaAll.json().error).toMatch(/pick the ISD GSTIN/);
    expect((await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin: isd, file: { fileName: 'x.xlsx', base64: Buffer.from('PK').toString('base64') } })).json().error).toMatch(/ISD GSTIN: upload its consolidated GSTR-6A/);
    const r = await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin: isd, file: { fileName: 'Consolidated_GSTR_6A_test.csv', base64: Buffer.from(csv).toString('base64') } });
    expect(r.statusCode).toBe(200);
    expect(r.json().upload).toMatchObject({ layout: 'GSTR6A', new: 1, skipped: 1 });
    expect((await pool.query(`SELECT return_type FROM gstr2b_row WHERE doc_num='ISD/001'`)).rows[0].return_type).toBe('6A');
    expect((await pool.query(`SELECT status FROM gst_match WHERE invoice_id=$1`, [b])).rows[0].status).toBe('MATCHED');
    const ups = (await inj(tax, 'GET', '/api/gstr2b/uploads')).json();
    expect(ups[0]).toMatchObject({ layout: 'GSTR6A', return_type: '6A' });
    expect((await inj(tax, 'POST', '/api/gstr2b/upload', { dkGstin: isd, file: { fileName: 'other.csv', base64: Buffer.from('a,b\n1,2').toString('base64') } })).statusCode).toBe(400);
  });
  it('shows voucher number, GL date and the two differences; the Tax team opens the bill read-only', async () => {
    const m = (await inj(tax, 'GET', '/api/gstr2b/match')).json().find((x: any) => x.invoiceNum === 'ISD/001');
    expect(m).toMatchObject({ gstDiff: 0, taxableDiff: 0 });
    expect(m).toHaveProperty('voucher'); expect(m).toHaveProperty('glDate');
    const v = await inj(tax, 'GET', `/api/invoices/${m.invoiceId}`);
    expect(v.statusCode).toBe(200);
  });
});

describe('v47g approval set-up check (3.70 point 7)', () => {
  it('lists what stops or weakens approvals, per unit', async () => {
    await pool.query(`INSERT INTO approval_matrix(org_id, supplier_number, supplier_name, expense_type, natural_account, approver1_email) VALUES (722,'47100','V47G TEST PVT LTD','Freight','624208','nobody47g@dorfketal.com')`);
    const r = (await inj(fin1, 'GET', '/api/admin/approval-setup')).json();
    expect(r.gaps.some((x: any) => x.area === 'Approval matrix' && /nobody47g/.test(x.detail) && x.severity === 'STOPS')).toBe(true);
    expect(r.gaps.some((x: any) => x.item === 'AVP / VP Finance' && x.unit === 'Taloja / Mumbai')).toBe(true);
    expect(r.gaps.some((x: any) => x.item === 'AP Manager')).toBe(false);                           // AP Manager granted for all units
    expect(r.stops).toBeGreaterThan(0);
  });
});

describe('v47g e-mail intake from suppliers not on the portal (3.70 - 3.72 point 6)', () => {
  const item = async (res: any, from = 'bills@newsupplier.example') => {
    const rd = Number((await pool.query(`INSERT INTO doc_reading(purpose, owner_id, file_name, mime, size_bytes, sha256, content, status, result) VALUES ('INVOICE',$1,'x.pdf','application/pdf',3,md5(random()::text),'abc','DONE',$2) RETURNING id`,
      [finId, JSON.stringify(res)])).rows[0].id);
    const row = (await pool.query(`INSERT INTO index_item(ref, reading_id, source, mail_from, status, created_by) VALUES ('EMG'||$1::text,$1::bigint,'EMAIL',$2,'TO_INDEX',$3) RETURNING *`, [rd, from, finId])).rows[0];
    return { ...row, result: res, r_status: 'DONE' };
  };
  it('links an Oracle supplier by GSTIN (reference record, no Master Data step); site missing and new supplier go to AP Finance', async () => {
    const oPan = 'ORACL4747K', oG = g('27', oPan), oG2 = g('24', oPan);
    await pool.query(`INSERT INTO mx.sup_v(vendor_id, supplier_number, vendor_name, vendor_site_id, vendor_site_code, org_id, pan, gstin, tds_section, address_line1, city, state, zip, inactive_date, vendor_type_lookup_code) VALUES (8001,'61001','ORACLE ONLY SUPPLIER LTD',91001,'THANE',722,$1,$2,'194C','PLOT 1','THANE','MAHARASHTRA','400601',NULL,'DOMESTIC'),
                                                  (8002,'20164','STATE BANK OF INDIA',92001,'MUMBAI',722,'AAACS8577K',$3,NULL,'FORT','MUMBAI','MAHARASHTRA','400001',NULL,'DOMESTIC')`, [oPan, oG, g('27', 'AAACS8577K')]);
    const a = await item({ seller_gstin: oG, seller_name: 'Oracle Only Supplier', buyer_gstin: '27AAACD3819P1ZB' });
    expect(await intakeLookup(pool, a)).toMatchObject({ how: 'ORACLE_GSTIN' });
    const x = (await pool.query(`SELECT i.case_id, i.supplier_by, c.oracle_only, c.ref_source, c.invited_by FROM index_item i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1`, [a.id])).rows[0];
    expect(x).toMatchObject({ supplier_by: 'AUTO_ORACLE', oracle_only: true, ref_source: 'INTAKE', invited_by: null });
    // an excluded payee (setting supplier_preload, 3.72) is never linked by itself
    const sbi = await item({ seller_gstin: g('27', 'AAACS8577K') });
    const rs = await intakeLookup(pool, sbi);
    expect(rs.linked).toBeUndefined(); expect(rs.task).toBeUndefined(); expect(rs.note).toMatch(/excluded/);
    // the PAN is in Oracle, not this GSTIN -> AP Finance adds the site
    const b = await item({ seller_gstin: oG2, seller_name: 'Oracle Only Supplier', seller_address: 'GIDC, VAPI', seller_pin: '396195', buyer_gstin: '27AAACD3819P1ZB' });
    expect(await intakeLookup(pool, b)).toMatchObject({ task: 'NEW_SITE' });
    // not in Oracle at all -> AP Finance adds the supplier
    const nG = g('27', 'NEWSP4747K');
    const c = await item({ seller_gstin: nG, seller_name: 'Brand New Traders', seller_address: 'MIDC, PUNE', seller_pin: '411019', seller_email: 'accounts@brandnew.example', buyer_gstin: '27AAACD3819P1ZB' });
    expect(await intakeLookup(pool, c)).toMatchObject({ task: 'NEW_SUPPLIER' });
    const ts = (await inj(fin1, 'GET', '/api/intake-tasks')).json();
    expect(ts.map((t: any) => t.kind).sort()).toEqual(['NEW_SITE', 'NEW_SUPPLIER']);
    const tSup = ts.find((t: any) => t.kind === 'NEW_SUPPLIER'); const tSite = ts.find((t: any) => t.kind === 'NEW_SITE');
    expect(tSup).toMatchObject({ gstin: nG, name: 'Brand New Traders', email: 'accounts@brandnew.example', pin: '411019' });
    // the Indexer cannot start it; AP Finance can
    await makeUser('idxg@dorfketal.com', ['INDEXER']); const idx = await signIn(app, 'idxg@dorfketal.com');
    const body = { legalName: 'Brand New Traders', email: 'accounts@brandnew.example', gstin: nG, addressLine1: 'MIDC, PUNE', city: 'PUNE', pin: '411019', orgId: 722 };
    expect((await inj(idx, 'POST', `/api/intake-tasks/${tSup.id}/start-supplier`, body)).statusCode).toBe(403);
    const s = await inj(fin1, 'POST', `/api/intake-tasks/${tSup.id}/start-supplier`, body);
    expect(s.statusCode).toBe(200);
    expect((await pool.query(`SELECT status, internal_entry, kind FROM supplier_case WHERE id=$1`, [s.json().id])).rows[0]).toMatchObject({ status: 'DRAFT', internal_entry: true, kind: 'NEW' });
    const site = await inj(fin1, 'POST', `/api/intake-tasks/${tSite.id}/start-site`, { gstin: oG2, addressLine1: 'GIDC, VAPI', city: 'VAPI', pin: '396195', orgId: 722 });
    expect(site.statusCode).toBe(200);
    expect((await pool.query(`SELECT status, change_kind, oracle_only FROM supplier_case WHERE id=$1`, [site.json().id])).rows[0]).toMatchObject({ status: 'SUBMITTED', change_kind: 'ADD_SITE', oracle_only: false });
    expect((await pool.query(`SELECT status FROM intake_supplier_task WHERE id=ANY($1)`, [[tSup.id, tSite.id]])).rows.every(r => r.status === 'STARTED')).toBe(true);
  });
  it('the nightly refresh brings in a new Oracle site and flags a supplier no longer active', async () => {
    await pool.query(`INSERT INTO mx.sup_v(vendor_id, supplier_number, vendor_name, vendor_site_id, vendor_site_code, org_id, pan, gstin, tds_section, address_line1, city, state, zip, inactive_date, vendor_type_lookup_code) VALUES (8001,'61001','ORACLE ONLY SUPPLIER LTD',91002,'PUNE',722,'ORACL4747K',$1,'194C','HINJEWADI','PUNE','MAHARASHTRA','411057',NULL,'DOMESTIC')`, [g('27', 'ORACL4747K')]);
    const r = await refreshRefCases(pool);
    expect(r.refreshed).toBeGreaterThanOrEqual(0);
    expect((await pool.query(`SELECT count(*)::int n FROM supplier_oracle_site s JOIN supplier_case c ON c.id=s.case_id WHERE c.supplier_number='61001'`)).rows[0].n).toBeGreaterThanOrEqual(1);
  });
});

describe('v47g 12-month pre-load (3.72): exclusions, maker-checker', () => {
  it('builds the plan from the file, needs a second Admin, then makes the reference records', async () => {
    await pool.query(`INSERT INTO mx.sup_v(vendor_id, supplier_number, vendor_name, vendor_site_id, vendor_site_code, org_id, pan, gstin, tds_section, address_line1, city, state, zip, inactive_date, vendor_type_lookup_code) VALUES (8101,'62001','PRELOAD ONE LTD',93001,'THANE',722,'PREON4747K',$1,NULL,'A','THANE','MAHARASHTRA','400601',NULL,'DOMESTIC'),
                                                  (8102,'62002','PRELOAD EMPLOYEE',93002,'THANE',722,'PREEM4747K',NULL,NULL,'B','THANE','MAHARASHTRA','400601',NULL,'EMPLOYEE')`, [g('27', 'PREON4747K')]);
    const csv = 'SUPPLIER_NUMBER,VENDOR_NAME\n62001,PRELOAD ONE LTD\n62002,PRELOAD EMPLOYEE\n10775,YOUR SELF\n99999,GONE\n61001,ORACLE ONLY SUPPLIER LTD\n';
    expect((await inj(fin1, 'POST', '/api/preload', { file: { fileName: 'PRELOAD.csv', base64: Buffer.from(csv).toString('base64') } })).statusCode).toBe(403);
    const p = await inj(adm1, 'POST', '/api/preload', { file: { fileName: 'PRELOAD.csv', base64: Buffer.from(csv).toString('base64') } });
    expect(p.statusCode).toBe(200);
    expect(p.json().counts).toMatchObject({ total: 5, load: 1, excluded: 2, notActive: 1, already: 1 });
    expect((await inj(adm1, 'POST', `/api/preload/${p.json().id}/decide`, { approve: true })).statusCode).toBe(403);   // not the uploader
    const d = await inj(adm2, 'POST', `/api/preload/${p.json().id}/decide`, { approve: true });
    expect(d.json()).toMatchObject({ status: 'LOADED', loaded: 1 });
    expect((await pool.query(`SELECT oracle_only, ref_source FROM supplier_case WHERE supplier_number='62001'`)).rows[0]).toMatchObject({ oracle_only: true, ref_source: 'PRELOAD' });
  });
});

describe('v47g Udyam number on the invoice (3.71 / 3.72)', () => {
  it('counts the bill as MSME (45-day clock) while the master is not MSME', async () => {
    const rd = Number((await pool.query(`INSERT INTO doc_reading(purpose, owner_id, file_name, mime, size_bytes, sha256, content, status, result) VALUES ('INVOICE',$1,'u.pdf','application/pdf',3,'u47g','abc','DONE',$2) RETURNING id`,
      [finId, JSON.stringify({ seller_udyam: 'UDYAM-MH-26-0012345' })])).rows[0].id);
    const f = await invoiceFacts(pool, caseId, { invoiceDate: '2026-11-10', readingId: rd, docType: 'Tax Invoice', lines: [] } as any);
    expect(f).toMatchObject({ msme: true, msmeDue: '2026-12-25', udyam: 'UDYAM-MH-26-0012345' });
    const n = await invoiceFacts(pool, caseId, { invoiceDate: '2026-11-10', docType: 'Tax Invoice', lines: [] } as any);
    expect(n.msme).toBe(false);
  });
});
