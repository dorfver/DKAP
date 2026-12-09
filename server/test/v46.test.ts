// v46a PO / GRN / invoices as the prototype (Decision Log 3.24 / 3.25 / 3.27) against a fake Oracle answering views v1.32 and package v3.1.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { oracle, setOracleSource, type Row } from '../src/lib/oracle.js';
import { gstinCheckDigit } from '../src/lib/kyc.js';
import { autoPick, autoSplit, ldAmount, ldMentioned, parseLd, qcChecks, poBillTick, processPoCopies, queuePoCopies, scoreCandidates, setPdfFetcher, termsBasis } from '../src/lib/po.js';
import { syncWork } from '../src/lib/work.js';
import { freshApp, lastMail, makeUser, signIn } from './helpers.js';

const PAN = 'ZZZPO0046K';
const gst = (st: string) => { const g = st + PAN + '1Z'; return g + gstinCheckDigit(g); };
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF').toString('base64');
const today = new Date().toISOString().slice(0, 10);
const ago = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);

// ---------------------------------------------------------------- fake Oracle
const po: Row[] = [
  { po_header_id: 900001, po_number: '722000123', org_id: 722, vendor_id: 5113697, vendor_site_id: 5809293, agent_id: 61, terms_id: 1, terms_name: 'NET 30 FROM RECEIPT OF GOODS',
    authorization_status: 'APPROVED', currency_code: 'INR', approved_date: new Date(), revision_num: 0, po_note_to_vendor: 'LD @ 0.5% per week after 2 weeks of delay, maximum 5% of the order value',
    line_note_to_vendor: null, po_line_id: 1, line_num: 1, item_description: 'SOLVENT X', unit_meas_lookup_code: 'KG', unit_price: 50, price_override: 50, line_location_id: 7001, shipment_num: 1,
    quantity: 100, quantity_received: 100, quantity_billed: 0, need_by_date: ago(30), promised_date: null, hsn_code: '29159090', sac_code: null },
  { po_header_id: 900001, po_number: '722000123', org_id: 722, vendor_id: 5113697, vendor_site_id: 5809293, agent_id: 61, terms_id: 1, terms_name: 'NET 30 FROM RECEIPT OF GOODS',
    authorization_status: 'APPROVED', currency_code: 'INR', approved_date: new Date(), revision_num: 0, po_note_to_vendor: 'LD @ 0.5% per week after 2 weeks of delay, maximum 5% of the order value',
    line_note_to_vendor: null, po_line_id: 2, line_num: 2, item_description: 'ADDITIVE Y', unit_meas_lookup_code: 'KG', unit_price: 200, price_override: 200, line_location_id: 7002, shipment_num: 1,
    quantity: 10, quantity_received: 0, quantity_billed: 0, need_by_date: ago(1), promised_date: null, hsn_code: '38249900', sac_code: null },
];
const grn: Row[] = [
  { org_id: 722, shipment_header_id: 5001, receipt_num: 'R100', vendor_id: 5113697, packing_slip: 'OB12/PO/0001', grn_supplier_invoice_num: null, shipment_line_id: 8001, receipt_line_num: 1,
    quantity_received: 100, po_header_id: 900001, po_line_location_id: 7001, receipt_date: ago(2), delivered_qty: 100, returned_qty: 0, po_unit_price: 50 },
];
const hdr: Row = { po_header_id: 900001, org_id: 722, po_number: '722000123', revision_num: 0, type_lookup_code: 'STANDARD', po_date: new Date(), authorization_status: 'APPROVED',
  closed_code: 'OPEN', vendor_id: 5113697, supplier_number: '33846', vendor_name: 'DK PORTAL TEST PO46 PRIVATE LIMITED', buyer_name: 'Shervegar, Mr. Dhananjay',
  ship_to_location_code: 'TALOJA PLANT', currency_code: 'INR', po_value: 7000, gst_amount: 1260, received_value: 5000, billed_value: 0 };
const gates: Row[] = [];
const lots: Row[] = [];   // v46b V46 lots (OPM QC)
for (const p of po) Object.assign(p, { gst_rate_code: 'CGST 9% + SGST 9%', gst_pct: 18, gst_amount: p.quantity * p.unit_price * 0.18, po_ship_to_location_code: 'TALOJA PLANT',
  item_code: `10000${p.line_num}-000000`, freight_terms: 'Paid', fob: 'Destination', carrier: 'DK transporter', supplier_quotation: 'Q-46/1', ship_to_organization_id: 726 });
