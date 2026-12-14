// v44 (Mitesh 26-Nov "build all three"): work owners, SLA clock and escalation; agreement variance; KYC verification store
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { addWorkingDays, ownerFor, reportingManager, tickWork } from '../src/lib/work.js';
import { lineChecks } from '../src/lib/agreements.js';
import { freshApp, makeUser, signIn } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); });

const emp = async (code: string, name: string, mgr: string | null, dept = 'Accounts', email: string | null = null) =>
  pool.query(`INSERT INTO employee(code, name, department, reporting_manager_code, email, status) VALUES ($1,$2,$3,$4,$5,'ACTIVE')`, [code, name, dept, mgr, email]);
const link = (id: number, code: string, name: string) => pool.query('UPDATE app_user SET employee_code=$2, full_name=$3 WHERE id=$1', [id, code, name]);
const away = (id: number, delegate: number) => pool.query(`INSERT INTO delegation(user_id, delegate_id, from_date, to_date) VALUES ($1,$2,CURRENT_DATE-1,CURRENT_DATE+3)`, [id, delegate]);

describe('working days (Monday to Saturday, no holidays)', () => {
  it('skips Sundays only', () => {
    const fri = new Date('2026-11-27T06:00:00Z');              // Friday 11:30 IST
    expect(addWorkingDays(fri, 1).toISOString()).toBe('2026-11-28T06:00:00.000Z');   // Saturday
    expect(addWorkingDays(fri, 2).toISOString()).toBe('2026-11-30T06:00:00.000Z');   // Monday (Sunday skipped)
    expect(addWorkingDays(fri, 5).toISOString()).toBe('2026-12-03T06:00:00.000Z');
  });
});

