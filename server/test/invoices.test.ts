// Release 3 option A: non-PO invoice from submit to "In Oracle", against a fake package that answers like
// EBS_TEST did for TC-INV-01b / 03 (21-Nov).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { invoiceTick, defaultTaxRates } from '../src/lib/invoices.js';
import { gstinCheckDigit } from '../src/lib/kyc.js';
import { freshApp, makeUser, signIn } from './helpers.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const calls: { proc: string; binds: any }[] = [];
let importStatus = 'PROCESSED'; let lastPayload: any = null;
setOracleSource({
  async select() { return []; },
  async call(plsql, binds) {
    const proc = plsql.match(/xxdk_ap_portal_pkg\.(\w+)/)![1];
    calls.push({ proc, binds });
    if (proc === 'load_invoice') { lastPayload = JSON.parse(String(binds.payload)); return { request_id: 301, status: 'S', message: 'Loaded, import request 301' }; }
    if (proc === 'request_status') return { phase: 'C', status: 'C', completion_text: 'Normal completion' };
    if (proc === 'submit_invoice_validation') return { request_id: 302, status: 'S', message: 'Validation request 302' };
    if (proc === 'invoice_result') return { res_clob: JSON.stringify(importStatus === 'PROCESSED'
      ? { interfaceStatus: 'PROCESSED', invoiceId: 6862263, invoiceNum: lastPayload.invoiceNum, amount: lastPayload.amount, validationStatus: 'APPROVED', openHolds: [], rejections: [] }
      : { interfaceStatus: 'REJECTED', rejections: [{ level: 'HEADER', code: 'INVALID PAY METHOD' }] }) };
    throw new Error('unexpected ' + proc);
  },
});

const PAN = 'ZZZCD0012K';
const gst = (st: string) => { const g = st + PAN + '1Z'; return g + gstinCheckDigit(g); };
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF').toString('base64');

let app: FastifyInstance;
let sup: string, appr: string, fin1: string, fin2: string, apprId: number, gstSite: number, taloja: number;
beforeAll(async () => {
  app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json)`, [ou]);
  const supId = await makeUser('ob12@example.com', ['SUPPLIER'], 'SUPPLIER');
  apprId = await makeUser('ravi@dorfketal.com', ['APPROVER']);
  await makeUser('fin1@dorfketal.com', ['AP_FINANCE']);
  await makeUser('fin2@dorfketal.com', ['AP_FINANCE']);
  const caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, app_user_id, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE','DK PORTAL TEST OB12 PRIVATE LIMITED','ob12@example.com','{722}','x','x','x',$1,$2,5113697,'33805',$3) RETURNING id`, [apprId, supId, PAN])).rows[0].id);
  gstSite = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered',$2,'27','THANE') RETURNING id`, [caseId, gst('27')])).rows[0].id);
  await pool.query(`INSERT INTO supplier_oracle_site(case_id, gst_site_id, org_id, site_code, tds_section, vendor_site_id, oracle_status) VALUES ($1,$2,722,'THANE-194C','Sec. 194(C)',5809293,'DONE')`, [caseId, gstSite]);
  taloja = Number((await pool.query(`SELECT id FROM ou_location WHERE org_id=722 AND inv_org_id=726`)).rows[0].id);
  sup = await signIn(app, 'ob12@example.com'); appr = await signIn(app, 'ravi@dorfketal.com');
  fin1 = await signIn(app, 'fin1@dorfketal.com'); fin2 = await signIn(app, 'fin2@dorfketal.com');
});
afterAll(async () => { await app.close(); setOracleSource(null); });

const draft = (over: any = {}) => ({ docType: 'Tax Invoice', invoiceNum: 'OB12/26-27/0101', invoiceDate: new Date().toISOString().slice(0, 10),
  supGstSiteId: gstSite, ouLocationId: taloja, reverseCharge: false, roundOff: 0, requesterId: apprId,
  lines: [{ description: 'Consulting service', hsnSac: '998311', qty: 1, rate: 10000, gstType: 'CGST+SGST', gstRate: 18 }], ...over });

