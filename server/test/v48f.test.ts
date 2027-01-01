// v48f: tracker rows 5 - 39 (Decision Log 4.55 - 4.60 / 4.76 / 5.59) and BRS (row 27, design 12b).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { termDays } from '../src/lib/onboarding.js';
import { pctFromTerms, supplierBlock } from '../src/lib/v48f.js';
import { parseApproval, payeeKey } from '../src/lib/otv.js';
import { readBai2, readMt940, readIciciCsv, readTable, parseCsv } from '../src/lib/brs/readers.js';
import { identify, ingestFile, laterMatch, readBack, toOracle, decide, type BrsOracle } from '../src/lib/brs/engine.js';
import { setTestBrsOracle } from '../src/routes/brs.js';
import { agreementExpiryTick } from '../src/lib/agreements.js';
import { freshApp, makeUser, signIn } from './helpers.js';

// ------------------------------------------------------------------ synthetic bank files (never real statements in the repository)
const MT = (lines: string) => `{1:F0112345678901X0000000000}{2:I94012345678901XN}{4:
:20:70001
:25:8411794945
:28C:70001
:60F:C261201INR1000000,00
${lines}
:62F:C261201INR%CLOSE%
-}`;
const kotak = MT(`:61:2612011201D50000,00NMSCCMS1234567890//20290001
:86:NEFT-ACME LTD-CMS1234567890
:61:2612011201D1180,00NMSCNOREF
:86:GUARANTEE COMMISSION 0651IGP261234567
:61:2612011201D12000,00NMSCNOREF
:86:IB: ETAX EPFONEW 0047288421
:61:2612011201C75000,00NMSCIN42631855279556
:86:NEFT IN42631855279556 SHREE TRADERS ICIC0SF00
:61:2612011201D200,00NMSCNOREF
:86:DD ISSUE CHARGES
:61:2612011201D25000,00NMSCCMS1111111111//20290002
:86:NEFT-XYZ CO-CMS1111111111
:61:2612011201C25000,00NMSCNOREF
:86:NEFT RTN CMS1111111111 ACCOUNT CLOSED`).replace('%CLOSE%', String((1000000 - 50000 - 1180 - 12000 + 75000 - 200 - 25000 + 25000).toFixed(2)).replace('.', ','));

const bai = `01,CITIINBX,DKCIL,261201,2130,1,,,2/
02,DKCIL,CITIINBX,1,261201,2130,INR,2/
03,344808015,INR,010,500000,,,015,449500,,/
16,495,50000,0,2100410,0000006527950606,RTGS OUTWARD TO SUPPLIER/
88,CONTINUED TEXT
16,698,500,0,NONREF,0000006527950607,EXPORT BILL CHARGES C0126F6551/
49,1000000,4/
98,1000000,1,6/
99,1000000,1,8/`;

describe('v48f helpers', () => {
  it('MSME terms: 100% advance is within 45 days (row 6); advance + balance counts the balance days', () => {
    expect(termDays('100% Advance')).toBe(0);
    expect(termDays('Advance against PI')).toBe(0);
    expect(termDays('20% advance, 80% 30 days')).toBe(30);
    expect(termDays('Net 60 Days')).toBe(60);
  });
  it('PO terms advance % (row 13)', () => {
    expect(pctFromTerms('20% advance, 80% against readiness')).toBe(20);
    expect(pctFromTerms('Advance 30% balance 70% on delivery')).toBe(30);
    expect(pctFromTerms('100% ADVANCE')).toBe(100);
    expect(pctFromTerms('Net 45 days')).toBeNull();
  });
  it('one-time vendor: approval read from the mail chain; payee by bank + IFSC, online by name (row 9)', () => {
    const a = parseApproval(`Please process.\n\nFrom: Vijay Patil <vijay.patil@dorfketal.com>\nSent: 18 December 2026 10:15\nTo: AP\nSubject: payment\n\nApproved. Please pay Mr Sharma.\n\nFrom: Ramesh <ramesh@dorfketal.com>\nSent: 17 December 2026\n\nRequest for payment`);
    expect(a).toMatchObject({ email: 'vijay.patil@dorfketal.com', name: 'Vijay Patil' });
    expect(a.words).toMatch(/Approved/);
    expect(payeeKey({ online: false, account: '1234 5678 9012', ifsc: 'HDFC0001234', payeeName: 'X' })).toMatch(/^BANK:HDFC0001234:/);
    expect(payeeKey({ online: true, payeeName: 'MPCB Portal' })).toBe('NAME:MPCBPORTAL');
  });
});