describe('work owners', () => {
  let vaibhav: number, harsh: number, amar: number, rajesh: number, dt1: number, dt2: number;
  beforeAll(async () => {
    await emp('E900', 'Amar Varma', null, 'Accounts', 'amar.mgr@dorfketal.com');
    await emp('E901', 'Vaibhav Patel', 'E900'); await emp('E902', 'Harshvardhan Raval', 'E900');
    vaibhav = await makeUser('vaibhav@dorfketal.com', ['AP_FINANCE']); await link(vaibhav, 'E901', 'Vaibhav Patel');
    harsh = await makeUser('harsh@dorfketal.com', ['AP_FINANCE']); await link(harsh, 'E902', 'Harshvardhan Raval');
    amar = await makeUser('amar@dorfketal.com', ['AP_FINANCE']); await link(amar, 'E900', 'Amar Varma');
    rajesh = await makeUser('rajesh@dorfketal.com', ['AP_MANAGER', 'AP_FINANCE']);
    dt1 = await makeUser('dt1@dorfketal.com', ['DIRECT_TAX']); dt2 = await makeUser('dt2@dorfketal.com', ['DIRECT_TAX']);
  });
  it('uses the seeded owner table by name until logins are set', async () => {
    expect((await pool.query(`SELECT count(*)::int n FROM work_owner WHERE work_type='AP_REVIEW'`)).rows[0].n).toBe(8);
    expect(await ownerFor(pool, 'AP_REVIEW', { location: 'Dadra' })).toMatchObject({ userId: vaibhav, how: expect.stringContaining('1st owner') });
  });
  it('goes to the 2nd owner when the 1st is away, then the reporting manager, then the AP Manager', async () => {
    await away(vaibhav, harsh);
    expect((await ownerFor(pool, 'AP_REVIEW', { location: 'Dadra' })).userId).toBe(harsh);
    await away(harsh, vaibhav);
    expect(await ownerFor(pool, 'AP_REVIEW', { location: 'Dadra' })).toMatchObject({ userId: amar, how: expect.stringContaining('reporting manager') });
    await away(amar, rajesh);
    expect(await ownerFor(pool, 'AP_REVIEW', { location: 'Dadra' })).toMatchObject({ userId: rajesh, how: expect.stringContaining('AP Manager') });
    await pool.query(`UPDATE delegation SET status='ENDED'`);
  });
  it('gives Direct Tax work to the least-loaded member while the master row is empty', async () => {
    await pool.query(`INSERT INTO work_item(work_type, entity, entity_id, title, owner_id, started_at, due_at) VALUES ('DIRECT_TAX','invoice',1,'x',$1,now(),now())`, [dt1]);
    expect((await ownerFor(pool, 'DIRECT_TAX', {})).userId).toBe(dt2);
  });
  it('finds the reporting manager by code and uses the employee e-mail', async () => {
    expect(await reportingManager(pool, vaibhav)).toMatchObject({ email: 'amar.mgr@dorfketal.com', name: 'Amar Varma', userId: amar });
  });

  it('reminds on the due day, escalates level 1 when missed and level 2 two working days later', async () => {
    const start = new Date('2026-11-23T05:00:00Z');                // Monday
    const id = Number((await pool.query(`INSERT INTO work_item(work_type, entity, entity_id, title, owner_id, started_at, sla_days, due_at)
      VALUES ('AP_REVIEW','invoice',77,'PB-0000077 test bill',$1,$2,2,$3) RETURNING id`, [vaibhav, start, addWorkingDays(start, 2)])).rows[0].id);
    await tickWork(pool, new Date('2026-11-25T03:00:00Z'));      // due day, before due time
    let w = (await pool.query('SELECT * FROM work_item WHERE id=$1', [id])).rows[0];
    expect(w.reminded_at).not.toBeNull(); expect(w.esc1_at).toBeNull();
    await tickWork(pool, new Date('2026-11-25T08:00:00Z'));      // missed
    w = (await pool.query('SELECT * FROM work_item WHERE id=$1', [id])).rows[0];
    expect(w.esc1_to).toBe('amar.mgr@dorfketal.com'); expect(w.esc1_note).toContain('Amar Varma');
    // v48d (4.21 point 7): queued for the one 10:00 IST mail, not mailed per item
    const q = (await pool.query(`SELECT kind, work_type FROM work_digest WHERE to_email='amar.mgr@dorfketal.com' AND work_item_id=$1`, [id])).rows;
    expect(q).toEqual([{ kind: 'ESC1', work_type: 'AP_REVIEW' }]);
    await pool.query(`UPDATE work_item SET esc1_at='2026-11-25T08:00:00Z' WHERE id=$1`, [id]);
    await tickWork(pool, new Date('2026-11-26T09:00:00Z'));      // only 1 working day after level 1
    expect((await pool.query('SELECT esc2_at FROM work_item WHERE id=$1', [id])).rows[0].esc2_at).toBeNull();
    await tickWork(pool, new Date('2026-11-27T09:00:00Z'));
    w = (await pool.query('SELECT * FROM work_item WHERE id=$1', [id])).rows[0];
    expect(w.esc2_to).toContain('rajesh@dorfketal.com');
  });

  it('lets the escalation receiver reassign within the same role, audit-trailed', async () => {
    const id = Number((await pool.query(`SELECT id FROM work_item WHERE entity_id=77`)).rows[0].id);
    const ck = await signIn(app, 'rajesh@dorfketal.com');
    const bad = await app.inject({ method: 'POST', url: `/api/work/${id}/reassign`, headers: { cookie: ck }, payload: { userId: dt1, reason: 'Vaibhav on leave' } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: `/api/work/${id}/reassign`, headers: { cookie: ck }, payload: { userId: harsh, reason: 'Vaibhav on leave' } });
    expect(ok.statusCode).toBe(200);
    expect((await pool.query('SELECT owner_id, assigned_by FROM work_item WHERE id=$1', [id])).rows[0]).toMatchObject({ owner_id: String(harsh), assigned_by: expect.stringContaining('Vaibhav on leave') });
    expect((await pool.query(`SELECT count(*)::int n FROM audit_event WHERE action='WORK_REASSIGNED'`)).rows[0].n).toBe(1);
    const ckH = await signIn(app, 'harsh@dorfketal.com');
    const mine = await app.inject({ method: 'GET', url: '/api/work', headers: { cookie: ckH } });
    expect(mine.json().map((x: any) => x.id)).toContain(id);
    const tiles = await app.inject({ method: 'GET', url: '/api/work/summary', headers: { cookie: ckH } });
    expect(tiles.json().overdue).toBeGreaterThanOrEqual(1);
  });
});

describe('agreement variance setting (item 13)', () => {
  const a = { agreement_no: 'AG-1', rate_currency: 'INR' };
  const rates = [{ item: 'Forklift loading charges', rate: 100, currency: 'INR' }];
  const line: any = { lineNo: 1, description: 'Forklift loading charges', rate: 110, quantity: 1, amount: 110 };
  const base = { invoiceDate: '2026-11-20', tolerancePct: 0 };
  it('warns by default (10% above)', () => {
    const r = lineChecks(a, [], rates, [line], { ...base, variance: { mode: 'WARN', blockAbovePct: 5 } }).find(x => x.check.includes('rate'));
    expect(r).toMatchObject({ result: 'WARN', message: expect.stringContaining('10% above') });
  });
  it('blocks above 5% when switched to BLOCK, warns within it', () => {
    expect(lineChecks(a, [], rates, [line], { ...base, variance: { mode: 'BLOCK', blockAbovePct: 5 } }).find(x => x.check.includes('rate'))!.result).toBe('FAIL');
    expect(lineChecks(a, [], rates, [{ ...line, rate: 104, amount: 104 }], { ...base, variance: { mode: 'BLOCK', blockAbovePct: 5 } }).find(x => x.check.includes('rate'))!.result).toBe('WARN');
  });
});

