// v48g: AR receipt automation (tracker rows 40 - 54, G1 - G15) and bank guarantees (rows 14 / 15).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import ExcelJS from 'exceljs';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { adjTypes, fyOf, payerKey, payerOf, receiptTerms, utrOf, arCfg, levelOf } from '../src/lib/ar/engine.js';
import { readAdvice, readTable, readText } from '../src/lib/ar/advice.js';
import { arTick, setArOracle, salesRows, realisation } from '../src/lib/ar/jobs.js';
import type { ArInvoice, ArOracle, ArPostPayload } from '../src/lib/ar/oracleAr.js';
import { identify, ingestFile, type BrsOracle } from '../src/lib/brs/engine.js';
import { setTestBrsOracle } from '../src/routes/brs.js';
import { abgMissing, bgTick, checkBg, parseUpload, pbgToHold, template } from '../src/lib/bg.js';
import { syncWork } from '../src/lib/work.js';
import { freshApp, makeUser, signIn } from './helpers.js';

// ------------------------------------------------------------------ fake Oracle (no real customer data in the repository)
const INV: ArInvoice[] = [
  { customerTrxId: 9001, paymentScheduleId: 19001, trxNumber: 'DOM/26120001', trxDate: '2026-11-20', dueDate: '2026-12-20', orgId: 102, customerId: 501, customerNumber: 'C501', customerName: 'ACME POLYMERS LTD',
    siteUseId: 7501, currency: 'INR', original: 100000, balance: 100000, exchangeRate: null, blDate: null, customerPo: 'PO-1', salesrep: 'R SHARMA', docSequence: '12345', className: 'INV' },
  { customerTrxId: 9002, paymentScheduleId: 19002, trxNumber: 'DOM/26120002', trxDate: '2026-11-22', dueDate: '2026-12-22', orgId: 102, customerId: 501, customerNumber: 'C501', customerName: 'ACME POLYMERS LTD',
    siteUseId: 7501, currency: 'INR', original: 50000, balance: 50000, exchangeRate: null, blDate: null, customerPo: 'PO-2', salesrep: 'R SHARMA', docSequence: '12346', className: 'INV' },
  { customerTrxId: 9003, paymentScheduleId: 19003, trxNumber: 'TAL/26120003', trxDate: '2026-11-25', dueDate: '2026-12-25', orgId: 722, customerId: 501, customerNumber: 'C501', customerName: 'ACME POLYMERS LTD',
    siteUseId: 7502, currency: 'INR', original: 30000, balance: 30000, exchangeRate: null, blDate: null, customerPo: null, salesrep: 'R SHARMA', docSequence: null, className: 'INV' },
  { customerTrxId: 9004, paymentScheduleId: 19004, trxNumber: 'EXP/25212951', trxDate: '2026-02-01', dueDate: '2026-04-01', orgId: 1801, customerId: 601, customerNumber: 'C601', customerName: 'DK FZE',
    siteUseId: 7601, currency: 'USD', original: 29800, balance: 29800, exchangeRate: 86, blDate: '2026-02-05', customerPo: null, salesrep: 'EXPORT DESK', docSequence: null, className: 'INV' },
];
const posted: ArPostPayload[] = []; const moves: any[] = []; const clears: any[] = [];
const fakeAr: ArOracle = {
  async invoicesByNumber(nums) { const u = nums.map(n => n.toUpperCase()); return INV.filter(i => u.includes(i.trxNumber) || (i.docSequence && u.includes(i.docSequence))); },
  async openInvoices(c) { return INV.filter(i => i.customerId === c); },
  async customers(q) { return q.toUpperCase().includes('ACME') || 'ACME POLYMERS'.includes(q.toUpperCase()) ? [{ customerId: 501, customerNumber: 'C501', customerName: 'ACME POLYMERS LTD', orgId: 102, siteUseId: 7501, intercompany: false }] : []; },
  async customer(id) { return id === 501 ? { customerId: 501, customerNumber: 'C501', customerName: 'ACME POLYMERS LTD', orgId: 102, siteUseId: 7501, intercompany: false }
    : id === 601 ? { customerId: 601, customerNumber: 'C601', customerName: 'DK FZE', orgId: 1801, siteUseId: 7601, intercompany: true } : null; },
  async activities() { return []; },
  async slaSegments() { return { product: '9914', client: '1201' }; },
  async periodOpen(_o, d) { return d >= '2026-12-01'; },
  async onAccount() { return [{ cashReceiptId: 6352204, receiptNumber: 'ADV0001', orgId: 102, receiptDate: '2026-12-22', currency: 'INR', customerId: 501, customerName: 'ACME POLYMERS LTD', onAccount: 215000 }]; },
  async post(p) { posted.push(p); return { status: 'S', message: 'ok', cashReceiptId: 7000 + posted.length, existed: false,
    applications: p.applications.map((a, i) => ({ key: a.key, raId: 8000 + i })), adjustments: p.adjustments.map((a, i) => ({ key: a.key, id: 9100 + i, number: `ADJ${i}`, ccid: a.costCentre ? 5975150 : null })) }; },
  async move(p) { moves.push(p); return { status: 'S', message: 'moved' }; },
  async reverse() { return { status: 'S', message: 'reversed' }; },
  async clearMulti(p) { clears.push(p); return { status: 'S', message: 'reconciled' }; },
  async unrealised() { return [{ orgId: 1801, trxNumber: 'EXP/25212951', trxDate: '2026-02-01', blDate: '2026-02-05', customerName: 'DK FZE', currency: 'USD', original: 29800, balance: 29800, customerTrxId: 9004 }]; },
  async outstanding() { return [{ orgId: 102, customerName: 'ACME POLYMERS LTD', location: 'Vapi', itemDescription: 'Additive X', trxNumber: 'DOM/26120001', trxDate: '2026-11-20', dueDate: '2026-12-20', customerPo: 'PO-1', commercialInvoice: null, currency: 'INR', original: 100000, balance: 100000, salesrep: 'R SHARMA', customerTrxId: 9001 }]; },
  // v48l (row 64): what the AR sales person rules look at (views v1.47 V84)
  async invAttrs() { return [{ customerTrxId: 9001, orgId: 102, trxNumber: 'DOM/26120001', customerNumber: '8030', trxType: 'DOM INVOICE', billToSite: 'VAPI', billToCity: 'Vapi', shipToSite: null, shipToCity: null, items: 'Additive X', warehouses: null }]; },
};
const brsCalls: any[] = [];
const fakeBrs: BrsOracle = {
  async openEntries() { return []; }, async importPayments() { return []; }, async unitByPaymentRef() { return []; }, async unitByReceiptRef() { return []; }, async unitByGuarantee() { return null; },
  async cashflows() { return []; }, async createMisc() { return { receiptId: 1 }; }, async loadStatement() { return { status: 'S', message: 'ok' }; },
  async submit(option) { brsCalls.push(option); return 9900 + brsCalls.length; }, async requestDone() { return { done: true, ok: true, text: 'C/C' }; },
  async statementLines() { return { headerId: null, lines: [] }; }, async setLineNumber() { return { status: 'S', message: 'ok' }; }, async setCashflowNumber() { return { status: 'S', message: 'ok' }; }, async clearImport() { return { status: 'S', message: 'ok' }; },
};