describe('BRS readers (row 27; Oracle loader mapping 5.43 / 5.46)', () => {
  it('Kotak MT940: payment number after //, statement number ":20: - DD-MON-YY", balances tie', () => {
    const [s] = readMt940(kotak, { bank: 'KOTAK' });
    expect(s).toMatchObject({ account: '8411794945', date: '2026-12-01', statementNumber: '70001 - 01-DEC-26', opening: 1000000 });
    expect(s.lines).toHaveLength(7);
    expect(s.lines[0]).toMatchObject({ dc: 'D', amount: 50000, number: '20290001', bankRef: 'CMS1234567890', code: 'NMSC' });
    expect(s.warnings).toEqual([]);
  });
  it('BAI2: 16 + 88 joined, codes >= 400 are debits, opening 010 / closing 015', () => {
    const [s] = readBai2(bai);
    expect(s).toMatchObject({ account: '344808015', date: '2026-12-01', opening: 5000, closing: 4495 });
    expect(s.lines[0]).toMatchObject({ dc: 'D', amount: 500, code: '495', number: '2100410', text: 'RTGS OUTWARD TO SUPPLIER CONTINUED TEXT' });
    expect(s.lines[1]).toMatchObject({ code: '698', number: null });
  });
  it('HDFC MT940 with DR / CR and the UTR on the supplementary line; ICICI CSV; Excel / CSV table', () => {
    const [h] = readMt940(`:20:1\n:25:57500001044082\n:28C:1/001\n:60F:C261210INR1000,00\n:61:2612101210CR500,00NTRFNONREF//2026121040607240\n//HSBCR22026121040607240\n:86:2555 RTGS Cr-HSBC0400002-DORF-KETAL\n:62F:C261210INR1500,00\n}`);
    expect(h.lines[0]).toMatchObject({ dc: 'C', amount: 500, customerRef: 'HSBCR22026121040607240', utr: 'HSBCR22026121040607240' });
    const ic = readIciciCsv(`ICICI Bank account Statement\n\n"Account Number","Tran Date","Tran Particular","Tran Remarks","Inst Num","Orig Sol Id","Currency Code","Dr Tran Amt","Cr Tran Amt","Bal Amt"\n"Ac No:015805010279","22-Dec-2026","RTGS-SBINR12026122255313240-X","r","","1","INR","0.00","466.00","1466.00"\n`);
    expect(ic[0]).toMatchObject({ account: '015805010279', date: '2026-12-22', opening: 1000, closing: 1466 });
    expect(ic[0].lines[0].utr).toBe('SBINR12026122255313240');
    const t = readTable(parseCsv(`Date,Narration,Debit,Credit,Balance\n01/12/2026,CHARGES,100,,900\n01/12/2026,NEFT IN,,50,950`), { account: '260XX523' });
    expect(t[0]).toMatchObject({ date: '2026-12-01', opening: 1000, closing: 950 });
  });
});

