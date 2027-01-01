// v48k (Decision Log 5.99zzzz1, Mitesh 30-Dec 17:57 "finalized"): review claude/DK_AP_v48k_Review.md – no pop-ups, lists from Oracle
// (views v1.46), employee master linkage, sign-in batch list. All data synthetic.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { refreshLov } from '../src/lib/oracleSync.js';
import { arLimits } from '../src/lib/ar/engine.js';
import { brsMethod } from '../src/lib/brs/engine.js';
import { freshApp, makeUser, signIn } from './helpers.js';

const WEB = join(process.cwd(), '../web/src');
const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(d, e.name)) : /\.tsx?$/.test(e.name) ? [join(d, e.name)] : []);

// ------------------------------------------------------------------ P5: the release fails if a page uses a browser box or an overlay form
describe('v48k P5: no pop-ups on any page (standing rule 20-Nov)', () => {
  // Allowed, by decision: About the portal (Decision Log 3.47 points 1 / 2) and the "leave without saving?" guard (Dirty)
  const ALLOWED = new Set(['components/About.tsx', 'components/Dirty.tsx']);
  const all = files(WEB).map(f => ({ f: f.slice(WEB.length + 1), s: readFileSync(f, 'utf8') }));
  it('no window.prompt / confirm / alert anywhere in the web app', () => {
    const hits = all.flatMap(({ f, s }) => s.split('\n').map((l, i) => ({ f, i: i + 1, l }))
      .filter(x => /(^|[^\w.])(window\.)?(prompt|confirm|alert)\(/.test(x.l) && !/\/\/.*(prompt|confirm|alert)/.test(x.l)));
    expect(hits.map(h => `${h.f}:${h.i}`)).toEqual([]);
  });
  it('no overlay form (modal-back / modal-bg / className="modal") outside the allowed two', () => {
    const hits = all.filter(({ f, s }) => !ALLOWED.has(f) && /className="(modal-back|modal-bg|modal\b[^"]*)"/.test(s)).map(x => x.f);
    expect(hits).toEqual([]);
  });
  it('no plain drop-down on the v48f – v48h pages and the form pages changed in v48k (type-ahead list, Mitesh 21-Nov)', () => {
    const pages = ['V48f', 'V48g', 'V48h', 'Settings', 'MyWork', 'Customs', 'Po', 'NonPO', 'Masters', 'Users', 'VendorInvite'];
    const hits = all.filter(({ f, s }) => pages.some(p => f === `pages/${p}.tsx`) && /<select\b/.test(s)).map(x => x.f);
    expect(hits).toEqual([]);
  });
  it('no typed Oracle ids in master forms: every *_id / ccid field is a list or filled', () => {
    const m = all.find(x => x.f === 'pages/Masters.tsx')!.s;
    expect(m).not.toMatch(/label: 'Oracle (receipt method|activity) id', type: 'number'/);
    expect(m).not.toMatch(/k: 'ccid'/);
    const f = all.find(x => x.f === 'pages/V48f.tsx')!.s;
    expect(f).not.toMatch(/'Oracle bank account id'/);
  });
});

