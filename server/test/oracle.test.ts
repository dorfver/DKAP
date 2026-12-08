import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { setOracleSource, type Row } from '../src/lib/oracle.js';
import { evaluateTds, runDueJobs, runJob } from '../src/lib/oracleSync.js';
import { freshApp, makeUser, resetDb, signIn } from './helpers.js';

// A fake Oracle: answers by view name, records the binds it was given.
let data: Record<string, Row[]> = {};
const calls: { view: string; binds: Record<string, unknown> }[] = [];
setOracleSource({
  async select(sql, binds = {}) {
    const view = sql.match(/xxdk_ap_portal_(\w+_v)/i)![1].toLowerCase();
    calls.push({ view, binds });
    if (data.__fail) throw new Error('ORA-12170: TNS:Connect timeout occurred');
    if (view === 'utr_v') {
      const ids = new Set(Object.values(binds).map(Number));
      return (data.utr_v ?? []).filter(r => ids.has(Number(r.check_id)));
    }
    return data[view] ?? [];
  },
});

let app: FastifyInstance;
let admin: string, fin: string;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); setOracleSource(null); });
beforeEach(async () => {
  await resetDb();
  data = {}; calls.length = 0;
  await makeUser('admin@dorfketal.com', ['ADMIN']);
  const finId = await makeUser('fin1@dorfketal.com', ['AP_FINANCE']);
  await pool.query(`UPDATE app_user SET ou_access='{722,1801}' WHERE id=$1`, [finId]);
  [admin, fin] = [await signIn(app, 'admin@dorfketal.com'), await signIn(app, 'fin1@dorfketal.com')];
});

const d = (s: string) => new Date(s + 'T00:00:00Z');

describe('lists of values from Oracle (nightly)', () => {
  it('replaces a GL list with enabled posting values, skips parents, keeps a list Oracle did not return', async () => {
    data.gl_v = [
      { value_set: 'DK_COMPANY', value: '11', description: 'Taloja', summary_flag: 'N', compiled_value_attributes: 'Y\nY' },
      { value_set: 'DK_COMPANY', value: '99', description: 'New company', summary_flag: 'N', compiled_value_attributes: 'Y\nY' },
      { value_set: 'DK_COMPANY', value: 'T', description: 'Total (parent)', summary_flag: 'Y', compiled_value_attributes: 'Y\nN' },
      { value_set: 'DK_COMPANY', value: '88', description: 'No posting', summary_flag: 'N', compiled_value_attributes: 'Y\nN' },
    ];
    data.lookup_v = [
      { list_name: 'PAY GROUP', code: 'DOMESTIC', meaning: 'Domestic', description: null },
      { list_name: 'AP_TERMS', code: '10044', meaning: 'Immediate', description: 'Pay now' },
    ];
    const before = (await pool.query(`SELECT count(*)::int n FROM lov_value WHERE set_code='gl_account'`)).rows[0].n;
    const r = await runJob('LOV');
    expect(r.status).toBe('OK');
    const company = (await pool.query(`SELECT code FROM lov_value WHERE set_code='gl_company' ORDER BY code`)).rows.map(x => x.code);
    expect(company).toEqual(['11', '99']);
    expect((await pool.query(`SELECT count(*)::int n FROM lov_value WHERE set_code='gl_account'`)).rows[0].n).toBe(before);
    expect((await pool.query(`SELECT meaning FROM lov_value WHERE set_code='ora_pay_group'`)).rows[0].meaning).toBe('Domestic');
    expect((await pool.query(`SELECT attrs->>'description' d FROM lov_value WHERE set_code='ora_ap_terms'`)).rows[0].d).toBe('Pay now');
    expect((r.detail as any).kept_previous_values).toContain('gl_account');
  });

  it('records a failed run with the Oracle error and changes nothing', async () => {
    data.__fail = [];
    const before = (await pool.query(`SELECT count(*)::int n FROM lov_value`)).rows[0].n;
    const r = await runJob('LOV');
    expect(r.status).toBe('FAILED');
    expect(r.error).toMatch(/ORA-12170/);
    expect((await pool.query(`SELECT count(*)::int n FROM lov_value`)).rows[0].n).toBe(before);
    expect((await pool.query(`SELECT status FROM ora_sync_run WHERE id=$1`, [r.id])).rows[0].status).toBe('FAILED');
  });
});