// ---------------------------------------------------------------- helpers for supplier cases
import { issueSetPasswordLink } from '../src/routes/auth.js';
import { setProvider, subjectsOf, verifySubmission } from '../src/lib/verify.js';
import { lastMail, PW } from './helpers.js';
let caseSeq = 0;
async function supplierCase(o: { email?: string; data?: object; pan?: string | null; vendorId?: number | null; status?: string; userStatus?: string } = {}) {
  const fin = (await pool.query(`SELECT id FROM app_user WHERE login_id='inviter@dorfketal.com'`)).rows[0]?.id ?? await makeUser('inviter@dorfketal.com', ['AP_FINANCE']);
  const email = o.email ?? `sup${++caseSeq}@example.com`;
  const uid = Number((await pool.query(`INSERT INTO app_user(login_id, full_name, user_type, status) VALUES ($1,$1,'SUPPLIER',$2) RETURNING id`, [email, o.userStatus ?? 'INVITED'])).rows[0].id);
  const cid = Number((await pool.query(`INSERT INTO supplier_case(portal_ref, kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, app_user_id, pan, data, vendor_id)
     VALUES ($1,'NEW',$2,'Test Supplier '||$1,$3,'{722}','PURCHASE & PAYMENT','AP','test',$4,$5,$6,$7,$8) RETURNING id`,
    [`T${caseSeq}${Date.now() % 100000}`, o.status ?? 'INVITED', email, fin, uid, o.pan ?? null, JSON.stringify(o.data ?? {}), o.vendorId ?? null])).rows[0].id);
  return { uid, cid, email };
}

describe('invite link e-mail code (item 1)', () => {
  it('needs the e-mailed code before the password is set', async () => {
    const s = await supplierCase();
    await issueSetPasswordLink(pool, s.uid, s.email, 'INVITE');
    const token = (await lastMail(s.email)).match(/token=([\w-]+)/)![1];
    const none = await app.inject({ method: 'POST', url: '/api/auth/set-password', payload: { token, password: PW } });
    expect(none.statusCode).toBe(400);
    const ic = await app.inject({ method: 'POST', url: '/api/auth/invite-code', payload: { token } });
    expect(ic.json()).toMatchObject({ needed: true });
    const code = (await lastMail(s.email)).match(/registration is (\d{6})/)![1];
    const wrong = await app.inject({ method: 'POST', url: '/api/auth/set-password', payload: { token, password: PW, code: code === '000000' ? '111111' : '000000' } });
    expect(wrong.json().error).toBe('Wrong code');
    const ok = await app.inject({ method: 'POST', url: '/api/auth/set-password', payload: { token, password: PW, code } });
    expect(ok.statusCode).toBe(200);
  });
  it('staff set-password links need no code', async () => {
    const id = await makeUser('newstaff@dorfketal.com', []);
    await pool.query(`UPDATE app_user SET status='INVITED', password_hash=NULL, password_set_at=NULL WHERE id=$1`, [id]);
    await issueSetPasswordLink(pool, id, 'newstaff@dorfketal.com', 'INVITE');
    const token = (await lastMail('newstaff@dorfketal.com')).match(/token=([\w-]+)/)![1];
    expect((await app.inject({ method: 'POST', url: '/api/auth/invite-code', payload: { token } })).json()).toMatchObject({ needed: false });
  });
});

describe('paid KYC checks run once (item 4)', () => {
  it('checks each item once, again only when it changes; manual while no service is connected', async () => {
    const s = await supplierCase({ pan: 'AAACT1234Q', data: { legalName: 'T', msme: 'Yes', udyam: 'UDYAM-MH-33-0012345', enterprise: 'Micro' }, status: 'SUBMITTED' });
    await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code) VALUES ($1,'Registered','27AAACT1234Q1Z5','27')`, [s.cid]).catch(async () =>
      pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin) VALUES ($1,'Registered','27AAACT1234Q1Z5')`, [s.cid]));
    expect(await verifySubmission(pool, s.cid, 'SUBMIT', null)).toBe(3);
    expect((await pool.query(`SELECT DISTINCT status FROM kyc_verification WHERE case_id=$1`, [s.cid])).rows.map(r => r.status)).toEqual(['MANUAL']);
    let calls = 0;
    setProvider({ name: 'fake', verify: async () => { calls++; return { status: 'PASS', message: 'ok', reference: 'R1' }; } });
    await pool.query(`UPDATE setting SET value = jsonb_set(value, '{enabled}', 'true') WHERE key='kyc_provider'`);
    expect(await verifySubmission(pool, s.cid, 'RESUBMIT', null)).toBe(0);       // nothing changed
    await pool.query(`UPDATE supplier_case SET data = jsonb_set(data, '{udyam}', '"UDYAM-MH-33-0099999"') WHERE id=$1`, [s.cid]);
    expect(await verifySubmission(pool, s.cid, 'RESUBMIT', null)).toBe(1);       // only the changed Udyam number
    expect(calls).toBe(1);
    setProvider(null); await pool.query(`UPDATE setting SET value = jsonb_set(value, '{enabled}', 'false') WHERE key='kyc_provider'`);
  });
  it('runs nothing Indian for a foreign supplier (item 3)', async () => {
    const s = await supplierCase({ pan: 'DE123456789', data: { domestic: 'Import', legalName: 'GmbH' } });
    expect(await subjectsOf(pool, s.cid)).toEqual([]);
  });
});