let app: FastifyInstance; let prep: string, appr: string, head: string, hod: string, fin: string, fin2: string, apm: string; let prepId: number;
let acct = 0;
const inj = (cookie: string, method: string, url: string, payload?: any) => app.inject({ method: method as any, url, headers: { cookie }, payload });
async function credit(amount: number, text: string, number: string | null, opts: { utr?: string | null; account?: number } = {}) {
  const a = opts.account ?? acct;
  const sid = Number((await pool.query(`INSERT INTO brs_statement(account_id, statement_number, statement_date, status) VALUES ($1,$2,'2026-12-20','IMPORTED') RETURNING id`, [a, `S${Math.random().toString().slice(2, 10)}`])).rows[0].id);
  const lid = Number((await pool.query(`INSERT INTO brs_line(statement_id, line_no, trx_date, dc, amount, text, utr, item_type, number_written, status, oracle_line_id) VALUES ($1,1,'2026-12-20','C',$2,$3,$4,'T22',$5,'EXTERNAL',$6) RETURNING id`,
    [sid, amount, text, opts.utr ?? null, number, 5800000 + Math.floor(Math.random() * 99999)])).rows[0].id);
  return { sid, lid };
}
const itemOf = async (lid: number) => (await pool.query(`SELECT * FROM ar_item WHERE line_id=$1`, [lid])).rows[0];

beforeAll(async () => {
  app = await freshApp();
  setOracleSource({ async select(sql: string, b?: any) {
    if (/po_hdr_v/.test(sql)) return b?.p === '41123456' && Number(b?.o) === 1499 ? [{ po_header_id: 555, org_id: 1499, po_number: '41123456', vendor_id: 33001, vendor_name: 'ACME ENGINEERING PVT LTD', agent_id: 1, buyer_name: 'R PATIL', authorization_status: 'APPROVED' }] : [];
    if (/po_v\b/.test(sql)) return [{ po_note_to_vendor: 'PBG 10% of PO value to be submitted', currency_code: 'INR', quantity: 10, quantity_cancelled: 0, price_override: 125000 }];
    return []; }, async call() { return {}; } });
  setArOracle(fakeAr, fakeBrs); setTestBrsOracle(fakeBrs);
  prepId = await makeUser('priyesh@dorfketal.com', ['AR_TEAM']); await makeUser('anita@dorfketal.com', ['AR_APPROVER']); await makeUser('mitesh@dorfketal.com', ['AR_HEAD']);
  await makeUser('saleshod@dorfketal.com', ['SALES_HOD']); await makeUser('fin@dorfketal.com', ['AP_FINANCE']); await makeUser('fin2@dorfketal.com', ['AP_FINANCE']); await makeUser('apm@dorfketal.com', ['AP_MANAGER']);
  prep = await signIn(app, 'priyesh@dorfketal.com'); appr = await signIn(app, 'anita@dorfketal.com'); head = await signIn(app, 'mitesh@dorfketal.com'); hod = await signIn(app, 'saleshod@dorfketal.com');
  fin = await signIn(app, 'fin@dorfketal.com'); fin2 = await signIn(app, 'fin2@dorfketal.com'); apm = await signIn(app, 'apm@dorfketal.com');
  acct = Number((await pool.query(`SELECT id FROM brs_account WHERE account_num='8411794945'`)).rows[0].id);
  await pool.query(`UPDATE setting SET value = value || '{"enabled": true}' WHERE key='ar_receipts'`);
  for (const o of [102, 722, 1801]) await pool.query(`INSERT INTO ar_receipt_method(account_num, org_id, receipt_method_id) VALUES ('8411794945',$1,$2)`, [o, 49000 + o]);
  for (const [code, org, fy, id] of [['TDS', 102, '2026-27', 74027], ['IGST_TDS', 102, null, 74028], ['KPI', 102, null, 74045], ['LD', 102, null, 74049], ['ROUNDING', 102, null, 74050], ['BANK_CHARGES', 1801, null, 74060], ['TDS', 722, '2026-27', 74031]] as const)
    await pool.query(`INSERT INTO ar_activity_map(code, org_id, fy, receivables_trx_id) VALUES ($1,$2,$3,$4)`, [code, org, fy, id]);
  await pool.query(`INSERT INTO ar_approval_limit(login_id, currency, max_amount) VALUES ('anita@dorfketal.com','INR',10000)`);
});
afterAll(async () => { setArOracle(null); setTestBrsOracle(null); setOracleSource(null); await app.close(); });