describe('status read-back (every 30 minutes)', () => {
  it('copies invoices, holds and payments, finds the UTR, and reads only changes next time', async () => {
    const today = new Date().toISOString().slice(0, 10);
    data.inv_v = [{ invoice_id: 6860826, org_id: 1801, invoice_num: 'INV-1', invoice_date: d('2026-11-10'), invoice_type_lookup_code: 'STANDARD',
      vendor_id: 154, vendor_site_id: 1210708, source: 'Manual Invoice Entry', invoice_currency_code: 'INR', invoice_amount: 12229.36,
      amount_paid: 12022.10, amount_remaining: 0, first_due_date: d('2026-11-12'), validation_status: 'APPROVED',
      payment_status_flag: 'Y', schedule_hold_flag: 'N', cancelled_date: null, gl_date: d('2026-11-10'),
      creation_date: d('2026-11-10'), last_update_date: new Date('2026-11-12T08:00:00Z') }];
    data.hold_v = [{ hold_id: 1, invoice_id: 6860826, org_id: 1801, hold_lookup_code: 'QTY REC', hold_reason: 'Qty received',
      hold_date: d('2026-11-10'), release_lookup_code: 'MATCHED', release_reason: 'Released', status_flag: 'R', last_update_date: new Date('2026-11-11T08:00:00Z') }];
    data.pay_v = [{ invoice_payment_id: 900, invoice_id: 6860826, org_id: 1801, amount_paid: 12022.10, accounting_date: d(today),
      reversal_flag: 'N', check_id: 6564896, check_number: 20219537, payment_voucher: 2723608, check_date: d(today),
      payment_method_code: 'DK_ELEC_METHOD', status_lookup_code: 'NEGOTIABLE', void_date: null }];
    data.utr_v = [{ check_id: 6564896, utr: 'CMS2952643385888', bank_value_date: d(today) }];

    const r = await runJob('STATUS');
    expect(r.status).toBe('OK');
    expect(r.detail).toMatchObject({ invoices: 1, holds: 1, payments: 1 });
    expect(calls.some(c => c.view === 'utr_v')).toBe(false);   // the UTR is read once a day, not every 30 minutes
    const u = await runJob('UTR');
    expect(u.detail).toMatchObject({ payments_checked_for_utr: 1, utr_found: 1 });
    const p = (await pool.query(`SELECT utr, check_number FROM ora_payment WHERE invoice_payment_id=900`)).rows[0];
    expect(p).toEqual({ utr: 'CMS2952643385888', check_number: '20219537' });

    // second run starts from the newest change seen, minus 10 minutes
    calls.length = 0;
    await runJob('STATUS');
    const since = calls.find(c => c.view === 'inv_v')!.binds.since as Date;
    expect(since.toISOString()).toBe('2026-11-12T07:50:00.000Z');
    await runJob('UTR');
    expect(calls.some(c => c.view === 'utr_v')).toBe(false);   // nothing left without a UTR
  });

  it('AP Finance sees invoice status with holds and payments (UTR only), within their OUs', async () => {
    data.inv_v = [
      { invoice_id: 1, org_id: 1801, invoice_num: 'A-1', vendor_id: 154, invoice_amount: 100, last_update_date: new Date() },
      { invoice_id: 2, org_id: 102, invoice_num: 'B-1', vendor_id: 154, invoice_amount: 200, last_update_date: new Date() },
    ];
    data.pay_v = [{ invoice_payment_id: 5, invoice_id: 1, org_id: 1801, amount_paid: 100, check_id: 77, check_date: new Date() }];
    data.utr_v = [{ check_id: 77, utr: 'KKBKR22026102225437137', bank_value_date: new Date() }];
    await runJob('STATUS'); await runJob('UTR');
    const r = await app.inject({ method: 'GET', url: '/api/oracle/invoices?vendorId=154', headers: { cookie: fin } });
    expect(r.statusCode).toBe(200);
    expect(r.json().map((x: any) => x.invoice_id)).toEqual(['1']);          // OU 102 is outside fin1's access
    expect(r.json()[0].payments[0].utr).toBe('KKBKR22026102225437137');
    expect((await app.inject({ method: 'GET', url: '/api/oracle/invoices?vendorId=154', headers: { cookie: admin } })).statusCode).toBe(403);
  });

  it('runs the status job when due and the list job once a night', async () => {
    const night = new Date(); night.setHours(3, 0, 0, 0);
    expect(await runDueJobs(night)).toEqual(['STATUS', 'LOV']);
    expect(await runDueJobs(new Date(night.getTime() + 5 * 60_000))).toEqual([]);
    const noon = new Date(night); noon.setHours(12, 5, 0, 0);                 // UTR once a day at 12:00
    expect(await runDueJobs(noon)).toContain('UTR');
    expect(await runDueJobs(new Date(noon.getTime() + 60_000))).not.toContain('UTR');
  });

  it('only Admin can start a job; AP Finance can see the status page', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/oracle/run/status', headers: { cookie: fin } })).statusCode).toBe(403);
    const r = await app.inject({ method: 'POST', url: '/api/oracle/run/status', headers: { cookie: admin } });
    expect(r.json().status).toBe('OK');
    const s = await app.inject({ method: 'GET', url: '/api/oracle/status', headers: { cookie: fin } });
    expect(s.json().configured).toBe(true);
    expect(s.json().runs[0].started_by).toBe('admin@dorfketal.com');
    expect(JSON.stringify(s.json())).not.toMatch(/password/i);
  });
});