const ers: Row[] = []; const inv: Row[] = []; const gstRows: Row[] = [];
const calls: string[] = []; let printUrl = 'WAIT:RR';
setOracleSource({
  async select(sql, b: any = {}) {
    if (/po_buyer_v/.test(sql)) return [{ agent_id: 61, email_address: 'buyer@dorfketal.com' }];
    if (/MAX\(agent_id\)/.test(sql)) return [{ agent_id: 61 }];
    if (/xxdk_ap_portal_po_v/.test(sql) && /GROUP BY po_header_id, po_number/.test(sql))
      return [{ po_header_id: 900001, po_number: '722000123', revision_num: 0, currency: 'INR', approved_date: new Date(), terms_name: po[0].terms_name, value: 7000, received_value: 5000, billed_value: 0 }];
    if (/xxdk_ap_portal_po_v/.test(sql) && /approved_date >= :s/.test(sql)) return po.filter(p => new Date(p.approved_date) >= b.s).slice(0, 1).map(p => ({ ...p }));
    if (/xxdk_ap_portal_po_v/.test(sql) && /po_number = :n/.test(sql)) return po.filter(p => p.org_id === b.o && p.vendor_id === b.v && p.po_number === b.n).map(p => ({ ...p }));
    if (/xxdk_ap_portal_po_v/.test(sql) && /vendor_id = :v/.test(sql)) return po.filter(p => p.org_id === b.o && p.vendor_id === b.v).map(p => ({ ...p }));
    if (/xxdk_ap_portal_po_v/.test(sql)) return po.filter(p => p.org_id === b.o && p.po_header_id === b.p).map(p => ({ ...p }));
    if (/po_hdr_v/.test(sql) && /po_header_id = :p/.test(sql)) return [{ ...hdr }];
    if (/po_hdr_v/.test(sql) && /vendor_id = :v/.test(sql)) return [{ po_header_id: 900001, buyer_name: 'Shervegar, Mr. Dhananjay' }];
    if (/po_hdr_v/.test(sql)) return /po_header_id IN \(/.test(sql) && !/900001/.test(sql) ? [] : [{ ...hdr }];
    if (/person_v/.test(sql)) return b.e === 'P01109' ? [{ person_id: 501 }] : [];                       // v1.33 V47
    if (/po_people_v/.test(sql)) { calls.push('people:' + sql.replace(/\s+/g, ' ')); return b.p === 501 ? [{ po_header_id: 900001 }] : []; }
    if (/po_tot_v/.test(sql)) return /900001/.test(sql) ? [{ po_header_id: 900001, po_value: 7000, gst_amount: 1260, received_value: 5000, billed_value: 0 }] : [];
    if (/grn_lot_v/.test(sql)) return lots.filter(l => b.p === 900001).map(l => ({ ...l }));
    if (/gate_v/.test(sql)) return gates.filter(g => g.po_header_id === b.p);
    if (/po_party_v/.test(sql)) return b.p === 900001 ? [{ bill_to_location_id: 19264, ship_to_location_id: 999 }] : [];        // v1.34 V48
    if (/location_v/.test(sql)) return [{ location_id: 19264, location_code: 'MALAD HO', address_line_1: 'Dorf Ketal Tower', town_or_city: 'MUMBAI', region_2: 'MH', postal_code: '400064', country: 'IN' },
      { location_id: 999, location_code: 'TALOJA PLANT', address_line_1: 'Plot D-3', town_or_city: 'TALOJA', region_2: 'MH', postal_code: '410208', country: 'IN' }]
      .filter(l => Object.values(b).includes(l.location_id));                                                                    // v1.34 V49
    if (/xxdk_ap_portal_grn_v/.test(sql)) return grn.filter(g => g.org_id === b.o && g.po_header_id === b.p).map(g => ({ ...g }));
    if (/grn_taxinv_v/.test(sql)) return [];
    if (/site_tol_v/.test(sql)) return [{ price_tolerance: 5, quantity_tolerance: 0, terms_date_basis: 'Goods Received', pay_on_code: 'RECEIPT' }];
    if (/ers_v/.test(sql) && /shipment_header_id = :h/.test(sql)) return ers.filter(e => e.org_id === b.o && e.shipment_header_id === b.h);
    if (/ers_v/.test(sql)) return ers.filter(e => e.org_id === b.o);
    if (/rtv_dm_v/.test(sql)) return [];
    if (/inv_gst_v/.test(sql)) return gstRows.filter(g => g.invoice_id === b.i);
    if (/xxdk_ap_portal_inv_v/.test(sql)) return inv.filter(i => i.invoice_id === b.i);
    return [];
  },
  async call(plsql, binds: any) {
    const proc = plsql.match(/xxdk_ap_portal_pkg\.(\w+)/)![1];
    calls.push(proc);
    if (proc === 'submit_po_print') return { r: '555' + binds.p % 10, g: 'DKCPOTLJ', s: 'S', m: 'ok' };
    if (proc === 'po_print_url') return { res: printUrl };
    throw new Error('unexpected ' + proc);
  },
});

let app: FastifyInstance;
let sup: string, fin: string, fin2: string, rq: string, caseId: number, gstSite: number, taloja: number;
beforeAll(async () => {
  app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json)`, [ou]);
  const supId = await makeUser('po46@example.com', ['SUPPLIER'], 'SUPPLIER');
  const finId = await makeUser('fin46@dorfketal.com', ['AP_FINANCE']);
  caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, app_user_id, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE','DK PORTAL TEST PO46 PRIVATE LIMITED','po46@example.com','{722}','x','x','x',$1,$2,5113697,'33846',$3) RETURNING id`, [finId, supId, PAN])).rows[0].id);
  gstSite = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered',$2,'27','THANE') RETURNING id`, [caseId, gst('27')])).rows[0].id);
  await pool.query(`INSERT INTO supplier_oracle_site(case_id, gst_site_id, org_id, site_code, tds_section, vendor_site_id, oracle_status) VALUES ($1,$2,722,'THANE','Sec. 194(C)',5809293,'DONE')`, [caseId, gstSite]);
  taloja = Number((await pool.query(`SELECT id FROM ou_location WHERE org_id=722 AND inv_org_id=726`)).rows[0].id);
  await pool.query(`UPDATE setting SET value = jsonb_set(value, '{stores,722}', '"stores.taloja@dorfketal.com"') WHERE key='po_contacts'`);
  await makeUser('fin46b@dorfketal.com', ['AP_FINANCE']);
  const rqId = await makeUser('req46@dorfketal.com', ['REQUESTER']);
  await pool.query(`INSERT INTO employee(code, name) VALUES ('P01109', 'Mhatre, Ms. Suvarna') ON CONFLICT DO NOTHING`).catch(() => {});
  await pool.query(`UPDATE app_user SET employee_code='P01109' WHERE id=$1`, [rqId]);
  sup = await signIn(app, 'po46@example.com'); fin = await signIn(app, 'fin46@dorfketal.com'); fin2 = await signIn(app, 'fin46b@dorfketal.com'); rq = await signIn(app, 'req46@dorfketal.com');
});
afterAll(async () => { await app.close(); setOracleSource(null); });