describe('AR helpers (G1, G3, G5, G9)', () => {
  const rules = [
    { bank_code: 'ANY', source: 'UTR', pattern: '^([A-Z0-9]{10,30})$', strip_zeros: false, priority: 10 },
    { bank_code: 'ANY', source: 'TEXT', pattern: '\\b([A-Z]{4}[RHN0-9][0-9A-Z]{10,21})\\b', strip_zeros: false, priority: 20 },
    { bank_code: 'CITI', source: 'CUSTOMER_REF', pattern: '^0*([A-Z]?[0-9A-Z]{6,20})$', strip_zeros: true, priority: 15 },
  ];
  it('G1: UTR from the reader field, from the text, Citi bill reference without leading zeros', () => {
    expect(utrOf({ utr: 'SBIN226320811163' }, 'KOTAK', rules)?.number).toBe('SBIN226320811163');
    expect(utrOf({ text: 'NEFT IOBAR52026122200703135 HERITAGE BIOTECH' }, 'KOTAK', rules)?.number).toBe('IOBAR52026122200703135');
    expect(utrOf({ customer_ref: '000C0126F6551' }, 'CITI', rules)?.number).toBe('C0126F6551');
    expect(utrOf({ text: 'CASH DEPOSIT' }, 'KOTAK', rules)).toBeNull();
  });
  it('G3: payer words and key', () => {
    expect(payerOf('NEFT IOBAR52026122200703135 HERITAGE BIOTECH PVT LTD IOBA0001234')).toBe('HERITAGE BIOTECH');
    expect(payerKey('Acme Polymers Pvt. Ltd.')).toBe(payerKey('ACME POLYMERS LIMITED'));
  });
  it('TDS year from the invoice date; LINE / closing INVOICE rule (5.93, 5.99)', () => {
    expect(fyOf('2026-03-31')).toBe('2025-26'); expect(fyOf('2026-04-01')).toBe('2026-27');
    expect(adjTypes(6386.08, 600.08, [276, 5510])).toEqual(['LINE', 'INVOICE']);
    expect(adjTypes(10000, 5000, [276, 500])).toEqual(['LINE', 'LINE']);
  });
  it('G9: FC into an INR account = invoice currency at the bank rate; FC account = account currency at 1001', async () => {
    const cfg = await arCfg(pool);
    const t = receiptTerms({ currency: 'INR', amount: 2745417.85, receipt_currency: 'USD', receipt_amount: 29740, trx_date: '2026-12-24' }, cfg);
    expect(t.currency).toBe('USD'); expect(t.amount).toBe(29740); expect(t.rateType).toBe('User'); expect(t.rate!.toFixed(5)).toBe('92.31398');
    const f = receiptTerms({ currency: 'USD', amount: 792037.6, receipt_currency: null, trx_date: '2026-12-16' }, cfg);
    expect(f).toMatchObject({ currency: 'USD', amount: 792037.6, rateType: '1001', rate: null });
  });
  it('G4: advice table with TDS / GST TDS / KPI columns and an unreadable text', async () => {
    const a = readTable([['Remittance advice'], ['Invoice No', 'Invoice Amount', 'TDS', 'GST TDS', 'KPI', 'Net Paid'], ['DOM/26120001', '1,00,000.00', '1,000.00', '2,000.00', '500.00', '96,500.00'], ['Total', '', '', '', '', '96500']])!;
    expect(a.lines).toEqual([{ invoice: 'DOM/26120001', amount: 100000, paid: 96500, deductions: [{ code: 'TDS', amount: 1000 }, { code: 'IGST_TDS', amount: 2000 }, { code: 'KPI', amount: 500 }] }]);
    const t = readText('Dear Sir\nWe have paid DOM/26120002 50,000.00 49,000.00 against UTR No: HDFCR52026122012345678\nRegards')!;
    expect(t.utr).toBe('HDFCR52026122012345678'); expect(t.lines[0]).toMatchObject({ invoice: 'DOM/26120002', paid: 49000 });
    expect((await readAdvice(Buffer.from('hello'), 'x.txt', 'text/plain', null)).status).toBe('NOT_READ');
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('S'); ws.addRow(['Bill No', 'Gross', 'TDS', 'Paid']); ws.addRow(['DOM/26120002', 50000, 1000, 49000]);
    const x = await readAdvice(Buffer.from(await wb.xlsx.writeBuffer()), 'a.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', null);
    expect(x.status).toBe('READ'); expect(x.advice!.lines[0].deductions).toEqual([{ code: 'TDS', amount: 1000 }]);
  });
});