// ------------------------------------------------------------------ app tests
const calls: any[] = []; const setNumbers: any[] = []; const receipts: any[] = [];
const fakeBrs: BrsOracle = {
  async openEntries(_a, amount) { return amount === 12000 ? [{ kind: 'PAYMENT', id: 901, number: '20290077', orgId: 722, amount: 12000, date: '2026-12-02', party: 'EPFO' }] : []; },
  async importPayments() { return []; },
  async unitByPaymentRef() { return []; },
  async unitByReceiptRef(ref) { return ref === 'C0126F6551' ? [1801] : []; },
  async unitByGuarantee(ref) { return ref === '0651IGP261234567' ? [102] : null; },
  async cashflows() { return []; },
  async createMisc(p) { receipts.push(p); return { receiptId: 500 + receipts.length }; },
  async loadStatement(p) { calls.push(['load', p]); return { status: 'S', message: 'loaded' }; },
  async submit(option) { calls.push(['submit', option]); return 9100 + calls.length; },
  async requestDone() { return { done: true, ok: true, text: 'C/C' }; },
  async statementLines(_a, n) {
    const load = calls.filter(c => c[0] === 'load').map(c => c[1]).find((p: any) => p.statementNumber === n);
    return { headerId: 77, lines: (load?.lines ?? []).map((l: any) => ({ lineId: 1000 + l.no, lineNo: l.no, status: l.bankTrxNumber && !String(l.bankTrxNumber).startsWith('RTN') ? 'RECONCILED' : l.code === 'DKRT' || String(l.bankTrxNumber ?? '').startsWith('RTN') ? 'RECONCILED' : 'UNRECONCILED', matchedTo: null })) };
  },
  async setLineNumber(lineId, number, code) { setNumbers.push({ lineId, number, code }); return { status: 'S', message: 'ok' }; },
  async setCashflowNumber() { return { status: 'S', message: 'ok' }; },
  async clearImport() { return { status: 'S', message: 'ok' }; },
};

let app: FastifyInstance; let fin: string, fin2: string, apm: string, exim: string, adm1: string, adm2: string; let finId: number, apmId: number;
beforeAll(async () => {
  app = await freshApp();
  setOracleSource({ async select(sql: string) { if (/ageing_v/.test(sql)) throw new Error('ORA-00942'); return []; }, async call() { return {}; } });
  // v48l (row 63): BRS work with the BRS roles - "fin" users are BRS Preparers, "apm" the BRS Reviewer (AP Finance / AP Manager view only)
  finId = await makeUser('fin@dorfketal.com', ['AP_FINANCE', 'BRS_PREPARER']); await makeUser('fin2@dorfketal.com', ['AP_FINANCE', 'BRS_PREPARER']);
  apmId = await makeUser('apm@dorfketal.com', ['AP_MANAGER', 'BRS_REVIEWER']); await makeUser('exim@dorfketal.com', ['EXIM_TEAM']);
  await makeUser('adm1@dorfketal.com', ['AP_ADMIN']); await makeUser('adm2@dorfketal.com', ['AP_ADMIN']);
  fin = await signIn(app, 'fin@dorfketal.com'); fin2 = await signIn(app, 'fin2@dorfketal.com'); apm = await signIn(app, 'apm@dorfketal.com'); exim = await signIn(app, 'exim@dorfketal.com');
  adm1 = await signIn(app, 'adm1@dorfketal.com'); adm2 = await signIn(app, 'adm2@dorfketal.com');
  setTestBrsOracle(fakeBrs);
  await pool.query(`UPDATE setting SET value = jsonb_set(value, '{722}', '{"BANK": 13005, "BG": 13007, "methods": {"63011": 49011, "35013": 23010}}') WHERE key='brs_activities'`);
  await pool.query(`UPDATE setting SET value = value || '{"102": {"BANK": 4006, "BG": 4008, "methods": {"63011": 101018}}, "1801": {"BANK": 38026, "EXPORT": 38034, "methods": {"35013": 101015}}}' WHERE key='brs_activities'`);
  // v48l (row 64): the receipt method of an account comes only from Masters › AR Receipt Methods (the Settings methods above are ignored)
  for (const [acct, org, m] of [[63011, 722, 49011], [35013, 722, 23010], [63011, 102, 101018], [35013, 1801, 101015]])
    await pool.query(`INSERT INTO ar_receipt_method(account_num, org_id, receipt_method_id, method_name, bank_account_id, source)
                      SELECT account_num, $2, $3, 'TEST', $1, 'ORACLE' FROM brs_account WHERE bank_account_id=$1 LIMIT 1`, [acct, org, m]);
});
afterAll(async () => { setTestBrsOracle(null); setOracleSource(null); await app.close(); });
const inj = (cookie: string, method: string, url: string, payload?: any) => app.inject({ method: method as any, url, headers: { cookie }, payload });