describe('payments (items 14, 15)', () => {
  it('lists each payment with the invoices and deductions it settled, and gives a payment advice', async () => {
    const s = await supplierCase({ vendorId: 990001, status: 'ACTIVE', userStatus: 'ACTIVE' });
    await pool.query(`UPDATE app_user SET password_hash=(SELECT password_hash FROM app_user WHERE login_id='vaibhav@dorfketal.com'), password_set_at=now() WHERE id=$1`, [s.uid]);
    await pool.query(`INSERT INTO role_grant(app_user_id, role_code, status, requested_by, decided_by) VALUES ($1,'SUPPLIER','ACTIVE',$1,$1)`, [s.uid]);
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_date, invoice_type, vendor_id, invoice_amount, amount_paid, amount_remaining, currency, source) VALUES
      (5001, 722, 'INV-1', '2026-10-01', 'STANDARD', 990001, 118000, 116000, 0, 'INR', 'PORTAL'),
      (5002, 722, 'INV-2', '2026-10-05', 'STANDARD', 990001, 59000, 59000, 0, 'INR', 'PORTAL'),
      (5003, 722, 'INV-1-TDS', '2026-10-01', 'CREDIT', 990001, -2000, -2000, 0, 'INR', 'INDIA TDS')`);
    await pool.query(`INSERT INTO ora_payment(invoice_payment_id, invoice_id, org_id, amount_paid, check_id, check_number, payment_voucher, check_date, payment_method, utr) VALUES
      (1, 5001, 722, 118000, 77, '1001', 'PV-77', '2026-11-10', 'EFT', 'UTR123'), (2, 5002, 722, 59000, 77, '1001', 'PV-77', '2026-11-10', 'EFT', 'UTR123'),
      (3, 5003, 722, -2000, 77, '1001', 'PV-77', '2026-11-10', 'EFT', 'UTR123')`);
    const ck = await signIn(app, s.email);
    const list = (await app.inject({ method: 'GET', url: '/api/supplier/payment-list', headers: { cookie: ck } })).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ voucher: 'PV-77', utr: 'UTR123', total: 175000, invoicesPaid: 177000, deducted: 2000 });
    expect(list[0].invoices.find((x: any) => x.invoiceNum === 'INV-1-TDS').kind).toBe('TDS deducted');
    const adv = await app.inject({ method: 'GET', url: '/api/payments/77/advice', headers: { cookie: ck } });
    expect(adv.statusCode).toBe(200); expect(adv.body).toContain('Payment advice'); expect(adv.body).toContain('1,75,000.00');
    // another supplier cannot open it
    const other = await supplierCase({ vendorId: 990002, status: 'ACTIVE', userStatus: 'ACTIVE' });
    await pool.query(`UPDATE app_user SET password_hash=(SELECT password_hash FROM app_user WHERE login_id='vaibhav@dorfketal.com'), password_set_at=now() WHERE id=$1`, [other.uid]);
    await pool.query(`INSERT INTO role_grant(app_user_id, role_code, status, requested_by, decided_by) VALUES ($1,'SUPPLIER','ACTIVE',$1,$1)`, [other.uid]);
    const ck2 = await signIn(app, other.email);
    expect((await app.inject({ method: 'GET', url: '/api/payments/77/advice', headers: { cookie: ck2 } })).statusCode).toBe(404);
  });
});

describe('v44a theme per user', () => {
  it('defaults to green and keeps the user\'s choice', async () => {
    const id = await makeUser('theme.user@dorfketal.com', ['REQUESTER']);
    const ck = await signIn(app, 'theme.user@dorfketal.com');
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: ck } })).json().theme).toBe('GREEN');
    expect((await app.inject({ method: 'PUT', url: '/api/auth/me/theme', headers: { cookie: ck }, payload: { theme: 'pink' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/auth/me/theme', headers: { cookie: ck }, payload: { theme: 'blue' } })).json().theme).toBe('BLUE');
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: ck } })).json().theme).toBe('BLUE');
    void id;
  });
});