describe('G1 in the BRS load: accounts switched on get the UTR on customer credits', () => {
  it('UTR by rule only on an account switched on (after its load test)', async () => {
    const mt = `{1:F0112345678901X0000000000}{2:I94012345678901XN}{4:
:20:70101
:25:8411794945
:28C:70101
:60F:C261220INR0,00
:61:2612201220C75000,00NMSCNOREF
:86:NEFT IOBAR52026122200703135 HERITAGE BIOTECH IOBA0001234
:62F:C261220INR75000,00
-}`;
    await pool.query(`UPDATE brs_account SET ar_on=true WHERE id=$1`, [acct]);
    const r = await ingestFile(pool, { channel: 'H2H', name: 'k_ar.txt', buf: Buffer.from(mt) });
    expect(r.error ?? null).toBeNull();
    const sid = Number((await pool.query(`SELECT s.id FROM brs_statement s JOIN brs_line l ON l.statement_id=s.id WHERE l.text LIKE '%IOBAR52026122200703135%' ORDER BY s.id DESC LIMIT 1`)).rows[0].id);
    await identify(pool, fakeBrs, sid);
    const l = (await pool.query(`SELECT item_type, number_written, rule FROM brs_line WHERE statement_id=$1`, [sid])).rows[0];
    expect(l.item_type).toBe('T22'); expect(l.number_written).toBe('IOBAR52026122200703135'); expect(l.rule).toMatch(/G1/);
    await pool.query(`UPDATE brs_account SET ar_on=false WHERE id=$1`, [acct]);
  });
});