// ------------------------------------------------------------------ server: Oracle lists, linkage, batch view
let app: FastifyInstance; let adm1: string; let adm2: string; let apa1: string; let apa2: string; let head: string; let appr: string;
const inj = (cookie: string, method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, headers: { cookie }, payload });
const V146 = {
  bank: [{ bank_account_id: 63011, bank_account_name: 'Kotak CC', bank_account_num: '8411794945', currency_code: 'INR', bank_id: 1, bank_branch_id: 965919,
           bank_name: 'KOTAK MAHINDRA BANK', bank_branch_name: 'MUMBAI-ANDHERI EAST', bank_acct_use_id: 1, org_id: 722, ap_use_flag: 'Y', ar_use_flag: 'Y' },
         { bank_account_id: 63011, bank_account_name: 'Kotak CC', bank_account_num: '8411794945', currency_code: 'INR', bank_id: 1, bank_branch_id: 965919,
           bank_name: 'KOTAK MAHINDRA BANK', bank_branch_name: 'MUMBAI-ANDHERI EAST', bank_acct_use_id: 2, org_id: 102, ap_use_flag: 'N', ar_use_flag: 'Y' },
         { bank_account_id: 99001, bank_account_name: 'New HDFC', bank_account_num: '50200099001234', currency_code: 'USD', bank_id: 2, bank_branch_id: 88,
           bank_name: 'HDFC BANK', bank_branch_name: 'FORT', bank_acct_use_id: 3, org_id: 1193, ap_use_flag: 'N', ar_use_flag: 'Y' }],
  methods: [{ org_id: 722, bank_account_id: 63011, bank_account_num: '8411794945', currency_code: 'INR', receipt_method_id: 3001, method_name: 'KOTAK RECEIPT', primary_flag: 'N', receipts_12m: 40 },
            { org_id: 722, bank_account_id: 63011, bank_account_num: '8411794945', currency_code: 'INR', receipt_method_id: 3002, method_name: 'KOTAK NEFT', primary_flag: 'Y', receipts_12m: 5 },
            { org_id: 102, bank_account_id: 63011, bank_account_num: '8411794945', currency_code: 'INR', receipt_method_id: 3101, method_name: 'DADRA KOTAK', primary_flag: 'N', receipts_12m: 2 }],
  reps: [{ salesrep_id: 1, org_id: 722, salesrep_name: 'R SHARMA', salesrep_number: '100', status: 'A', end_date_active: null, salesrep_email: null, employee_number: 'E5501', employee_name: 'Rohit Sharma', employee_email: null },
         { salesrep_id: 2, org_id: 102, salesrep_name: 'R SHARMA', salesrep_number: '100', status: 'A', end_date_active: null, salesrep_email: null, employee_number: 'E5501', employee_name: 'Rohit Sharma', employee_email: null },
         { salesrep_id: 3, org_id: 722, salesrep_name: 'NO EMPLOYEE', salesrep_number: '101', status: 'A', end_date_active: null, salesrep_email: null, employee_number: null, employee_name: null, employee_email: null }],
  limits: [{ user_name: 'ANITAP', user_email: 'anita.p@dorfketal.com', employee_number: 'E6001', employee_name: 'Anita P', document_type: 'ADJ', currency_code: 'INR', amount_from: -50000, amount_to: 50000 },
           { user_name: 'OTHERU', user_email: null, employee_number: 'E6999', employee_name: 'Other User', document_type: 'ADJ', currency_code: 'INR', amount_from: -1000, amount_to: 1000, user_ended: 'Y' }],
  acts: [{ receivables_trx_id: 13005, org_id: 722, name: 'Bank Charges - Taloja', type: 'MISCCASH', account: '11.632106.9951.1201.205.101.00.0000.000', code_combination_id: 1001 },
         { receivables_trx_id: 74045, org_id: 722, name: 'KPI deduction', type: 'ADJUST', account: '11.624320.9951.1201.101.101.00.0000.000', code_combination_id: 1002 }],
};

