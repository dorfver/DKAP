// v43n (Mitesh 25-Nov 19:53 "finalized"): Dorf Ketal numbers on freight / C&F / import bills looked up in Oracle (views v1.30)
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { clearRefCache, lcmFor, matchesLcm, refChecks, splitNumbers, swaps, variants } from '../src/lib/dkRefs.js';
import { isForwarder, namedPeople, splitShipment, tidyRefs } from '../src/lib/reader/tidy.js';
import { routeInvoice } from '../src/lib/invoices.js';
import type { OracleSource } from '../src/lib/oracle.js';
import { freshApp, makeUser } from './helpers.js';

// fake Oracle with the discovery results of 25-Nov (DK_AP_DK_Document_Numbering.md)
const SALES = [{ doc_type: 'GST_INVOICE', doc_number: 'DOM/26121365', org_id: 102, doc_date: '2026-09-28' },
  { doc_type: 'GST_INVOICE', doc_number: 'EXP/26130057', org_id: 1193, doc_date: '2026-06-30' },
  { doc_type: 'CUSTOM_INVOICE', doc_number: 'DPRE/26-27/0133', org_id: 102, doc_date: '2026-09-10' },
  { doc_type: 'GST_INVOICE', doc_number: 'DOM/25110462/1', org_id: 722, doc_date: '2026-03-16' }];
const EXPREF = [{ custom_invoice_no: 'FPRE/26-27/0002', org_id: 1499, invoice_date: '2026-05-24', cancelled_flag: 'Y', ref_type: 'INVOICE', ref_no: 'FPRE/26-27/0002' },
  { custom_invoice_no: 'DHPRE/26-27/0106', org_id: 1193, invoice_date: '2026-10-12', cancelled_flag: 'N', ref_type: 'SB', ref_no: '7852105' },
  { custom_invoice_no: 'DHPRE/26-27/0106', org_id: 1193, invoice_date: '2026-10-12', cancelled_flag: 'N', ref_type: 'CONTAINER', ref_no: 'TLLU9043782' }];
const SHIP = [{ shipment_no: 'M/26-27/0098', org_id: 1801, shipment_date: '2026-07-09', vendor_name: 'TPC Group LLC', po_number: '21157610', receipt_num: '33725667' }];
const SHIPREF = [{ org_id: 1801, shipment_no: 'M/26-27/0098', ref_type: 'CONTAINER', ref_no: 'HMJU2502955' }, { org_id: 1801, shipment_no: 'M/26-27/0098', ref_type: 'BL', ref_no: 'USTK26060001' }];
const CHALLAN = [{ challan_no: 'TCHN/26111132', org_id: 722, challan_date: '2026-11-04', move_order: '8291297', vehicle_no: 'GJ18AX8239', lr_no: '600438', transporter: 'WOW TRUCK TECHNOLOGIES' }];
const LCM = [{ vendor_id: 29934, expense_type: 'Transportation from Factory to Domestice Customer', amount: 70659, gst: 'DOM/26121365' },
  { vendor_id: 29934, expense_type: 'Export Freight from Origin Port to Destination Port', amount: 81200, cus: 'DPRE/26-27/0133' },
  { vendor_id: 29934, expense_type: 'Transportation from Factory to Origin Port', amount: 27500, cus: 'DPRE/26-27/0133' },
  { vendor_id: 154, expense_type: 'C&F Charges at Origin Port', amount: 5000, cus: 'DPRE/26-27/0133' }];

