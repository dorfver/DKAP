// v48d (Decision Log 4.18, 4.19, 4.21; finalized 12-Dec 23:56 and 14-Dec 18:21; build asked 14-Dec 18:23).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { freshApp, makeUser, signIn } from './helpers.js';
import { styleMail } from '../src/lib/mail.js';
import { apContact, dmy, money, textTable } from '../src/lib/mailText.js';
import { supplierSafeChecks } from '../src/lib/kyc.js';
import { beforeVisible, supplierVisibleFrom } from '../src/lib/poAge.js';
import { sendWorkDigest, tickWork } from '../src/lib/work.js';
import { lovList } from '../src/lib/lov.js';
import { ouName } from '../src/lib/ou.js';
import { NEEDS } from '../src/lib/oracleVersion.js';

let app: FastifyInstance;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); });

const inject = (cookie: string, method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });

describe('4.19 e-mail house style', () => {
  it('Dear / Regards, ₹ international grouping, DD-MMM-YYYY, Supplier Portal for suppliers and AP Portal for staff', async () => {
    await makeUser('anita@dorfketal.com', ['AP_FINANCE']);
    await pool.query(`UPDATE app_user SET full_name='Anita Rao' WHERE login_id='anita@dorfketal.com'`);
    const staff = await styleMail(pool, 'anita@dorfketal.com', 'Open the AP portal', 'Bill of ₹10000.00 (₹1,23,456.50) dated 2026-12-09, reminder 9/12/2026, 10:30:00 am. See the supplier portal too.');
    expect(staff.body.startsWith('Dear Anita Rao,\n\n')).toBe(true);
    expect(staff.body.endsWith('Regards\nDorf Ketal')).toBe(true);
    expect(staff.body).toContain('₹ 10,000.00'); expect(staff.body).toContain('₹ 123,456.50');
    expect(staff.body).toContain('09-Dec-2026'); expect(staff.body).toContain('09-Dec-2026 10:30 AM');
    expect(staff.subject).toBe('Open the AP Portal'); expect(staff.body).toContain('Supplier Portal');
    await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification) VALUES ('NEW','INVITED','Kesar Traders','kesar@example.com','{722}','x','x','x')`);
    const sup = await styleMail(pool, 'kesar@example.com', 'Invitation to the Dorf Ketal supplier portal', 'Sign in to the AP portal.');
    expect(sup.subject).toBe('Invitation to the Dorf Ketal Supplier Portal');
    expect(sup.body).toBe('Dear Kesar Traders,\n\nSign in to the Supplier Portal.\n\nRegards\nDorf Ketal');
    const unknown = await styleMail(pool, 'nobody@example.com', 's', 'Dear Ravi,\n\nText\n\nRegards\nDorf Ketal');
    expect(unknown.body).toBe('Dear Ravi,\n\nText\n\nRegards\nDorf Ketal');   // already styled: left alone
  });

  it('AP contact: the unit\'s own address for one unit, "the Dorf Ketal AP team" for several or an empty unit', async () => {
    await pool.query(`UPDATE setting SET value = value || '{"722": "ap.taloja@dorfketal.com"}'::jsonb WHERE key='ap_unit_contacts'`);
    expect(await apContact(pool, [722])).toBe('the Dorf Ketal AP team at ap.taloja@dorfketal.com');
    expect(await apContact(pool, [722, 102])).toBe('the Dorf Ketal AP team');
    expect(await apContact(pool, [102])).toBe('the Dorf Ketal AP team');
    expect(money(999999999)).toBe('₹ 999,999,999.00'); expect(dmy('2026-04-01')).toBe('01-Apr-2026');
    expect(textTable(['Invoice number'], [['08/2026-27']])).toMatch(/^Sr\. No\. \| Invoice number/);
  });
});

describe('4.21 point 3: Taloja / Mumbai', () => {
  it('OU 722 is shown as Taloja / Mumbai; old employee Unit values follow', async () => {
    expect(ouName(722)).toBe('Taloja / Mumbai');
    const ou = (await pool.query(`SELECT meaning FROM lov_value WHERE set_code='ou' AND code='722'`)).rows[0];
    if (ou) expect(ou.meaning).toContain('Taloja / Mumbai');
  });
});

describe('4.18 point 1: Department ↔ cost centre, several in one request', () => {
  it('one request adds several cost centres; linked or waiting ones are not offered and are refused', async () => {
    await makeUser('maker@dorfketal.com', ['AP_FINANCE']); await makeUser('checker@dorfketal.com', ['AP_FINANCE']);
    const cc = (await pool.query(`SELECT code FROM lov_value WHERE set_code='gl_cost_centre' AND enabled ORDER BY code LIMIT 3`)).rows.map(r => String(r.code));
    expect(cc.length).toBe(3);
    await pool.query(`INSERT INTO employee(code, name, unit, department, status) VALUES ('E8801','Dept Person','Taloja / Mumbai','Finance & Accounts','ACTIVE'), ('E8802','Buyer Person','Taloja / Mumbai','Purchase','ACTIVE') ON CONFLICT DO NOTHING`);
    const m = await signIn(app, 'maker@dorfketal.com');
    const r = await inject(m, 'POST', '/api/masters/department_cost_centre/requests', { action: 'CREATE', values: { department: 'Finance & Accounts', cost_centres: [cc[0], cc[1]] }, reason: 'v48d test' });
    expect(r.statusCode, r.body).toBe(200);
    const free = (await lovList(pool, 'free_cost_centre'))!.map(x => x.code);
    expect(free).not.toContain(cc[0]); expect(free).not.toContain(cc[1]); expect(free).toContain(cc[2]);   // waiting -> not offered
    const again = await inject(m, 'POST', '/api/masters/department_cost_centre/requests', { action: 'CREATE', values: { department: 'Finance & Accounts', cost_centres: [cc[1]] }, reason: 'twice' });
    expect(again.statusCode).toBe(400); expect(again.json().error).toMatch(/Waiting for approval/);
    const c = await signIn(app, 'checker@dorfketal.com');
    const id = (await pool.query(`SELECT id FROM change_request WHERE entity='department_cost_centre' AND status='PENDING' ORDER BY id DESC LIMIT 1`)).rows[0].id;
    const ok = await inject(c, 'POST', `/api/change-requests/${id}/approve`, { note: 'ok' });
    expect(ok.statusCode, ok.body).toBeLessThan(300);
    const rows = (await pool.query(`SELECT cost_centre FROM department_cost_centre WHERE department='Finance & Accounts' AND status='ACTIVE' ORDER BY cost_centre`)).rows.map(x => x.cost_centre);
    expect(rows).toEqual([cc[0], cc[1]].sort());
    const other = await inject(m, 'POST', '/api/masters/department_cost_centre/requests', { action: 'CREATE', values: { department: 'Purchase', cost_centres: [cc[0]] }, reason: 'other dept' });
    expect(other.statusCode).toBe(400); expect(other.json().error).toMatch(/Already linked/);
  });
});

describe('4.18 point 4b: suppliers never see Oracle messages', () => {
  it('Dorf Ketal rows are left out and Oracle sentences are taken out', () => {
    const out = supplierSafeChecks([
      { area: 'Bank', check: 'IFSC in Oracle', result: 'WARN', message: 'IFSC X is not in the Oracle bank branch list', owner: 'Master Data' },
      { area: 'Duplicates', check: 'Duplicate in Oracle', result: 'PASS', message: 'none', owner: 'Finance' },
      { area: 'GST site 1', check: 'Registration', result: 'WARN', message: 'Unregistered: declaration required; RCM may apply (Tax to review). Oracle gets the GST line URD.', owner: 'Tax' },
      { area: 'PAN', check: 'Format', result: 'PASS', message: 'PAN format OK', owner: 'Supplier' },
    ] as any);
    expect(out.map(c => c.check)).toEqual(['Registration', 'Format']);
    expect(out[0].message).not.toMatch(/oracle/i);
  });
});

describe('4.21 points 5 / 6: nothing before 01-Apr-2026 for suppliers', () => {
  it('invoices dated before are hidden even when open; a later payment still lists an older invoice it settled', async () => {
    expect(await supplierVisibleFrom(pool)).toBe('2026-04-01');
    expect(beforeVisible('2026-03-31', '2026-04-01')).toBe(true); expect(beforeVisible('2026-04-01', '2026-04-01')).toBe(false);
    const uid = await makeUser('kesar.ap@example.com', ['SUPPLIER'], 'SUPPLIER');
    await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, app_user_id, vendor_id) VALUES ('NEW','ACTIVE','Kesar Old Ltd','kesar.ap@example.com','{722}','x','x','x',$1,990001)`, [uid]);
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_date, invoice_type, vendor_id, invoice_amount, amount_paid, amount_remaining, payment_status_flag, synced_at) VALUES
      (91001, 722, 'OLD-OPEN', '2026-02-10', 'STANDARD', 990001, 1000, 0, 1000, 'N', now()),
      (91002, 722, 'OLD-PAID', '2026-03-15', 'STANDARD', 990001, 2000, 2000, 0, 'Y', now()),
      (91003, 722, 'NEW-OPEN', '2026-05-02', 'STANDARD', 990001, 3000, 0, 3000, 'N', now())`);
    await pool.query(`INSERT INTO ora_payment(invoice_payment_id, invoice_id, org_id, amount_paid, check_id, check_number, check_date, synced_at) VALUES
      (81001, 91002, 722, 2000, 71001, 'CHK-APR', '2026-04-20', now()), (81002, 91001, 722, 10, 71002, 'CHK-MAR', '2026-03-20', now())`);
    const s = await signIn(app, 'kesar.ap@example.com');
    const inv = (await inject(s, 'GET', '/api/supplier/payments')).json();
    expect(inv.visibleFrom).toBe('2026-04-01');
    expect(inv.invoices.map((x: any) => x.invoiceNum)).toEqual(['NEW-OPEN']);
    const pays = (await inject(s, 'GET', '/api/supplier/payment-list')).json();
    expect(pays.map((p: any) => p.checkNumber)).toEqual(['CHK-APR']);                      // March payment hidden
    expect(pays[0].invoices.map((x: any) => x.invoiceNum)).toEqual(['OLD-PAID']);           // 5a: shown on the payment screen
    expect((await inject(s, 'GET', '/api/payments/71002/advice')).statusCode).toBe(404);
    expect((await inject(s, 'GET', '/api/payments/71001/advice')).statusCode).toBe(200);
  });
});

describe('4.21 point 4: Validate my details', () => {
  it('nothing runs and no try is used while the KYC service is not connected', async () => {
    const uid = await makeUser('validate@example.com', ['SUPPLIER'], 'SUPPLIER');
    await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, app_user_id, pan) VALUES ('NEW','DRAFT','Validate Co','validate@example.com','{722}','x','x','x',$1,'ABCPV1234K')`, [uid]);
    const s = await signIn(app, 'validate@example.com');
    const v = (await inject(s, 'GET', '/api/supplier/validate')).json();
    expect(v).toMatchObject({ connected: false, maxTries: 2, used: 0, left: 2 });
    const r = await inject(s, 'POST', '/api/supplier/validate', {});
    expect(r.statusCode).toBe(400); expect(r.json().error).toMatch(/not connected yet/);
    expect((await pool.query(`SELECT validate_count FROM supplier_case WHERE app_user_id=$1`, [uid])).rows[0].validate_count).toBe(0);
  });
});