describe('AR receipts end to end (G2 - G11)', () => {
  let lid = 0; let id = 0;
  it('G2: a T22 credit becomes a receipt item; G3: payer suggested, never a receipt without confirmation', async () => {
    ({ lid } = await credit(145500, 'NEFT CITIR52026122000001111 ACME POLYMERS LTD CITI0000001', 'CITIR52026122000001111'));
    await arTick(pool);
    const it = await itemOf(lid); id = Number(it.id);
    expect(it.status).toBe('NEW'); expect(it.receipt_number).toBe('CITIR52026122000001111'); expect(it.payer_text).toBe('ACME POLYMERS');
    expect(it.suggestion[0].customerName).toBe('ACME POLYMERS LTD');
    expect(posted.length).toBe(0);
    // retried hourly: not again within the hour
    const tries = it.tries; await arTick(pool); expect((await itemOf(lid)).tries).toBe(tries);
  });
  it('the AR team confirms the customer; the payer text is learned', async () => {
    expect((await inj(appr, 'POST', `/api/ar/items/${id}/customer`, { customerId: 501 })).statusCode).toBe(403);
    expect((await inj(prep, 'POST', `/api/ar/items/${id}/customer`, { customerId: 501 })).statusCode).toBe(200);
    expect((await itemOf(lid)).status).toBe('TO_PREPARE');
    expect(Number((await pool.query(`SELECT hits FROM ar_payer_map WHERE payer_key=$1`, [payerKey('ACME POLYMERS')])).rows[0].hits)).toBe(1);
  });
  it('G4 / G5: the advice is read and fills invoices and deductions', async () => {
    const csv = 'Invoice No,Invoice Amount,TDS,GST TDS,KPI,Net Paid\nDOM/26120001,100000.00,1000.00,2000.00,500.00,96500.00\nDOM/26120002,50000.00,1000.00,,,49000.00\nDOM/99999999,10.00,,,,10.00\n';
    const r = await inj(prep, 'POST', `/api/ar/items/${id}/advice`, { fileName: 'acme_advice.csv', base64: Buffer.from(csv).toString('base64') });
    expect(r.statusCode).toBe(200); expect(r.json().notFound).toEqual(['DOM/99999999']);
    const d = (await inj(prep, 'GET', `/api/ar/items/${id}`)).json();
    expect(d.plan.length).toBe(2);
    expect(d.plan[0].deductions.map((x: any) => x.code)).toEqual(['TDS', 'IGST_TDS', 'KPI']);
    expect(d.plan[0].deductions[0].fy).toBe('2026-27');
    expect(d.problems).toEqual([]);   // 96,500 + 49,000 = 145,500 credited
    expect((await inj(prep, 'POST', `/api/ar/items/${id}/advice`, { fileName: 'again.csv', base64: Buffer.from(csv).toString('base64') })).statusCode).toBe(400);
  });
  it('G6: submit; KPI waits for the Sales HOD; the approver above her limit goes to the AR Head; preparer never approves', async () => {
    expect((await inj(prep, 'POST', `/api/ar/items/${id}/submit`)).statusCode).toBe(200);
    expect((await itemOf(lid)).approver_level).toBe('APPROVER');   // 4,500 within 10,000
    expect((await inj(appr, 'POST', `/api/ar/items/${id}/approve`)).json().error).toMatch(/KPI \/ LD/);
    const dk = (await inj(hod, 'GET', '/api/ar/deductions/pending')).json();
    expect(dk.length).toBe(1); expect(dk[0].code).toBe('KPI');
    expect((await inj(hod, 'POST', `/api/ar/deductions/${dk[0].id}/decide`, { approve: true })).statusCode).toBe(200);
    await pool.query(`UPDATE ar_approval_limit SET max_amount=1000`);
    expect(await levelOf(pool, id, 'anita@dorfketal.com')).toBe('HEAD');
    expect((await inj(appr, 'POST', `/api/ar/items/${id}/approve`)).json().error).toMatch(/AR Head/);
    await pool.query(`UPDATE ar_approval_limit SET max_amount=10000`);
    expect((await inj(appr, 'POST', `/api/ar/items/${id}/approve`)).statusCode).toBe(200);
    expect((await itemOf(lid)).status).toBe('APPROVED');
  });
  it('G7: posted as one unit with LINE / INVOICE adjustments and the KPI account; AutoReconciliation submitted; read back', async () => {
    await arTick(pool);
    expect((await itemOf(lid)).status).toBe('POSTED');
    const p = posted[posted.length - 1];
    expect(p).toMatchObject({ orgId: 102, kind: 'CASH', receiptNumber: 'CITIR52026122000001111', amount: 145500, currency: 'INR', methodId: 49102, customerId: 501 });
    expect(p.applications.map(a => a.amount)).toEqual([96500, 49000]);
    expect(p.adjustments.map(a => [a.type, a.amount, a.activityId, a.costCentre])).toEqual([['LINE', -1000, 74027, null], ['LINE', -2000, 74028, null], ['INVOICE', -500, 74045, '101'], ['INVOICE', -1000, 74027, null]]);
    expect(brsCalls).toContain('RECON');
    const reg = (await inj(appr, 'GET', '/api/ar/register')).json();
    const ref = (await itemOf(lid)).ref;
    expect(reg.filter((r: any) => r.ref === ref).map((r: any) => r.adjustment_number).filter(Boolean).length).toBe(4);
    await pool.query(`UPDATE brs_line SET status='RECONCILED' WHERE id=$1`, [lid]);
    await arTick(pool);
    expect((await itemOf(lid)).status).toBe('RECONCILED');
  });
  it('G10: one line paying two units = two receipts, then the line is reconciled to both', async () => {
    const c = await credit(130000, 'RTGS UTIBR52026122000002222 ACME POLYMERS', 'UTIBR52026122000002222');
    await arTick(pool); const it = await itemOf(c.lid);
    await inj(prep, 'POST', `/api/ar/items/${it.id}/customer`, { customerId: 501 });
    const plan = { kind: 'CUSTOMER', lines: [
      { kind: 'INVOICE', orgId: 102, customerTrxId: 9001, paymentScheduleId: 19001, trxNumber: 'DOM/26120001', trxDate: '2026-11-20', invoiceCurrency: 'INR', balanceBefore: 100000, amountApplied: 100000 },
      { kind: 'INVOICE', orgId: 722, customerTrxId: 9003, paymentScheduleId: 19003, trxNumber: 'TAL/26120003', trxDate: '2026-11-25', invoiceCurrency: 'INR', balanceBefore: 30000, amountApplied: 30000 }] };
    const r = await inj(prep, 'POST', `/api/ar/items/${it.id}/plan`, plan);
    expect(r.json().problems).toEqual([]);
    expect((await inj(prep, 'POST', `/api/ar/items/${it.id}/submit`)).statusCode).toBe(200);
    expect((await inj(prep, 'POST', `/api/ar/items/${it.id}/approve`)).statusCode).toBe(403);
    expect((await inj(appr, 'POST', `/api/ar/items/${it.id}/approve`)).statusCode).toBe(200);
    const before = posted.length; await arTick(pool);
    expect(posted.length - before).toBe(2);
    expect(posted.slice(-2).map(p => [p.orgId, p.amount])).toEqual([[102, 100000], [722, 30000]]);
    expect(clears.length).toBe(1); expect(clears[0].receipts.length).toBe(2);
    expect((await itemOf(c.lid)).status).toBe('RECONCILED');
  });
  it('G8: advance On Account (no GST at receipt), moved to invoices later by preparer + approver', async () => {
    const c = await credit(215000, 'NEFT HDFCR52026122000003333 ACME POLYMERS', 'HDFCR52026122000003333');
    await arTick(pool); const it = await itemOf(c.lid);
    await inj(prep, 'POST', `/api/ar/items/${it.id}/customer`, { customerId: 501 });
    expect((await inj(prep, 'POST', `/api/ar/items/${it.id}/plan`, { kind: 'ADVANCE', lines: [{ kind: 'INVOICE', orgId: 102, amountApplied: 215000 }] })).statusCode).toBe(400);
    expect((await inj(prep, 'POST', `/api/ar/items/${it.id}/plan`, { kind: 'ADVANCE', lines: [{ kind: 'ON_ACCOUNT', orgId: 102, amountApplied: 215000 }] })).json().problems).toEqual([]);
    await inj(prep, 'POST', `/api/ar/items/${it.id}/submit`); await inj(appr, 'POST', `/api/ar/items/${it.id}/approve`); await arTick(pool);
    expect(posted[posted.length - 1]).toMatchObject({ onAccount: 215000, applications: [], adjustments: [] });
    const oa = (await inj(prep, 'GET', '/api/ar/onaccount')).json();
    const m = await inj(prep, 'POST', '/api/ar/moves', { orgId: 102, cashReceiptId: oa[0].cashReceiptId, receiptNumber: oa[0].receiptNumber, customerName: oa[0].customerName, onAccount: oa[0].onAccount,
      lines: [{ customerTrxId: 9002, paymentScheduleId: 19002, trxNumber: 'DOM/26120002', amount: 50000 }] });
    expect(m.statusCode).toBe(200);
    expect((await inj(prep, 'POST', `/api/ar/moves/${m.json().id}/approve`)).statusCode).toBe(403);
    expect((await inj(appr, 'POST', `/api/ar/moves/${m.json().id}/approve`)).json().status).toBe('POSTED');
    expect(moves[0].applications[0].amount).toBe(50000);
  });
  it('Water Division: misc receipt in Taloja to the inter-unit account', async () => {
    const c = await credit(25000, 'NEFT SBIN226320811163 WATER CUSTOMER', 'SBIN226320811163');
    await arTick(pool); const it = await itemOf(c.lid);
    const rule = (await pool.query(`SELECT id FROM ar_misc_rule WHERE kind='WATER'`)).rows[0].id;
    await pool.query(`INSERT INTO ar_receipt_method(account_num, org_id, receipt_method_id) SELECT '8411794945', 722, 49011 WHERE NOT EXISTS (SELECT 1 FROM ar_receipt_method WHERE org_id=722)`);
    expect((await inj(prep, 'POST', `/api/ar/items/${it.id}/plan`, { kind: 'WATER', miscRuleId: rule, lines: [] })).json().problems).toEqual([]);
    await inj(prep, 'POST', `/api/ar/items/${it.id}/submit`); await inj(appr, 'POST', `/api/ar/items/${it.id}/approve`); await arTick(pool);
    expect(posted[posted.length - 1]).toMatchObject({ kind: 'MISC', orgId: 722, misc: { activityId: 12003, ccid: 5805057 }, receiptNumber: 'SBIN226320811163' });
  });
  it('a closed GL period holds the receipt; the approver gives a new GL date', async () => {
    const c = await credit(1000, 'NEFT ICICR52026111900004444 ACME POLYMERS', 'ICICR52026111900004444');
    await arTick(pool); const it = await itemOf(c.lid);
    await inj(prep, 'POST', `/api/ar/items/${it.id}/customer`, { customerId: 501 });
    const r = await inj(prep, 'POST', `/api/ar/items/${it.id}/plan`, { kind: 'ADVANCE', glDate: '2026-11-19', lines: [{ kind: 'ON_ACCOUNT', orgId: 102, amountApplied: 1000 }] });
    expect(r.json().problems.join()).toMatch(/GL period/);
    expect((await inj(prep, 'POST', `/api/ar/items/${it.id}/submit`)).statusCode).toBe(400);
  });
  it('not a customer receipt: back to the BRS work queue (T19)', async () => {
    const c = await credit(500, 'INTEREST CREDIT', null);
    await arTick(pool); const it = await itemOf(c.lid);
    expect(it.receipt_number).toBe(`P${c.lid}`);
    expect((await inj(prep, 'POST', `/api/ar/items/${it.id}/not-receipt`, { note: 'Bank interest' })).statusCode).toBe(200);
    expect((await pool.query(`SELECT item_type FROM brs_queue WHERE line_id=$1 AND status='OPEN'`, [c.lid])).rows[0].item_type).toBe('T19');
  });
  it('G11: My work shows AR items to prepare and the daily control ties', async () => {
    await syncWork(pool);
    const w = (await pool.query(`SELECT work_type FROM work_item WHERE work_type LIKE 'AR_%' AND closed_at IS NULL`)).rows.map(r => r.work_type);
    expect(w).toContain('AR_PREPARE');
    const ctl = (await inj(appr, 'GET', '/api/ar/control?from=2026-12-01&to=2026-12-31')).json();
    expect(ctl.every((r: any) => r.ties)).toBe(true);
  });
  it('G14 / G15: realisation report rows with FIRC; statements for sales persons (draft, remarks, send)', async () => {
    const r = await realisation(pool, fakeAr, new Date('2026-12-25T06:00:00Z'));
    expect(r.cutOff).toBe('2026-03-25'); expect(r.rows[0].trxNumber).toBe('EXP/25212951');
    expect(salesRows([{ orgId: 102, customerName: 'A', location: null, itemDescription: null, trxNumber: 'X', trxDate: '2026-11-20', dueDate: '2026-12-20', customerPo: null, commercialInvoice: null, currency: 'INR', original: 1, balance: 1, salesrep: null, customerTrxId: 1 }], '2026-12-25')[0].slice(7, 9)).toEqual([35, 5])   // v48l: Region column after the customer;
    await pool.query(`INSERT INTO ar_sales_person(salesrep, email) VALUES ('R SHARMA','rsharma@dorfketal.com')`);
    const sp = Number((await pool.query(`SELECT id FROM ar_sales_person`)).rows[0].id);
    // v48l (row 64): the invoice reaches the sales person through a rule (customer 8030), not the Oracle salesperson
    await pool.query(`INSERT INTO ar_sales_rule(priority, customer_number, sales_person_ids, region) VALUES (90, '8030', $1, 'Oil & field')`, [[sp]]);
    const s = await inj(prep, 'POST', '/api/ar/statements', { salesPersonIds: [sp] });
    const sid = s.json().ids[0];
    expect((await inj(prep, 'POST', `/api/ar/statements/${sid}/remarks`, { remarks: { 9001: { remark: 'Follow up' } } })).statusCode).toBe(200);
    expect((await inj(prep, 'POST', `/api/ar/statements/${sid}/send`)).statusCode).toBe(200);
    expect((await pool.query(`SELECT count(*)::int AS n FROM mail_outbox WHERE to_address='rsharma@dorfketal.com'`)).rows[0].n).toBe(1);
  });
  it('G12: AR masters are maker-checker (AR Head / AR approver)', async () => {
    // v48k (review L4): the activity comes from Oracle's list (views v1.46 V83); its account and CCID are filled
    await pool.query(`INSERT INTO lov_value(set_code, code, meaning, parent, attrs, source) VALUES ('ora_ar_activity','13999','Scrap sale · MISCCASH','722',
      '{"orgId":722,"name":"Scrap sale","type":"MISCCASH","account":"11.436128.9951.1201.000.101.00.0000.000","ccid":555}','test')`);
    const r = await inj(appr, 'POST', '/api/masters/ar_misc_rule/requests', { action: 'CREATE', reason: 'Scrap sale credits', values: { name: 'Scrap sale', kind: 'OTHER', words: 'SCRAP', org_id: 722, activity_id: 13999 } });
    expect(r.statusCode).toBe(200);
    const cr = (await pool.query(`SELECT id FROM change_request WHERE entity='ar_misc_rule' AND status='PENDING'`)).rows[0].id;
    expect((await inj(appr, 'POST', `/api/change-requests/${cr}/approve`)).statusCode).toBe(403);
    expect((await inj(head, 'POST', `/api/change-requests/${cr}/approve`)).statusCode).toBe(200);
    expect((await pool.query(`SELECT ccid::int, account, activity_name FROM ar_misc_rule WHERE name='Scrap sale'`)).rows).toEqual([{ ccid: 555, account: '11.436128.9951.1201.000.101.00.0000.000', activity_name: 'Scrap sale' }]);
  });
});