const file = { fileName: 'bill.pdf', mime: 'application/pdf', base64: PDF };
/** The Submit invoice draft in PO mode (prototype vupload: PO number, PO line and GRN on each line). */
const draft = (over: any = {}) => ({ kind: 'PO', docType: 'Tax Invoice', invoiceNum: 'OB12/PO/0001', invoiceDate: today, supGstSiteId: gstSite, ouLocationId: taloja, poNumber: '722000123',
  roundOff: 0, lines: [
    { description: 'SOLVENT X', poLineLocationId: 7001, qty: 100, rate: 50, hsnSac: '29159090', uom: 'KG', gstType: 'CGST+SGST', gstRate: 18 },
    { description: 'ADDITIVE Y', poLineLocationId: 7002, qty: 10, rate: 205, hsnSac: '38249900', uom: 'KG', gstType: 'CGST+SGST', gstRate: 18 }], ...over });

describe('rules', () => {
  it('reads the LD clause in Special Conditions (also the Mundra wording) and works out the amount', () => {
    const ld = parseLd('LD @ 0.5% per week after 2 weeks of delay, maximum 5% of the order value')!;
    expect(ld).toEqual({ ratePct: 0.5, per: 'WEEK', graceDays: 14, maxPct: 5 });
    expect(ldAmount(ld, 5000, '2026-11-01', '2026-11-25')).toEqual({ daysLate: 24, periods: 2, amount: 50 });
    expect(ldAmount(ld, 100000, '2026-01-01', '2026-11-25').amount).toBe(5000);           // capped at 5%
    expect(parseLd('LD will applicable after 14 week @1%')).toEqual({ ratePct: 1, per: 'WEEK', graceDays: 98, maxPct: null });
    expect(parseLd('Delivery at Taloja stores')).toBeNull();
  });
  it('v46b: "LD Applicable" without a rate leaves the amount to AP; OPM lots waiting for QC', () => {
    expect(parseLd('LD Applicable')).toBeNull();
    expect(ldMentioned('LD Applicable')).toBe(true);
    const cfg = { qcWaitStatuses: ['Awaiting_QC_approval'] } as any;
    const lines = [{ lineNo: 1 }, { lineNo: 2 }];
    const links = [{ lineNo: 1, shipmentLineId: 1, receiptNum: 'G1' }, { lineNo: 2, shipmentLineId: 2, receiptNum: 'G2' }];
    const c = qcChecks(lines, links, [{ shipment_line_id: 1, opm_flag: 'Y', lot_num: 'L1', lot_status: 'Awaiting_QC_approval', organization_code: '501' },
      { shipment_line_id: 2, opm_flag: 'N', lot_num: null, lot_status: null }], cfg);
    expect(c).toHaveLength(1);                                                       // discrete line 2: no QC step
    expect(c[0]).toMatchObject({ code: 'QC', lineNo: 1, actual: 'WAIT', grn: 'G1' });
    expect(qcChecks(lines, links, [{ shipment_line_id: 1, opm_flag: 'Y', lot_num: 'L1', lot_status: 'Active' }], cfg)[0].actual).toBe('OK');
  });
  it('payment terms "from receipt" make AP key the GRN date', () => {
    const cfg: any = { receiptTermsWords: ['RECEIPT', 'GRN'] };
    expect(termsBasis('NET 30 FROM RECEIPT OF GOODS', cfg)).toBe('RECEIPT');
    expect(termsBasis('45 DAYS FROM INVOICE', cfg)).toBe('INVOICE');
  });
  it('auto-links a clear winner; gate entry and India Receipt DFF amount / date are keys too; case B splits', () => {
    const cfg: any = { autoScore: 80, lead: 20, dateWindowDays: 60 };
    const m = (over: any = {}) => ({ invoiceNum: 'OB12-PO-0001', invoiceDate: today, taxInv: new Map(), gates: [], linkedElsewhere: new Map(), ...over });
    const line = { lineNo: 1, poLineLocationId: 7001, qty: 100, rate: 50, taxable: 5000 };
    const c = scoreCandidates(line, grn, m(), cfg);
    expect(c[0]).toMatchObject({ receiptNum: 'R100', score: 100, numberMatched: true });
    expect(autoPick(c, 100, cfg)?.shipmentLineId).toBe(8001);
    expect(autoPick(scoreCandidates(line, grn, m({ invoiceNum: 'ZZ-9' }), cfg), 100, cfg)).toBeNull();
    // receipt without the number: the gate entry (DFF ATTRIBUTE6) carries the supplier's invoice number
    const g2 = [{ ...grn[0], packing_slip: 'DC-1', gate_entry_no: 'DKCT/26-27/1850', dff_invoice_amount: '5900', dff_invoice_date: `${today.replace(/-/g, '/')} 00:00:00` }];
    const viaGate = scoreCandidates(line, g2, m({ invoiceNum: 'INV26454', billTotal: 5900, gates: [{ gate_entry_no: 'DKCT/26-27/1850', supplier_inv_no: 'INV26454', po_line_location_id: 7001 }] }), cfg);
    expect(viaGate[0]).toMatchObject({ numberMatched: true, score: 100 });
    expect(viaGate[0].why).toEqual(expect.arrayContaining(['invoice number on the gate entry', 'invoice date on the receipt', 'invoice amount on the receipt']));
    const two = [{ ...grn[0], shipment_line_id: 8101, quantity_received: 120, packing_slip: 'OB10/26-27/102' }, { ...grn[0], shipment_line_id: 8102, quantity_received: 80, packing_slip: 'OB10/26-27/102' }];
    const b = scoreCandidates({ ...line, qty: 200, taxable: 10000 }, two, m({ invoiceNum: 'OB10/26-27/102' }), cfg);
    expect(autoPick(b, 200, cfg)).toBeNull();
    expect(autoSplit(b, 200)?.map(x => x.shipmentLineId).sort()).toEqual([8101, 8102]);
  });
});

