// v48l: BRS-only roles (tracker row 63), set-up review fixes and sales person rules (row 64), grouped menus (row 65).
// Synthetic data only (no real customer, employee or bank data in the repository).
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import ExcelJS from 'exceljs';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { assign, autoOrder, hasTerm, parseRules, RULE_COLS, ruleFits, type InvAttr, type SalesRule } from '../src/lib/ar/salesRules.js';
import { setArOracle } from '../src/lib/ar/jobs.js';
import type { ArOracle } from '../src/lib/ar/oracleAr.js';
import { advancePctOf, pctFromNote } from '../src/lib/v48f.js';
import { DEFAULT_ROLE } from '../src/lib/brs/engine.js';
import { setTestBrsOracle } from '../src/routes/brs.js';
import { freshApp, makeUser, signIn } from './helpers.js';

const attr = (x: Partial<InvAttr>): InvAttr => ({ customerTrxId: 1, orgId: 722, trxNumber: 'T1', customerNumber: '7996', trxType: 'DOM INVOICE', billToSite: null, billToCity: null,
  shipToSite: null, shipToCity: null, items: null, warehouses: null, ...x });
const rule = (x: Partial<SalesRule>): SalesRule => ({ id: 1, priority: 90, customer_number: null, org_id: null, location_contains: null, product_contains: null, product_excludes: null,
  doc_type: null, warehouse_code: null, no_statement: false, sales_person_ids: [], region: null, ...x });

describe('v48l sales person rules (row 64)', () => {
  it('terms: short codes as whole words, longer ones also without spaces / dashes', () => {
    expect(hasTerm('SODA ASH 25 KG', 'DA')).toBe(false);
    expect(hasTerm('DA - DRAG REDUCER', 'DA')).toBe(true);
    expect(hasTerm('DORF1440 ADDITIVE', 'Dorf-1440')).toBe(true);
    expect(hasTerm('SR 2045 CORROSION', 'SR-2045')).toBe(true);
    expect(hasTerm('3,5 XYLENOL 99%', '3,5 XYLENOL')).toBe(true);
  });
  it('a rule fits only when all its conditions fit; location is bill-to or ship-to city / site; excludes stop it', () => {
    const panipat = rule({ customer_number: '7996', location_contains: 'Panipat', product_excludes: 'Xtraflo, Dorf-1440, DA' });
    expect(ruleFits(panipat, attr({ shipToCity: 'PANIPAT', items: 'Antifoam' }))).toBe(true);
    expect(ruleFits(panipat, attr({ shipToCity: 'PANIPAT', items: 'XTRAFLO 2000' }))).toBe(false);
    expect(ruleFits(panipat, attr({ billToSite: 'IOCL PANIPAT REFINERY', items: 'DA' }))).toBe(false);
    expect(ruleFits(panipat, attr({ customerNumber: '7998', shipToCity: 'PANIPAT' }))).toBe(false);
    expect(ruleFits(rule({ doc_type: 'SCRAP', org_id: 102 }), attr({ orgId: 102, trxType: 'Dadra Scrap Invoice' }))).toBe(true);
    expect(ruleFits(rule({ customer_number: '7996', location_contains: 'Haldia', warehouse_code: '441' }), attr({ shipToCity: 'Haldia', warehouses: '441,722' }))).toBe(true);
  });
  it('lowest order wins; equal lowest order with different persons -> to confirm; nothing -> no rule; two persons kept', () => {
    const rules = [rule({ id: 1, priority: 90, customer_number: '7996', sales_person_ids: [10] }), rule({ id: 2, priority: 60, customer_number: '7996', location_contains: 'Panipat', sales_person_ids: [11, 12] }),
      rule({ id: 3, priority: 75, customer_number: '1279', location_contains: 'Jamnagar', sales_person_ids: [13] }), rule({ id: 4, priority: 75, customer_number: '1279', product_contains: 'DORF-1440', sales_person_ids: [14] }),
      rule({ id: 5, priority: 1, customer_number: '11', no_statement: true })];
    expect(assign(rules, attr({ shipToCity: 'Panipat' }))).toMatchObject({ status: 'RULE', salesPersonIds: [11, 12], ruleId: 2 });
    expect(assign(rules, attr({ shipToCity: 'Mathura' }))).toMatchObject({ status: 'RULE', salesPersonIds: [10] });
    expect(assign(rules, attr({ customerNumber: '1279', shipToCity: 'Jamnagar', items: 'DORF 1440' })).status).toBe('TO_CONFIRM');
    expect(assign(rules, attr({ customerNumber: '9999' })).status).toBe('NO_RULE');
    expect(assign(rules, attr({ customerNumber: '11' }))).toMatchObject({ status: 'RULE', noStatement: true });
    expect(assign(rules, attr({}), { sales_person_ids: [99], no_statement: false, region: 'North', rule_id: null })).toMatchObject({ status: 'CONFIRMED', salesPersonIds: [99] });
  });
  it('order from specificity when the file gives none', () => {
    expect(autoOrder({ customer_number: '7996', org_id: null, location_contains: null, product_contains: null, product_excludes: null, doc_type: null, warehouse_code: null })).toBe(90);
    expect(autoOrder({ customer_number: null, org_id: null, location_contains: null, product_contains: 'INSOFORM', product_excludes: null, doc_type: null, warehouse_code: null })).toBe(85);
    expect(autoOrder({ customer_number: '7996', org_id: null, location_contains: 'Panipat', product_contains: null, product_excludes: 'DA', doc_type: null, warehouse_code: null })).toBe(60);
  });
});