beforeAll(async () => {
  app = await freshApp();
  await makeUser('adm1@dorfketal.com', ['ADMIN']); await makeUser('adm2@dorfketal.com', ['ADMIN']);
  await makeUser('apa1@dorfketal.com', ['AP_ADMIN']); await makeUser('apa2@dorfketal.com', ['AP_ADMIN']);
  const hid = await makeUser('arhead@dorfketal.com', ['AR_HEAD']); const aid = await makeUser('anita.p@dorfketal.com', ['AR_APPROVER']);
  await pool.query(`UPDATE app_user SET full_name='Anita P', employee_code='E6001' WHERE id=$1`, [aid]);
  await pool.query(`UPDATE app_user SET full_name='Mitesh K', employee_code='E6000' WHERE id=$1`, [hid]);
  await pool.query(`INSERT INTO employee(code, name, unit, status, email, mobile, grade_code) VALUES
    ('E5501','Rohit Sharma','Taloja','ACTIVE','rohit.sharma@dorfketal.com','9820011111','L3A'),
    ('E7101','Neha Joshi','Dadra','ACTIVE','neha.joshi@dorfketal.com','9820022222','L4B'),
    ('E7102','Personal Mail','Taloja','ACTIVE','someone@gmail.com',NULL,'L2A')`);
  setOracleSource({
    async select(sql: string) {
      if (/bank_acct_v/.test(sql)) return V146.bank;
      if (/ar_rcpt_method_v/.test(sql)) return V146.methods;
      if (/salesrep_v/.test(sql)) return V146.reps;
      if (/ar_limit_v/.test(sql)) return V146.limits;
      if (/ar_trx_v/.test(sql)) return V146.acts;
      return [];
    },
    async call() { throw new Error('no Oracle writes in v48k tests'); },
  });
  adm1 = await signIn(app, 'adm1@dorfketal.com'); adm2 = await signIn(app, 'adm2@dorfketal.com');
  apa1 = await signIn(app, 'apa1@dorfketal.com'); apa2 = await signIn(app, 'apa2@dorfketal.com');
  head = await signIn(app, 'arhead@dorfketal.com'); appr = await signIn(app, 'anita.p@dorfketal.com');
});
afterAll(async () => { setOracleSource(null); await app.close(); });