describe('My POs & GRNs and the PO page (prototype)', () => {
  it('supplier sees the PO as a card with its lines and opens it with 5 tabs; only the PO copy is an attachment', async () => {
    const r = (await app.inject({ method: 'GET', url: '/api/supplier/pos', headers: { cookie: sup } })).json();
    expect(r.pos[0]).toMatchObject({ poNumber: '722000123', buyer: 'Shervegar, Mr. Dhananjay', valueInclGst: 8260 });
    expect(r.pos[0].lines[0]).toMatchObject({ item: 'SOLVENT X', qty: 100, received: 100, invoiced: 0, openToInvoice: 100 });
    const p = (await app.inject({ method: 'GET', url: '/api/po/900001?orgId=722', headers: { cookie: sup } })).json();
    expect(p).toMatchObject({ poNumber: '722000123', status: 'Approved · open', freight: 'Paid', fob: 'Destination', carrier: 'DK transporter', quotation: 'Q-46/1', valueInclGst: 8260 });
    expect(p.lines[0]).toMatchObject({ itemCode: '100001-000000', hsnSac: '29159090', gst: 'CGST+SGST 18%', received: 100, billed: 0 });
    expect(p.receipts[0]).toMatchObject({ receiptNum: 'R100', invoice: 'Not invoiced' });
    expect(p.attachments).toBeUndefined();                                            // v46b: Oracle attachments dropped (Mitesh 29-Nov)
    expect((await app.inject({ method: 'GET', url: '/api/po/900001/file/91?orgId=722', headers: { cookie: sup } })).statusCode).toBe(404);
  });
  it('Purchase orders: AP lists the unit\'s POs; a DK Requester sees only the POs they requested or approved', async () => {
    const a = (await app.inject({ method: 'GET', url: '/api/pos?org=722', headers: { cookie: fin } })).json();
    expect(a.pos[0]).toMatchObject({ poNumber: '722000123', supplier: 'DK PORTAL TEST PO46 PRIVATE LIMITED', buyer: 'Shervegar, Mr. Dhananjay', status: 'Open', receivedPct: 71, valueInclGst: 8260 });
    const r = (await app.inject({ method: 'GET', url: '/api/pos', headers: { cookie: rq } })).json();
    expect(r).toMatchObject({ requester: true });
    expect(r.pos.map((x: any) => x.poNumber)).toEqual(['722000123']);
    expect((await app.inject({ method: 'GET', url: '/api/po/900001?orgId=722', headers: { cookie: rq } })).statusCode).toBe(200);
    // v1.33: asked by person (V47 -> V43), last 24 months or open
    expect(calls.filter(c => c.startsWith('people:')).every(c => /person_id = :p/.test(c) && /ADD_MONTHS\(TRUNC\(SYSDATE\), -24\)/.test(c))).toBe(true);
  });
});

