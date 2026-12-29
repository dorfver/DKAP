// v48h: tracker row 55 (AR receipts from bank credit alerts) and employee expenses stages 1 - 4 (Decision Log 5.99zzzm).
// All data is synthetic: no real customer, employee, account number or UTR in the repository.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import ExcelJS from 'exceljs';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { alertDate, authVerdict, bankOfSender, alertCfg, parseAlert, takeAlert, noLineItems } from '../src/lib/ar/alerts.js';
import { setArOracle } from '../src/lib/ar/jobs.js';
import { takeT22, submit } from '../src/lib/ar/engine.js';
import type { ArOracle } from '../src/lib/ar/oracleAr.js';
import { syncWork, addWorkingDays } from '../src/lib/work.js';
import { freshApp, makeUser, signIn } from './helpers.js';

export const KOTAK = `Dear Customer ,

Rs. 245000.00 has been credited to your Kotak Bank a/c XX4945 on 24-DEC-2026 18:07:25 via NEFT transaction from ACME POLYMERS LIMITED. Your Unique Transaction Reference Number (UTR) is: TESTN52026122400000001.

Details of your transaction:
AMOUNT : \tINR 245000.00 \t
SENDER : \tACME POLYMERS LIMITED \t
SENDER BRANCH IFSC : \tTEST0001234 \t
UNIQUE TRANSACTION REFERENCE NUMBER (UTR) : \tTESTN52026122400000001 \t
DATE OF CREDIT : \t24-DEC-2026 18:07:25 \t

Warm Regards,
Team Kotak Mahindra Bank`;
export const ICICI = `Dear Customer,
Greetings from ICICI Bank.
Your ICICI Bank Account XX279 has been credited with Rs. 1,30,000.00 on 28-Dec-26. Info: NEFT-TESTH00000000002-ACME POLYMERS LTD-5911.
The Available Balance in your account is Rs. 1,00,000.00.
Sincerely,
Customer Service Team`;

const fakeAr: ArOracle = {
  async invoicesByNumber() { return []; }, async openInvoices() { return []; },
  async customers(q) { return q.toUpperCase().includes('ACME') ? [{ customerId: 501, customerNumber: 'C501', customerName: 'ACME POLYMERS LTD', orgId: 102, siteUseId: 7501, intercompany: false }] : []; },
  async customer(id) { return id === 501 ? { customerId: 501, customerNumber: 'C501', customerName: 'ACME POLYMERS LTD', orgId: 102, siteUseId: 7501, intercompany: false } : null; }, async activities() { return []; }, async slaSegments() { return { product: '9914', client: '1201' }; }, async periodOpen() { return true; },
  async onAccount() { return []; }, async post() { return { status: 'S', message: 'ok', cashReceiptId: 7001, existed: false, applications: [], adjustments: [] }; },
  async move() { return { status: 'S', message: '' }; }, async reverse() { return { status: 'S', message: 'reversed' }; }, async clearMulti() { return { status: 'S', message: '' }; },
  async unrealised() { return []; }, async outstanding() { return []; },
};

let app: FastifyInstance; let prep: string, appr: string; let kotak = 0, icici = 0;
const inj = (cookie: string, method: string, url: string, payload?: any) => app.inject({ method: method as any, url, headers: { cookie }, payload });

beforeAll(async () => {
  app = await freshApp();
  setOracleSource({ async select() { return []; }, async call() { return {}; } });
  setArOracle(fakeAr);
  await makeUser('artm@dorfketal.com', ['AR_TEAM']); await makeUser('arap@dorfketal.com', ['AR_APPROVER']);
  prep = await signIn(app, 'artm@dorfketal.com'); appr = await signIn(app, 'arap@dorfketal.com');
  kotak = Number((await pool.query(`SELECT id FROM brs_account WHERE account_num='8411794945'`)).rows[0].id);
  icici = Number((await pool.query(`INSERT INTO brs_account(bank_name, account_num, currency, org_id, format, bank_code, channel) VALUES ('ICICI Bank','000405010279','INR',722,'ICICI_CSV','ICICI','EMAIL') RETURNING id`)).rows[0].id);
  await pool.query(`UPDATE setting SET value = value || '{"enabled": true}' WHERE key='ar_receipts'`);
});
afterAll(async () => { setArOracle(null); setOracleSource(null); await app.close(); });

