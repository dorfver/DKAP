// v43 agreements: draft from the AI reading, maker-checker, amend as a new version, billing by period, chase list,
// and the invoice-vs-agreement check C3 on the Aruna case (day rates match; overtime and bus charge not in the agreement → flagged).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { agreementMonths, displayMonths, fromReading, lineChecks, monthCells } from '../src/lib/agreements.js';
import { provisionLines } from '../src/lib/nonpoExtras.js';
import { freshApp, makeUser, signIn } from './helpers.js';

setOracleSource({
  async select(sql: string) {
    if (sql.includes('SELECT DISTINCT TO_CHAR(invoice_date')) return [{ ym: '2026-10' }];
    if (sql.includes('xxdk_ap_portal_inv_v')) return [
      { invoice_id: 9001, invoice_num: 'GST/AE/26-27/031', invoice_date: '2026-05-05', invoice_type_lookup_code: 'STANDARD', source: 'MANUAL', invoice_amount: 98000, payment_status_flag: 'Y', validation_status: 'APPROVED' },
      { invoice_id: 9002, invoice_num: 'PORTAL-1', invoice_date: '2026-06-05', invoice_type_lookup_code: 'STANDARD', source: 'DK_AP_PORTAL', invoice_amount: 1, payment_status_flag: 'N', validation_status: 'APPROVED' }];
    return [];
  },
});

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF');
const ARUNA = {
  document_kind: 'Agreement', title: 'Manpower supply – Aruna Enterprises', supplier_name: 'ARUNA ENTERPRISES', contract_type: 'Service agreement',
  valid_from: '2026-04-01', valid_to: '2027-03-31', billing_frequency: 'monthly', rate_currency: 'INR', gst_treatment: 'GST 18% extra', payment_terms: 'Immediate',
  charges: [
    { charge: 'Unskilled worker billing rate', basis: 'per day', fee: 724.41 },
    { charge: 'Semi-skilled worker billing rate', basis: 'per day', fee: 791.11 },
    { charge: 'Skilled worker billing rate', basis: 'per day', fee: 854.08 },
    { charge: 'Service charge', basis: 'on wages', pct: 10 }],
  rates: [], documents_with_bill: ['Attendance', 'Wage register', 'PF / ESIC challans', 'Salary bank proof'], billing_rules: ['One bill per month'],
};

let app: FastifyInstance; let maker: string; let checker: string; let readingId: number; let agId: number;
beforeAll(async () => {
  app = await freshApp();
  const m = await makeUser('maker@dorfketal.com', ['AP_FINANCE']); await makeUser('checker@dorfketal.com', ['AP_FINANCE']);
  await pool.query(`INSERT INTO lov_value(set_code, code, meaning, attrs, source) VALUES ('oracle_supplier','40100','ARUNA ENTERPRISES','{"vendorId":7100}','test')
                    ON CONFLICT (set_code, code) DO NOTHING`);
  readingId = Number((await pool.query(`INSERT INTO doc_reading(purpose, owner_id, file_name, mime, size_bytes, sha256, content, status, result, checks)
     VALUES ('AGREEMENT',$1,'Aruna Enterprises.pdf','application/pdf',$2,$3,$4,'DONE',$5,'[]') RETURNING id`,
    [m, PDF.length, createHash('sha256').update(PDF).digest('hex'), PDF, JSON.stringify(ARUNA)])).rows[0].id);
  maker = await signIn(app, 'maker@dorfketal.com'); checker = await signIn(app, 'checker@dorfketal.com');
});
afterAll(async () => { await app.close(); setOracleSource(null); });