describe('v48k views v1.46: lists from Oracle', () => {
  it('the nightly list run loads bank accounts, receipt methods, salespersons, AR limits and activities', async () => {
    const r = await refreshLov();
    expect(r.detail.views_v146).toEqual({ bank_accounts: '2', receipt_methods: '3', salespersons: '2', ar_limits: '2', ar_activities: '2' });
    const ba = (await pool.query(`SELECT attrs FROM lov_value WHERE set_code='ora_bank_account' AND code='63011'`)).rows[0].attrs;
    expect(ba).toMatchObject({ bankName: 'KOTAK MAHINDRA BANK', accountNum: '8411794945', orgIds: [722, 102] });
    // one salesperson name in two units is one entry with both units
    expect((await pool.query(`SELECT attrs->'orgIds' AS o FROM lov_value WHERE set_code='ora_salesrep' AND code='R SHARMA'`)).rows[0].o).toEqual([722, 102]);
  });
  it('L2: the AR receipt method master is filled from Oracle – primary method first, one row per BRS account and unit', async () => {
    const rows = (await pool.query(`SELECT org_id, receipt_method_id::int AS m, method_name, source FROM ar_receipt_method WHERE account_num='8411794945' AND status='ACTIVE' ORDER BY org_id`)).rows;
    expect(rows).toEqual([{ org_id: 102, m: 3101, method_name: 'DADRA KOTAK', source: 'ORACLE' }, { org_id: 722, m: 3002, method_name: 'KOTAK NEFT', source: 'ORACLE' }]);
    // an account not in Masters › Bank accounts (BRS) gets no row
    expect((await pool.query(`SELECT count(*)::int AS n FROM ar_receipt_method WHERE account_num='50200099001234'`)).rows[0].n).toBe(0);
    // the AR Head may pick another Oracle method of the same account and unit, not a typed id
    const id = Number((await pool.query(`SELECT id FROM ar_receipt_method WHERE account_num='8411794945' AND org_id=722`)).rows[0].id);
    const bad = await inj(appr, 'POST', '/api/masters/ar_receipt_method/requests', { action: 'UPDATE', key: id, reason: 'use the receipt method', values: { account_num: '8411794945', org_id: 722, receipt_method_id: 3101 } });
    expect(bad.statusCode).toBe(400);
    const ok = await inj(appr, 'POST', '/api/masters/ar_receipt_method/requests', { action: 'UPDATE', key: id, reason: 'use the receipt method', values: { account_num: '8411794945', org_id: 722, receipt_method_id: 3001 } });
    expect(ok.statusCode).toBe(200);
    const cr = (await pool.query(`SELECT id FROM change_request WHERE entity='ar_receipt_method' AND status='PENDING'`)).rows[0].id;
    expect((await inj(head, 'POST', `/api/change-requests/${cr}/approve`)).statusCode).toBe(200);
    expect((await pool.query(`SELECT receipt_method_id::int AS m, method_name, source FROM ar_receipt_method WHERE id=$1`, [id])).rows[0]).toEqual({ m: 3001, method_name: 'KOTAK RECEIPT', source: 'PORTAL' });
    // the next nightly run keeps the AR Head's pick while Oracle still has it
    await refreshLov();
    expect((await pool.query(`SELECT receipt_method_id::int AS m FROM ar_receipt_method WHERE id=$1`, [id])).rows[0].m).toBe(3001);
  });
  it('L7 / v48l row 64: a BRS charge receipt takes the method of the AR receipt method master (Settings methods no longer used)', async () => {
    expect(await brsMethod(pool, { methods: { 63011: 4444 } }, 722, 63011)).toBe(3001);
    expect(await brsMethod(pool, {}, 722, 63011)).toBe(3001);
    expect(await brsMethod(pool, {}, 1193, 99001)).toBe(null);
  });
  it('L7: Settings › BRS activities only takes Oracle activities and methods of the unit', async () => {
    const send = (value: object) => inj(apa1, 'POST', '/api/masters/setting/requests', { action: 'UPDATE', key: 'brs_activities', reason: 'from Oracle', values: { value } });
    expect((await send({ 722: { BANK: 99999 } })).json().error).toMatch(/not an active Oracle Receivables activity/);
    expect((await send({ 722: { BANK: 13005, methods: { 63011: 3101 } } })).json().error).toMatch(/not an Oracle method of bank account 63011/);
    expect((await send({ 722: { BANK: 13005, methods: { 63011: 3002 } } })).statusCode).toBe(200);
  });
  it('L3: AR deduction activities pick the Oracle activity; its name is filled', async () => {
    const r = await inj(appr, 'POST', '/api/masters/ar_activity_map/requests', { action: 'CREATE', reason: 'KPI Taloja', values: { code: 'KPI', org_id: 722, receivables_trx_id: 74045 } });
    expect(r.statusCode, r.body).toBe(200);
    const cr = (await pool.query(`SELECT id FROM change_request WHERE entity='ar_activity_map' AND status='PENDING'`)).rows[0].id;
    expect((await inj(head, 'POST', `/api/change-requests/${cr}/approve`)).statusCode).toBe(200);
    expect((await pool.query(`SELECT activity_name FROM ar_activity_map WHERE code='KPI' AND org_id=722 AND status='ACTIVE'`)).rows[0].activity_name).toBe('KPI deduction');
    expect((await inj(appr, 'POST', '/api/masters/ar_activity_map/requests', { action: 'CREATE', reason: 'typed id', values: { code: 'LD', org_id: 722, receivables_trx_id: 12345 } })).statusCode).toBe(400);
  });
  it('v48l row 64: an AR sales person is an employee (e-mail of the master) or a Dorf Ketal e-mail; no Oracle salesperson', async () => {
    const ask = (values: object) => inj(appr, 'POST', '/api/masters/ar_sales_person/requests', { action: 'CREATE', reason: 'statements', values });
    const approveLast = async () => { const cr = (await pool.query(`SELECT id FROM change_request WHERE entity='ar_sales_person' AND status='PENDING' ORDER BY id DESC`)).rows[0].id;
      expect((await inj(head, 'POST', `/api/change-requests/${cr}/approve`)).statusCode).toBe(200); };
    const r = await ask({ employee_code: 'E5501' });
    expect(r.statusCode, r.body).toBe(200); await approveLast();
    expect((await pool.query(`SELECT salesrep, email, employee_code FROM ar_sales_person WHERE employee_code='E5501' AND status='ACTIVE'`)).rows[0]).toMatchObject({ email: 'rohit.sharma@dorfketal.com', employee_code: 'E5501' });
    expect((await ask({ employee_code: 'E5501' })).json().error).toMatch(/already in the list/);
    // not in the India employee master: name + Dorf Ketal e-mail
    expect((await ask({ salesrep: 'Mitul Jain' })).json().error).toMatch(/give the name and the Dorf Ketal e-mail/);
    expect((await ask({ salesrep: 'Mitul Jain', email_given: 'mitul@gmail.com' })).json().error).toMatch(/Dorf Ketal address/);
    expect((await ask({ salesrep: 'Mitul Jain', email_given: 'Mitul.Jain@dorfketal.com' })).statusCode).toBe(200); await approveLast();
    expect((await pool.query(`SELECT email FROM ar_sales_person WHERE salesrep='Mitul Jain'`)).rows[0].email).toBe('mitul.jain@dorfketal.com');
    // the master's e-mail replaced by a Dorf Ketal address
    expect((await ask({ employee_code: 'E7101', email_given: 'n.joshi@dorfketal.com' })).statusCode).toBe(200); await approveLast();
    expect((await pool.query(`SELECT email FROM ar_sales_person WHERE employee_code='E7101'`)).rows[0].email).toBe('n.joshi@dorfketal.com');
  });
  it('Q1: AR approval limits come from Oracle, matched to the AR approver by employee number; read-only page', async () => {
    const l = await arLimits(pool);
    expect(l).toEqual([{ login: 'anita.p@dorfketal.com', name: 'Anita P', currency: 'INR', from: -50000, to: 50000, oracleUser: 'ANITAP', source: 'ORACLE' }]);
    const p = (await inj(head, 'GET', '/api/ar/limits')).json();
    expect(p.source).toBe('ORACLE'); expect(p.heads.map((h: any) => h.full_name)).toEqual(['Mitesh K']); expect(p.unmatched.map((u: any) => u.userName)).toEqual(['OTHERU']);
  });
});