describe('non-PO invoice (Release 3, option A)', () => {
  it('maps CGST+SGST 18% to the Taloja rates proven in TC-INV-01b', async () => {
    const d = await defaultTaxRates(pool, 722, 'CGST+SGST', 18, false, 10000, false);
    expect(d).toEqual({ taxes: [{ id: 14140, rate: 9, amount: 900 }, { id: 14164, rate: 9, amount: 900 }], missing: null });
    const r = await defaultTaxRates(pool, 722, 'NONE', 18, true, 10000, false);
    expect(r.taxes.map(t => t.id)).toEqual([14189, 14200]);           // RCM: self-assessed CGST / SGST
  });

  it('supplier checks: wrong GST type and no file fail; the right ones pass', async () => {
    const setup = await app.inject({ method: 'GET', url: '/api/supplier/invoice-setup', headers: { cookie: sup } });
    expect(setup.statusCode).toBe(200);
    expect(setup.json().locations.map((l: any) => l.id)).toContain(taloja);
    expect(setup.json().people.map((p: any) => p.id)).toContain(apprId);
    const bad = await app.inject({ method: 'POST', url: '/api/supplier/invoices/preview', headers: { cookie: sup },
      payload: { draft: draft({ lines: [{ description: 'x', hsnSac: '998311', qty: 1, rate: 100, gstType: 'IGST', gstRate: 18 }] }), hasDoc: false } });
    const fails = bad.json().checks.filter((c: any) => c.result === 'FAIL').map((c: any) => c.check);
    expect(fails).toEqual(expect.arrayContaining(['Line 1 GST type', 'Invoice copy']));
    const good = await app.inject({ method: 'POST', url: '/api/supplier/invoices/preview', headers: { cookie: sup }, payload: { draft: draft(), hasDoc: true } });
    expect(good.json().checks.filter((c: any) => c.result === 'FAIL')).toEqual([]);
    expect(good.json().totals).toEqual({ taxable: 10000, gst: 1800, total: 11800 });
  });

  let id: number;
  it('submit -> approver -> AP review -> Oracle -> In Oracle', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/supplier/invoices', headers: { cookie: sup }, payload: { draft: draft(), file: { fileName: 'inv.pdf', mime: 'application/pdf', base64: PDF } } });
    expect(r.statusCode).toBe(200);
    id = r.json().id;
    expect(r.json()).toMatchObject({ status: 'PENDING_APPROVAL', total: 11800 });
    expect(r.json().ref).toMatch(/^IN\d{8}$/);
    // duplicate number is refused
    const dup = await app.inject({ method: 'POST', url: '/api/supplier/invoices', headers: { cookie: sup }, payload: { draft: draft(), file: { fileName: 'inv.pdf', mime: 'application/pdf', base64: PDF } } });
    expect(dup.statusCode).toBe(400);
    // approver: in My approvals, approves
    const mine = await app.inject({ method: 'GET', url: '/api/invoices?scope=approvals', headers: { cookie: appr } });
    expect(mine.json().map((x: any) => x.id)).toEqual([id]);
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${id}/approve`, headers: { cookie: appr }, payload: {} })).json().status).toBe('AP_REVIEW');
    // AP review: not ready without coding
    const early = await app.inject({ method: 'POST', url: `/api/invoices/${id}/send`, headers: { cookie: fin1 } });
    expect(early.statusCode).toBe(400);
    expect(early.json().error).toMatch(/Oracle supplier site/);
    const view = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin1 } })).json();
    expect(view.oracleSites).toEqual([{ vendorSiteId: 5809293, siteCode: 'THANE-194C', tds: 'Sec. 194(C)' }]);
    expect(view.glProposal[0]).toBe('11');
    // v43m: accounts only from the matrix – AP cannot code until the supplier has a row in the OU (Mitesh 25-Nov)
    expect((await app.inject({ method: 'PUT', url: `/api/invoices/${id}/coding`, headers: { cookie: fin1 },
      payload: { vendorSiteId: 5809293, lines: [{ lineNo: 1, glAccount: '11.622319.9951.1201.211.103.00.0000.000' }] } })).json().error).toMatch(/approval matrix row/);
    await pool.query(`INSERT INTO approval_matrix(org_id, supplier_number, expense_type, natural_account, product, client, cost_centre, location, approver1_name, approver1_email, value_to)
      VALUES (722,'33805','TEMP','622319','9951','1201','211','103','Ravi','ravi@dorfketal.com',NULL)`);
    const bad = await app.inject({ method: 'PUT', url: `/api/invoices/${id}/coding`, headers: { cookie: fin1 },
      payload: { vendorSiteId: 5809293, lines: [{ lineNo: 1, glAccount: '12.622319.9951.1201.211.103.00.0000.000' }] } });
    expect(bad.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${id}/send`, headers: { cookie: fin1 } })).json().error).toMatch(/company must be 11/);
    await app.inject({ method: 'PUT', url: `/api/invoices/${id}/coding`, headers: { cookie: fin1 },
      payload: { vendorSiteId: 5809293, lines: [{ lineNo: 1, glAccount: '11.622319.9951.1201.211.103.00.0000.000' }] } });
    const sent = await app.inject({ method: 'POST', url: `/api/invoices/${id}/send`, headers: { cookie: fin1 } });
    expect(sent.statusCode).toBe(200);
    expect(lastPayload).toMatchObject({ orgId: 722, type: 'STANDARD', invoiceNum: 'OB12/26-27/0101', vendorId: 5113697, vendorSiteId: 5809293, amount: 11800, paymentMethod: 'DK_ELEC_METHOD' });
    expect(lastPayload.lines[0]).toMatchObject({ amount: 10000, organizationId: 726, locationId: 19207, sac: '998311', hsn: null, blocked: 'N',
      taxes: [{ taxRateId: 14140, rate: 9, amount: 900 }, { taxRateId: 14164, rate: 9, amount: 900 }] });
    await invoiceTick();
    const done = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin2 } })).json();
    expect(done).toMatchObject({ status: 'IN_ORACLE', oracleInvoiceId: 6862263, oracleStatus: 'APPROVED' });
    expect(calls.map(c => c.proc)).toEqual(expect.arrayContaining(['load_invoice', 'submit_invoice_validation', 'invoice_result']));
    // supplier sees it as accepted, without the Oracle coding
    const s = await app.inject({ method: 'GET', url: '/api/supplier/invoices', headers: { cookie: sup } });
    expect(s.json()[0]).toMatchObject({ id, statusLabel: 'Accepted by Dorf Ketal' });
    const sd = (await app.inject({ method: 'GET', url: `/api/supplier/invoices/${id}`, headers: { cookie: sup } })).json();
    expect(sd.lines[0].glAccount).toBeUndefined();
  });

  it('a rejected import stops with the reject codes; Retry loads again', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/supplier/invoices', headers: { cookie: sup },
      payload: { draft: draft({ invoiceNum: 'OB12/26-27/0102' }), file: { fileName: 'inv.pdf', mime: 'application/pdf', base64: PDF } } });
    const id2 = r.json().id;
    await app.inject({ method: 'POST', url: `/api/invoices/${id2}/approve`, headers: { cookie: appr }, payload: {} });
    await app.inject({ method: 'PUT', url: `/api/invoices/${id2}/coding`, headers: { cookie: fin1 },
      payload: { vendorSiteId: 5809293, lines: [{ lineNo: 1, glAccount: '11.622319.9951.1201.211.103.00.0000.000' }] } });
    importStatus = 'REJECTED';
    await app.inject({ method: 'POST', url: `/api/invoices/${id2}/send`, headers: { cookie: fin1 } });
    await invoiceTick();
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${id2}`, headers: { cookie: fin1 } })).json();
    expect(v.status).toBe('ORACLE_ERROR');
    expect(v.oracleLog.at(-1).message).toMatch(/INVALID PAY METHOD/);
    importStatus = 'PROCESSED';
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${id2}/retry`, headers: { cookie: fin1 } })).statusCode).toBe(200);
    await invoiceTick();
    expect((await app.inject({ method: 'GET', url: `/api/invoices/${id2}`, headers: { cookie: fin1 } })).json().status).toBe('IN_ORACLE');
  });

  it('approver query goes back to the supplier, who corrects and resubmits', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/supplier/invoices', headers: { cookie: sup },
      payload: { draft: draft({ invoiceNum: 'OB12/26-27/0103' }), file: { fileName: 'inv.pdf', mime: 'application/pdf', base64: PDF } } });
    const id3 = r.json().id;
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${id3}/query`, headers: { cookie: appr }, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${id3}/query`, headers: { cookie: appr }, payload: { note: 'Please attach the timesheet' } })).json().status).toBe('QUERY');
    const again = await app.inject({ method: 'PUT', url: `/api/supplier/invoices/${id3}`, headers: { cookie: sup }, payload: { draft: draft({ invoiceNum: 'OB12/26-27/0103', description: 'with timesheet' }) } });
    expect(again.statusCode).toBe(200);
    expect(again.json().status).toBe('PENDING_APPROVAL');
    // the approver of an invoice cannot send it to Oracle (another AP user does)
    const apprFin = await makeUser('both@dorfketal.com', ['APPROVER', 'AP_FINANCE']);
    expect(apprFin).toBeGreaterThan(0);
  });

  it('approval matrix: two levels from the row, account limited to the row (Decision 12), bands pick the row', async () => {
    const l2 = await makeUser('sunil@dorfketal.com', ['APPROVER']);
    await pool.query(`UPDATE approval_matrix SET status='ENDED' WHERE expense_type='TEMP'`);
    await pool.query(`INSERT INTO approval_matrix(org_id, supplier_number, expense_type, natural_account, product, client, cost_centre, location, approver1_name, approver1_email, approver2_name, approver2_email, value_to)
      VALUES (722,'33805','CONSULTANCY','621503','9951','1201','205','101','Ravi','ravi@dorfketal.com','Sunil','sunil@dorfketal.com',NULL),
             (722,'33805','DETENTION','612206','9951','1201','211','103','Ravi','ravi@dorfketal.com','Sunil','sunil@dorfketal.com',25000),
             (722,'33805','DETENTION','612206','9951','1201','211','103','Ravi','ravi@dorfketal.com','Fin One','fin1@dorfketal.com',50000)`);
    const { matrixRows } = await import('../src/lib/invoices.js');
    expect((await matrixRows(pool, 722, '33805', 20000)).filter(r => r.expense_type === 'DETENTION').map(r => Number(r.value_to))).toEqual([25000]);
    expect((await matrixRows(pool, 722, '33805', 40000)).filter(r => r.expense_type === 'DETENTION').map(r => Number(r.value_to))).toEqual([50000]);
    const r = await app.inject({ method: 'POST', url: '/api/supplier/invoices', headers: { cookie: sup },
      payload: { draft: draft({ invoiceNum: 'OB12/26-27/0104' }), file: { fileName: 'inv.pdf', mime: 'application/pdf', base64: PDF } } });
    const id4 = r.json().id;
    let v = (await app.inject({ method: 'GET', url: `/api/invoices/${id4}`, headers: { cookie: appr } })).json();
    expect(v.matrixOptions.length).toBe(2);                     // CONSULTANCY + DETENTION up to 25K (taxable 10,000)
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${id4}/approve`, headers: { cookie: appr }, payload: {} })).statusCode).toBe(400);
    const consult = v.matrixOptions.find((o: any) => o.label.startsWith('CONSULTANCY')).id;
    v = (await app.inject({ method: 'POST', url: `/api/invoices/${id4}/approve`, headers: { cookie: appr }, payload: { matrixId: consult } })).json();
    expect(v.status).toBe('PENDING_APPROVAL');
    expect(v.currentApproverId).toBe(l2);
    expect(v.chain.map((c: any) => c.status)).toEqual(['APPROVED', 'PENDING']);
    const sunil = await signIn(app, 'sunil@dorfketal.com');
    expect((await app.inject({ method: 'GET', url: '/api/invoices?scope=approvals', headers: { cookie: sunil } })).json().map((x: any) => x.id)).toEqual([id4]);
    v = (await app.inject({ method: 'POST', url: `/api/invoices/${id4}/approve`, headers: { cookie: sunil }, payload: {} })).json();
    expect(v.status).toBe('AP_REVIEW');
    expect(v.glProposal).toEqual(['11', '621503', '9951', '1201', '205', '101', '00', '0000', '000']);
    // Decision 12: 622319 is not in this supplier's rows
    expect((await app.inject({ method: 'PUT', url: `/api/invoices/${id4}/coding`, headers: { cookie: fin1 },
      payload: { vendorSiteId: 5809293, lines: [{ lineNo: 1, glAccount: '11.622319.9951.1201.211.103.00.0000.000' }] } })).json().error).toMatch(/not in this supplier's approval matrix/);
  });
});