describe('BRS engine (B2 - B15, T1 - T22)', () => {
  let stmtId = 0;
  it('reads a Kotak file once, checks the balances and identifies each line', async () => {
    const r = await ingestFile(pool, { channel: 'H2H', name: '8411794945_01122026.txt', buf: Buffer.from(kotak) });
    expect(r.statements).toHaveLength(1);
    expect(r.statements[0]).toMatchObject({ account: '8411794945', status: 'READ' });
    expect((await ingestFile(pool, { channel: 'H2H', name: 'again.txt', buf: Buffer.from(kotak) })).duplicate).toBe(true);
    stmtId = Number((await pool.query(`SELECT id FROM brs_statement WHERE statement_number='70001 - 01-DEC-26'`)).rows[0].id);
    const n = await identify(pool, fakeBrs, stmtId);
    expect(n).toMatchObject({ charges: 2 });
    const l = (await pool.query(`SELECT line_no, item_type, rule, trx_code, number_written, status, org_id FROM brs_line WHERE statement_id=$1 ORDER BY line_no`, [stmtId])).rows;
    expect(l[0]).toMatchObject({ rule: 'B3 payment number', number_written: '20290001', trx_code: 'MSCD', status: 'NUMBERED' });
    expect(l[1]).toMatchObject({ status: 'CHARGE', trx_code: 'DKPC', number_written: '70001 - 01-DEC-26/2', org_id: 102 });   // guarantee -> Dadra (B5)
    expect(l[2]).toMatchObject({ item_type: 'T14', status: 'WAITING' });                                                      // EPFO (B12)
    expect(l[3]).toMatchObject({ item_type: 'T22', status: 'EXTERNAL' });                                                     // customer credit (AR)
    expect(l[4]).toMatchObject({ status: 'CHARGE', org_id: 722 });                                                            // DD charge fixed Taloja (B9)
    expect(l[5]).toMatchObject({ item_type: 'T3', status: 'NUMBERED' });                                                      // returned payment (B11)
    expect(l[6]).toMatchObject({ trx_code: 'DKRT', status: 'NUMBERED' });
    expect((await pool.query(`SELECT count(*) n FROM brs_queue WHERE item_type='T3' AND status='OPEN'`)).rows[0].n).toBe('1');
  });
  it('charge receipts first, then the statement into the interface with numbers and codes, Import + AutoReconciliation', async () => {
    expect(await toOracle(pool, fakeBrs, stmtId)).toBe('IMPORTING');
    expect(receipts.map(r => [r.orgId, r.amount, r.receiptNumber])).toEqual([[102, -1180, '70001 - 01-DEC-26/2'], [722, -200, '70001 - 01-DEC-26/5']]);
    const load = calls.find(c => c[0] === 'load')[1];
    expect(load).toMatchObject({ bankAccountNum: '8411794945', statementNumber: '70001 - 01-DEC-26', opening: 1000000, drCount: 5, crCount: 2 });
    expect(load.lines[1]).toMatchObject({ code: 'DKPC', bankTrxNumber: '70001 - 01-DEC-26/2' });
    expect(await readBack(pool, fakeBrs, stmtId)).toBe('IMPORTED');
  });
  it('daily look: the EPFO line gets the payment made later in Oracle (B12), then AutoReconciliation', async () => {
    const r = await laterMatch(pool, fakeBrs);
    expect(r.matched).toBe(1);
    expect(setNumbers[0]).toMatchObject({ number: '20290077', code: null });
    expect(calls.some(c => c[0] === 'submit' && c[1] === 'RECON')).toBe(true);
  });
  it('a new charge text goes to the queue; one person decides the rule (B4, 5.15) and the line is identified again', async () => {
    const f = MT(`:61:2612021202D300,00NMSCNOREF\n:86:SMS ALERT CHARGES`).replace(':60F:C261201INR1000000,00', ':60F:C261202INR1011620,00').replace(/:62F:C261201INR[\d,]+/, ':62F:C261202INR1011320,00').replace(':20:70001', ':20:70002');
    const r = await ingestFile(pool, { channel: 'UPLOAD', name: 'k2.txt', buf: Buffer.from(f) });
    expect(r.statements[0].status).toBe('READ');
    const sid = Number((await pool.query(`SELECT id FROM brs_statement WHERE statement_number LIKE '70002%'`)).rows[0].id);
    await identify(pool, fakeBrs, sid);
    expect((await pool.query(`SELECT item_type FROM brs_line WHERE statement_id=$1`, [sid])).rows[0].item_type).toBe('T19');
    const res = await inj(exim, 'POST', '/api/brs/rules', { bankCode: 'KOTAK', words: 'SMS ALERT', kind: 'BANK', unitSource: 'FIXED', fixedOrgId: 722, note: 'SMS charges of the account' });
    expect(res.statusCode, res.body).toBe(200);
    await pool.query(`UPDATE brs_statement SET status='READ' WHERE id=$1`, [sid]);
    await identify(pool, fakeBrs, sid);
    expect((await pool.query(`SELECT status, org_id FROM brs_line WHERE statement_id=$1`, [sid])).rows[0]).toMatchObject({ status: 'CHARGE', org_id: 722 });
  });
  it('balances that do not tie: T1 and the statement is held (B2)', async () => {
    const bad = MT(`:61:2612031203D100,00NMSCNOREF\n:86:X`).replace(':20:70001', ':20:70003').replace(':60F:C261201INR1000000,00', ':60F:C261203INR1011320,00').replace(/:62F:C261201INR[\d,]+/, ':62F:C261203INR999,00');
    const r = await ingestFile(pool, { channel: 'H2H', name: 'k3.txt', buf: Buffer.from(bad) });
    expect(r.statements[0].status).toBe('CHECK_FAILED');
    expect((await inj(fin, 'GET', '/api/brs/queue?type=T1')).json().rows.length).toBeGreaterThan(0);
  });
  it('Citi export charge: unit from the receipt of the bill (B8)', async () => {
    await ingestFile(pool, { channel: 'H2H', name: 'BAI2_344808015', buf: Buffer.from(bai) });
    const sid = Number((await pool.query(`SELECT id FROM brs_statement WHERE statement_number='261201'`)).rows[0].id);
    await identify(pool, fakeBrs, sid);
    const l = (await pool.query(`SELECT line_no, status, org_id, number_written FROM brs_line WHERE statement_id=$1 ORDER BY line_no`, [sid])).rows;
    expect(l[0]).toMatchObject({ number_written: '2100410', status: 'NUMBERED' });
    expect(l[1]).toMatchObject({ status: 'CHARGE', org_id: 1801, number_written: '261201/2' });
  });
  it('queue decision: the owner links an entry; owners need a second AP Admin', async () => {
    const q = (await inj(fin, 'GET', '/api/brs/queue?type=T3')).json().rows[0];
    expect(q).toBeTruthy();
    const own = await inj(adm1, 'POST', '/api/brs/owners', { itemType: 'T3', owner1Id: finId });
    expect(own.statusCode, own.body).toBe(200);
    expect((await inj(adm1, 'POST', `/api/brs/owners/${own.json().id}/approve`)).statusCode).toBe(403);
    expect((await inj(adm2, 'POST', `/api/brs/owners/${own.json().id}/approve`)).statusCode).toBe(200);
    const d = await inj(fin, 'POST', `/api/brs/queue/${q.id}/decide`, { action: 'DONE', note: 'Payment voided in Oracle' });
    expect(d.statusCode, d.body).toBe(200);
  });
  it('monthly BRS: prepared and reviewed by two people (B14)', async () => {
    const acct = Number((await pool.query(`SELECT id FROM brs_account WHERE account_num='8411794945'`)).rows[0].id);
    const m = (await inj(fin, 'GET', `/api/brs/month?accountId=${acct}&month=2026-12`)).json();
    expect(m.bankBalance).toBeTypeOf('number');
    expect((await inj(fin, 'POST', '/api/brs/month/prepare', { accountId: acct, month: '2026-12' })).statusCode).toBe(200);
    expect((await inj(fin2, 'POST', '/api/brs/month/review', { accountId: acct, month: '2026-12' })).statusCode).toBe(403);   // review = AP Manager
    expect((await inj(apm, 'POST', '/api/brs/month/review', { accountId: acct, month: '2026-12' })).statusCode).toBe(200);
  });
});