describe('4.21 point 7: one My work e-mail a day at 10:00 IST per receiver and activity', () => {
  it('reminders are queued, not mailed; at 10:00 IST one mail lists every item', async () => {
    const owner = await makeUser('owner@dorfketal.com', ['AP_FINANCE']);
    const before = Number((await pool.query(`SELECT count(*) n FROM mail_outbox WHERE to_address='owner@dorfketal.com'`)).rows[0].n);
    const types = (await pool.query(`SELECT value FROM setting WHERE key='work_sla'`)).rows[0]?.value ?? {};
    const type = Object.keys(types).find(t => t !== 'DOC_EXPIRY') ?? 'AP_REVIEW';
    for (let i = 1; i <= 3; i++)
      await pool.query(`INSERT INTO work_item(work_type, entity, entity_id, step, title, owner_id, started_at, sla_days, due_at) VALUES ($1,'invoice',$2,'',$3,$4, now() - interval '3 days', 1, now() - interval '1 hour')`,
        [type, 990000 + i, `Bill TEST-${i}`, owner]);
    await tickWork(pool, new Date());
    expect(Number((await pool.query(`SELECT count(*) n FROM mail_outbox WHERE to_address='owner@dorfketal.com'`)).rows[0].n)).toBe(before);   // nothing per item
    expect(Number((await pool.query(`SELECT count(*) n FROM work_digest WHERE to_email='owner@dorfketal.com' AND sent_at IS NULL`)).rows[0].n)).toBeGreaterThanOrEqual(3);
    expect(await sendWorkDigest(pool, new Date('2026-12-15T03:00:00Z'))).toBe(0);           // 08:30 IST: too early
    const n = await sendWorkDigest(pool, new Date('2026-12-15T04:40:00Z'));                  // 10:10 IST
    expect(n).toBeGreaterThanOrEqual(1);
    const mails = (await pool.query(`SELECT subject, body FROM mail_outbox WHERE to_address='owner@dorfketal.com' ORDER BY id`)).rows.slice(before);
    expect(mails.length).toBe(1);
    expect(mails[0].body).toMatch(/TEST-1[\s\S]*TEST-2[\s\S]*TEST-3/);
    expect(mails[0].body.startsWith('Dear owner@dorfketal.com,')).toBe(true);
    expect(await sendWorkDigest(pool, new Date('2026-12-15T06:00:00Z'))).toBe(0);           // once a day
  });
});

describe('4.18 points 4 / 6 / 8: views v1.39 and customs PDFs in the page', () => {
  it('the portal asks for views v1.39; a BOE / SB PDF may be framed by the portal itself', async () => {
    expect(NEEDS.views).toBe('1.47');   // v48l: views v1.47 (package v4.2 unchanged)
    expect(NEEDS.pkg).toBe('4.2');
    const { storeFile } = await import('../src/lib/customs.js');
    const admin = await makeUser('cust.admin@dorfketal.com', ['ADMIN']);
    const f = await storeFile(pool, { name: 'boe.pdf', bytes: Buffer.from('%PDF-1.4 test'), source: 'UPLOAD', uploadedBy: admin } as any);
    const a = await signIn(app, 'cust.admin@dorfketal.com');
    const r = await inject(a, 'GET', `/api/customs/files/${f.id}`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['x-frame-options']).toBe('SAMEORIGIN');
  });
});