describe('Bank guarantees (rows 14 / 15)', () => {
  let gid = 0;
  it('checks: expiry before the received date is a warning, issue after expiry a problem', () => {
    expect(checkBg({ kind: 'PBG', poNumber: 'P', bgNumber: 'B1', amount: 1, issueDate: '2026-01-01', expiryDate: '2025-12-01' }).problems).toContain('The issue date is after the expiry date');
    expect(checkBg({ kind: 'PBG', poNumber: 'P', bgNumber: 'B1', amount: 1, expiryDate: '2025-11-05', receivedDate: '2025-11-10' }).warnings.join()).toMatch(/before the received date/);
  });
  it('AP records a PBG against a PO checked in Oracle; supplier from the PO', async () => {
    expect((await inj(fin, 'POST', '/api/bg', { kind: 'PBG', orgId: 1499, poNumber: '99999999', bgNumber: 'BG1', amount: 1000, expiryDate: '2027-11-30' })).statusCode).toBe(400);
    const r = await inj(fin, 'POST', '/api/bg', { kind: 'PBG', orgId: 1499, poNumber: '41123456', bgNumber: 'BG0012345', bankName: 'HDFC Bank', amount: 125000, issueDate: '2025-11-01', expiryDate: '2027-11-30', receivedDate: '2025-11-10' });
    expect(r.statusCode).toBe(200); gid = r.json().id;
    expect((await pool.query(`SELECT supplier_name FROM bank_guarantee WHERE id=$1`, [gid])).rows[0].supplier_name).toBe('ACME ENGINEERING PVT LTD');
    const card = (await inj(fin, 'GET', '/api/bg/po/1499/41123456')).json();
    expect(card.po.basic).toBe(1250000); expect(card.suggestedPbg).toBe(125000); expect(card.guarantees.length).toBe(1);
  });
  it('PBG retention: required and not received -> amount to hold; received -> nothing', async () => {
    expect((await inj(fin, 'POST', '/api/bg/requirement', { orgId: 1499, poNumber: '41200000', pbgRequired: true, pbgAmount: 50000, abgRequired: true })).statusCode).toBe(200);
    expect(await pbgToHold(pool, 1499, '41200000')).toBe(50000);
    expect(await pbgToHold(pool, 1499, '41123456')).toBe(0);
  });
  it('ABG: from abgForAdvanceFrom a PO advance needs its ABG received', async () => {
    expect(await abgMissing(pool, 1499, '41200000')).toBeNull();
    await pool.query(`UPDATE setting SET value = value || '{"abgForAdvanceFrom": "2026-01-01"}' WHERE key='bg_control'`);
    expect(await abgMissing(pool, 1499, '41200000')).toMatch(/ABG/);
    await pool.query(`UPDATE setting SET value = value || '{"abgForAdvanceFrom": null}' WHERE key='bg_control'`);
  });
  it('extension = new record, old one REPLACED', async () => {
    const r = await inj(fin, 'POST', `/api/bg/${gid}/extend`, { expiryDate: '2028-03-31' });
    expect(r.statusCode).toBe(200);
    expect((await pool.query(`SELECT status, replaced_by FROM bank_guarantee WHERE id=$1`, [gid])).rows[0]).toMatchObject({ status: 'REPLACED', replaced_by: String(r.json().id) });
    gid = r.json().id;
  });
  it('return: buyer confirmation recorded by AP, AP Manager approves, letter numbered, POD closes it', async () => {
    expect((await inj(fin, 'POST', `/api/bg/${gid}/actions`, { kind: 'RETURN', buyerName: 'R Patil', buyerConfirmedAt: '2026-12-24', reason: 'PO completed' })).statusCode).toBe(200);
    const a = (await pool.query(`SELECT id FROM bg_action WHERE bg_id=$1`, [gid])).rows[0].id;
    expect((await inj(apm, 'POST', `/api/bg/actions/${a}/approve`)).json().error).toMatch(/letterNext/);
    await pool.query(`UPDATE setting SET value = value || '{"letterNext": 33}' WHERE key='bg_control'`);
    const ok = await inj(apm, 'POST', `/api/bg/actions/${a}/approve`);
    expect(ok.json().letter).toBe('DKCL/RTN/BG033');
    expect((await inj(fin, 'GET', `/api/bg/${gid}/letter`)).body).toMatch(/DKCL\/RTN\/BG033/);
    expect((await inj(fin, 'POST', `/api/bg/${gid}/close`, { returnedTo: 'Mr Shah', address: 'Plot 1, MIDC Andheri', returnedDate: '2026-12-26' })).json().error).toMatch(/POD/);
    expect((await inj(fin, 'POST', `/api/bg/${gid}/close`, { returnedTo: 'Mr Shah', address: 'Plot 1, MIDC Andheri', returnedDate: '2026-12-26', courier: 'Blue Dart', pod: 'BD123' })).statusCode).toBe(200);
    expect((await pool.query(`SELECT status FROM bank_guarantee WHERE id=$1`, [gid])).rows[0].status).toBe('RETURNED');
  });
  it('ABG is returned only at its expiry', async () => {
    const r = await inj(fin, 'POST', '/api/bg', { kind: 'ABG', orgId: 1499, poNumber: '41123456', bgNumber: 'ABG777', amount: 50000, expiryDate: '2027-06-30', receivedDate: '2026-12-01' });
    expect((await inj(fin, 'POST', `/api/bg/${r.json().id}/actions`, { kind: 'RETURN', buyerName: 'R Patil', buyerConfirmedAt: '2026-12-24', reason: 'Advance adjusted' })).json().error).toMatch(/only at its expiry/);
  });
  it('template upload checked and loaded only after a second AP user approves', async () => {
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(await template() as any);
    const ws = wb.getWorksheet('BG Received')!; ws.spliceRows(2, 1);
    ws.addRow(['Taloja', 722, 'PBG', 'X', '', '41123456', 'BGOLD1', 'SBI', '', 90000, 'INR', '2025-10-01', '2026-10-31', '', 'N', 'Stores', '2025-10-05', 'AP', '2025-10-06', '']);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const p = await parseUpload(buf); expect(p.problems).toEqual([]); expect(p.rows[0]).toMatchObject({ kind: 'PBG', orgId: 722, expiryDate: '2026-10-31' });
    const u = await inj(fin, 'POST', '/api/bg/uploads', { fileName: 'existing.xlsx', base64: buf.toString('base64') });
    expect(u.statusCode).toBe(200);
    // PO 41123456 is in OU 1499 in the fake Oracle: not found in 722 -> problem, cannot be approved
    expect(u.json().problems.join()).toMatch(/not found/);
    expect((await inj(fin2, 'POST', `/api/bg/uploads/${u.json().id}/approve`)).statusCode).toBe(400);
    expect((await inj(fin, 'POST', `/api/bg/uploads/${u.json().id}/reject`)).statusCode).toBe(403);
    expect((await inj(fin2, 'POST', `/api/bg/uploads/${u.json().id}/reject`, { note: 'wrong unit' })).statusCode).toBe(200);
  });
  it('daily: reminder 15 days before expiry, then EXPIRED', async () => {
    await pool.query(`INSERT INTO bank_guarantee(kind, org_id, supplier_name, po_number, bg_number, amount, expiry_date, received_date) VALUES ('PBG',1499,'ACME','41123456','BGSOON',1000,'2027-01-05','2026-01-01')`);
    const r = await bgTick(pool, new Date('2026-12-25T06:00:00Z'));
    expect(r.reminders).toBe(1);
    expect((await bgTick(pool, new Date('2026-12-26T06:00:00Z'))).reminders).toBe(0);
    expect((await bgTick(pool, new Date('2027-01-06T06:00:00Z'))).expired).toBeGreaterThanOrEqual(1);
    await syncWork(pool);
    expect((await pool.query(`SELECT count(*)::int AS n FROM work_item WHERE work_type IN ('BG_EXPIRY','BG_RECORD') AND closed_at IS NULL`)).rows[0].n).toBeGreaterThanOrEqual(2);
  });
});