describe('v48k L1: Masters › Bank accounts (BRS) from the Oracle bank account', () => {
  it('bank, branch, number and currency come from Oracle; the unit must be one of the account\'s Oracle units', async () => {
    const base = { format: 'MT940', bankCode: 'HDFC', channel: 'UPLOAD', phase: 3 };
    expect((await inj(apa1, 'POST', '/api/brs/accounts', { ...base, bankName: 'Typed', accountNum: '12345678' })).json().error).toMatch(/Pick the Oracle bank account/);
    expect((await inj(apa1, 'POST', '/api/brs/accounts', { ...base, bankAccountId: 99001, orgId: 722 })).json().error).toMatch(/not used in that unit/);
    const r = await inj(apa1, 'POST', '/api/brs/accounts', { ...base, bankAccountId: 99001, bankName: 'Typed over', accountNum: '0000' });
    expect(r.statusCode, r.body).toBe(200);
    expect((await pool.query(`SELECT bank_name, branch_name, account_num, currency, org_id, bank_branch_id::int AS b FROM brs_account WHERE bank_account_id=99001`)).rows[0])
      .toEqual({ bank_name: 'HDFC BANK', branch_name: 'FORT', account_num: '50200099001234', currency: 'USD', org_id: 1193, b: 88 });
  });
  it('E3: BRS owners are offered from EXIM / AP Finance / AP Manager users, and an AP Admin can read the list', async () => {
    const u = await makeUser('exim.one@dorfketal.com', ['EXIM_TEAM']); await pool.query(`UPDATE app_user SET full_name='Exim One', employee_code='E5501' WHERE id=$1`, [u]);
    const l = (await inj(apa1, 'GET', '/api/brs/owner-candidates')).json();
    expect(l).toEqual([{ id: u, name: 'Exim One', label: 'Exim One (E5501 · Taloja) – exim team' }]);
  });
});