describe('agreement from its file, maker-checker', () => {
  it('builds a draft from the reading and suggests the Oracle supplier', async () => {
    const r = await app.inject({ method: 'GET', url: `/api/agreements/draft-from-reading/${readingId}`, headers: { cookie: maker } });
    expect(r.statusCode).toBe(200);
    const d = r.json();
    expect(d.header.billingFrequency).toBe('Monthly');
    expect(d.charges).toHaveLength(4);
    expect(d.supplierCandidates[0]).toEqual({ code: '40100', name: 'ARUNA ENTERPRISES' });
    const c = await app.inject({ method: 'POST', url: '/api/agreements', headers: { cookie: maker }, payload: {
      readingId, header: { ...d.header, supplierNumber: '40100', orgId: 722, agreementNo: 'AG-ARUNA-2026', ownerName: 'Sudha Devadiga', glAccount: '11.612101.9951.1201.211.103.00.0000.000' },
      charges: d.charges, rates: d.rates } });
    expect(c.statusCode, c.body).toBe(200);
    agId = c.json().id;
  });
  it('maker confirms; the same user cannot approve; a second user approves', async () => {
    expect((await app.inject({ method: 'POST', url: `/api/agreements/${agId}/confirm`, headers: { cookie: maker } })).statusCode).toBe(200);
    const self = await app.inject({ method: 'POST', url: `/api/agreements/${agId}/approve`, headers: { cookie: maker } });
    expect(self.statusCode).toBe(403);
    const ok = await app.inject({ method: 'POST', url: `/api/agreements/${agId}/approve`, headers: { cookie: checker } });
    expect(ok.statusCode).toBe(200);
    const list = (await app.inject({ method: 'GET', url: '/api/agreements', headers: { cookie: checker } })).json();
    expect(list.map((a: any) => a.agreementNo)).toContain('AG-ARUNA-2026');
  });
  it('detail shows Oracle history matched by period and a monthly grid', async () => {
    const d = (await app.inject({ method: 'GET', url: `/api/agreements/${agId}`, headers: { cookie: maker } })).json();
    expect(d.usage.rows.map((r: any) => r.invoiceNum)).toEqual(['GST/AE/26-27/031']);   // the portal-sourced Oracle invoice is not counted twice
    expect(d.usage.rows[0].source).toBe('ORACLE');
    expect(d.grid.find((c: any) => c.period === '2026-05').state).toBe('BOOKED');
    expect(d.charges[0].fee).toBe(724.41);
    const f = await app.inject({ method: 'GET', url: `/api/agreements/${agId}/file`, headers: { cookie: maker } });
    expect(f.headers['content-type']).toContain('application/pdf');
  });
  it('amend makes version 2; approval supersedes version 1', async () => {
    const a = await app.inject({ method: 'POST', url: `/api/agreements/${agId}/amend`, headers: { cookie: maker } });
    const v2 = a.json().id;
    const cur = (await app.inject({ method: 'GET', url: `/api/agreements/${v2}`, headers: { cookie: maker } })).json();
    expect(cur.versionNo).toBe(2);
    const charges = cur.charges.map((c: any) => (c.charge.startsWith('Unskilled') ? { ...c, fee: 750 } : c));
    const put = await app.inject({ method: 'PUT', url: `/api/agreements/${v2}`, headers: { cookie: maker }, payload: { header: { ...cur, documentKind: 'Addendum' }, charges } });
    expect(put.statusCode, put.body).toBe(200);
    await app.inject({ method: 'POST', url: `/api/agreements/${v2}/confirm`, headers: { cookie: maker } });
    expect((await app.inject({ method: 'POST', url: `/api/agreements/${v2}/approve`, headers: { cookie: checker } })).statusCode).toBe(200);
    expect((await pool.query('SELECT status FROM agreement WHERE id=$1', [agId])).rows[0].status).toBe('SUPERSEDED');
    const d = (await app.inject({ method: 'GET', url: `/api/agreements/${v2}`, headers: { cookie: maker } })).json();
    expect(d.versions.map((v: any) => v.status)).toEqual(['SUPERSEDED', 'ACTIVE']);
    agId = v2;
  });
  it('refuses an agreement account with product 0', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/agreements', headers: { cookie: maker }, payload: {
      header: { supplierNumber: '40100', orgId: 722, agreementNo: 'AG-X', title: 'Test x', contractType: 'Service agreement', validFrom: '2026-04-01', openEnded: true,
        glAccount: '11.612101.0000.1201.211.103.00.0000.000' }, charges: [{ charge: 'Fee', fee: 1 }], rates: [] } });
    const id = r.json().id;
    const c = await app.inject({ method: 'POST', url: `/api/agreements/${id}/confirm`, headers: { cookie: maker } });
    expect(c.statusCode).toBe(400);
    expect(c.json().error).toMatch(/Product/);
  });
});