describe('PO invoice through Submit invoice, AP review, release and read-back', () => {
  let id: number;
  it('preview: PO mode shows the PO lines and the PO checks; line 2 has no GRN yet', async () => {
    const r = (await app.inject({ method: 'POST', url: '/api/supplier/invoices/preview', headers: { cookie: sup }, payload: { draft: draft(), hasDoc: true } })).json();
    expect(r.po.lines.map((l: any) => l.poLineLocationId)).toEqual([7001, 7002]);
    const by = (n: string) => r.checks.find((c: any) => c.check === n);
    expect(by('GRN created and linked')).toMatchObject({ result: 'FAIL' });
    expect(by('PO 722000123 line 1: price')).toMatchObject({ result: 'PASS' });
    expect(by('PO 722000123 line 2: price')).toMatchObject({ result: 'WARN' });
    expect(by('GRN R100 line 1: quantity')).toMatchObject({ result: 'PASS' });
    expect(r.checks.some((c: any) => c.area === 'Routing')).toBe(false);          // no approver on a PO invoice
    expect(r.candidates[1][0]).toMatchObject({ receiptNum: 'R100' });
  });
  it('submit is refused while a line has no GRN; the draft is saved and the supplier is e-mailed when the GRN comes', async () => {
    const no = await app.inject({ method: 'POST', url: '/api/supplier/invoices', headers: { cookie: sup }, payload: { draft: draft(), file } });
    expect(no.statusCode).toBe(400);
    expect(no.json().error).toMatch(/save the invoice as a draft/);
    const r = await app.inject({ method: 'POST', url: '/api/supplier/invoices', headers: { cookie: sup }, payload: { draft: draft(), file, saveAs: 'DRAFT' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ status: 'DRAFT', kind: 'PO', poNumber: '722000123' });
    id = r.json().id;
    expect((await pool.query(`SELECT line_no, method, receipt_num FROM po_grn_link WHERE invoice_id=$1 AND active`, [id])).rows).toEqual([{ line_no: 1, method: 'AUTO', receipt_num: 'R100' }]);
    await poBillTick(pool);
    expect(await lastMail('po46@example.com')).not.toMatch(/GRN ready/);
    grn.push({ org_id: 722, shipment_header_id: 5002, receipt_num: 'R101', vendor_id: 5113697, packing_slip: 'DC-77', grn_supplier_invoice_num: null, shipment_line_id: 8002, receipt_line_num: 1,
      quantity_received: 10, po_header_id: 900001, po_line_location_id: 7002, receipt_date: today, delivered_qty: 0, returned_qty: 0, po_unit_price: 200 });
    await poBillTick(pool);
    expect(await lastMail('po46@example.com')).toMatch(/Dorf Ketal has received the goods for your draft bill OB12\/PO\/0001/);
    const mine = (await app.inject({ method: 'GET', url: '/api/supplier/invoices', headers: { cookie: sup } })).json();
    expect(mine.find((x: any) => x.id === id)).toMatchObject({ kind: 'PO', status: 'DRAFT' });
    const one = (await app.inject({ method: 'GET', url: `/api/supplier/invoices/${id}`, headers: { cookie: sup } })).json();     // the supplier opens the draft (My invoices)
    expect(one).toMatchObject({ kind: 'PO', poNumber: '722000123', status: 'DRAFT' });
    expect(one.lines.map((l: any) => l.poLineLocationId)).toEqual([7001, 7002]);
  });
  it('the supplier submits the draft picking the GRN of line 2; it comes straight to the AP review queue', async () => {
    const d = draft(); d.lines[1].grn = [{ shipmentLineId: 8002 }];
    const r = await app.inject({ method: 'PUT', url: `/api/supplier/invoices/${id}`, headers: { cookie: sup }, payload: { draft: d } });
    expect(r.statusCode).toBe(200);
    expect(r.json().status).toBe('AP_REVIEW');
    const q = (await app.inject({ method: 'GET', url: '/api/invoices?scope=ap&kind=PO', headers: { cookie: fin } })).json();
    expect(q.find((x: any) => x.id === id)).toMatchObject({ matching: 'REVIEW_REQUIRED', po_number: '722000123', total: 8319 });
    expect((await app.inject({ method: 'GET', url: '/api/invoices?scope=ap&kind=NONPO', headers: { cookie: fin } })).json().some((x: any) => x.id === id)).toBe(false);
    await syncWork(pool);
    expect((await pool.query(`SELECT step FROM work_item WHERE entity='invoice' AND entity_id=$1 AND status='OPEN'`, [id])).rows.map(r => r.step)).toEqual(['GRN_CONFIRM']);
  });
  it('3-way match tab: grid per line, issue cards with Accept / Ask, LD proposal; the supplier cannot be asked to fix a price', async () => {
    let p = (await app.inject({ method: 'GET', url: `/api/invoices/${id}/po`, headers: { cookie: fin } })).json();
    expect(p.match[1]).toMatchObject({ po: { qty: 10, rate: 200 }, receipt: { grns: ['R101'], received: 10, available: 10 }, bill: { qty: 10, rate: 205 }, status: 'Review' });
    expect(p.analysis).toMatchObject({ grnConfirm: true });
    p = (await app.inject({ method: 'POST', url: `/api/invoices/${id}/po/confirm-grn`, headers: { cookie: fin } })).json();
    expect(p.stage).toBe('CHECKS');
    const price = p.issues.find((i: any) => i.code === 'PRICE');
    expect(price.options).toMatchObject({ accept: [{ value: 'DEBIT_NOTE' }, { value: 'AS_BILLED' }], ask: [{ value: 'ORACLE:BUYER' }], preset: { action: 'ACCEPT', value: 'DEBIT_NOTE' } });
    expect(p.ld).toMatchObject({ proposed: 50 });
    expect(p.ld.rows[0]).toMatchObject({ basis: 'PO line delivery date', daysLate: 30 - 2 });
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${id}/po/issue`, headers: { cookie: fin }, payload: { checkId: price.id, action: 'ASK', outcome: 'SUPPLIER', note: 'x y z' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${id}/po/issue`, headers: { cookie: fin }, payload: { checkId: price.id, action: 'ASK', outcome: 'ORACLE:BUYER' } })).json().error).toMatch(/comment/i);
    const r = (await app.inject({ method: 'POST', url: `/api/invoices/${id}/po/issue`, headers: { cookie: fin }, payload: { checkId: price.id, action: 'ASK', outcome: 'ORACLE:BUYER', note: 'Revised rate agreed by buyer' } })).json();
    expect(r.fix).toMatchObject({ email: 'buyer@dorfketal.com' });
    expect(await lastMail('buyer@dorfketal.com')).toMatch(/Please revise the PO in Oracle/);
    const ld = (await app.inject({ method: 'POST', url: `/api/invoices/${id}/po/ld`, headers: { cookie: fin }, payload: { amount: 50, note: 'LD as per Special Conditions' } })).json();
    expect(ld.raiseDebitNote).toMatchObject({ reasonCode: 'LD', amount: 50, against: `P${id}` });
    const low = ld.issues.filter((i: any) => i.severity === 'LOW' && !i.decision && i.code !== 'LD');
    const after = (await app.inject({ method: 'POST', url: `/api/invoices/${id}/po/accept-low`, headers: { cookie: fin }, payload: { note: 'Second GRN carries the DC number' } })).json();
    expect(after.issues.filter((i: any) => low.some((l: any) => l.id === i.id)).every((i: any) => i.decision === 'ACCEPT')).toBe(true);
    expect(after.stage).toBe('ORACLE_FIX');
  });
  it('the Oracle fix closes by itself; Approve releases the bill; the bill waits for delivery and the ERS invoices', async () => {
    po[1].price_override = 205; po[1].unit_price = 205;
    await poBillTick(pool);
    let p = (await app.inject({ method: 'GET', url: `/api/invoices/${id}/po`, headers: { cookie: fin } })).json();
    expect(p.fixes[0]).toMatchObject({ status: 'CLOSED', closedNote: 'Re-check passed' });
    expect(p.stage).toBe('READY');
    expect(p.matching).toBe('MATCHED');
    const a = await app.inject({ method: 'POST', url: `/api/invoices/${id}/approve`, headers: { cookie: fin }, payload: {} });
    expect(a.statusCode).toBe(200);
    expect(a.json()).toMatchObject({ status: 'RELEASED', statusLabel: 'Released' });
    p = (await app.inject({ method: 'GET', url: `/api/invoices/${id}/po`, headers: { cookie: fin } })).json();
    expect(p.stage).toBe('AWAITING_DELIVERY');
    grn[1].delivered_qty = 10;
    // v46b: line 2 was received in an OPM organisation and its lot waits for QC -> stage AWAITING_QC and a daily e-mail to the unit's QC
    await pool.query(`UPDATE setting SET value = value || '{"qc":{"722":"qc.taloja@dorfketal.com"}}'::jsonb WHERE key='po_contacts'`);
    lots.push({ shipment_line_id: grn[1].shipment_line_id, to_organization_id: 726, organization_code: '501', opm_flag: 'Y', lot_num: '501-200621/000099', lot_status: 'Awaiting_QC_approval' });
    await poBillTick(pool);
    p = (await app.inject({ method: 'GET', url: `/api/invoices/${id}/po`, headers: { cookie: fin } })).json();
    expect(p.stage).toBe('AWAITING_QC');
    expect(await lastMail('qc.taloja@dorfketal.com')).toMatch(/lot 501-200621\/000099.*Awaiting_QC_approval/);
    const n = Number((await pool.query(`SELECT count(*) n FROM mail_outbox WHERE to_address='qc.taloja@dorfketal.com'`)).rows[0].n);
    await poBillTick(pool);                                                                                    // once a day
    expect(Number((await pool.query(`SELECT count(*) n FROM mail_outbox WHERE to_address='qc.taloja@dorfketal.com'`)).rows[0].n)).toBe(n);
    lots[0].lot_status = 'Active';                                                                             // QC accepted the lot
    await poBillTick(pool);
    expect((await app.inject({ method: 'GET', url: `/api/invoices/${id}/po`, headers: { cookie: fin } })).json().stage).toBe('WAITING_ORACLE');
    expect((await pool.query(`SELECT decision FROM po_check WHERE invoice_id=$1 AND active AND code='LD'`, [id])).rows[0].decision).toBe('DEBIT_NOTE');
  });
  it('two ERS invoices: AP keys -A / -B (only once both exist), the read-back validates the bill', async () => {
    ers.push({ invoice_id: 6900001, org_id: 722, invoice_num: 'ERS-R100-1', invoice_date: today, invoice_amount: 5900, shipment_header_id: 5001, receipt_num: 'R100', vendor_id: 5113697 });
    inv.push({ invoice_id: 6900001, invoice_num: 'ERS-R100-1', invoice_received_date: null, description: null, validation_status: 'NEVER APPROVED', invoice_amount: 5900 });
    gstRows.push({ invoice_id: 6900001, tax_rate_code: 'CGST 9%', tax_rate_percentage: 9, gst_amount: 450 }, { invoice_id: 6900001, tax_rate_code: 'SGST 9%', tax_rate_percentage: 9, gst_amount: 450 });
    await poBillTick(pool);
    let p = (await app.inject({ method: 'GET', url: `/api/invoices/${id}/po`, headers: { cookie: fin } })).json();
    expect(p.stage).toBe('WAITING_ORACLE');                                   // R101 has no ERS yet: nothing to key
    ers.push({ invoice_id: 6900002, org_id: 722, invoice_num: 'ERS-R101-1', invoice_date: today, invoice_amount: 2419, shipment_header_id: 5002, receipt_num: 'R101', vendor_id: 5113697 });
    inv.push({ invoice_id: 6900002, invoice_num: 'ERS-R101-1', invoice_received_date: null, description: null, validation_status: 'NEVER APPROVED', invoice_amount: 2419 });
    gstRows.push({ invoice_id: 6900002, tax_rate_code: 'CGST 9%', tax_rate_percentage: 9, gst_amount: 184.5 }, { invoice_id: 6900002, tax_rate_code: 'SGST 9%', tax_rate_percentage: 9, gst_amount: 184.5 });
    await poBillTick(pool);
    p = (await app.inject({ method: 'GET', url: `/api/invoices/${id}/po`, headers: { cookie: fin } })).json();
    expect(p.stage).toBe('AP_TO_KEY');
    expect(p.expected.ers.map((e: any) => [e.invoiceNum, e.receivedDate])).toEqual([['OB12/PO/0001-A', ago(2)], ['OB12/PO/0001-B', today]]);
    const q = (await app.inject({ method: 'GET', url: '/api/invoices?scope=ap', headers: { cookie: fin } })).json();
    expect(q.find((x: any) => x.id === id)).toMatchObject({ status: 'RELEASED', matching: 'MATCHED' });
    const ref = (await pool.query(`SELECT portal_ref FROM invoice WHERE id=$1`, [id])).rows[0].portal_ref;
    Object.assign(inv[0], { invoice_num: 'OB12/PO/0001-A', invoice_received_date: ago(2), description: `${ref} OB12/PO/0001`, validation_status: 'APPROVED' });
    Object.assign(inv[1], { invoice_num: 'OB12/PO/0001-B', invoice_received_date: today, description: `${ref} OB12/PO/0001`, validation_status: 'APPROVED' });
    await poBillTick(pool);
    p = (await app.inject({ method: 'GET', url: `/api/invoices/${id}/po`, headers: { cookie: fin } })).json();
    expect(p.issues.filter((i: any) => ['GST_AMT', 'GST_RATE', 'TOTAL'].includes(i.code))).toEqual([]);
    expect(p.stage).toBe('DONE');
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.status).toBe('IN_ORACLE');
    const s = (await app.inject({ method: 'GET', url: `/api/supplier/invoices/${id}/po`, headers: { cookie: sup } })).json();
    expect(s.expected).toBeNull();
    expect(s.ld).toBeNull();
    expect(s.issues.every((i: any) => i.suggestion === undefined && i.options === undefined)).toBe(true);
  });
  it('lists ERS invoices that no portal bill claimed after 15 days', async () => {
    await pool.query(`UPDATE setting SET value='"2026-01-01"' WHERE key='portal_go_live'`);
    ers.push({ invoice_id: 6900003, org_id: 722, invoice_num: 'ERS-R090-1', invoice_date: ago(20), invoice_amount: 1180, shipment_header_id: 4990, receipt_num: 'R090', vendor_id: 5113697 });
    const r = (await app.inject({ method: 'GET', url: '/api/po/unclaimed', headers: { cookie: fin } })).json();
    expect(r.map((x: any) => x.ersNum)).toEqual(['ERS-R090-1']);
  });
});