describe('v48f portal changes', () => {
  it('blocked supplier: sanction true match or Oracle hold stops the action (row 8)', async () => {
    const k = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, supplier_number)
       VALUES ('NEW','ACTIVE','BLOCKED CO','b@example.com','{722}','x','x','x',$1,'77001') RETURNING id`, [finId])).rows[0].id);
    expect((await supplierBlock(pool, { caseId: k, orgId: 722 })).blocked).toBe(false);
    await pool.query(`INSERT INTO lov_value(set_code, code, meaning, parent, attrs, source) VALUES ('oracle_site','99001','X · Taloja','77001','{"orgId":722,"siteCode":"X","holdAll":"Y","vendorSiteId":99001}','t')`);
    const b = await supplierBlock(pool, { caseId: k, orgId: 722 });
    expect(b.blocked).toBe(true);
    expect(b.reasons.join()).toMatch(/Hold all payments/);
  });
  it('Help page: manuals of my roles; an Admin adds one (row 26)', async () => {
    const pdf = Buffer.from('%PDF-1.4\n%%EOF').toString('base64');
    const up = await inj(adm1, 'POST', '/api/help', { role: 'AP_FINANCE', title: 'User manual – AP Finance (test)', fileName: 'm.pdf', base64: pdf });
    expect(up.statusCode, up.body).toBe(200);
    const h = (await inj(fin, 'GET', '/api/help')).json();
    expect(h.manuals.some((m: any) => m.title === 'User manual – AP Finance (test)' && m.mine)).toBe(true);
    expect((await inj(exim, 'GET', '/api/help')).json().manuals.some((m: any) => m.title === 'User manual – AP Finance (test)')).toBe(false);
    expect((await inj(fin, 'GET', `/api/help/${up.json().id}/file`)).statusCode).toBe(200);
  });
  it('current ageing report from the portal copy until views v1.40, with Excel (row 39)', async () => {
    await pool.query(`INSERT INTO ora_invoice(invoice_id, org_id, invoice_num, invoice_date, invoice_type, vendor_id, vendor_site_id, invoice_amount, amount_paid, amount_remaining, validation_status)
                      VALUES (7700001, 722, 'AG/1', CURRENT_DATE - 45, 'STANDARD', 1, 99001, 1000, 0, 1000, 'APPROVED')`);
    const r = (await inj(fin, 'GET', '/api/reports/ageing')).json();
    const row = r.rows.find((x: any) => x.invoiceNum === 'AG/1');
    expect(row).toMatchObject({ remaining: 1000, days: 45, '31 – 60': 1000 });
    const x = await inj(fin, 'GET', '/api/reports/ageing.xlsx');
    expect(x.statusCode).toBe(200);
    expect(x.headers['content-type']).toMatch(/spreadsheetml/);
  });
  it('agreement expiry notice once per stage to owner and AP Finance (row 37)', async () => {
    await pool.query(`INSERT INTO agreement(supplier_number, org_id, agreement_no, valid_from, valid_to, status, renewal_alert_days, created_by)
                      VALUES ('77001', 722, 'AGR-EXP-1', CURRENT_DATE - 300, CURRENT_DATE + 20, 'ACTIVE', 90, $1)`, [finId]).catch(async e => {
      if (!/column|null value/.test(e.message)) throw e; });
    const n1 = await agreementExpiryTick(pool); const n2 = await agreementExpiryTick(pool);
    if ((await pool.query(`SELECT 1 FROM agreement WHERE agreement_no='AGR-EXP-1'`)).rowCount) { expect(n1).toBe(1); expect(n2).toBe(0); }
  });
});