describe('Row 55: reading bank credit alerts', () => {
  it('Kotak and ICICI layouts: date, amount, account, UTR, payer, mode', () => {
    const k = parseAlert('KOTAK', KOTAK) as any;
    expect(k).toMatchObject({ bank: 'KOTAK', accountMask: 'XX4945', amount: 245000, date: '2026-12-24', time: '18:07:25', mode: 'NEFT', utr: 'TESTN52026122400000001', payer: 'ACME POLYMERS LIMITED', ifsc: 'TEST0001234' });
    const i = parseAlert('ICICI', ICICI) as any;
    expect(i).toMatchObject({ bank: 'ICICI', accountMask: 'XX279', amount: 130000, date: '2026-12-28', mode: 'NEFT', utr: 'TESTH00000000002', payer: 'ACME POLYMERS LTD' });
    expect(parseAlert('ICICI', 'Your ICICI Bank Account XX279 has been debited with Rs. 10.00 on 28-Dec-26.')).toEqual({ error: 'Debit alert - not a credit' });
    expect(parseAlert('KOTAK', 'hello')).toHaveProperty('error');
    expect(alertDate('28-Dec-26')).toBe('2026-12-28'); expect(alertDate('24/12/2026')).toBe('2026-12-24');
  });
  it('only the configured bank senders; authentication verdicts', async () => {
    const cfg = await alertCfg(pool);
    expect(bankOfSender(cfg, 'BankAlerts@kotak.bank.in')).toBe('KOTAK'); expect(bankOfSender(cfg, 'alert@icici.bank.in')).toBe('ICICI'); expect(bankOfSender(cfg, 'alerts@kotak-bank.co')).toBeNull();
    expect(authVerdict([{ name: 'Authentication-Results', value: 'spf=pass smtp.mailfrom=icici.bank.in; dkim=fail; dmarc=pass' }])).toEqual({ text: 'spf=pass dkim=fail dmarc=pass', failed: true });
    expect(authVerdict(null)).toEqual({ text: null, failed: false });
  });
  it('an alert becomes a receipt item (number = UTR) with a customer suggestion; a second alert of the same UTR is a duplicate', async () => {
    const r = await takeAlert(pool, fakeAr, { messageId: '<m1@kotak>', from: 'bankalerts@kotak.bank.in', subject: 'Payment Received', receivedAt: '2026-12-24T12:40:00Z', text: KOTAK });
    expect(r.status).toBe('TAKEN');
    const it = (await pool.query(`SELECT * FROM ar_item WHERE id=$1`, [r.itemId])).rows[0];
    expect(it).toMatchObject({ source: 'ALERT', receipt_number: 'TESTN52026122400000001', status: 'NEW', alert_mode: 'NEFT' });
    expect(Number(it.amount)).toBe(245000); expect(Number(it.account_id)).toBe(kotak);
    expect(it.suggestion[0]).toMatchObject({ customerId: 501 });
    const d = await takeAlert(pool, fakeAr, { messageId: '<m1-forward@kotak>', from: 'bankalerts@kotak.bank.in', subject: 'Payment Received', receivedAt: null, text: KOTAK });
    expect(d.status).toBe('DUPLICATE');
    const again = await takeAlert(pool, fakeAr, { messageId: '<m1@kotak>', from: 'bankalerts@kotak.bank.in', subject: '', receivedAt: null, text: KOTAK });
    expect(again.id).toBe(r.id);
    const forged = await takeAlert(pool, fakeAr, { messageId: '<f@x>', from: 'bankalerts@k0tak.example', subject: 'Payment Received', receivedAt: null, text: KOTAK });
    expect(forged.status).toBe('SENDER_REFUSED');
  });
  it('requireAuthPass refuses an alert whose DKIM fails', async () => {
    await pool.query(`UPDATE setting SET value = value || '{"requireAuthPass": true}' WHERE key='ar_alerts'`);
    const r = await takeAlert(pool, fakeAr, { messageId: '<a2@icici>', from: 'alert@icici.bank.in', subject: 'ALERT', receivedAt: null, text: ICICI,
      headers: [{ name: 'Authentication-Results', value: 'spf=pass; dkim=fail; dmarc=fail' }] });
    expect(r.status).toBe('AUTH_FAILED');
    await pool.query(`UPDATE setting SET value = value || '{"requireAuthPass": false}' WHERE key='ar_alerts'`);
  });
  it('nothing is sent for approval before the credit is confirmed; confirmation records who / when / how', async () => {
    const id = Number((await pool.query(`SELECT id FROM ar_item WHERE receipt_number='TESTN52026122400000001'`)).rows[0].id);
    expect((await inj(prep, 'POST', `/api/ar/items/${id}/customer`, { customerId: 501 })).statusCode).toBeLessThan(300);
    await pool.query(`INSERT INTO ar_receipt_method(account_num, org_id, receipt_method_id) VALUES ('8411794945',102,49102)`);
    await pool.query(`INSERT INTO ar_line(item_id, org_id, kind, amount_applied, customer_id, invoice_currency) VALUES ($1,102,'ON_ACCOUNT',245000,501,'INR')`, [id]);
    await pool.query(`UPDATE ar_item SET kind='ADVANCE' WHERE id=$1`, [id]);
    const prepId = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='artm@dorfketal.com'`)).rows[0].id);
    expect(await submit(pool, fakeAr, id, prepId)).toContain('Credit alert: confirm the credit from the bank statement or online banking first');
    expect((await inj(prep, 'POST', `/api/ar/items/${id}/confirm-credit`, { how: 'x' })).statusCode).toBe(400);
    expect((await inj(prep, 'POST', `/api/ar/items/${id}/confirm-credit`, { how: 'Seen in Kotak net banking 24-Dec, same UTR and amount' })).statusCode).toBe(200);
    expect(await submit(pool, fakeAr, id, prepId)).toEqual([]);
    const it = (await inj(appr, 'GET', `/api/ar/items/${id}`)).json();
    expect(it.alert).toMatchObject({ bank_code: 'KOTAK', utr: 'TESTN52026122400000001', confirmed_by_name: 'artm@dorfketal.com' });
    expect(it.credit_confirm_how).toMatch(/net banking/);
  });
  it('the statement line is linked to the alert item (UTR + amount + account), not a second item', async () => {
    const id = Number((await pool.query(`SELECT id FROM ar_item WHERE receipt_number='TESTN52026122400000001'`)).rows[0].id);
    const sid = Number((await pool.query(`INSERT INTO brs_statement(account_id, statement_number, statement_date, status) VALUES ($1,'S2412','2026-12-24','IMPORTED') RETURNING id`, [kotak])).rows[0].id);
    const lid = Number((await pool.query(`INSERT INTO brs_line(statement_id, line_no, trx_date, dc, amount, text, item_type, number_written, status) VALUES ($1,1,'2026-12-24','C',245000,'NEFT TESTN52026122400000001 ACME POLYMERS','T22','TESTN52026122400000001','EXTERNAL') RETURNING id`, [sid])).rows[0].id);
    const before = Number((await pool.query(`SELECT count(*) FROM ar_item`)).rows[0].count);
    await takeT22(pool);
    expect(Number((await pool.query(`SELECT count(*) FROM ar_item`)).rows[0].count)).toBe(before);
    expect(Number((await pool.query(`SELECT line_id FROM ar_item WHERE id=$1`, [id])).rows[0].line_id)).toBe(lid);
  });
  it('several accounts end in the digits: the AR team picks the account; no line after 2 working days -> My work; credit returned -> cancelled', async () => {
    await pool.query(`INSERT INTO brs_account(bank_name, account_num, currency, org_id, format, bank_code, channel) VALUES ('ICICI Bank','000405020279','INR',1801,'ICICI_CSV','ICICI','EMAIL')`);
    const r = await takeAlert(pool, fakeAr, { messageId: '<a3@icici>', from: 'alert@icici.bank.in', subject: 'ALERT', receivedAt: null, text: ICICI });
    expect(r.status).toBe('NO_ACCOUNT'); expect(r.note).toMatch(/2 bank accounts/);
    const pick = await inj(prep, 'POST', `/api/ar/alerts/${r.id}/account`, { accountId: icici });
    expect(pick.statusCode).toBe(200);
    const itemId = pick.json().itemId as number;
    await pool.query(`UPDATE ar_item SET created_at = now() - interval '7 days' WHERE id=$1`, [itemId]);
    expect((await noLineItems(pool)).map(x => x.id)).toContain(itemId);
    await syncWork(pool);
    expect((await pool.query(`SELECT 1 FROM work_item WHERE work_type='AR_ALERT_NOLINE' AND entity_id=$1 AND status='OPEN'`, [itemId])).rowCount).toBe(1);
    const ret = await inj(prep, 'POST', `/api/ar/items/${itemId}/credit-returned`, { note: 'Bank says the credit was returned to the remitter' });
    expect(ret.json().status).toBe('CANCELLED');
    await syncWork(pool);
    expect((await pool.query(`SELECT 1 FROM work_item WHERE work_type='AR_ALERT_NOLINE' AND entity_id=$1 AND status='OPEN'`, [itemId])).rowCount).toBe(0);
    const list = (await inj(prep, 'GET', '/api/ar/alerts')).json();
    expect(list.rows.length).toBeGreaterThanOrEqual(4);
    expect(addWorkingDays(new Date('2026-12-24T06:00:00Z'), 2).getTime()).toBeGreaterThan(new Date('2026-12-25T00:00:00Z').getTime());
  });
  it('upload of a saved alert (.txt) checks the sender', async () => {
    const txt = `From: Kotak <bankalerts@kotak.bank.in>\nSubject: Payment Received\n\n${KOTAK.replace('TESTN52026122400000001', 'TESTN52026122400000009').replace(/245000\.00/g, '1000.00')}`;
    const r = await inj(prep, 'POST', '/api/ar/alerts/upload', { name: 'alert.txt', data: Buffer.from(txt).toString('base64') });
    expect(r.statusCode).toBe(200); expect(r.json().status).toBe('TAKEN');
  });
});

// ================================================================== employee expenses (stages 1 - 4)
import { levelOfGrade, cityClass, limitOf } from '../src/lib/exp/master.js';
import { parseEmployeeFile } from '../src/lib/exp/empload.js';
import { checkLine } from '../src/lib/exp/policy.js';
import { expTick, setExpOracle } from '../src/lib/exp/jobs.js';
import { matchGst } from '../src/lib/exp/gst.js';
import { PW } from './helpers.js';
import { hashPassword } from '../src/lib/auth.js';

const HDR = ['EMPLOYEE CODE', 'EMPLOYEE NAME', 'Unit', 'Location', 'Department', 'Business Line', 'Company', 'Product', 'Client', 'Cost Centre', 'Location', 'Intercompany', 'F1', 'F2',
  'ReportingManager', 'Department', 'Emp CODE', 'Remark ', 'Emp Status', 'Email ID', 'EmpStatus', 'MobileNo', 'Grade_Code', 'Status', null, null, 'SAP', 'SAP'];
const emp = (code: string, name: string, mgr: string | null, email: string | null, status: string, grade: string, mobile: string | null, dept = 'Quality') =>
  [code, name, 'Taloja', 'Taloja Plant #1', dept, '9', '11', '9914', '1201', '214', '101', '00', '0000', '000', mgr ? 'Manager Name' : null, dept, mgr, null, null, email, status, mobile, grade, 'Ok', null, null, null, null];
async function hrFile(rows: any[][]) {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Employee');
  ws.addRow([]); ws.addRow(HDR); for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
async function staffWithPassword(login: string, code: string, roles: string[]) {
  const id = await makeUser(login, roles);
  await pool.query(`UPDATE app_user SET employee_code=$2 WHERE id=$1`, [id, code]);
  return id;
}

const calls: { sql: string; binds: any }[] = [];
const fakeOra = {
  async select(sql: string, b?: any) {
    if (/emp_supplier_v/.test(sql)) return b?.code === 'T00099' ? [] : [{ vendor_id: 880000 + Number(String(b?.code).replace(/\D/g, '')), vendor_site_id: 990001, segment1: 'E1', vendor_site_code: 'OFFICE' }];
    return [];
  },
  async call(sql: string, binds: any) {
    calls.push({ sql, binds });
    if (/load_invoice/.test(sql)) return { request_id: 5001, status: 'S', message: 'Loaded and import submitted' };
    if (/request_status/.test(sql)) return { phase: 'C', status: 'C', completion_text: 'Normal' };
    if (/invoice_result/.test(sql)) return { res_clob: JSON.stringify({ interfaceStatus: 'PROCESSED', invoiceId: 77001, invoiceNum: binds.portal_ref, openHolds: [] }) };
    if (/submit_invoice_validation/.test(sql)) return { request_id: 5002, status: 'S', message: 'Validation submitted' };
    if (/load_provision/.test(sql)) return { group_id: 4401, status: 'S', message: 'rows in GL_INTERFACE' };
    if (/submit_journal_import/.test(sql)) return { request_id: 5003, status: 'S', message: 'Journal Import' };
    return {};
  },
};

describe('Expenses stage 1: masters, grade map, employee file, sign-ins', () => {
  let a1: string, a2: string, adm1: string, adm2: string;
  beforeAll(async () => {
    await makeUser('expadm1@dorfketal.com', ['EXP_ADMIN']); await makeUser('expadm2@dorfketal.com', ['EXP_ADMIN']);
    await makeUser('admin1@dorfketal.com', ['ADMIN']); await makeUser('admin2@dorfketal.com', ['ADMIN']);
    a1 = await signIn(app, 'expadm1@dorfketal.com'); a2 = await signIn(app, 'expadm2@dorfketal.com'); adm1 = await signIn(app, 'admin1@dorfketal.com'); adm2 = await signIn(app, 'admin2@dorfketal.com');
  });
  it('grade map (E1, E2, E4, E5): L1A / L1B / L1B1 VP and above, L1C / L1C1 GM - AVP, prefixes, T at actuals, L0 no claims', async () => {
    expect(await levelOfGrade(pool, 'L1B1')).toBe('L1VP'); expect(await levelOfGrade(pool, 'l1c')).toBe('L1GM'); expect(await levelOfGrade(pool, 'L1C1')).toBe('L1GM');
    expect(await levelOfGrade(pool, 'L2C')).toBe('L2'); expect(await levelOfGrade(pool, 'L4')).toBe('L4'); expect(await levelOfGrade(pool, 'L5')).toBe('L5');
    expect(await levelOfGrade(pool, 'T')).toBe('ACTUALS'); expect(await levelOfGrade(pool, 'L0')).toBe('NO_CLAIMS'); expect(await levelOfGrade(pool, 'X9')).toBeNull();
    expect(await cityClass(pool, 'Gurugram')).toBe('A'); expect(await cityClass(pool, 'Delhi and NCR')).toBe('A'); expect(await cityClass(pool, 'Bathinda')).toBe('B');
    expect(await limitOf(pool, 'L4', 'LODGING', 'A', '2026-12-01')).toBe(4000); expect(await limitOf(pool, 'L2', 'FOOD_DAY', 'A', '2026-12-01')).toBeNull();
  });
  it('the HR file is read by its headers (Location / Department twice), with the load report', async () => {
    const f = await parseEmployeeFile(await hrFile([emp('T00001', 'Asha Manager', null, 'asha.m@dorfketal.com', 'Existing', 'L2A', '9876543210'),
      emp('T00002', 'Ravi Employee', 'T00001', 'ravi.home@gmail.com', 'NewJoinee', 'L4B', '9876500000'), emp('T00003', 'Old Leaver', 'T00001', 'old@dorfketal.com', 'FnF Locked', 'L3A', null),
      emp('T00004', 'Top Person', null, 'top@dorfketal.com', 'Existing', 'L0', '9800000001'), emp('T00005', 'No Mail', 'T09999', null, 'Existing', 'L5', '12345')]));
    expect(f.problems).toEqual([]);
    expect(f.rows[1]).toMatchObject({ code: 'T00002', location: 'Taloja Plant #1', seg_location: '101', seg_cost_centre: '214', reporting_manager_code: 'T00001', grade_code: 'L4B', active: true, email: 'ravi.home@gmail.com' });
    expect(f.rows[2].active).toBe(false);
  });
  it('maker-checker: one person loads, a second applies; leavers ended; report lists what HR must fix', async () => {
    const buf = await hrFile([emp('T00001', 'Asha Manager', null, 'asha.m@dorfketal.com', 'Existing', 'L2A', '9876543210'),
      emp('T00002', 'Ravi Employee', 'T00001', 'ravi.home@gmail.com', 'NewJoinee', 'L4B', '9876500000'), emp('T00003', 'Old Leaver', 'T00001', 'old@dorfketal.com', 'FnF Locked', 'L3A', null),
      emp('T00004', 'Top Person', null, 'top@dorfketal.com', 'Existing', 'L0', '9800000001'), emp('T00005', 'No Mail', 'T09999', null, 'Existing', 'L5', '12345'),
      emp('T00006', 'Tax Hod', null, 'hod.q@dorfketal.com', 'Existing', 'L1C1', '9811111111'), emp('T00099', 'No Supplier', 'T00001', 'nosup@dorfketal.com', 'Existing', 'L3B', '9822222222')]);
    const up = await inj(a1, 'POST', '/api/exp/employees/upload', { name: 'Employee Master v2.xlsx', data: buf.toString('base64') });
    expect(up.statusCode).toBe(200);
    const r = up.json().report;
    expect(r).toMatchObject({ rows: 7, active: 6, leavers: 1 });
    expect(r.email.missing.map((x: any) => x.code)).toEqual(['T00005']);
    expect(r.manager.find((x: any) => x.code === 'T00005').why).toMatch(/not in the file/);
    expect(r.byLevel).toMatchObject({ L2: 1, L4: 1, NO_CLAIMS: 1, L5: 1, L1GM: 1, L3: 1 });
    expect((await inj(a1, 'POST', `/api/exp/employees/loads/${up.json().id}/decide`, { ok: true })).statusCode).toBe(403);
    const ok = await inj(a2, 'POST', `/api/exp/employees/loads/${up.json().id}/decide`, { ok: true, note: 'checked with HR' });
    expect(ok.json()).toMatchObject({ status: 'APPROVED', added: 6 });
    const e2 = (await pool.query(`SELECT * FROM employee WHERE code='T00002'`)).rows[0];
    expect(e2).toMatchObject({ grade_code: 'L4B', email_personal: true, mobile: '9876500000', status: 'ACTIVE', reporting_manager_code: 'T00001' });
    expect((await pool.query(`SELECT 1 FROM employee WHERE code='T00003'`)).rowCount).toBe(0);   // a leaver never in the master is not added
    const xl = await inj(a2, 'GET', `/api/exp/employees/loads/${up.json().id}/report.xlsx`);
    expect(xl.statusCode).toBe(200);
  });
  it('sign-ins: L0 gets none, no e-mail blocks; a second Admin approves the batch (set-password link to the e-mail on record)', async () => {
    const c = (await inj(adm1, 'GET', '/api/exp/logins/candidates')).json();
    expect(c.ready.map((x: any) => x.code)).toEqual(expect.arrayContaining(['T00001', 'T00002']));
    expect(c.ready.map((x: any) => x.code)).not.toContain('T00004');
    expect(c.blocked.map((x: any) => x.code)).toContain('T00005');
    const b = await inj(adm1, 'POST', '/api/exp/logins', { codes: ['T00002'] });
    expect((await inj(adm1, 'POST', `/api/exp/logins/${b.json().id}/decide`, { ok: true })).statusCode).toBe(403);
    const d = await inj(adm2, 'POST', `/api/exp/logins/${b.json().id}/decide`, { ok: true });
    expect(d.json()).toMatchObject({ status: 'APPROVED', created: 1 });
    const u = (await pool.query(`SELECT u.id, u.status FROM app_user u WHERE u.login_id='ravi.home@gmail.com'`)).rows[0];
    expect((await pool.query(`SELECT 1 FROM role_grant WHERE app_user_id=$1 AND role_code='EMPLOYEE' AND status='ACTIVE'`, [u.id])).rowCount).toBe(1);
    expect((await pool.query(`SELECT 1 FROM mail_outbox WHERE to_address='ravi.home@gmail.com'`)).rowCount).toBeGreaterThan(0);
    // test shortcut: the employee sets a password (the link flow is covered by the auth tests)
    await pool.query(`UPDATE app_user SET password_hash=$2, password_set_at=now(), status='ACTIVE' WHERE id=$1`, [u.id, await hashPassword(PW)]);
  });
});

describe('Expenses stages 2 - 4: claim, policy, approvals, Oracle load, travel, advance, GST credit', () => {
  let ravi: string, asha: string, hod: string, fin1: string, fin2: string, tax: string, desk: string, apm: string;
  let claimId = 0; let hotelLine = 0;
  beforeAll(async () => {
    await pool.query(`UPDATE setting SET value = value || '{"enabled": true}' WHERE key='expenses'`);
    await staffWithPassword('asha.m@dorfketal.com', 'T00001', ['EMPLOYEE']);
    await staffWithPassword('hod.q@dorfketal.com', 'T00006', ['EMPLOYEE']);
    await pool.query(`INSERT INTO department_hod(department, hod_login, hod_name) VALUES ('Quality','hod.q@dorfketal.com','Tax Hod') ON CONFLICT (department) DO UPDATE SET hod_login=EXCLUDED.hod_login, status='ACTIVE'`);
    await makeUser('expfin1@dorfketal.com', ['AP_FINANCE']); await makeUser('expfin2@dorfketal.com', ['AP_FINANCE']); await makeUser('gsttax@dorfketal.com', ['GST_TAX']);
    await makeUser('desk@dorfketal.com', ['TRAVEL_DESK']); await makeUser('apmexp@dorfketal.com', ['AP_MANAGER']);
    ravi = await signIn(app, 'ravi.home@gmail.com'); asha = await signIn(app, 'asha.m@dorfketal.com'); hod = await signIn(app, 'hod.q@dorfketal.com');
    fin1 = await signIn(app, 'expfin1@dorfketal.com'); fin2 = await signIn(app, 'expfin2@dorfketal.com'); tax = await signIn(app, 'gsttax@dorfketal.com'); desk = await signIn(app, 'desk@dorfketal.com');
    apm = await signIn(app, 'apmexp@dorfketal.com');
    setExpOracle(fakeOra as any);
  });
  afterAll(() => setExpOracle(null));

  it('me: level L4 from grade L4B, entitlement and limits', async () => {
    const m = (await inj(ravi, 'GET', '/api/exp/me')).json();
    expect(m.employee).toMatchObject({ code: 'T00002', level: 'L4', travelMode: '3 tier AC', org_id: 722, limitsApply: true });
    expect(m.limits.find((l: any) => l.kind === 'LODGING' && l.city_class === 'A').amount).toBe(4000);
  });
  it('bills: upload a photo (AI off: the employee types the fields); the same file twice is not stored twice', async () => {
    const data = Buffer.from('fake-jpeg-bytes-hotel').toString('base64');
    const r = await inj(ravi, 'POST', '/api/exp/receipts', { name: 'hotel.jpg', data });
    expect(r.statusCode).toBe(200); expect(r.json().again).toBe(false);
    const again = await inj(ravi, 'POST', '/api/exp/receipts', { name: 'hotel-copy.jpg', data });
    expect(again.json()).toMatchObject({ id: r.json().id, again: true });
    expect((await inj(ravi, 'POST', '/api/exp/receipts', { name: 'x.exe', data })).statusCode).toBe(400);
  });
  it('lines go into the monthly claim of their date; policy checks per line', async () => {
    const rec = async (n: string) => (await inj(ravi, 'POST', '/api/exp/receipts', { name: `${n}.jpg`, data: Buffer.from(`bill-${n}`).toString('base64') })).json().id as number;
    const hotel = await inj(ravi, 'POST', '/api/exp/lines', { type_code: 'HOTEL', expense_date: '2026-12-10', city: 'Mumbai', nights: 2, amount: 10620, taxable: 9000, igst: 0, cgst: 810, sgst: 810,
      merchant: 'Hotel Sea View', merchant_gstin: '27ABCDE1234F1Z5', bill_number: 'HSV/26-27/1001', dk_gstin: '27AAACD3819P1ZQ', receipt_id: await rec('h1') });
    expect(hotel.statusCode).toBe(200);
    claimId = hotel.json().claimId; hotelLine = hotel.json().lineId;
    const c = (await inj(ravi, 'GET', `/api/exp/claims/${claimId}`)).json();
    expect(c).toMatchObject({ kind: 'MONTHLY', period: '2026-12', status: 'OPEN' });
    const h = c.lines[0];
    expect(h.hod_needed).toBe(true); expect(h.limit_amount).toBe(8000); expect(h.checks.map((x: any) => x.code)).toContain('LIMIT');
    expect(h.gst_status).toBe('WAITING');
    await inj(ravi, 'POST', '/api/exp/lines', { type_code: 'MEAL', expense_date: '2026-12-10', city: 'Mumbai', amount: 650, merchant: 'Cafe', receipt_id: await rec('m1') });
    await inj(ravi, 'POST', '/api/exp/lines', { type_code: 'AUTO', expense_date: '2026-12-11', amount: 80, declaration: 'Auto station to plant' });
    const bad = await inj(ravi, 'POST', '/api/exp/lines', { claimId, type_code: 'PERSONAL', expense_date: '2026-12-11', amount: 300, receipt_id: await rec('p1') });
    const lines = (await inj(ravi, 'GET', `/api/exp/claims/${claimId}`)).json().lines;
    expect(lines.find((l: any) => l.type_code === 'MEAL').checks.map((x: any) => x.code)).not.toContain('LIMIT');   // L4 food class A ₹1,000 a day: 650 fits
    const pers = lines.find((l: any) => l.type_code === 'PERSONAL');
    expect(pers.checks.find((x: any) => x.code === 'NOT_ALLOWED').level).toBe('STOP');
    const s = await inj(ravi, 'POST', `/api/exp/claims/${claimId}/submit`);
    expect(s.statusCode).toBe(400); expect(s.json().problems.map((p: any) => p.code)).toContain('NOT_ALLOWED');
    expect((await inj(ravi, 'DELETE', `/api/exp/claims/${claimId}/lines/${bad.json().lineId}`)).statusCode).toBe(200);
  });
  it('policy unit checks: trip allowance with a hotel the same day stops; mileage = km x rate; attendees; mobile in a monthly claim', async () => {
    const claim = { id: 0, ref: 'XC-T', kind: 'MONTHLY', period: '2026-12' };
    const base = { claim, level: 'L4', levelLimits: true, employeeCode: 'T00002' };
    const hotel = { id: 1, type_code: 'HOTEL', expense_date: '2026-12-05', amount_inr: 3000, city: 'Pune', nights: 1, receipt_id: null };
    const ta = await checkLine(pool, { id: 2, type_code: 'TRIP_ALLOWANCE', expense_date: '2026-12-05', amount_inr: 600, city: 'Pune', days: 1 }, { ...base, others: [hotel as any] });
    expect(ta.checks.map(c => c.code)).toContain('TA_LODGING');
    const mi = await checkLine(pool, { type_code: 'MILEAGE_CAR', expense_date: '2026-12-05', amount_inr: 240, km: 20, vehicle: 'CAR_PETROL' }, { ...base, others: [] });
    expect(mi.checks.filter(c => c.level === 'STOP')).toEqual([]);
    const mi2 = await checkLine(pool, { type_code: 'MILEAGE_CAR', expense_date: '2026-12-05', amount_inr: 300, km: 20, vehicle: 'CAR_PETROL' }, { ...base, others: [] });
    expect(mi2.checks.find(c => c.code === 'MILEAGE')!.message).toMatch(/240\.00/);
    const bm = await checkLine(pool, { type_code: 'BUSINESS_MEAL', expense_date: '2026-12-05', amount_inr: 900, attendees: [{ name: 'Guest A' }], receipt_id: 1 }, { ...base, others: [] });
    expect(bm.checks.map(c => c.code)).toContain('ATTENDEES');
    const mob = await checkLine(pool, { type_code: 'MOBILE', expense_date: '2026-12-05', amount_inr: 12000, receipt_id: 1 }, { ...base, others: [] });
    expect(mob.checks.map(c => c.code)).toEqual(expect.arrayContaining(['OWN_CLAIM', 'MOBILE_MAX']));
    const t = await checkLine(pool, { type_code: 'HOTEL', expense_date: '2026-12-05', amount_inr: 9999, city: 'Mumbai', nights: 1, receipt_id: 1 }, { ...base, level: 'ACTUALS', levelLimits: false, others: [] });
    expect(t.hod).toBe(false);                                 // trainee: at actuals (E2)
    const gst = await checkLine(pool, { type_code: 'HOTEL', expense_date: '2026-12-05', amount_inr: 2240, taxable: 2000, cgst: 120, sgst: 120, city: 'Ahmedabad', nights: 1, receipt_id: 1, merchant_gstin: '24ABCDE1234F1Z5', dk_gstin: '27AAACD3819P1ZQ' }, { ...base, others: [] });
    expect(gst.gst).toBe('COST');                              // G2: another state's CGST + SGST is a cost
  });
  it('submit: route reporting manager -> HOD (exception) -> AP Finance; nobody approves their own claim', async () => {
    const s = await inj(ravi, 'POST', `/api/exp/claims/${claimId}/submit`);
    expect(s.statusCode).toBe(200);
    const c = (await inj(asha, 'GET', `/api/exp/claims/${claimId}`)).json();
    expect(c.chain.map((x: any) => x.step)).toEqual(['MANAGER', 'HOD', 'AUDIT']);
    expect(c.mayAct).toBe(true);
    expect((await inj(ravi, 'POST', `/api/exp/claims/${claimId}/decide`, { action: 'APPROVE' })).statusCode).toBe(403);
    expect((await inj(hod, 'POST', `/api/exp/claims/${claimId}/decide`, { action: 'APPROVE' })).statusCode).toBe(403);   // not the HOD's turn yet
    await syncWork(pool);
    const ashaId = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='asha.m@dorfketal.com'`)).rows[0].id);
    expect((await pool.query(`SELECT 1 FROM work_item WHERE work_type='EXP_APPROVE' AND entity_id=$1 AND owner_id=$2 AND status='OPEN'`, [claimId, ashaId])).rowCount).toBe(1);
    expect((await inj(asha, 'GET', '/api/exp/approvals')).json().map((x: any) => x.id)).toContain(claimId);
    expect((await inj(asha, 'POST', `/api/exp/claims/${claimId}/decide`, { action: 'APPROVE' })).json().status).toBe('SUBMITTED');
    expect((await inj(ravi, 'POST', `/api/exp/claims/${claimId}/recall`)).statusCode).toBe(400);   // after the first approval: no recall
  });
  it('HOD does not approve the hotel exception: paid up to the limit (P2); AP Finance audits; Oracle load as EXPENSE REPORT', async () => {
    expect((await inj(hod, 'POST', `/api/exp/claims/${claimId}/decide`, { action: 'APPROVE', hodCuts: [hotelLine] })).json().status).toBe('AUDIT');
    const l = (await pool.query(`SELECT allowed_amount FROM exp_line WHERE id=$1`, [hotelLine])).rows[0];
    expect(Number(l.allowed_amount)).toBe(8000);
    expect((await inj(fin1, 'POST', `/api/exp/claims/${claimId}/decide`, { action: 'APPROVE' })).json().status).toBe('APPROVED');
    const c = (await pool.query(`SELECT * FROM exp_claim WHERE id=$1`, [claimId])).rows[0];
    expect(Number(c.approved_total)).toBe(8000 + 650 + 80);
    calls.length = 0;
    for (let i = 0; i < 4; i++) await expTick(pool);
    const after = (await pool.query(`SELECT status, oracle_invoice_id, vendor_id, invoice_num FROM exp_claim WHERE id=$1`, [claimId])).rows[0];
    expect(after.status).toBe('IN_ORACLE'); expect(Number(after.oracle_invoice_id)).toBe(77001); expect(after.invoice_num).toBe(c.ref);
    const load = calls.find(x => /load_invoice/.test(x.sql))!;
    const p = JSON.parse(load.binds.payload);
    expect(p).toMatchObject({ type: 'EXPENSE REPORT', orgId: 722, amount: 8730, invoiceNum: c.ref, vendorSiteId: 990001 });
    expect(p.lines.map((x: any) => x.account)).toEqual(['11.621401.9914.1201.214.101.00.0000.000', '11.623215.9914.1201.214.101.00.0000.000', '11.621407.9914.1201.214.101.00.0000.000']);
    expect(p.lines.every((x: any) => x.taxes.length === 0)).toBe(true);
    expect(p.externalDocRef).toMatch(/approved by .*audited by expfin1/);
  });
  it('a bill of the submitted month goes into next month\'s claim (4.48); recall before the first approval', async () => {
    const r = await inj(ravi, 'POST', '/api/exp/lines', { type_code: 'AUTO', expense_date: '2026-12-15', amount: 60, declaration: 'Auto to station' });
    const c = (await pool.query(`SELECT period, status FROM exp_claim WHERE id=$1`, [r.json().claimId])).rows[0];
    expect(c.period).toBe('2027-01');
  });
  it('an employee with no Oracle supplier: Master Data task; Retry after the fix', async () => {
    const nid = await staffWithPassword('nosup@dorfketal.com', 'T00099', ['EMPLOYEE']);
    const ck = await signIn(app, 'nosup@dorfketal.com');
    const l = await inj(ck, 'POST', '/api/exp/lines', { type_code: 'AUTO', expense_date: '2026-12-12', amount: 90, declaration: 'Auto' });
    const id = l.json().claimId;
    expect((await inj(ck, 'POST', `/api/exp/claims/${id}/submit`)).statusCode).toBe(200);
    await inj(asha, 'POST', `/api/exp/claims/${id}/decide`, { action: 'APPROVE' });
    expect((await inj(asha, 'POST', `/api/exp/claims/${id}/decide`, { action: 'APPROVE' })).statusCode).toBe(403);   // same person cannot audit
    await inj(fin2, 'POST', `/api/exp/claims/${id}/decide`, { action: 'APPROVE' });
    await expTick(pool);
    const c = (await pool.query(`SELECT status, error FROM exp_claim WHERE id=$1`, [id])).rows[0];
    expect(c.status).toBe('ERROR'); expect(c.error).toMatch(/employee supplier/);
    await syncWork(pool);
    expect((await pool.query(`SELECT 1 FROM work_item WHERE work_type='EXP_SUPPLIER' AND entity_id=$1 AND status='OPEN'`, [id])).rowCount).toBe(1);
    expect((await inj(fin1, 'POST', `/api/exp/claims/${id}/retry`)).statusCode).toBe(200);
    void nid;
  });
  it('mobile handset: own claim, two named approvers (P13) then AP Finance', async () => {
    const m = await inj(ravi, 'POST', '/api/exp/claims/open', { kind: 'MOBILE' });
    const id = m.json().id;
    const rec = (await inj(ravi, 'POST', '/api/exp/receipts', { name: 'phone.pdf', data: Buffer.from('%PDF-1.4 not a real pdf').toString('base64') })).json().id;
    await inj(ravi, 'POST', '/api/exp/lines', { claimId: id, type_code: 'MOBILE', expense_date: '2026-12-20', amount: 9500, receipt_id: rec });
    expect((await inj(ravi, 'POST', `/api/exp/claims/${id}/submit`)).json().error).toMatch(/approver 1 is not set/);
    await pool.query(`INSERT INTO exp_special_approver(special, step, login_id) VALUES ('MOBILE',1,'asha.m@dorfketal.com'), ('MOBILE',2,'hod.q@dorfketal.com')`);
    expect((await inj(ravi, 'POST', `/api/exp/claims/${id}/submit`)).statusCode).toBe(200);
    expect((await pool.query(`SELECT chain FROM exp_claim WHERE id=$1`, [id])).rows[0].chain.map((s: any) => s.step)).toEqual(['SPECIAL1', 'SPECIAL2', 'AUDIT']);
    expect((await inj(ravi, 'POST', `/api/exp/claims/${id}/recall`)).statusCode).toBe(200);
  });
  it('travel request: manager approves, Travel Desk books; a hotel the employee also claims needs the HOD', async () => {
    const t = await inj(ravi, 'POST', '/api/exp/travel', { kind: 'DOMESTIC', from_date: '2026-12-21', to_date: '2026-12-23', purpose: 'Customer audit at Pune', from_city: 'Mumbai', to_city: 'Pune', services: ['HOTEL'] });
    expect(t.statusCode).toBe(200);
    expect((await inj(desk, 'POST', `/api/exp/travel/${t.json().id}/book`, { kind: 'HOTEL', reference: 'BK1', cost: 4000 })).statusCode).toBe(400);   // not approved yet
    expect((await inj(asha, 'POST', `/api/exp/travel/${t.json().id}/decide`, { ok: true })).statusCode).toBe(200);
    const list = (await inj(desk, 'GET', '/api/exp/travel')).json();
    expect(list.find((x: any) => x.id === t.json().id).entitlement).toMatchObject({ travelMode: '3 tier AC' });
    expect((await inj(desk, 'POST', `/api/exp/travel/${t.json().id}/book`, { kind: 'HOTEL', reference: 'BK1', vendor: 'Hotel Pune', cost: 3800 })).statusCode).toBe(200);
    const r = await checkLine(pool, { type_code: 'HOTEL', expense_date: '2026-12-21', amount_inr: 3500, city: 'Pune', nights: 1, receipt_id: 1 }, { claim: { kind: 'MONTHLY', period: '2026-12' }, level: 'L4', levelLimits: true, employeeCode: 'T00002', others: [] });
    expect(r.checks.map(c => c.code)).toContain('TRAVEL_DESK');
  });
  it('advance on 436201: HOD approves, AP Finance releases, PREPAYMENT to Oracle; no second open advance', async () => {
    const a = await inj(ravi, 'POST', '/api/exp/advances', { kind: 'TRAVEL', amount: 5000, purpose: 'Pune customer audit' });
    expect(a.statusCode).toBe(200);
    expect((await inj(ravi, 'POST', '/api/exp/advances', { kind: 'TRAVEL', amount: 1000, purpose: 'Another trip' })).json().error).toMatch(/still open/);
    expect((await inj(asha, 'POST', `/api/exp/advances/${a.json().id}/decide`, { ok: true })).statusCode).toBe(403);   // the HOD decides
    expect((await inj(hod, 'POST', `/api/exp/advances/${a.json().id}/decide`, { ok: true })).statusCode).toBe(200);
    expect((await inj(fin1, 'POST', `/api/exp/advances/${a.json().id}/release`)).statusCode).toBe(200);
    await expTick(pool);
    expect((await pool.query(`SELECT status, error FROM exp_advance WHERE id=$1`, [a.json().id])).rows[0].error).toMatch(/expense_advance_account/);
    await pool.query(`UPDATE setting SET value = value || '{"722": "11.436201.0000.0000.000.101.00.0000.000"}' WHERE key='expense_advance_account'`);
    await inj(fin1, 'POST', `/api/exp/advances/${a.json().id}/retry`);
    calls.length = 0;
    for (let i = 0; i < 3; i++) await expTick(pool);
    const p = JSON.parse(calls.find(x => /load_invoice/.test(x.sql))!.binds.payload);
    expect(p).toMatchObject({ type: 'PREPAYMENT', amount: 5000 }); expect(p.lines[0].account).toBe('11.436201.0000.0000.000.101.00.0000.000');
    expect((await pool.query(`SELECT status FROM exp_advance WHERE id=$1`, [a.json().id])).rows[0].status).toBe('IN_ORACLE');
  });
  it('GST credit: 2B match by the bill number\'s last digits, AP prepares, Tax team approves (never the preparer), one journal per unit', async () => {
    const up = Number((await pool.query(`INSERT INTO gstr2b_upload(file_name, sha256, uploaded_by) VALUES ('2b.xlsx','x',1) RETURNING id`)).rows[0].id);
    await pool.query(`INSERT INTO gstr2b_row(upload_id, dk_gstin, period, supplier_gstin, doc_type, doc_num, doc_num_norm, doc_date, taxable, igst, cgst, sgst, doc_key, itc_available)
                      VALUES ($1,'27AAACD3819P1ZQ','2026-12','27ABCDE1234F1Z5','INVOICE','1001','1001','2026-12-10',9000,0,810,810,'K1',true)`, [up]);
    expect((await matchGst(pool)).matched).toBe(1);
    expect((await pool.query(`SELECT gst_status, gst_amount FROM exp_line WHERE id=$1`, [hotelLine])).rows[0]).toMatchObject({ gst_status: 'MATCHED', gst_amount: '1620.00' });
    expect((await inj(tax, 'POST', '/api/exp/gst/batches', { period: '2026-12' })).statusCode).toBe(403);
    const b = await inj(fin1, 'POST', '/api/exp/gst/batches', { period: '2026-12' });
    expect(b.statusCode).toBe(200);
    expect((await inj(fin1, 'POST', `/api/exp/gst/batches/${b.json().id}/decide`, { ok: true })).statusCode).toBe(403);
    expect((await inj(tax, 'POST', `/api/exp/gst/batches/${b.json().id}/decide`, { ok: true })).statusCode).toBe(200);
    expect((await inj(fin1, 'POST', `/api/exp/gst/batches/${b.json().id}/journal`, { glDate: '2026-12-31' })).json().error).toMatch(/GST accounts/);
    await pool.query(`INSERT INTO exp_gst_account(org_id, tax, account) VALUES (722,'CGST','11.130101.0000.0000.000.101.00.0000.000'), (722,'SGST','11.130102.0000.0000.000.101.00.0000.000')`);
    calls.length = 0;
    const j = await inj(fin1, 'POST', `/api/exp/gst/batches/${b.json().id}/journal`, { glDate: '2026-12-31' });
    expect(j.statusCode).toBe(200);
    const p = JSON.parse(calls.find(x => /load_provision/.test(x.sql))!.binds.payload);
    expect(p.category).toBe('DK EXPENSE PROVISION');
    expect(p.lines.reduce((s: number, l: any) => s + (l.dr ?? 0), 0)).toBe(1620); expect(p.lines.reduce((s: number, l: any) => s + (l.cr ?? 0), 0)).toBe(1620);
    expect(p.lines.find((l: any) => l.cr).account).toBe('11.621401.9914.1201.214.101.00.0000.000');
    expect((await pool.query(`SELECT status FROM exp_gst_batch WHERE id=$1`, [b.json().id])).rows[0].status).toBe('JOURNALED');
    expect((await inj(tax, 'GET', `/api/exp/gst/batches/${b.json().id}/xlsx`)).statusCode).toBe(200);
  });
  it('switched off: employees cannot start claims while expenses.enabled is false', async () => {
    await pool.query(`UPDATE setting SET value = value || '{"enabled": false}' WHERE key='expenses'`);
    expect((await inj(ravi, 'POST', '/api/exp/claims/open', { kind: 'MONTHLY' })).statusCode).toBe(403);
    await pool.query(`UPDATE setting SET value = value || '{"enabled": true}' WHERE key='expenses'`);
    void apm;
  });
});