describe('v46d PO Parties (point 12)', () => {
  it('shows bill-to and ship-to with the address and DK GSTIN, and flags a line shipped elsewhere', async () => {
    po[1].ship_to_location_id = 19264; po[0].ship_to_location_id = 999;
    const p = (await app.inject({ method: 'GET', url: '/api/po/900001?orgId=722', headers: { cookie: fin } })).json();
    expect(p.billTo).toMatchObject({ code: 'MALAD HO', address: expect.stringContaining('400064') });
    expect(p.billTo.dkGstin).toMatch(/^27/);
    expect(p.shipTo.address).toMatch(/TALOJA/);
    expect(p.lines.map((l: any) => l.shipElsewhere)).toEqual([false, true]);
    delete po[1].ship_to_location_id; delete po[0].ship_to_location_id;
  });
});

describe('PO copy (3.25)', () => {
  it('prints a new supplier\'s open POs once, fetches the PDF and e-mails it attached', async () => {
    await queuePoCopies(pool, await oracle());
    const q = (await pool.query(`SELECT po_number, reason, status FROM po_copy`)).rows;
    expect(q).toEqual([{ po_number: '722000123', reason: 'ACTIVATION', status: 'TO_PRINT' }]);
    const ora = await oracle();
    setPdfFetcher(async () => Buffer.from(PDF, 'base64'));
    await processPoCopies(pool, ora);
    expect((await pool.query(`SELECT status, request_id, program FROM po_copy`)).rows[0]).toMatchObject({ status: 'REQUESTED', program: 'DKCPOTLJ' });
    printUrl = 'https://dkoracledev:8010/OA_CGI/FNDWRR.exe?temp_id=1';
    await processPoCopies(pool, ora);
    const c = (await pool.query(`SELECT id, status, file_name, emailed_to FROM po_copy`)).rows[0];
    expect(c).toMatchObject({ status: 'DONE', file_name: 'PO_722000123_rev0.pdf', emailed_to: 'po46@example.com' });
    expect(await lastMail('po46@example.com')).toMatch(/\[attached: PO_722000123_rev0\.pdf\]/);
    const pdf = await app.inject({ method: 'GET', url: `/api/po-copy/${c.id}`, headers: { cookie: sup } });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
    const p = (await app.inject({ method: 'GET', url: '/api/po/900001?orgId=722', headers: { cookie: fin } })).json();
    expect(p.copies[0]).toMatchObject({ status: 'DONE', emailedTo: 'po46@example.com' });
  });
  it('after three failures the copy goes to My work', async () => {
    po[0].revision_num = 1; po[1].revision_num = 1;
    const ora = await oracle();
    await pool.query(`INSERT INTO po_copy(org_id, po_header_id, po_number, revision_num, vendor_id, reason) VALUES (722, 900001, '722000123', 1, 5113697, 'APPROVED')`);
    setPdfFetcher(async () => Buffer.from('<html>login</html>'));
    for (let i = 0; i < 3; i++) { await processPoCopies(pool, ora); await processPoCopies(pool, ora); }
    expect((await pool.query(`SELECT status, attempts, last_error FROM po_copy WHERE revision_num=1`)).rows[0]).toMatchObject({ status: 'FAILED', attempts: 3, last_error: 'The output is not a PDF' });
    // v46d point 13: "Print now" on a FAILED copy submits at once and the row shows tries, request id and next try
    const pr = (await app.inject({ method: 'POST', url: '/api/pos/900001/print', headers: { cookie: fin }, payload: { orgId: 722 } })).json();
    expect(pr).toMatchObject({ status: 'REQUESTED', requestId: 5551 });
    const pg = (await app.inject({ method: 'GET', url: '/api/po/900001?orgId=722', headers: { cookie: fin } })).json();
    expect(pg.copies.find((c: any) => c.revision === 1)).toMatchObject({ status: 'REQUESTED', requestId: 5551, nextTry: expect.stringMatching(/within a minute/) });
    await pool.query(`UPDATE po_copy SET status='FAILED' WHERE revision_num=1`);
    await syncWork(pool);
    expect((await pool.query(`SELECT count(*)::int n FROM work_item WHERE work_type='PO_COPY_FAILED' AND status='OPEN'`)).rows[0].n).toBe(1);
  });
});