describe('v48k E1: Users › Add user takes the user ID and mobile from the employee master', () => {
  it('empty user ID = the employee master e-mail; mobile filled; a different ID only for a test login', async () => {
    const r = await inj(adm1, 'POST', '/api/users', { employeeCode: 'E7101', loginId: '', ouAccess: [102], requestRef: 'HR mail 30-Dec' });
    expect(r.statusCode, r.body).toBe(200);
    expect((await pool.query(`SELECT login_id, mobile FROM app_user WHERE employee_code='E7101'`)).rows[0]).toEqual({ login_id: 'neha.joshi@dorfketal.com', mobile: '9820022222' });
    expect((await inj(adm1, 'POST', '/api/users', { employeeCode: 'E7102', ouAccess: [722], requestRef: 'HR mail' })).json().error).toMatch(/no Dorf Ketal e-mail/);
    expect((await inj(adm1, 'POST', '/api/users', { employeeCode: 'E7102', loginId: 'other@dorfketal.com', ouAccess: [722], requestRef: 'HR mail' })).json().error).toMatch(/test login/);
    expect((await inj(adm1, 'POST', '/api/users', { employeeCode: 'E7102', loginId: 'personal.test@dorfketal.com', ouAccess: [722], requestRef: 'UAT' })).statusCode).toBe(200);
  });
});

describe('v48k S1: a sign-in batch opens as a list before approval', () => {
  it('the approving Admin sees each employee with what approval does', async () => {
    await pool.query(`UPDATE app_user SET status='ENDED' WHERE employee_code IN ('E7101','E7102')`);
    await pool.query(`INSERT INTO employee(code, name, unit, status, email, grade_code) VALUES ('E7103','No Mail','Lote','ACTIVE',NULL,'L5A')`);
    const cand = (await inj(adm1, 'GET', '/api/exp/logins/candidates')).json();
    const codes = cand.ready.map((r: any) => r.code);
    expect(codes).toEqual(expect.arrayContaining(['E5501', 'E7102']));
    const id = (await inj(adm1, 'POST', '/api/exp/logins', { codes: ['E5501', 'E7101', 'E7102', 'E7103'] })).json().id;
    const d = (await inj(adm2, 'GET', `/api/exp/logins/${id}`)).json();
    // E5501 already has a staff login (Exim One) -> role added; E7101's login was ended -> skipped (reopen in Users, no clash);
    // E7102 has a personal e-mail (E3) -> new login; E7103 has none -> skipped
    expect(d.counts).toEqual({ total: 4, newLogins: 1, roleAdded: 1, skipped: 2 });
    expect(d.rows.find((r: any) => r.code === 'E7101').action).toMatch(/ended login/);
    expect(d.rows.find((r: any) => r.code === 'E7103').action).toMatch(/^Skipped – .*e-mail/);
    expect(d.rows.find((r: any) => r.code === 'E5501').action).toBe('Employee role added to the existing login');
    expect(d.rows.find((r: any) => r.code === 'E5501')).toMatchObject({ name: 'Rohit Sharma', unit: 'Taloja', grade: 'L3A', level: 'L3', email: 'rohit.sharma@dorfketal.com' });
    expect((await inj(adm1, 'POST', `/api/exp/logins/${id}/decide`, { ok: true })).statusCode).toBe(403);
    const dec = await inj(adm2, 'POST', `/api/exp/logins/${id}/decide`, { ok: true }); expect(dec.json(), dec.body).toMatchObject({ status: 'APPROVED', created: 1, roleAdded: 1 });
  });
});

describe('v48k L8 / L10 / L11: lists for grade, city, our GSTIN, roles, banks', () => {
  it('grades show their policy level; city names come from Oracle; banks of the BRS accounts or ANY', async () => {
    const g = (await inj(adm1, 'GET', '/api/lov/exp_grade')).json();
    expect(g.find((x: any) => x.code === 'L3A').meaning).toBe('L3A → L3');
    const b = (await inj(adm1, 'GET', '/api/lov/brs_bank_code_any')).json().map((x: any) => x.code);
    expect(b[0]).toBe('ANY'); expect(b).toContain('KOTAK');
    const r = (await inj(adm1, 'GET', '/api/lov/portal_role')).json().map((x: any) => x.code);
    expect(r).toEqual(expect.arrayContaining(['ALL', 'AP_FINANCE', 'SUPPLIER', 'EMPLOYEE']));
  });
});