describe('v48l advance % from the PO Note to Vendor (row 64)', () => {
  it('terms text, then Note to Vendor, then the AP Admin list', async () => {
    expect(pctFromNote('Special conditions: 30% advance against PBG, balance 70% after delivery')).toBe(30);
    expect(pctFromNote('Advance payment of 20% against ABG')).toBe(20);
    expect(pctFromNote('Payment against proforma invoice')).toBeNull();
    await pool.query(`UPDATE setting SET value = '{"Advance as per PO": 40}' WHERE key='advance_terms_pct'`);
    expect(await advancePctOf(pool, '20% advance, 80% on delivery', '30% advance')).toEqual({ pct: 20, source: 'TERMS' });
    expect(await advancePctOf(pool, 'Advance as per PO', 'Note: 30% advance with ABG')).toEqual({ pct: 30, source: 'NOTE' });
    expect(await advancePctOf(pool, 'Advance as per PO', null)).toEqual({ pct: 40, source: 'LIST' });
    expect(await advancePctOf(pool, 'Net 45 days', null)).toBeNull();
    expect(await advancePctOf(pool, 'Full advance', null)).toEqual({ pct: 100, source: 'TERMS' });
  });
});

// ------------------------------------------------------------------ app tests
let app: FastifyInstance; let prep: string, appr: string, head: string, adm1: string, brsp: string, brsr: string, fin: string, apm: string;
let brspId = 0, brsrId = 0;
const attrs: InvAttr[] = [
  attr({ customerTrxId: 8101, orgId: 102, trxNumber: 'DOM/1', customerNumber: '8030', shipToCity: 'Vapi', items: 'Additive X' }),
  attr({ customerTrxId: 8102, orgId: 722, trxNumber: 'TAL/2', customerNumber: '1279', shipToCity: 'Jamnagar', items: 'DORF-1440' }),
  attr({ customerTrxId: 8103, orgId: 722, trxNumber: 'TAL/3', customerNumber: '5555', items: 'Other' }),
  attr({ customerTrxId: 8104, orgId: 1499, trxNumber: 'FIL/4', customerNumber: '11', items: 'Intercompany sale' }),
];
const out = attrs.map(a => ({ orgId: a.orgId, customerName: `CUST ${a.customerNumber}`, location: a.shipToCity, itemDescription: a.items, trxNumber: a.trxNumber, trxDate: '2026-12-01', dueDate: '2026-12-31',
  customerPo: null, commercialInvoice: null, currency: 'INR', original: 1000, balance: 1000, salesrep: null, customerTrxId: a.customerTrxId }));
const fakeAr = { async outstanding() { return out; }, async invAttrs() { return attrs; } } as unknown as ArOracle;
const inj = (cookie: string, method: string, url: string, payload?: any) => app.inject({ method: method as any, url, headers: { cookie }, payload });

async function rulesFile(rows: (string | number | null)[][]): Promise<string> {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Rules'); ws.addRow(RULE_COLS); for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
}

beforeAll(async () => {
  app = await freshApp();
  setOracleSource({ async select() { return []; }, async call() { return {}; } });
  setArOracle(fakeAr, null as any); setTestBrsOracle(null);
  await pool.query(`INSERT INTO employee(code, name, unit, status, email) VALUES ('E9001','Diganta Test','Taloja','ACTIVE','diganta.test@dorfketal.com'),
    ('E9002','Bharat Test','Taloja','ACTIVE','bharat72@gmail.com'), ('E9003','Amod Test','Taloja','ACTIVE','amod.test@dorfketal.com') ON CONFLICT DO NOTHING`);
  await makeUser('priyesh@dorfketal.com', ['AR_TEAM']); await makeUser('anita@dorfketal.com', ['AR_APPROVER']); await makeUser('mitesh@dorfketal.com', ['AR_HEAD']);
  await makeUser('adm1@dorfketal.com', ['ADMIN']);
  brspId = await makeUser('brsp@dorfketal.com', ['BRS_PREPARER']); brsrId = await makeUser('brsr@dorfketal.com', ['BRS_REVIEWER']);
  await makeUser('fin@dorfketal.com', ['AP_FINANCE']); await makeUser('apm@dorfketal.com', ['AP_MANAGER']);
  prep = await signIn(app, 'priyesh@dorfketal.com'); appr = await signIn(app, 'anita@dorfketal.com'); head = await signIn(app, 'mitesh@dorfketal.com'); adm1 = await signIn(app, 'adm1@dorfketal.com');
  brsp = await signIn(app, 'brsp@dorfketal.com'); brsr = await signIn(app, 'brsr@dorfketal.com'); fin = await signIn(app, 'fin@dorfketal.com'); apm = await signIn(app, 'apm@dorfketal.com');
});
afterAll(async () => { setArOracle(null as any, null as any); setOracleSource(null); await app.close(); });

