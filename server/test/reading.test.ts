// v42 reading chain: QR -> text layer -> AI (fake service) -> rule checks; spend cap; fallback model on FAIL; agreement reading.
// The test file is a PNG with a synthetic signed e-invoice QR (no real supplier data in the repository).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { writeBarcode, prepareZXingModule } from 'zxing-wasm/writer';
import { pool } from '../src/db.js';
import { readingTick, mergeQr, textLayerFields } from '../src/lib/reader/reader.js';
import { agreementChecks, normaliseAgreement } from '../src/lib/reader/agreement.js';
import { decodeEInvoice } from '../src/lib/reader/qr.js';
import { ruleChecks, gstinOk } from '../src/lib/reader/rules.js';
import { gstinCheckDigit } from '../src/lib/kyc.js';
import { freshApp, makeUser, signIn } from './helpers.js';

const g = (s: string) => s + gstinCheckDigit(s);
const SELLER = g('27ZZZCD0013K1Z'), DK = '27AAACD3819P1ZB';
const b64u = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (data: any) => `${b64u({ alg: 'RS256' })}.${b64u({ data: JSON.stringify(data) })}.c2ln`;
const QR_DATA = { SellerGstin: SELLER, BuyerGstin: DK, DocNo: 'TST/26-27/0042', DocTyp: 'INV', DocDt: '05/11/2026', TotInvVal: 11800, ItemCnt: 1, MainHsnCode: '996511', Irn: 'a'.repeat(64), IrnDt: '2026-11-05 10:00:00' };

let app: FastifyInstance; let sup: string; let fin: string; let png: string;
let calls: { model: string; body: any }[] = [];
let answer: (model: string) => any = () => null;
const fakeFetch: typeof fetch = (async (_url: any, init: any) => {
  const body = JSON.parse(init.body); calls.push({ model: body.model, body });
  const input = answer(body.model);
  return new Response(JSON.stringify({ content: input ? [{ type: 'tool_use', name: body.tool_choice?.name ?? 'record_invoice', input }] : [], usage: { input_tokens: 4000, output_tokens: 800 } }), { status: 200 });
}) as any;