describe('TDS match rule (D15, Decision Log 2.51-2.56)', () => {
  const company = (o: Partial<Row> = {}): Row => ({ section_code: 'Sec. 194(C)', tds_vendor_type: 'COMPANY-IND', setup_status: 'OK',
    threshold_setup_name: 'TDS-COMPANY-194C', lower_deduction_flag: 'N', certificate_number: null, certificate_from: null,
    certificate_to: null, threshold_type: 'CUMULATIVE', slab_from_amount: 100000, tds_rate: 2, ...o });

  it('matches section and rate (vendor 154, Mundra, 2%)', () => {
    const r = evaluateTds([company(), company({ threshold_type: 'SINGLE', slab_from_amount: 30000 })],
      { section: 'SEC.194(C)', rate: 2, invoiceDate: '2026-11-19' });
    expect(r).toMatchObject({ status: 'OK', canLoad: true, expected: { rate: 2 } });
  });

  it('stops a reviewer change that differs from the Oracle site', () => {
    const r = evaluateTds([company()], { section: 'Sec. 194(C)', rate: 1, invoiceDate: '2026-11-19' });
    expect(r.status).toBe('MISMATCH'); expect(r.canLoad).toBe(false); expect(r.message).toMatch(/rate 1% on the invoice, 2% in Oracle/);
    expect(evaluateTds([company()], { section: 'Sec. 194(J)', rate: 2, invoiceDate: '2026-11-19' }).status).toBe('MISMATCH');
  });

  it('uses a lower-deduction certificate only while it is in force', () => {
    const rows = [company(), company({ lower_deduction_flag: 'Y', threshold_setup_name: 'Lower TDS 194(C) at 0.31%', tds_rate: 0.31,
      certificate_number: 'LDC-1', certificate_from: d('2026-04-01'), certificate_to: d('2027-03-31') })];
    expect(evaluateTds(rows, { invoiceDate: '2026-11-19' }).expected).toMatchObject({ rate: 0.31, lowerDeduction: true, certificate: 'LDC-1' });
    expect(evaluateTds(rows, { invoiceDate: '2026-03-31' }).expected).toMatchObject({ rate: 2, lowerDeduction: false });
  });

  it('stops when Oracle cannot apply TDS (no vendor type, no setup, no rate) or the site has no section', () => {
    expect(evaluateTds([company({ setup_status: 'NO_VENDOR_TYPE', tds_vendor_type: null })], { invoiceDate: '2026-11-19' }).canLoad).toBe(false);
    expect(evaluateTds([company({ setup_status: 'NO_SETUP_FOR_VENDOR_TYPE', tds_vendor_type: 'TRUST-IND' })], { invoiceDate: '2026-11-19' }).status).toBe('NO_SETUP_FOR_VENDOR_TYPE');
    expect(evaluateTds([company({ tds_rate: null })], { invoiceDate: '2026-11-19' }).status).toBe('NO_RATE_IN_FORCE');
    expect(evaluateTds([], { section: 'Sec. 194(C)', rate: 2, invoiceDate: '2026-11-19' }).status).toBe('MISMATCH');
    expect(evaluateTds([], { invoiceDate: '2026-11-19' })).toMatchObject({ status: 'NO_TDS_SECTION', canLoad: true });
  });

  it('API: AP Finance checks an invoice against the site', async () => {
    data.tds_site_v = [company()];
    const r = await app.inject({ method: 'GET', url: '/api/oracle/tds-check?siteId=1210708&invoiceDate=2026-11-19&section=Sec.%20194(C)&rate=2', headers: { cookie: fin } });
    expect(r.json()).toMatchObject({ status: 'OK', canLoad: true });
    expect(calls.at(-1)).toMatchObject({ view: 'tds_site_v', binds: { site: 1210708 } });
  });
});

describe('package call guard (v28)', () => {
  it('allows one package procedure or function call with binds only', async () => {
    const { packageCallAllowed } = await import('../src/lib/oracle.js');
    expect(packageCallAllowed('BEGIN apps.xxdk_ap_portal_pkg.load_supplier(p_portal_ref => :portal_ref, p_status => :status); END;')).toBe(true);
    expect(packageCallAllowed('BEGIN :res_clob := apps.xxdk_ap_portal_pkg.load_result(p_portal_ref => :portal_ref); END;')).toBe(true);
    expect(packageCallAllowed('BEGIN apps.xxdk_ap_portal_pkg.x(p_a => :a); DELETE FROM ap_suppliers; END;')).toBe(false);
    expect(packageCallAllowed('BEGIN fnd_request.submit_request(:a); END;')).toBe(false);
  });
});