describe('invoice-vs-agreement check (C3)', () => {
  const ag = { agreement_no: 'AG-ARUNA-2026', rate_currency: 'INR', billing_frequency: 'Monthly' };
  const charges = [
    { charge: 'Unskilled worker billing rate', basis: 'per day', fee: 724.41 }, { charge: 'Semi-skilled worker billing rate', basis: 'per day', fee: 791.11 },
    { charge: 'Skilled worker billing rate', basis: 'per day', fee: 854.08 }, { charge: 'Service charge', basis: 'on wages', pct: 10 }];
  it('Aruna GST/AE/26-27/042: day rates pass, overtime and bus flagged, month billed twice warned', () => {
    const lines = [
      { lineNo: 1, description: 'Unskilled worker - 26 days', qty: 26, rate: 724.41 },
      { lineNo: 2, description: 'Skilled worker - 26 days', qty: 26, rate: 854.08 },
      { lineNo: 3, description: 'Overtime hours unskilled', qty: 40, rate: 90.55 },
      { lineNo: 4, description: 'Bus charges', qty: 1, rate: 25000 },
      { lineNo: 5, description: 'Service charge 10%', qty: 1, rate: 4000 }];
    const out = lineChecks(ag, charges, [], lines.map(l => ({ ...l, period: '2026-05' })),
      { invoiceDate: '2026-06-03', tolerancePct: 0.1, billedPeriods: new Map([['2026-05', ['GST/AE/26-27/031']]]) });
    const by = (k: string) => out.filter(c => c.check.startsWith(k)).map(c => c.result);
    expect(by('Line 1')).toEqual(['PASS']);
    expect(by('Line 2')).toEqual(['PASS']);
    expect(by('Line 4')).toEqual(['WARN']);
    expect(out.find(c => c.check === 'Line 4 in the agreement')!.message).toMatch(/not an agreed charge/);
    expect(by('Line 5')).toEqual(['INFO']);
    expect(out.find(c => c.check === 'Period 2026-05')!.result).toBe('WARN');
  });
  it('rate above the agreed rate is a warning with the amount over', () => {
    const out = lineChecks(ag, charges, [], [{ lineNo: 1, description: 'Unskilled worker', qty: 10, rate: 800 }], { invoiceDate: '2026-06-03', tolerancePct: 0.1 });
    expect(out[0].result).toBe('WARN');
    expect(out[0].message).toMatch(/over by 755\.9/);
  });
  it('Sanvi tiffin rate card and fixed quantity x rate (Adani tank)', () => {
    const sanvi = lineChecks({ agreement_no: 'RC-SANVI', rate_currency: 'INR' }, [], [{ item: 'Veg tiffin', rate: 75 }, { item: 'Snacks', rate: 30 }],
      [{ lineNo: 1, description: 'Snacks', qty: 285, rate: 30 }, { lineNo: 2, description: 'Veg Tiffin', qty: 7, rate: 75 }], { invoiceDate: '2026-06-03', tolerancePct: 0.1 });
    expect(sanvi.map(c => c.result)).toEqual(['PASS', 'PASS']);
    const tank = lineChecks({ agreement_no: 'AG-ADANI', rate_currency: 'INR' }, [{ charge: 'Tank storage charges', basis: 'per KL per month', fee: 280, quantity: 1533.105, quantity_uom: 'KL' }], [],
      [{ lineNo: 1, description: 'Tank storage charges for May', qty: 1, rate: 429269.4, taxable: 429269.4 }], { invoiceDate: '2026-06-03', tolerancePct: 0.1 });
    expect(tank[0].result).toBe('PASS');
  });
  it('charge outside its own validity (Indev addendum 4 from 1-Aug-25) is warned', () => {
    const out = lineChecks({ agreement_no: 'AG-INDEV', rate_currency: 'INR' }, [{ charge: 'LO-LO filled container', fee: 900, valid_from: '2025-08-01' }], [],
      [{ lineNo: 1, description: 'LOLO filled container', qty: 2, rate: 900, period: '2025-07' }], { invoiceDate: '2025-08-05', tolerancePct: 0.1 });
    expect(out.map(c => c.check)).toContain('Line 1 charge period');
  });
  it('Travel Plus reading: open-ended, zero fees, monthly grid stops 3 months ahead', () => {
    const d = fromReading({ title: 'Travel Subscription Agreement', supplier_name: 'Casa2 Stays Private Limited', valid_from: '2025-09-09', open_ended: true,
      charges: [{ charge: 'Domestic hotel booking', basis: 'per booking', fee: 0 }], rates: [] }, 'Travel_plus_agreement_copy.pdf');
    expect(d.header.openEnded).toBe(true);
    expect(d.charges[0].fee).toBe(0);
    const m = agreementMonths('2025-09-09', null, '2026-11-24');
    expect(m[0]).toBe('2025-09'); expect(m[m.length - 1]).toBe('2027-02');
    const shown = displayMonths('2020-04-01', null, '2026-11-24');   // last 12 + current + 3 ahead (Mitesh 24-Nov)
    expect(shown.length).toBe(16); expect(shown[0]).toBe('2025-11'); expect(shown[15]).toBe('2027-02');
    expect(displayMonths('2025-01-01', '2026-12-31', '2026-11-24').slice(-1)[0]).toBe('2026-12');
    const cells = monthCells(['2026-09', '2026-10', '2026-11'], [], '2026-11-24', 15);
    expect(cells.map(c => c.state)).toEqual(['MISSING', 'MISSING', 'DUE']);
  });
});

describe('month-end provision of monthly agreements (Mitesh 24-Nov 15:47)', () => {
  it('a month billed directly in Oracle is not provisioned; the agreement account is used', async () => {
    await pool.query(`UPDATE agreement SET monthly_amount=400000 WHERE id=$1`, [agId]);
    const lines = (await provisionLines(pool, '2026-11-30')).filter((l: any) => l.agreement_id === agId);
    expect(lines.map((l: any) => l.period).sort()).toEqual(['2026-09', '2026-11']);   // 2026-10 is in Oracle
    expect(lines[0].account).toBe('11.612101.9951.1201.211.103.00.0000.000');
    expect(lines[0].stage).toBe('No invoice');
  });
});