beforeAll(async () => {
  app = await freshApp();
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment)
                    VALUES (722,'Taloja','11',726,19207,'TALOJA','Taloja','${DK}','27','103') ON CONFLICT DO NOTHING`);
  const req = createRequire(import.meta.url);
  const w = fs.readFileSync(req.resolve('zxing-wasm/writer/zxing_writer.wasm'));
  await prepareZXingModule({ overrides: { wasmBinary: w.buffer.slice(w.byteOffset, w.byteOffset + w.byteLength) as ArrayBuffer }, fireImmediately: true });
  const out = await writeBarcode(jwt(QR_DATA), { format: 'QRCode', scale: 4 });
  png = Buffer.from(await out.image!.arrayBuffer()).toString('base64');
  sup = (await makeUser('reader.sup@example.com', ['SUPPLIER'], 'SUPPLIER'), await signIn(app, 'reader.sup@example.com'));
  fin = (await makeUser('reader.fin@dorfketal.com', ['AP_FINANCE']), await signIn(app, 'reader.fin@dorfketal.com'));
  process.env.ANTHROPIC_API_KEY = 'test-key';
});
afterAll(async () => { delete process.env.ANTHROPIC_API_KEY; await app.close(); });

const post = (cookie: string, url: string, payload: any) => app.inject({ method: 'POST', url, payload, headers: { cookie } });
const get = (cookie: string, url: string) => app.inject({ method: 'GET', url, headers: { cookie } });
const setAi = (v: any) => pool.query(`UPDATE setting SET value = value || $1::jsonb WHERE key='ai_reading'`, [JSON.stringify(v)]);

describe('reading helpers', () => {
  it('decodes a signed e-invoice QR and applies it over the reading (QR wins)', () => {
    const q = decodeEInvoice(jwt(QR_DATA))!;
    expect(q).toMatchObject({ sellerGstin: SELLER, buyerGstin: DK, docNo: 'TST/26-27/0042', docDate: '2026-11-05', totalValue: 11800 });
    const src: Record<string, string> = {};
    const d = mergeQr({ invoice_number: 'WRONG', total_amount: 1 }, { ...q, page: 1 }, src);
    expect(d.invoice_number).toBe('TST/26-27/0042'); expect(src.invoice_number).toBe('QR');
  });
  it('text layer finds seller and DK GSTINs', () => {
    expect(textLayerFields([`GSTIN: ${SELLER}  Bill to ${DK}`], new Set([DK]))).toEqual({ buyer_gstin: DK, seller_gstin: SELLER });
    expect(gstinOk(SELLER)).toBe(true);
  });
  it('rule checks: imports need no GSTIN, unregistered is a warning, DK seller fails', () => {
    const dk = new Set([DK]);
    expect(ruleChecks({ invoice_number: '1', invoice_date: '2026-11-01', total_amount: 100, taxable_amount: 100, currency: 'USD', seller_name: 'Dow Europe', buyer_name: 'Dorf Ketal Chemicals' }, dk).fails).toEqual([]);
    const u = ruleChecks({ invoice_number: '1', invoice_date: '2026-11-01', total_amount: 100, taxable_amount: 100, unregistered_supplier: true, buyer_gstin: DK }, dk);
    expect(u.fails).toEqual([]); expect(u.warns[0]).toMatch(/unregistered/);
    expect(ruleChecks({ invoice_number: '1', invoice_date: '2026-11-01', total_amount: 118, taxable_amount: 100, cgst: 9, sgst: 9, seller_gstin: DK, buyer_gstin: DK }, dk).fails[0]).toMatch(/DK's own/);
    // reimbursement counted in the total (Arika / Gilpin, round 1)
    expect(ruleChecks({ invoice_number: '1', invoice_date: '2026-11-01', total_amount: 9205, taxable_amount: 500, cgst: 45, sgst: 45, reimbursement_amount: 8615, seller_gstin: SELLER, buyer_gstin: DK }, dk).fails).toEqual([]);
  });
});

describe('reading an uploaded file', () => {
  it('AI off: QR only, no AI call', async () => {
    await setAi({ enabled: false });
    const r = await post(sup, '/api/reading', { purpose: 'INVOICE', file: { fileName: 'qr.png', mime: 'image/png', base64: png } });
    expect(r.statusCode).toBe(200);
    const id = r.json().id;
    await readingTick(fakeFetch);
    const v = (await get(sup, `/api/reading/${id}`)).json();
    expect(v.status).toBe('DONE');
    expect(v.result.invoice_number).toBe('TST/26-27/0042');
    expect(v.sources.invoice_number).toBe('QR');
    expect(calls.length).toBe(0);
    // another user cannot see it
    expect((await get(fin, `/api/reading/${id}`)).statusCode).toBe(200);     // AP Finance may
    const other = (await makeUser('reader.sup2@example.com', ['SUPPLIER'], 'SUPPLIER'), await signIn(app, 'reader.sup2@example.com'));
    expect((await get(other, `/api/reading/${id}`)).statusCode).toBe(404);
  });

  it('AI on: primary model reads lines and references; a FAIL asks the fallback once', async () => {
    await setAi({ enabled: true, monthlyCapUsd: 50 });
    calls = [];
    answer = model => model === 'claude-haiku-5-5'
      ? { document_type: 'tax invoice', seller_name: 'Test Transport', seller_gstin: SELLER, buyer_gstin: DK, invoice_number: 'X', invoice_date: '2026-11-05', total_amount: 11800, taxable_amount: 10000, cgst: 1300, sgst: 500, lines: [] }
      : { document_type: 'tax invoice', seller_name: 'Test Transport', seller_gstin: SELLER, buyer_gstin: DK, invoice_number: 'TST/26-27/0042', invoice_date: '2026-11-05',
          total_amount: 11800, taxable_amount: 10000, cgst: 900, sgst: 900, po_number: '4500123', dk_internal_ref: 'Sudha M/26-27/0138',
          lines: [{ description: 'Freight Taloja to JNPT', amount: 10000, quantity: 1, rate: 10000, sales_doc_no: 'DOM/26121060', lr_no: 'LR-5521', vehicle_no: 'MH46AB1234' }] };
    const id = (await post(sup, '/api/reading', { purpose: 'INVOICE', file: { fileName: 'qr.png', mime: 'image/png', base64: png } })).json().id;
    await readingTick(fakeFetch);
    const v = (await get(sup, `/api/reading/${id}`)).json();
    expect(calls.map(c => c.model)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5']);
    expect(calls[0].body.messages[0].content.some((c: any) => c.type === 'image' && c.source.media_type === 'image/jpeg')).toBe(true);
    expect(v.model).toBe('claude-sonnet-5-5'); expect(v.fallback).toBe(true);
    expect(v.result.po_number).toBe('4500123'); expect(v.result.dk_internal_ref).toBe('Sudha M/26-27/0138');
    expect(v.result.lines[0]).toMatchObject({ sales_doc_no: 'DOM/26121060', lr_no: 'LR-5521' });
    expect(v.level).toBe('PASS');
    expect(v.costUsd).toBeGreaterThan(0);
    const log = (await get(fin, '/api/ai/calls')).json();
    expect(log.rows.length).toBeGreaterThanOrEqual(2);
    expect((await get(sup, '/api/ai/calls')).statusCode).toBe(403);
  });

  it('spend cap: no AI call once the month reaches the cap', async () => {
    await setAi({ enabled: true, monthlyCapUsd: 0.000001 });
    calls = [];
    const id = (await post(sup, '/api/reading', { purpose: 'INVOICE', file: { fileName: 'qr.png', mime: 'image/png', base64: png } })).json().id;
    await readingTick(fakeFetch);
    expect(calls.length).toBe(0);
    expect((await get(sup, `/api/reading/${id}`)).json().result.invoice_number).toBe('TST/26-27/0042');
    const st = (await get(fin, '/api/ai/status')).json();
    expect(st.capLeftUsd).toBe(0); expect(st.keySet).toBe(true);
  });

  it('agreement reading is for AP Finance and returns the draft rate card', async () => {
    await setAi({ enabled: true, monthlyCapUsd: 50 });
    expect((await post(sup, '/api/reading', { purpose: 'AGREEMENT', file: { fileName: 'a.png', mime: 'image/png', base64: png } })).statusCode).toBe(403);
    answer = () => ({ title: 'Tank storage', supplier_name: 'Test Terminals', contract_type: 'Period contract', billing_frequency: 'Monthly', valid_from: '2026-04-01', valid_to: '2027-03-31',
      charges: [{ charge: 'Tank storage', basis: 'per KL per month', fee: 280 }], rates: [] });
    calls = [];
    const id = (await post(fin, '/api/reading', { purpose: 'AGREEMENT', file: { fileName: 'a.png', mime: 'image/png', base64: png } })).json().id;
    await readingTick(fakeFetch);
    const v = (await get(fin, `/api/reading/${id}`)).json();
    expect(calls[0].body.tools[0].name).toBe('record_agreement');
    expect(v.result.charges[0].fee).toBe(280); expect(v.level).toBe('PASS');
  });

  it('spreadsheet rate contract: AI maps the columns from the first rows, the portal reads every row', async () => {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Domestic'); const bids = wb.addWorksheet('Bids');
    ws.addRow(['Annexure A']); ws.addRow(['Freight Rate : Test Trucks Pvt Ltd.']);
    ws.addRow(['From', 'To', 'Type of truck', 'Freight as of 31st Dec 2024', 'Freight proposed', 'Unit of measure']);
    for (let i = 0; i < 60; i++) ws.addRow(['Mundra', `Town ${i}`, 'SS TANKER', 50000 + i, 49000 + i, 'Per trip']);
    ws.addRow(['Note: detention after 24 hours']);
    bids.addRow(['Bidder', 'Amount']); bids.addRow(['Other Lines', 1]);
    const b64 = Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
    answer = () => ({ document_kind: 'Rate contract', title: 'Test Trucks lanes', supplier_name: 'Test Trucks Pvt Ltd', contract_type: 'Rate contract', valid_from: '2026-01-01', open_ended: true,
      charges: [], rates: [], sheet_maps: [{ sheet: 'Domestic', header_row: 3, columns: { from: 'A', to: 'B', vehicle_type: 'C', rate: 'E', uom: 'F' } }, { sheet: 'Bids', use: false }] });
    calls = [];
    const r = await post(fin, '/api/reading', { purpose: 'AGREEMENT', file: { fileName: 'lanes.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: b64 } });
    expect(r.statusCode).toBe(200);
    await readingTick(fakeFetch);
    const v = (await get(fin, `/api/reading/${r.json().id}`)).json();
    const sent = JSON.stringify(calls[0].body.messages);
    expect(sent).toContain('Sheet \\"Domestic\\"'); expect(sent).not.toContain('Town 40');          // only the first rows go to the AI
    expect(v.result.rates.length).toBe(60);
    expect(v.result.rates[59]).toMatchObject({ from: 'Mundra', to: 'Town 59', vehicle_type: 'SS TANKER', rate: 49059, uom: 'Per trip', source: 'Domestic!63' });
    expect(v.sources.rates).toBe('SHEET');
    // only agreements may be spreadsheets
    expect((await post(fin, '/api/reading', { purpose: 'INVOICE', file: { fileName: 'x.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: b64 } })).statusCode).toBe(400);
  });

  it('agreement checks: addendum without parent, dates from the file name, currency conversion', () => {
    const j = agreementChecks({ document_kind: 'Addendum', supplier_name: 'X', valid_from: '2025-08-01', open_ended: true, dates_from_file_name: true,
      rate_currency: 'INR', billing_currency: 'USD', charges: [{ charge: 'Storage', fee: 31.46, valid_from: '2025-08-01' }, { charge: 'Hotel', rate_text: 'As per quotation' }] });
    expect(j.fails).toEqual([]);
    expect(j.warns).toEqual(expect.arrayContaining([expect.stringMatching(/without the agreement/), expect.stringMatching(/file name/), expect.stringMatching(/billed in USD/)]));
    // 24-Nov test run: rate sheets without dates are not a reading error (no second reading); unclear scans and invoices are
    const sheet = agreementChecks({ document_kind: 'Rate contract', supplier_name: 'Wowtruck', rates: [{ rate: 1 }] });
    expect(sheet.fails).toEqual([]); expect(sheet.retry).toBe(false); expect(sheet.warns[0]).toMatch(/no start date/);
    const scan = agreementChecks({ document_kind: 'Addendum', supplier_name: 'Indev', parent_agreement_no: 'X', valid_from: '2025-02-01', open_ended: true,
      charges: [{ charge: 'Storage', fee: 31.46 }], legibility_issues: ['figure 3.46 vs words Thirty One Paise Forty Six'] });
    expect(scan.retry).toBe(true); expect(scan.warns.join()).toMatch(/not read with certainty/);
    expect(agreementChecks({ document_kind: 'Not an agreement', notes: 'tax invoice 26-27/R0131' })).toEqual({ fails: [], warns: ['not an agreement: tax invoice 26-27/R0131'], retry: false, noRetry: true });
    // round 2: a DK cover sheet / DK's own debit note is not a supplier invoice – no second reading
    const ns = ruleChecks({ document_type: 'not a supplier document', notes: 'only a DK approval sheet' } as any, new Set());
    expect(ns.noRetry).toBe(true); expect(ns.fails[0]).toMatch(/not a supplier invoice/);
    expect(normaliseAgreement({ billing_rules: 'Weekly bills; GST 5% extra' }).billing_rules).toEqual(['Weekly bills', 'GST 5% extra']);
  });
});

describe('long agreements: first pages and the schedules at the end (Travel Plus, 18 pages)', () => {
  it('sends pages 1-8 and 13-18 and names the pages left out', async () => {
    const { buildContent } = await import('../src/lib/reader/reader.js');
    const texts = Array.from({ length: 18 }, (_, i) => `page ${i + 1} `.repeat(40));   // text layer on every page
    const s: any = { maxTextPages: 14, maxImagePages: 14, imageDpi: 120, jpegQuality: 80, tailPages: 6 };
    const r = buildContent(texts, Buffer.alloc(0), 'application/pdf', s, 'read');
    expect(r.sent).toBe('1T,2T,3T,4T,5T,6T,7T,8T,13T,14T,15T,16T,17T,18T,skipped 9-12');
    const short = buildContent(texts.slice(0, 10), Buffer.alloc(0), 'application/pdf', s, 'read');
    expect(short.sent.split(',')).toHaveLength(10);
  });
});