const fake: OracleSource = {
  async select(sql, binds = {}) {
    const vals = Object.entries(binds).filter(([k]) => /^[nrd]\d+$/.test(k)).map(([, v]) => String(v).toUpperCase());
    if (sql.includes('sales_doc_v')) return SALES.filter(r => vals.includes(r.doc_number));
    if (sql.includes('exp_ship_ref_v') && sql.includes("ref_type = 'INVOICE'")) return EXPREF.filter(r => r.ref_type === 'INVOICE' && vals.includes(r.ref_no));
    if (sql.includes('exp_ship_ref_v')) { const t = /ref_type = '(\w+)'/.exec(sql)![1]; return EXPREF.filter(r => r.ref_type === t && vals.some(v => r.ref_no.includes(v))); }
    if (sql.includes('imp_ship_ref_v')) { const t = /ref_type = '(\w+)'/.exec(sql)![1]; return SHIPREF.filter(r => r.ref_type === t && vals.includes(r.ref_no)); }
    if (sql.includes('imp_ship_v')) return SHIP.filter(r => vals.includes(r.shipment_no));
    if (sql.includes('osp_challan_v')) return CHALLAN.filter(r => vals.includes(r.challan_no));
    if (sql.includes('lcm_exp_v')) {
      const rows = LCM.filter(r => vals.includes(String(r.gst ?? '')) || vals.includes(String(r.cus ?? '')));
      if (sql.includes('DISTINCT expense_type')) return rows.filter(r => r.vendor_id === binds.vid).map(r => ({ expense_type: r.expense_type }));
      const g = new Map<string, any>();
      for (const r of rows) { const k = `${r.vendor_id}|${r.expense_type}`; g.set(k, { vendor_id: r.vendor_id, expense_type: r.expense_type, amount: (g.get(k)?.amount ?? 0) + r.amount }); }
      return [...g.values()];
    }
    throw new Error('unexpected ' + sql.slice(0, 60));
  },
};

let app: FastifyInstance;
beforeAll(async () => { app = await freshApp(); clearRefCache(); });
afterAll(async () => { await app.close(); });

describe('reading (N1, N2)', () => {
  it('DK GST invoices are not forwarder job numbers', () => {
    expect(isForwarder('EXP/26310057')).toBe(false);
    expect(isForwarder('DOM/26121365')).toBe(false);
    expect(isForwarder('EXP/MUM/601/2026-2027')).toBe(true);
    expect(isForwarder('EXEM/123')).toBe(true);
    const r: any = { lines: [{ sales_doc_no: 'EXP/26310057' }] }; tidyRefs(r, 'Dorf Reference No     EXP/26310057     1st Approval Person');
    expect(r.lines[0].sales_doc_no).toBe('EXP/26310057');
  });
  it('the tabular "1st / 2nd Approval Person" layout', () => {
    expect(namedPeople('Dorf Reference No      DOM/26121365   1st Approval Person               Arun Ranikar              2nd Approval Person                 Santosh Chavan               Mode'))
      .toEqual(['Arun Ranikar', 'Santosh Chavan']);
  });
  it('import shipment numbers of every unit (D, T, DH, F, M)', () => {
    expect(splitShipment('D/26-27/0031')).toEqual({ consignment: null, shipment: 'D/26-27/0031' });
    expect(splitShipment('504346/M/26-27/0098')).toEqual({ consignment: '504346', shipment: 'M/26-27/0098' });
    expect(splitShipment('DPRE/26-27/0148')).toBeNull();
  });
});

describe('number helpers (N4, N8)', () => {
  it('swaps, revised "/1", lists', () => {
    expect(swaps('EXP/26310057')).toContain('EXP/26130057');
    expect(variants('DOM/25110462')).toEqual(['DOM/25110462', 'DOM/25110462/1']);
    expect(splitNumbers('DPRE/26-27/0133, EXP/26120231')).toEqual(['DPRE/26-27/0133', 'EXP/26120231']);
  });
});