describe('v48l app: sales person rules load, statements and confirmation (row 64)', () => {
  it('Excel load: read with a report, never approved by the uploader, then replaces the rules and adds the sales persons', async () => {
    const b64 = await rulesFile([
      ['8030', 'CUST 8030', null, null, null, null, null, null, null, 'E9001', 'Diganta Test', null, null, 'Oil & field', null, 'Standard SE'],
      ['1279', 'CUST 1279', null, 'Jamnagar', null, null, null, null, null, 'E9002', 'Bharat Test', null, null, 'West-1', null, 'Location - Jamnagar'],
      ['1279', 'CUST 1279', null, null, 'DORF-1440', null, null, null, null, 'E9003', 'Amod Test', 'Mitul.Jain@dorfketal.com', 'Mitul Jain', 'West 4', null, 'Product contains - DORF-1440'],
      ['11', 'Intercompany', null, null, null, null, null, null, 'Y', null, null, null, null, 'Inter-company', 1, 'Intercompany list'],
      [null, null, 9999, null, null, null, 'SCRAP', null, 'Y', null, 'Plant person', null, null, 'Scrap', null, 'bad OU'],
    ]);
    const r = await inj(prep, 'POST', '/api/ar/sales-rules/upload', { fileName: 'rules.xlsx', base64: b64 });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().rules).toBe(4);
    expect(r.json().report.join(' | ')).toMatch(/OU 9999 is not one of/);
    expect(r.json().report.join(' | ')).toMatch(/no Dorf Ketal e-mail for E9002/);
    expect((await inj(prep, 'POST', '/api/ar/sales-rules/upload', { fileName: 'again.xlsx', base64: b64 })).statusCode).toBe(409);
    const id = r.json().id;
    expect((await inj(prep, 'POST', `/api/ar/sales-rules/loads/${id}/approve`, {})).statusCode).toBe(403);   // AR team never approves
    expect((await inj(appr, 'POST', `/api/ar/sales-rules/loads/${id}/approve`, {})).json()).toMatchObject({ ok: true, rules: 4, people: 3 });
    expect((await pool.query(`SELECT count(*)::int AS n FROM ar_sales_rule WHERE status='ACTIVE'`)).rows[0].n).toBe(4);
    expect((await pool.query(`SELECT email FROM ar_sales_person WHERE status='ACTIVE' ORDER BY email`)).rows.map(r => r.email)).toEqual(['amod.test@dorfketal.com', 'diganta.test@dorfketal.com', 'mitul.jain@dorfketal.com']);
  });
  it('invoice sales persons: by rule, rules disagree, no rule, no statement; the AR team confirms', async () => {
    const d = (await inj(prep, 'GET', '/api/ar/sales-invoices')).json();
    const by = Object.fromEntries(d.rows.map((r: any) => [r.trxNumber, r]));
    expect(by['DOM/1']).toMatchObject({ status: 'RULE', salesPersons: 'Diganta Test', region: 'Oil & field' });
    expect(by['TAL/2'].status).toBe('TO_CONFIRM');
    expect(by['TAL/3'].status).toBe('NO_RULE');
    expect(by['FIL/4']).toMatchObject({ status: 'RULE', noStatement: true });
    const amod = Number((await pool.query(`SELECT id FROM ar_sales_person WHERE employee_code='E9003'`)).rows[0].id);
    expect((await inj(prep, 'POST', '/api/ar/sales-invoices/8102/confirm', { salesPersonIds: [amod], note: 'x' })).statusCode).toBe(400);
    const c = await inj(prep, 'POST', '/api/ar/sales-invoices/8102/confirm', { salesPersonIds: [amod], region: 'West 4', note: 'DORF-1440 goes to Amod (rule file)', orgId: 722, trxNumber: 'TAL/2' });
    expect(c.statusCode, c.body).toBe(200);
    expect((await inj(prep, 'GET', '/api/ar/sales-invoices')).json().rows.find((r: any) => r.trxNumber === 'TAL/2')).toMatchObject({ status: 'CONFIRMED', salesPersons: 'Amod Test' });
  });
  it('statements: each sales person gets only the invoices the rules / confirmations give them; no statement for intercompany', async () => {
    const people = (await pool.query(`SELECT id, employee_code, email FROM ar_sales_person WHERE status='ACTIVE'`)).rows;
    const ids = people.map(p => Number(p.id));
    const s = await inj(prep, 'POST', '/api/ar/statements', { salesPersonIds: ids });
    expect(s.statusCode, s.body).toBe(200);
    const rows = (await pool.query(`SELECT p.employee_code, p.email, jsonb_array_length(s.rows) AS n, s.rows FROM ar_statement s JOIN ar_sales_person p ON p.id=s.sales_person_id WHERE s.id = ANY($1::bigint[])`, [s.json().ids])).rows;
    const n = Object.fromEntries(rows.map(r => [r.employee_code ?? r.email, Number(r.n)]));
    expect(n).toEqual({ E9001: 1, E9003: 1, 'mitul.jain@dorfketal.com': 0 });
    expect(rows.flatMap(r => r.rows.map((x: any) => x.trxNumber)).sort()).toEqual(['DOM/1', 'TAL/2']);
  });
});