describe('Oracle lookup checks (N3, N4, N10, S1, C1, E1)', () => {
  const run = (lines: any[], related = true) => refChecks(pool, lines, related, fake);
  it('found / not found with a suggestion / cancelled / revised', async () => {
    const c = await run([{ lineNo: 1, salesDocNo: 'DOM/26121365, EXP/26310057' }, { lineNo: 2, salesDocNo: 'FPRE/26-27/0002' }, { lineNo: 3, salesDocNo: 'DOM/25110462' }]);
    expect(c.find(x => x.check === 'Line 1 DOM/26121365')).toMatchObject({ result: 'PASS' });
    expect(c.find(x => x.check === 'Line 1 EXP/26310057')).toMatchObject({ result: 'WARN', message: expect.stringContaining('Did you mean EXP/26130057') });
    expect(c.find(x => x.check === 'Line 2 FPRE/26-27/0002')).toMatchObject({ result: 'WARN', message: expect.stringContaining('CANCELLED') });
    expect(c.find(x => x.check === 'Line 3 DOM/25110462')).toMatchObject({ result: 'PASS' });
  });
  it('not found gives no warning on a bill that is not freight / C&F (N3)', async () => {
    expect(await run([{ lineNo: 1, salesDocNo: 'EXP/26310057' }], false)).toEqual([]);
  });
  it('import shipment by number, else found from the container or BL for the supplier to confirm (S1)', async () => {
    expect((await run([{ lineNo: 1, importRef: 'M/26-27/0098', importRefType: 'SHIPMENT', containerNo: 'HMJU2502955' }]))
      .map(x => x.result)).toEqual(['PASS']);
    const byCont = await run([{ lineNo: 1, containerNo: 'HMJU2502955' }]);
    expect(byCont[0]).toMatchObject({ result: 'WARN', message: expect.stringMatching(/Found from container HMJU2502955: import shipment M\/26-27\/0098 .*please confirm/) });
    const byBl = await run([{ lineNo: 1, importRef: 'USTK26060001', importRefType: 'BL' }]);
    expect(byBl[0].message).toContain('Found from the BL: import shipment M/26-27/0098');
  });
  it('export shipping bill against the custom invoice (E1)', async () => {
    const ok = await run([{ lineNo: 1, salesDocNo: 'DPRE/26-27/0133', importRef: '7852105', importRefType: 'SB' }]);
    expect(ok.find(x => x.check.includes('SB'))).toMatchObject({ result: 'WARN', message: expect.stringContaining('belongs to DHPRE/26-27/0106, not to DPRE/26-27/0133') });
  });
  it('OSP challan: LR on the bill against the move order (C1)', async () => {
    const c = await run([{ lineNo: 1, salesDocNo: 'TCHN/26111132', lrNo: '600999', vehicleNo: 'GJ18AX8239' }]);
    expect(c.map(x => [x.check, x.result])).toEqual([['Line 1 TCHN/26111132', 'PASS'], ['Line 1 LR number', 'WARN']]);
  });
});

describe('LCM (L1 for AP, L2 matrix row)', () => {
  it('expected cost for this supplier only, with the difference', async () => {
    const r = await lcmFor(fake, 29934, [{ lineNo: 1, salesDocNo: 'DOM/26121365', taxable: 70659 }, { lineNo: 2, salesDocNo: 'DPRE/26-27/0133', taxable: 99980.79 }]);
    expect(r[0]).toMatchObject({ expectedTotal: 70659, diff: 0 });
    expect(r[1]).toMatchObject({ expectedTotal: 108700, diff: -8719.21, otherVendors: 1 });
  });
  it('the LCM expense type picks the matrix row (setting lcm_matrix_map)', async () => {
    const map = { 'Export Freight from Origin Port to Destination Port': ['Freight Export'] };
    expect(matchesLcm('Freight Export', ['Export Freight from Origin Port to Destination Port'], map)).toBe(true);
    expect(matchesLcm('Export C & F Charges', ['Export Freight from Origin Port to Destination Port'], map)).toBe(false);
    expect(matchesLcm('Export C & F Charges', ['C&F Charges at Origin Port'], { 'C&F Charges at Origin Port': ['Export C & F Charges '] })).toBe(true);
    await makeUser('paris.bhandarkar@dorfketal.com', ['APPROVER']); await makeUser('manoj.puthran@dorfketal.com', ['APPROVER']);
    await pool.query(`INSERT INTO approval_matrix(org_id, supplier_number, expense_type, natural_account, product, client, cost_centre, location, approver1_name, approver1_email, approver2_name, approver2_email)
      VALUES (102,'29934','Freight Export','624201','BY_PRODUCT','1201','214','101','Paris','paris.bhandarkar@dorfketal.com','Manoj','manoj.puthran@dorfketal.com'),
             (102,'29934','Export C & F Charges','624203','BY_PRODUCT','1201','214','101','Paris','paris.bhandarkar@dorfketal.com','Manoj','manoj.puthran@dorfketal.com')`);
    const r = await routeInvoice(pool, 102, '29934', 81200, null, ['Export Freight from Origin Port to Destination Port']);
    expect(r.chain.map(c => c.email)).toEqual(['paris.bhandarkar@dorfketal.com', 'manoj.puthran@dorfketal.com']);
    expect(r.notes.some(n => n.message.includes('LCM expense type'))).toBe(true);
    const none = await routeInvoice(pool, 102, '29934', 81200, null, []);
    expect(none.options.length).toBe(2);
  });
});