describe('v48l BRS-only roles (row 63)', () => {
  it('owners and default roles move to the BRS roles; EXIM items unchanged', () => {
    expect(DEFAULT_ROLE.T1).toBe('BRS_PREPARER'); expect(DEFAULT_ROLE.T21).toBe('BRS_REVIEWER'); expect(DEFAULT_ROLE.T5).toBe('EXIM_TEAM');
  });
  it('AP Finance and AP Manager only look; the BRS Preparer works; only the BRS Reviewer reviews', async () => {
    expect((await inj(fin, 'GET', '/api/brs/queue')).statusCode).toBe(200);
    expect((await inj(fin, 'POST', '/api/brs/typed', {})).statusCode).toBe(403);
    expect((await inj(apm, 'POST', '/api/brs/month/review', { accountId: 1, month: '2026-11' })).statusCode).toBe(403);
    expect((await inj(brsp, 'POST', '/api/brs/typed', {})).statusCode).not.toBe(403);
    expect((await inj(brsr, 'POST', '/api/brs/month/prepare', { accountId: 1, month: '2026-11' })).json().error).toMatch(/BRS Preparer prepares/);
    const cand = (await inj(brsp, 'GET', '/api/brs/owner-candidates')).json().map((c: any) => c.name).sort();
    expect(cand).toEqual(['brsp@dorfketal.com', 'brsr@dorfketal.com']);
  });
  it('one person never holds BRS Preparer and BRS Reviewer', async () => {
    const r = await inj(adm1, 'POST', `/api/users/${brspId}/access`, { ouAccess: [722], reason: 'REQ-1', add: [{ role: 'BRS_REVIEWER', orgId: null }], remove: [] });
    expect(r.statusCode).toBe(400); expect(r.json().error).toMatch(/BRS Preparer and BRS Reviewer cannot be held by one person/);
    expect(brsrId).toBeGreaterThan(0);
  });
});

describe('v48l web (rows 64 / 65): source checks', () => {
  const app = readFileSync(new URL('../../web/src/App.tsx', import.meta.url), 'utf8');
  const masters = readFileSync(new URL('../../web/src/pages/Masters.tsx', import.meta.url), 'utf8');
  it('Masters in 7 groups and Administration in 3, titles in Title Case', () => {
    for (const t of ['Organisation & People', 'AP Bills & Approvals', 'Tax & Compliance', 'AR Receipts', 'Bank Reconciliation', 'Employee Expenses', 'Users & Access', 'Services & Tools'])
      expect(app).toContain(`title: '${t}'`);
    const titles = [...masters.matchAll(/^\s{2}\{ entity: '[a-z_0-9]+', table: '[a-z_0-9]+', title: '([^']+)'/gm)].map(m => m[1]);
    const lower = titles.filter(t => !['Department HOD (by name, old)', 'Agreements & rate contracts', 'Agreement rates'].includes(t))
      .filter(t => t.split(/\s+/).some(w => /^[a-z]/.test(w) && !['and', 'per', 'like', 'of', '↔', '&'].includes(w)));
    expect(lower).toEqual([]);
  });
  it('View uses the same form as Add / Change; Phase is gone from the bank account form; Cancel on the bill page goes back', () => {
    expect(masters).toContain('action="VIEW"');
    expect(readFileSync(new URL('../../web/src/pages/V48f.tsx', import.meta.url), 'utf8')).not.toMatch(/label="Phase"/);
    expect(readFileSync(new URL('../../web/src/pages/Invoices.tsx', import.meta.url), 'utf8')).toContain('const leave = onCancel ?? onBack;');
  });
});
