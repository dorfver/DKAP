// v48f BRS engine (tracker row 27; design claude/DK_AP_BRS_Design.md section 12b, rules B1 - B15, item types T1 - T22).
// Read -> check (B2) -> identify each line (B3 - B15) -> charge receipts (Create_misc) -> statement into Oracle's interface with
// numbers and codes (5.53) -> Import + AutoReconciliation -> read back -> daily look for later entries (B12 / T17, B7, B11) ->
// exceptions to the queue with owners (5.36). No manual matching for a normal line; no base-table write (Oracle steps run in
// XXDK_AP_PORTAL_PKG v4.0 through interface tables, public APIs and the packages Mitesh approved: 5.11, 5.18, 5.20, 5.26).
import { createHash } from 'node:crypto';
import type { Q } from '../../db.js';
import { isAway } from '../work.js';
import { readBai2, readMt940, readIciciCsv, readTable, parseCsv, sniff, totals, type Statement, type StmtLine } from './readers.js';

export const ITEM_TYPES: Record<string, string> = {
  T1: 'Statement file missing or balance does not tie', T2: 'Supplier payment not found / payment number unknown', T3: 'Returned payment (void or reissue)',
  T4: 'Own transfer not matched', T5: 'Bank charge – new charge text (decide the rule)', T6: 'Bank charge above the limit', T7: 'Guarantee charge – number not in the register',
  T8: 'Import bill / remittance – confirm the payment', T9: 'Import charges waiting for their bill', T10: 'Export bill charges – unit not found', T11: 'Forward cancellation charges',
  T12: 'Customs duty drawback – no scroll or no unit', T13: 'TREDS', T14: 'EPFO / ESIC', T15: 'Taxes (GST, TDS, customs duty)', T16: 'Salary', T17: 'Loans and interest',
  T18: 'NACH, cheques and DD', T19: 'Any other line not identified', T20: 'Monthly BRS – prepare', T21: 'Monthly BRS – review', T22: 'Customer receipt to create (AR)',
};
/** First proposal of who owns each type (5.34), used until Masters > BRS owners names a person. */
// v48l (row 63): BRS Preparer works the bank items, BRS Reviewer the monthly BRS (T21); EXIM items unchanged
export const DEFAULT_ROLE: Record<string, string> = {
  T1: 'BRS_PREPARER', T2: 'BRS_PREPARER', T3: 'BRS_PREPARER', T4: 'BRS_PREPARER', T5: 'EXIM_TEAM', T6: 'EXIM_TEAM', T7: 'BRS_PREPARER', T8: 'EXIM_TEAM', T9: 'EXIM_TEAM', T10: 'EXIM_TEAM',
  T11: 'EXIM_TEAM', T12: 'EXIM_TEAM', T13: 'BRS_PREPARER', T14: 'BRS_PREPARER', T15: 'BRS_PREPARER', T16: 'BRS_PREPARER', T17: 'BRS_PREPARER', T18: 'BRS_PREPARER', T19: 'BRS_PREPARER',
  T20: 'BRS_PREPARER', T21: 'BRS_REVIEWER', T22: 'BRS_PREPARER',
};

// ------------------------------------------------------------------ Oracle side (implemented in oracleBrs.ts; mocked in tests)
export type OraPayment = { checkId: number; checkNumber: string; orgId: number; amount: number; baseAmount?: number | null; currency: string; date: string; dueDate?: string | null; vendor: string; vendorNumber?: string | null; status: string; voucher?: string | null };
export type OraEntry = { kind: 'PAYMENT' | 'MISC'; id: number; number: string; orgId: number; amount: number; date: string; party?: string | null; comments?: string | null };
export type OraCashflow = { cashflowId: number; direction: 'PAYMENT' | 'RECEIPT'; amount: number; date: string; bankTrxNumber: string | null; counterpartyAccount: string | null; status: string };
export interface BrsOracle {
  /** open AP payments and negative misc receipts ("misc payments") on the bank account, dated in [from, to] */
  openEntries(bankAccountId: number, amount: number, from: string, to: string): Promise<OraEntry[]>;
  /** open foreign-currency AP payments of import bills / remittances on the bank account (B7) */
  importPayments(bankAccountId: number, from: string, to: string): Promise<OraPayment[]>;
  /** unit of a bank reference: payment (import, B6) or receipt (export, B8) with that reference; guarantee register (B5) */
  unitByPaymentRef(ref: string): Promise<number[]>;
  unitByReceiptRef(ref: string): Promise<number[]>;
  unitByGuarantee(ref: string): Promise<number[] | null>;   // null = guarantee not in the register
  cashflows(bankAccountId: number, direction: 'PAYMENT' | 'RECEIPT', amount: number, from: string, to: string): Promise<OraCashflow[]>;
  createMisc(p: { orgId: number; amount: number; receiptNumber: string; date: string; activityId: number; methodId: number; comments: string }): Promise<{ receiptId: number }>;
  loadStatement(p: OraStatementPayload): Promise<{ status: string; message: string }>;
  submit(option: 'IMPORT_RECON' | 'RECON', p: { bankBranchId: number; bankAccountId: number; from: string; to: string; glDate: string }): Promise<number>;
  requestDone(requestId: number): Promise<{ done: boolean; ok: boolean; text: string }>;
  statementLines(bankAccountId: number, statementNumber: string): Promise<{ headerId: number | null; lines: { lineId: number; lineNo: number; status: string; matchedTo: string | null }[] }>;
  setLineNumber(lineId: number, number: string, code: string | null): Promise<{ status: string; message: string }>;
  setCashflowNumber(cashflowId: number, number: string): Promise<{ status: string; message: string }>;
  clearImport(p: { lineId: number; checkId: number; orgId: number; currency: string; originalAmount: number; rate: number; rateDate: string }): Promise<{ status: string; message: string }>;
}
export type OraStatementPayload = { bankAccountNum: string; statementNumber: string; statementDate: string; bankName: string; branchName: string | null; currency: string;
  opening: number | null; closing: number | null; totalDr: number; totalCr: number; drCount: number; crCount: number;
  lines: { no: number; trxDate: string; valueDate: string | null; code: string; text: string; invoiceText: string | null; bankTrxNumber: string | null; customerText: string | null; bankAccountText: string | null; amount: number; currency: string }[] };

export type BrsCfg = { enabled: boolean; inboxDir: string; mailFolder: string; chargeLimit: number; fixedUnit: number; laterMatchDays: number; importRateTolerancePct: number; importDueWindowDays: number; drawbackWindowDays: number };
export async function brsCfg(db: Q): Promise<BrsCfg> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='brs'`)).rows[0]?.value ?? {};
  return { enabled: false, inboxDir: '/data/brs-inbox', mailFolder: 'Bank statements', chargeLimit: 50000, fixedUnit: 722, laterMatchDays: 10, importRateTolerancePct: 2.5, importDueWindowDays: 7, drawbackWindowDays: 20, ...v };
}
const log = (db: Q, e: { statementId?: number | null; lineId?: number | null; queueId?: number | null; step: string; status: string; message?: string; requestId?: number | null; detail?: unknown }) =>
  db.query(`INSERT INTO brs_log(statement_id, line_id, queue_id, step, status, message, request_id, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [e.statementId ?? null, e.lineId ?? null, e.queueId ?? null, e.step, e.status, e.message?.slice(0, 2000) ?? null, e.requestId ?? null, e.detail ? JSON.stringify(e.detail) : null]);
const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
const inr = (n: number) => `₹ ${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ------------------------------------------------------------------ 1. intake: store, read, check (B2)
export async function ingestFile(db: Q, f: { channel: 'H2H' | 'EMAIL' | 'UPLOAD'; name: string; buf: Buffer; from?: string | null; by?: number | null; accountId?: number | null; typed?: Statement[] }):
  Promise<{ fileId: number | null; duplicate: boolean; statements: { ref: string; account: string; date: string; status: string; checks: string[] }[]; error?: string }> {
  const sha = createHash('sha256').update(f.buf).digest('hex');
  const dup = (await db.query(`SELECT id FROM brs_file WHERE sha256=$1`, [sha])).rows[0];
  if (dup) return { fileId: Number(dup.id), duplicate: true, statements: [] };
  const fileId = Number((await db.query(`INSERT INTO brs_file(channel, file_name, sha256, content, mail_from, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [f.channel, f.name.slice(0, 250), sha, f.buf, f.from ?? null, f.by ?? null])).rows[0].id);
  let stmts: Statement[] = [];
  try {
    if (f.typed) stmts = f.typed;
    else {
      const kind = sniff(f.name, f.buf);
      const acct = f.accountId ? (await db.query(`SELECT * FROM brs_account WHERE id=$1`, [f.accountId])).rows[0] : null;
      if (kind === 'BAI2') stmts = readBai2(f.buf.toString('latin1'));
      else if (kind === 'MT940') stmts = readMt940(f.buf.toString('latin1'), { bank: /^8411794945|:25:8411/.test(f.buf.toString('latin1', 0, 400).replace(/[\s\S]*?:25:/, ':25:')) ? 'KOTAK' : undefined });
      else if (kind === 'ICICI_CSV') stmts = readIciciCsv(f.buf.toString('latin1'));
      else if (kind === 'TABLE_CSV' && acct) stmts = readTable(parseCsv(f.buf.toString('latin1')), { account: acct.account_num, currency: acct.currency });
      else if (kind === 'XLSX' && acct) {
        const ExcelJS = (await import('exceljs')).default; const wb = new ExcelJS.Workbook(); await wb.xlsx.load(f.buf as any);
        const rows: string[][] = []; wb.worksheets[0]?.eachRow(r => rows.push((r.values as any[]).slice(1).map(v => v instanceof Date ? v.toISOString().slice(0, 10) : String(v?.text ?? v?.result ?? v ?? ''))));
        stmts = readTable(rows, { account: acct.account_num, currency: acct.currency, format: 'XLSX' });
      } else if (kind === 'XLS') throw new Error('Old Excel (.xls) file: open it in Excel and save it as .xlsx, then upload again (BOB)');
      else if (kind === 'PDF') throw new Error('PDF statement: type its lines on the upload page (SBI), or upload the bank\'s Excel / CSV export');
      else throw new Error('File format not recognised (BAI2, MT940, ICICI CSV, Excel / CSV table)');
    }
  } catch (e) {
    await db.query(`UPDATE brs_file SET status='NOT_READ', error=$2 WHERE id=$1`, [fileId, (e as Error).message]);
    return { fileId, duplicate: false, statements: [], error: (e as Error).message };
  }
  const out: { ref: string; account: string; date: string; status: string; checks: string[] }[] = [];
  for (const s of stmts) {
    if (!s.lines.length && (s.opening ?? 0) === (s.closing ?? 0)) continue;   // empty account of a multi-account file (JPM, HSBC): nothing to load
    const acct = (await db.query(`SELECT * FROM brs_account WHERE active AND (account_num=$1 OR file_account=$1 OR ltrim(account_num,'0')=ltrim($1,'0') OR right($1, length(account_num))=account_num) ORDER BY length(account_num) DESC LIMIT 1`,
      [s.account])).rows[0];
    if (!acct) { out.push({ ref: '', account: s.account, date: s.date, status: 'NOT_IN_PORTAL', checks: [`Account ${s.account} is not in Masters › Bank accounts (BRS)`] }); continue; }
    const number = s.statementNumber ?? s.date.slice(2).replace(/-/g, '');   // Citi / others: YYMMDD (as DK-BAI2)
    if ((await db.query(`SELECT 1 FROM brs_statement WHERE account_id=$1 AND statement_number=$2`, [acct.id, number])).rowCount) {
      out.push({ ref: '', account: s.account, date: s.date, status: 'DUPLICATE', checks: [`Statement ${number} is already in the portal (not loaded twice)`] }); continue;
    }
    const t = totals(s);
    const checks: string[] = [...s.warnings];
    const prev = (await db.query(`SELECT statement_number, statement_date::text d, closing FROM brs_statement WHERE account_id=$1 AND statement_date < $2 ORDER BY statement_date DESC LIMIT 1`, [acct.id, s.date])).rows[0];
    if (prev && s.opening != null && Math.abs(Number(prev.closing) - s.opening) > 0.005) checks.push(`Opening ${inr(s.opening)} is not the closing ${inr(Number(prev.closing))} of statement ${prev.statement_number} (${prev.d})`);
    if (s.currency && acct.currency && s.currency !== acct.currency) checks.push(`Currency ${s.currency} is not the account's ${acct.currency}`);
    const status = checks.length ? 'CHECK_FAILED' : 'READ';
    const st = (await db.query(`INSERT INTO brs_statement(file_id, account_id, statement_number, statement_date, opening, closing, total_dr, total_cr, dr_count, cr_count, status, checks)
                                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id, ref`,
      [fileId, acct.id, number, s.date, s.opening, s.closing, t.dr, t.cr, t.drCount, t.crCount, status, JSON.stringify(checks)])).rows[0];
    for (const l of s.lines) await db.query(`INSERT INTO brs_line(statement_id, line_no, trx_date, value_date, dc, amount, bank_code, text, bank_ref, bank_number, customer_ref, utr)
                                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [st.id, l.no, l.trxDate, l.valueDate, l.dc, l.amount, l.code, l.text, l.bankRef, l.number, l.customerRef, l.utr]);
    await log(db, { statementId: Number(st.id), step: 'READ', status: checks.length ? 'WARN' : 'OK', message: `${s.lines.length} lines from ${f.name} (${f.channel})${checks.length ? `: ${checks.join('; ')}` : ''}` });
    if (checks.length) await queue(db, { accountId: Number(acct.id), statementId: Number(st.id), type: 'T1', title: `${acct.bank_name} ${acct.account_num} ${s.date}: ${checks[0]}`.slice(0, 300), detail: { checks } });
    out.push({ ref: st.ref, account: acct.account_num, date: s.date, status, checks });
  }
  await db.query(`UPDATE brs_file SET status=$2 WHERE id=$1`, [fileId, out.length ? 'READ' : 'IGNORED']);
  return { fileId, duplicate: false, statements: out };
}

// ------------------------------------------------------------------ queue with owners (5.36)
export async function ownerOf(db: Q, type: string, accountId: number | null): Promise<{ ownerId: number | null; role: string }> {
  const o = (await db.query(`SELECT owner1_id, owner2_id FROM brs_owner WHERE status='ACTIVE' AND item_type=$1 AND (account_id=$2 OR account_id IS NULL) ORDER BY account_id NULLS LAST LIMIT 1`, [type, accountId])).rows[0];
  for (const id of [o?.owner1_id, o?.owner2_id].filter(Boolean)) {
    if (!(await isAway(db, Number(id)))) return { ownerId: Number(id), role: DEFAULT_ROLE[type] ?? 'BRS_PREPARER' };
  }
  return { ownerId: o?.owner1_id ? Number(o.owner1_id) : null, role: DEFAULT_ROLE[type] ?? 'BRS_PREPARER' };
}
export async function queue(db: Q, q: { accountId: number | null; statementId?: number | null; lineId?: number | null; type: string; title: string; detail?: unknown }): Promise<number> {
  if (q.lineId) {
    const open = (await db.query(`SELECT id, item_type FROM brs_queue WHERE line_id=$1 AND status='OPEN'`, [q.lineId])).rows[0];
    if (open) { if (open.item_type !== q.type) await db.query(`UPDATE brs_queue SET item_type=$2, title=$3, detail=$4 WHERE id=$1`, [open.id, q.type, q.title, JSON.stringify(q.detail ?? {})]); return Number(open.id); }
  }
  const o = await ownerOf(db, q.type, q.accountId);
  const id = Number((await db.query(`INSERT INTO brs_queue(account_id, statement_id, line_id, item_type, title, detail, owner_id, owner_role) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [q.accountId, q.statementId ?? null, q.lineId ?? null, q.type, q.title.slice(0, 300), JSON.stringify(q.detail ?? {}), o.ownerId, o.role])).rows[0].id);
  if (q.lineId) await db.query(`UPDATE brs_line SET item_type=$2, status=CASE WHEN status IN ('NEW','WAITING') THEN 'QUEUE' ELSE status END, updated_at=now() WHERE id=$1`, [q.lineId, q.type]);
  return id;
}
export async function closeQueue(db: Q, lineId: number, how: unknown, by: number | null = null) {
  await db.query(`UPDATE brs_queue SET status='DONE', resolution=$2, decided_by=$3, decided_at=now() WHERE line_id=$1 AND status='OPEN'`, [lineId, JSON.stringify(how), by]);
}

// ------------------------------------------------------------------ 2. identify each line (B3 - B15)
const OWN_NAME = /DORF[\s-]*KETAL/i;
const PATTERNS: [string, RegExp][] = [
  ['T13', /\bTREDS\b|RXIL|M1\s*XCHANGE|INVOICEMART|A\.?TREDS/i], ['T14', /\bEPFO|ESIC\b|ESIC_|PROVIDENT FUND/i],
  ['T15', /\bETAX\b|\bGST\b(?!.*CHARGE)|\bTDS\b|CBDT|ICEGATE|CUSTOM(S)?\s+DUTY(?!.*DRAWBACK)|INCOME TAX|GSTN/i],
  ['T16', /\bSALARY|\bSAL\s|PAYROLL/i], ['T17', /\bLOAN|PCFC|WCDL|PCR\d|\bLIQ|LIQUIDAT|INTEREST|0651PCR|EXPORT LOAN|BUYERS? CREDIT/i],
  ['T18', /\bNACH\b|\bCHQ\b|CHEQUE|\bDD\b|DEMAND DRAFT|CLEARING/i], ['T11', /FORWARD|FWD\s*CANC/i],
];
const RETURN_RE = /\b(NEFT|RTGS|IMPS)\s*(RTN|RETURN|RET)\b|\bRETURN(ED)?\b.*\b(NEFT|RTGS)|\bREJECT/i;

export type Classified = { type: string | null; rule: string; code: string | null; number: string | null; status: 'NUMBERED' | 'CHARGE' | 'QUEUE' | 'WAITING' | 'EXTERNAL'; orgId?: number | null; kind?: string; chargeRuleId?: number; note?: string; candidates?: unknown };

/** Identifies every line of a statement and writes the result on brs_line (no Oracle write yet). */
export async function identify(db: Q, ora: BrsOracle | null, statementId: number): Promise<{ numbered: number; charges: number; queued: number; waiting: number }> {
  const st = (await db.query(`SELECT s.*, a.bank_code, a.account_num, a.bank_account_id, a.debit_code, a.credit_code, a.charge_code, a.return_code, a.org_id AS acct_org, a.ar_on
                                FROM brs_statement s JOIN brs_account a ON a.id=s.account_id WHERE s.id=$1`, [statementId])).rows[0];
  // v48g G1: accounts switched on for AR (after their own EBS_TEST load test) get the UTR by the rules per bank on customer credits
  const utrRules = st.ar_on ? (await db.query(`SELECT bank_code, source, pattern, strip_zeros, priority FROM ar_utr_rule WHERE status='ACTIVE'`)).rows : [];
  const lines = (await db.query(`SELECT * FROM brs_line WHERE statement_id=$1 ORDER BY line_no`, [statementId])).rows;
  const cfg = await brsCfg(db);
  const rules = (await db.query(`SELECT * FROM brs_charge_rule WHERE active AND bank_code IN ($1,'ANY') ORDER BY (bank_code='ANY'), length(words) DESC`, [st.bank_code])).rows;
  const own = (await db.query(`SELECT account_num FROM brs_account`)).rows.map(r => String(r.account_num));
  const n = { numbered: 0, charges: 0, queued: 0, waiting: 0 };
  const done = new Set<number>();
  // returns (B11): a return credit with the same bank reference and amount as a debit of the same statement - both closed against each other
  for (const c of lines.filter(l => l.dc === 'C' && RETURN_RE.test(l.text ?? ''))) {
    const ref = c.bank_ref ?? c.utr;
    const d = lines.find(l => l.dc === 'D' && !done.has(Number(l.id)) && Number(l.amount) === Number(c.amount) && ((ref && (l.bank_ref === ref || l.utr === ref || (l.text ?? '').includes(ref))) || (c.text ?? '').includes(l.bank_number ?? '¤')));
    if (!d) continue;
    const num = `RTN-${d.bank_ref ?? d.bank_number ?? c.bank_ref ?? `${st.statement_number}/${d.line_no}`}`.slice(0, 30);
    await setLine(db, Number(d.id), { type: 'T3', rule: 'B11 return pair (debit)', code: st.debit_code ?? d.bank_code, number: num, status: 'NUMBERED', note: `Returned by line ${c.line_no}; payment ${d.bank_number ?? '—'} stays open – AP voids or reissues it` });
    await setLine(db, Number(c.id), { type: null, rule: 'B11 return pair (return)', code: st.return_code, number: num, status: 'NUMBERED' });
    await queue(db, { accountId: Number(st.account_id), statementId, lineId: Number(d.id), type: 'T3', title: `Returned payment ${d.bank_number ?? d.bank_ref ?? ''} ${inr(Number(d.amount))} – void or reissue in Oracle`,
      detail: { debitLine: d.line_no, returnLine: c.line_no, payment: d.bank_number, text: c.text } });
    done.add(Number(d.id)); done.add(Number(c.id)); n.numbered += 2;
  }
  for (const l of lines) {
    if (done.has(Number(l.id))) continue;
    const text = String(l.text ?? '');
    const codeText = `CODE:${l.bank_code ?? ''} ${text}`.toUpperCase();
    // B3 supplier payments: the bank's payment number (Kotak after '//', Citi bank reference of a numbered payment)
    const payNo = l.dc === 'D' && l.bank_number && /^\d{6,10}$/.test(l.bank_number) && !OWN_NAME.test(text) ? l.bank_number : null;
    // B15 drawback first (credit, "EPAO CUSTOMS DUTY")
    if (l.dc === 'C' && /EPAO\s+CUSTOMS\s+DUTY/i.test(text)) { await setLine(db, Number(l.id), { type: 'T12', rule: 'B15 drawback', code: st.credit_code ?? l.bank_code, number: null, status: 'WAITING' }); n.waiting++; continue; }
    // B4 charges
    const rule = rules.find(r => String(r.words).toUpperCase().split(/\s*\+\s*|\s{2,}/).every((w: string) => codeText.includes(w.trim())) ) as any;
    if (l.dc === 'D' && rule && !payNo) {
      const c = await chargeUnit(db, ora, st, l, rule, cfg, lines);
      await setLine(db, Number(l.id), c);
      if (c.status === 'CHARGE') n.charges++; else { n.queued++; await queue(db, { accountId: Number(st.account_id), statementId, lineId: Number(l.id), type: c.type!, title: `${ITEM_TYPES[c.type!]}: ${inr(Number(l.amount))} ${text.slice(0, 80)}`, detail: { text, rule: rule.words, why: c.note } }); }
      continue;
    }
    if (payNo) { await setLine(db, Number(l.id), { type: null, rule: 'B3 payment number', code: st.debit_code ?? l.bank_code, number: payNo, status: 'NUMBERED' }); n.numbered++; continue; }
    // B11 own transfers: another DK account or the name Dorf Ketal in the text
    if (own.some(a => a !== st.account_num && text.includes(a)) || OWN_NAME.test(text)) {
      await setLine(db, Number(l.id), { type: 'T4', rule: 'B11 own transfer', code: l.dc === 'D' ? st.debit_code ?? l.bank_code : st.credit_code ?? l.bank_code, number: l.bank_number ?? l.utr, status: 'WAITING' }); n.waiting++; continue;
    }
    // B7 import bills / remittances (debit with a bank bill reference, no payment number)
    if (l.dc === 'D' && /0651(ICF|AIR|IBC|BCR)|IMPORT\s+(BILL|REMIT)|OUTWARD\s+REMIT|FCY|FOREIGN\s+REMIT/i.test(text)) {
      await setLine(db, Number(l.id), { type: 'T8', rule: 'B7 import bill', code: st.debit_code ?? l.bank_code, number: null, status: 'WAITING' }); n.waiting++; continue;
    }
    if (l.dc === 'D' && /\b(un)?identified\b/i.test(text)) { /* fall through */ }
    // B12 types: an entry by others is looked for every day (TREDS, EPFO, taxes, salary, loans, NACH / cheques / DD, forward cancellation)
    const p = PATTERNS.find(([, re]) => re.test(text));
    if (p && l.dc === 'D') { await setLine(db, Number(l.id), { type: p[0], rule: `B12 ${ITEM_TYPES[p[0]]}`, code: st.debit_code ?? l.bank_code, number: null, status: 'WAITING' }); n.waiting++; continue; }
    // customer credits: AR module creates the receipt (T22, 5.51); cleared by AutoReconciliation once it exists
    if (l.dc === 'C') {
      let num: string | null = l.utr ?? l.bank_number ?? null; let why = 'Customer credit (AR module, 5.51)';
      if (st.ar_on) {
        const { utrOf } = await import('../ar/engine.js');
        const u = utrOf(l, st.bank_code, utrRules as any);
        num = u?.number ?? `P${l.id}`; why = u ? `Customer credit, UTR by rule ${u.rule} (v48g G1)` : 'Customer credit, no UTR found: portal number (v48g G1)';
        if (u && (await db.query(`SELECT 1 FROM brs_line x JOIN brs_statement y ON y.id=x.statement_id WHERE y.account_id=$1 AND x.number_written=$2 AND x.id<>$3`, [st.account_id, num, l.id])).rowCount) { num = `P${l.id}`; why += ' – the UTR is already on another line of this account: portal number'; }
      }
      await setLine(db, Number(l.id), { type: 'T22', rule: why, code: st.credit_code ?? l.bank_code, number: num, status: 'EXTERNAL' }); continue;
    }
    await setLine(db, Number(l.id), { type: 'T19', rule: 'Not identified', code: st.debit_code ?? l.bank_code, number: l.bank_number, status: 'WAITING' }); n.waiting++;
  }
  await db.query(`UPDATE brs_statement SET status=CASE WHEN status='READ' THEN 'PREPARED' ELSE status END, updated_at=now() WHERE id=$1`, [statementId]);
  await log(db, { statementId, step: 'IDENTIFY', status: 'OK', message: `${n.numbered} by number, ${n.charges} charges, ${n.waiting} waiting for entries, ${n.queued} to the queue` });
  return n;
}
async function setLine(db: Q, id: number, c: Classified) {
  await db.query(`UPDATE brs_line SET item_type=$2, rule=$3, trx_code=$4, number_written=$5, status=$6, org_id=COALESCE($7, org_id), note=COALESCE($8, note), activity_id=COALESCE($9, activity_id), receipt_method_id=COALESCE($10, receipt_method_id), updated_at=now() WHERE id=$1`,
    [id, c.type, c.rule, c.code, c.number, c.status, c.orgId ?? null, c.note ?? null, (c as any).activityId ?? null, (c as any).methodId ?? null]);
}

/** B5 - B10: unit of a charge, then activity and receipt method of that unit. Never posted on a guess. */
async function chargeUnit(db: Q, ora: BrsOracle | null, st: any, l: any, rule: any, cfg: BrsCfg, lines: any[]): Promise<Classified & { activityId?: number; methodId?: number }> {
  const text = String(l.text ?? '');
  const base = { rule: `B4 charge rule #${rule.id} "${rule.words}"`, code: st.charge_code, number: `${st.statement_number}/${l.line_no}`.slice(0, 30), kind: rule.kind, chargeRuleId: Number(rule.id) };
  if (Number(l.amount) > Number(rule.limit_inr ?? cfg.chargeLimit)) return { ...base, type: 'T6', status: 'QUEUE', note: `Above the limit ${inr(Number(rule.limit_inr ?? cfg.chargeLimit))}` };
  const ref = (/\b(0651[A-Z]{3}\d{9,}|C0\d{3}[A-Z]\d{4}|[A-Z0-9]{4}IG[PF]\d{9,}|\d{4}IG[PF]\d+)\b/i.exec(text)?.[1] ?? l.bank_ref ?? null);
  let orgs: number[] | null = [];
  const kept = ref ? (await db.query(`SELECT org_id FROM brs_ref_unit WHERE bank_ref=$1`, [ref])).rows[0] : null;
  if (kept) orgs = [Number(kept.org_id)];
  else if (rule.unit_source === 'FIXED') orgs = [Number(rule.fixed_org_id ?? cfg.fixedUnit)];
  else if (rule.unit_source === 'CHARGE_OF_LINE') {
    // B10: GST of a charge: unit of the charge line before it with the same reference (else the line just before)
    const prev = [...lines].filter(x => x.line_no < l.line_no && x.dc === 'D').reverse().find(x => (ref && (x.text ?? '').includes(ref)) || x.line_no === l.line_no - 1);
    const p = prev ? (await db.query(`SELECT org_id, item_type FROM brs_line WHERE id=$1`, [prev.id])).rows[0] : null;
    if (p?.org_id) orgs = [Number(p.org_id)]; else return { ...base, type: p?.item_type ?? 'T10', status: 'QUEUE', note: 'GST of a charge whose unit is not known yet' };
  } else if (ora && ref) {
    try {
      orgs = rule.unit_source === 'PAYMENT_REF' ? await ora.unitByPaymentRef(ref) : rule.unit_source === 'RECEIPT_REF' ? await ora.unitByReceiptRef(ref) : await ora.unitByGuarantee(ref);
    } catch { orgs = []; }
  }
  const t = rule.kind === 'BG' ? 'T7' : rule.kind === 'IMPORT' ? 'T9' : rule.kind === 'EXPORT' ? 'T10' : 'T5';
  if (orgs === null) return { ...base, type: 'T7', status: 'QUEUE', note: `Guarantee ${ref} is not in the register: Finance enters the number, or picks the unit` };
  const u = [...new Set(orgs)];
  if (u.length !== 1) return { ...base, type: t, status: rule.kind === 'IMPORT' ? 'WAITING' : 'QUEUE', note: !ref ? 'No bank reference in the text' : u.length ? `Reference ${ref} points to more than one unit` : `No ${rule.unit_source === 'PAYMENT_REF' ? 'payment' : 'receipt'} with reference ${ref} yet` };
  const acts = ((await db.query(`SELECT value FROM setting WHERE key='brs_activities'`)).rows[0]?.value ?? {})[String(u[0])] ?? {};
  const activityId = Number(acts[rule.kind === 'GST' ? 'GST' : rule.kind] ?? acts.BANK ?? 0) || null;
  const methodId = await brsMethod(db, acts, u[0], st.bank_account_id);
  if (!activityId || !methodId) return { ...base, type: t, status: 'QUEUE', orgId: u[0], note: `No activity / receipt method for unit ${u[0]} in Masters › Settings › brs_activities` };
  return { ...base, type: null, status: 'CHARGE', orgId: u[0], activityId, methodId };
}

// ------------------------------------------------------------------ 3. Oracle: charge receipts, load, import + AutoReconciliation, read back
export async function toOracle(db: Q, ora: BrsOracle, statementId: number): Promise<string> {
  const st = (await db.query(`SELECT s.*, a.* , s.id AS sid, s.status AS sstatus FROM brs_statement s JOIN brs_account a ON a.id=s.account_id WHERE s.id=$1`, [statementId])).rows[0];
  if (!st.auto_post) { await db.query(`UPDATE brs_statement SET status='HELD', updated_at=now() WHERE id=$1`, [statementId]); return 'HELD'; }
  if (st.sstatus !== 'PREPARED') return st.sstatus;
  const lines = (await db.query(`SELECT * FROM brs_line WHERE statement_id=$1 ORDER BY line_no`, [statementId])).rows;
  // charges: AR miscellaneous receipt (negative amount) numbered statement/line, before the import, so AutoReconciliation closes them
  for (const l of lines.filter(x => x.status === 'CHARGE' && !x.receipt_id)) {
    try {
      const r = await ora.createMisc({ orgId: Number(l.org_id), amount: -Number(l.amount), receiptNumber: l.number_written, date: String(l.trx_date instanceof Date ? l.trx_date.toISOString().slice(0, 10) : l.trx_date).slice(0, 10),
        activityId: Number(l.activity_id), methodId: Number(l.receipt_method_id), comments: `Portal BRS ${st.ref} line ${l.line_no}: ${String(l.text ?? '').slice(0, 180)}` });
      await db.query(`UPDATE brs_line SET receipt_id=$2, receipt_number=number_written, updated_at=now() WHERE id=$1`, [l.id, r.receiptId]);
      await log(db, { statementId, lineId: Number(l.id), step: 'CREATE_MISC', status: 'OK', message: `Receipt ${l.number_written} (${r.receiptId}) in unit ${l.org_id}` });
    } catch (e) {
      await log(db, { statementId, lineId: Number(l.id), step: 'CREATE_MISC', status: 'ERROR', message: (e as Error).message });
      await db.query(`UPDATE brs_line SET status='QUEUE', updated_at=now() WHERE id=$1`, [l.id]);
      await queue(db, { accountId: Number(st.account_id), statementId, lineId: Number(l.id), type: 'T5', title: `Charge receipt not created: ${(e as Error).message.slice(0, 120)}`, detail: { error: (e as Error).message } });
    }
  }
  if (!st.load_to_oracle) { await db.query(`UPDATE brs_statement SET status='IMPORTED', updated_at=now() WHERE id=$1`, [statementId]); return 'IMPORTED'; }
  const t = { dr: Number(st.total_dr), cr: Number(st.total_cr), drCount: Number(st.dr_count), crCount: Number(st.cr_count) };
  const day = (d: any) => d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);
  const payload: OraStatementPayload = { bankAccountNum: st.account_num, statementNumber: st.statement_number, statementDate: day(st.statement_date), bankName: st.bank_name, branchName: st.branch_name,
    currency: st.currency, opening: st.opening != null ? Number(st.opening) : null, closing: st.closing != null ? Number(st.closing) : null, totalDr: t.dr, totalCr: t.cr, drCount: t.drCount, crCount: t.crCount,
    lines: lines.map(l => ({ no: l.line_no, trxDate: day(l.trx_date), valueDate: l.value_date ? day(l.value_date) : null, code: l.trx_code ?? (l.dc === 'D' ? st.debit_code : st.credit_code) ?? l.bank_code,
      text: String(l.text ?? '').slice(0, 2000), invoiceText: st.bank_code === 'CITI' ? (l.status === 'CHARGE' ? 'S' : l.bank_ref ?? null) : null,
      bankTrxNumber: l.number_written ?? (st.bank_code === 'CITI' ? l.bank_ref : null), customerText: st.bank_code === 'KOTAK' ? String(l.text ?? '').slice(0, 80) : l.customer_ref,
      bankAccountText: st.bank_code === 'KOTAK' ? l.bank_ref : null, amount: Number(l.amount), currency: st.currency })) };
  const r = await ora.loadStatement(payload);
  await log(db, { statementId, step: 'LOAD', status: r.status === 'S' ? 'OK' : 'ERROR', message: r.message });
  if (r.status !== 'S') { await db.query(`UPDATE brs_statement SET status='ERROR', error=$2, updated_at=now() WHERE id=$1`, [statementId, r.message]); await queue(db, { accountId: Number(st.account_id), statementId, type: 'T1', title: `Statement ${st.statement_number} not loaded: ${r.message}`.slice(0, 300) }); return 'ERROR'; }
  const req = await ora.submit('IMPORT_RECON', { bankBranchId: Number(st.bank_branch_id), bankAccountId: Number(st.bank_account_id), from: st.statement_number, to: st.statement_number, glDate: day(st.statement_date) });
  await db.query(`UPDATE brs_statement SET status='IMPORTING', import_req=$2, updated_at=now() WHERE id=$1`, [statementId, req]);
  await log(db, { statementId, step: 'IMPORT_RECON', status: 'OK', message: 'Bank Statement Import and AutoReconciliation submitted', requestId: req });
  return 'IMPORTING';
}

/** After the import request: read Oracle's lines (ids, status, what each was matched to) and queue what stays open. */
export async function readBack(db: Q, ora: BrsOracle, statementId: number): Promise<string> {
  const st = (await db.query(`SELECT s.*, a.bank_account_id, a.bank_name, a.account_num, s.account_id FROM brs_statement s JOIN brs_account a ON a.id=s.account_id WHERE s.id=$1`, [statementId])).rows[0];
  const reqId = Number(st.status === 'IMPORTING' ? st.import_req : st.recon_req);
  if (reqId) {
    const d = await ora.requestDone(reqId);
    if (!d.done) return st.status;
    if (!d.ok) { await log(db, { statementId, step: 'REQUEST', status: 'ERROR', requestId: reqId, message: d.text }); }
  }
  const r = await ora.statementLines(Number(st.bank_account_id), st.statement_number);
  if (!r.headerId) {
    await db.query(`UPDATE brs_statement SET status='ERROR', error='Statement not in Oracle after the import (interface error)', updated_at=now() WHERE id=$1`, [statementId]);
    await queue(db, { accountId: Number(st.account_id), statementId, type: 'T1', title: `Statement ${st.statement_number} not imported by Oracle – see the interface errors`, detail: { request: reqId } });
    return 'ERROR';
  }
  let open = 0;
  for (const x of r.lines) {
    await db.query(`UPDATE brs_line SET oracle_line_id=$3, oracle_status=$4, matched_to=$5, status=CASE WHEN $4='RECONCILED' THEN 'RECONCILED' ELSE status END, updated_at=now() WHERE statement_id=$1 AND line_no=$2`,
      [statementId, x.lineNo, x.lineId, x.status, x.matchedTo]);
    const l = (await db.query(`SELECT id, status, item_type FROM brs_line WHERE statement_id=$1 AND line_no=$2`, [statementId, x.lineNo])).rows[0];
    if (x.status === 'RECONCILED') { if (l && l.item_type !== 'T3') await closeQueue(db, Number(l.id), { by: 'AutoReconciliation', matchedTo: x.matchedTo }); continue; }   // T3: AP still voids / reissues
    open++;
    if (l && l.status === 'NUMBERED') {   // a number was written but Oracle did not match: payment not in Oracle / another amount
      await db.query(`UPDATE brs_line SET status='WAITING', item_type=COALESCE(item_type,'T2'), updated_at=now() WHERE id=$1`, [l.id]);
    }
  }
  await db.query(`UPDATE brs_statement SET status=$2, oracle_header_id=$3, updated_at=now() WHERE id=$1`, [statementId, open ? 'IMPORTED' : 'RECONCILED', r.headerId]);
  await log(db, { statementId, step: 'READ_BACK', status: 'OK', message: `${r.lines.length - open} of ${r.lines.length} lines reconciled by Oracle; ${open} open` });
  return open ? 'IMPORTED' : 'RECONCILED';
}

// ------------------------------------------------------------------ 4. daily: later entries (B12, T17), transfers (B11), import bills (B7), drawback (B15)
export async function laterMatch(db: Q, ora: BrsOracle, opts: { lineId?: number } = {}): Promise<{ matched: number; queued: number }> {
  const cfg = await brsCfg(db);
  const rows = (await db.query(`SELECT l.*, s.statement_number, s.id AS sid, s.account_id, a.bank_account_id, a.bank_branch_id, a.charge_code, a.debit_code, a.credit_code, a.bank_name, a.account_num
                                  FROM brs_line l JOIN brs_statement s ON s.id=l.statement_id JOIN brs_account a ON a.id=s.account_id
                                 WHERE l.status IN ('WAITING','QUEUE') AND l.oracle_line_id IS NOT NULL AND a.auto_post AND ($1::bigint IS NULL OR l.id=$1)
                                 ORDER BY l.trx_date, l.id LIMIT 500`, [opts.lineId ?? null])).rows;
  let matched = 0, queued = 0;
  const day = (d: any) => d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);
  const taken = new Set<string>();
  for (const l of rows) {
    const amt = Number(l.amount), d = day(l.trx_date), acct = Number(l.bank_account_id);
    const title = (t: string) => `${l.bank_name} ${l.account_num} ${d} line ${l.line_no}: ${inr(amt)} ${String(l.text ?? '').slice(0, 70)} – ${t}`;
    try {
      await db.query(`UPDATE brs_queue SET tries=tries+1, last_try_at=now() WHERE line_id=$1 AND status='OPEN'`, [l.id]);
      if (['T13', 'T14', 'T15', 'T16', 'T17', 'T18', 'T19', 'T2', 'T11'].includes(l.item_type)) {
        // B12 / T17: one AP payment or negative misc receipt of the same amount 0 - 10 days around the bank date; a reference in the text decides between equals
        const c = (await ora.openEntries(acct, amt, addDays(d, -cfg.laterMatchDays), addDays(d, cfg.laterMatchDays))).filter(e => !taken.has(`${e.kind}:${e.id}`));
        const refs = String(l.text ?? '').toUpperCase().match(/[A-Z0-9]{6,}/g) ?? [];
        const byRef = c.filter(e => refs.some(r => `${e.number} ${e.comments ?? ''}`.toUpperCase().includes(r)));
        const pick = c.length === 1 ? c[0] : byRef.length === 1 ? byRef[0] : null;
        if (pick) {
          const res = await ora.setLineNumber(Number(l.oracle_line_id), pick.number, pick.kind === 'MISC' ? l.charge_code : null);
          await log(db, { statementId: Number(l.sid), lineId: Number(l.id), step: 'LATER_NUMBER', status: res.status === 'S' ? 'OK' : 'ERROR', message: `${pick.kind} ${pick.number}: ${res.message}`, detail: { old: l.number_written, new: pick.number } });
          if (res.status === 'S') { taken.add(`${pick.kind}:${pick.id}`); await db.query(`UPDATE brs_line SET number_written=$2, trx_code=COALESCE($3, trx_code), status='NUMBERED', matched_to=$4, updated_at=now() WHERE id=$1`, [l.id, pick.number, pick.kind === 'MISC' ? l.charge_code : null, `${pick.kind} ${pick.number}`]); matched++; }
          continue;
        }
        if (c.length > 1 || l.status === 'WAITING') {
          await queue(db, { accountId: Number(l.account_id), statementId: Number(l.sid), lineId: Number(l.id), type: l.item_type, title: title(c.length > 1 ? `${c.length} equal entries: pick one` : 'no Oracle entry yet (tried daily)'),
            detail: { candidates: c.slice(0, 10), text: l.text } }); queued++;
        }
      } else if (l.item_type === 'T4') {
        // B11 transfers: (1) bank number on the cashflow, (2) UTR, (3) sending bank + date + amount, only if one fits
        const cf = await ora.cashflows(acct, l.dc === 'D' ? 'PAYMENT' : 'RECEIPT', amt, addDays(d, -2), addDays(d, 2));
        const num = l.bank_number ?? l.utr;
        const byNum = num ? cf.filter(x => x.bankTrxNumber && (x.bankTrxNumber === num || x.bankTrxNumber === l.utr)) : [];
        const pick = byNum.length === 1 ? byNum[0] : cf.length === 1 ? cf[0] : cf.filter(x => x.counterpartyAccount && String(l.text ?? '').includes(String(x.counterpartyAccount))).length === 1 ? cf.find(x => x.counterpartyAccount && String(l.text ?? '').includes(String(x.counterpartyAccount)))! : null;
        if (pick) {
          const n2 = pick.bankTrxNumber ?? (l.utr ?? l.bank_number ?? `${l.statement_number}/${l.line_no}`).slice(0, 30);
          if (!pick.bankTrxNumber) { const r1 = await ora.setCashflowNumber(pick.cashflowId, n2); await log(db, { statementId: Number(l.sid), lineId: Number(l.id), step: 'CASHFLOW_NUMBER', status: r1.status === 'S' ? 'OK' : 'ERROR', message: `cashflow ${pick.cashflowId}: ${r1.message}` }); if (r1.status !== 'S') continue; }
          const r2 = await ora.setLineNumber(Number(l.oracle_line_id), n2, null);
          await log(db, { statementId: Number(l.sid), lineId: Number(l.id), step: 'LATER_NUMBER', status: r2.status === 'S' ? 'OK' : 'ERROR', message: `transfer ${pick.cashflowId} ${n2}: ${r2.message}` });
          if (r2.status === 'S') { await db.query(`UPDATE brs_line SET number_written=$2, status='NUMBERED', matched_to=$3, updated_at=now() WHERE id=$1`, [l.id, n2, `CASHFLOW ${pick.cashflowId}`]); matched++; }
          continue;
        }
        await queue(db, { accountId: Number(l.account_id), statementId: Number(l.sid), lineId: Number(l.id), type: 'T4', title: title(cf.length > 1 ? `${cf.length} transfers fit: pick one` : 'no transfer (cashflow) in Oracle yet'), detail: { candidates: cf.slice(0, 10) } }); queued++;
      } else if (l.item_type === 'T8') {
        // B7: supplier + currency amount at a rate within the tolerance of Oracle's rate + due date (bank date 0 - 7 days after it)
        const pays = await ora.importPayments(acct, addDays(d, -45), addDays(d, 1));
        const fit = pays.filter(p => {
          const rate = amt / Number(p.amount); const oraRate = p.baseAmount ? Number(p.baseAmount) / Number(p.amount) : null;
          const rateOk = oraRate ? Math.abs(rate - oraRate) / oraRate * 100 <= cfg.importRateTolerancePct : false;
          const due = p.dueDate ?? p.date; const gap = (Date.parse(d) - Date.parse(due)) / 86_400_000;
          return rateOk && gap >= 0 && gap <= (p.dueDate ? cfg.importDueWindowDays : 1);
        });
        if (fit.length === 1) {
          const p = fit[0]; const rate = Math.round(amt / Number(p.amount) * 1e6) / 1e6;
          const r = await ora.clearImport({ lineId: Number(l.oracle_line_id), checkId: p.checkId, orgId: p.orgId, currency: p.currency, originalAmount: Number(p.amount), rate, rateDate: p.date });
          await log(db, { statementId: Number(l.sid), lineId: Number(l.id), step: 'CLEAR_IMPORT', status: r.status === 'S' ? 'OK' : 'ERROR', message: `payment ${p.checkNumber} ${p.currency} ${p.amount} at ${rate}: ${r.message}` });
          if (r.status === 'S') { await db.query(`UPDATE brs_line SET status='RECONCILED', oracle_status='RECONCILED', matched_to=$2, org_id=$3, updated_at=now() WHERE id=$1`, [l.id, `PAYMENT ${p.checkNumber}`, p.orgId]); await closeQueue(db, Number(l.id), { by: 'B7 rule', payment: p.checkNumber, rate }); await releaseImportCharges(db, l, p.orgId); matched++; }
          continue;
        }
        await queue(db, { accountId: Number(l.account_id), statementId: Number(l.sid), lineId: Number(l.id), type: 'T8', title: title(fit.length > 1 ? `${fit.length} payments fit: confirm one` : 'no payment fits yet'),
          detail: { candidates: (fit.length ? fit : pays).slice(0, 15).map(p => ({ ...p, rate: Math.round(amt / Number(p.amount) * 10000) / 10000 })) } }); queued++;
      } else if (l.item_type === 'T12') {
        await drawback(db, ora, l, cfg) ? matched++ : queued++;
      }
    } catch (e) { await log(db, { statementId: Number(l.sid), lineId: Number(l.id), step: 'LATER_MATCH', status: 'ERROR', message: (e as Error).message }); }
  }
  // lines numbered after the import: one AutoReconciliation per statement
  const stmts = (await db.query(`SELECT DISTINCT s.id, s.statement_number, s.statement_date::text d, a.bank_account_id, a.bank_branch_id FROM brs_line l JOIN brs_statement s ON s.id=l.statement_id JOIN brs_account a ON a.id=s.account_id
                                  WHERE l.status='NUMBERED' AND l.oracle_line_id IS NOT NULL AND (l.oracle_status IS DISTINCT FROM 'RECONCILED') AND s.status='IMPORTED' AND s.recon_req IS NULL`)).rows;
  for (const s of stmts) {
    const req = await ora.submit('RECON', { bankBranchId: Number(s.bank_branch_id), bankAccountId: Number(s.bank_account_id), from: s.statement_number, to: s.statement_number, glDate: s.d });
    await db.query(`UPDATE brs_statement SET recon_req=$2, updated_at=now() WHERE id=$1`, [s.id, req]);
    await log(db, { statementId: Number(s.id), step: 'RECON', status: 'OK', message: 'AutoReconciliation submitted for lines numbered after the import', requestId: req });
  }
  return { matched, queued };
}
async function releaseImportCharges(db: Q, l: any, orgId: number) {
  // B6: charges of the same bill take the unit of the linked payment; they go to Oracle with the next run
  const ref = /\b(0651[A-Z]{3}\d{9,})\b/i.exec(String(l.text ?? ''))?.[1];
  if (ref) await db.query(`INSERT INTO brs_ref_unit(bank_ref, org_id, note) VALUES ($1,$2,'B6: unit of the linked import payment') ON CONFLICT (bank_ref) DO NOTHING`, [ref, orgId]);
}
async function drawback(db: Q, ora: BrsOracle, l: any, cfg: BrsCfg): Promise<boolean> {
  const d = String(l.trx_date instanceof Date ? l.trx_date.toISOString().slice(0, 10) : l.trx_date).slice(0, 10);
  // B15: scroll by scroll, oldest first, the same amount 0 - 20 days after the scroll date, shipping bill not used yet
  const s = (await db.query(`SELECT * FROM brs_scroll WHERE line_id IS NULL AND amount=$1 AND scroll_date BETWEEN $2::date - $3::int AND $2::date ORDER BY scroll_date, scroll_no LIMIT 2`, [l.amount, d, cfg.drawbackWindowDays])).rows;
  const units = [...new Set(s.map(x => x.org_id).filter(Boolean))];
  if (!s.length || !s[0].org_id || (s.length > 1 && units.length > 1)) {
    await queue(db, { accountId: Number(l.account_id), statementId: Number(l.sid), lineId: Number(l.id), type: 'T12', title: `Drawback ${inr(Number(l.amount))} ${d}: ${!s.length ? 'no scroll – upload the latest ICEGATE scroll report' : !s[0].org_id ? `shipping bill ${s[0].sb_number} not in the customs master` : 'two scrolls of different units'}`,
      detail: { scrolls: s } });
    return false;
  }
  const sc = s[0];
  const acts = ((await db.query(`SELECT value FROM setting WHERE key='brs_activities'`)).rows[0]?.value ?? {})[String(sc.org_id)] ?? {};
  const activityId = Number(acts.DRAWBACK ?? 0), methodId = (await brsMethod(db, acts, Number(sc.org_id), l.bank_account_id)) ?? 0;
  if (!activityId || !methodId) { await queue(db, { accountId: Number(l.account_id), statementId: Number(l.sid), lineId: Number(l.id), type: 'T12', title: `Drawback ${inr(Number(l.amount))}: no DRAWBACK activity / method for unit ${sc.org_id} (brs_activities)` }); return false; }
  const num = `DBK-${sc.sb_number}`.slice(0, 30);
  const r = await ora.createMisc({ orgId: Number(sc.org_id), amount: Number(l.amount), receiptNumber: num, date: d, activityId, methodId, comments: `Drawback scroll ${sc.scroll_no} shipping bill ${sc.sb_number}${l.utr ? ` UTR ${l.utr}` : ''}` });
  await db.query(`UPDATE brs_scroll SET line_id=$2 WHERE id=$1`, [sc.id, l.id]);
  const res = await ora.setLineNumber(Number(l.oracle_line_id), num, null);
  await db.query(`UPDATE brs_line SET receipt_id=$2, receipt_number=$3, number_written=$3, org_id=$4, status='NUMBERED', updated_at=now() WHERE id=$1`, [l.id, r.receiptId, num, sc.org_id]);
  await log(db, { statementId: Number(l.sid), lineId: Number(l.id), step: 'DRAWBACK', status: res.status === 'S' ? 'OK' : 'ERROR', message: `Receipt ${num} in unit ${sc.org_id}; ${res.message}` });
  return res.status === 'S';
}

// ------------------------------------------------------------------ 5. a person decides a queue item (single-candidate rule: user links, 5.55g)
export async function decide(db: Q, ora: BrsOracle | null, queueId: number, by: number, d: { action: 'LINK' | 'UNIT' | 'RULE' | 'DONE'; entryNumber?: string; entryKind?: 'PAYMENT' | 'MISC'; checkId?: number; orgId?: number; rule?: { words: string; kind: string; unitSource: string; fixedOrgId?: number | null }; note: string }): Promise<string> {
  const q = (await db.query(`SELECT q.*, l.oracle_line_id, l.amount, l.text, l.bank_ref, l.statement_id, l.id AS lid, a.charge_code, a.bank_code FROM brs_queue q LEFT JOIN brs_line l ON l.id=q.line_id LEFT JOIN brs_account a ON a.id=q.account_id WHERE q.id=$1`, [queueId])).rows[0];
  if (!q || q.status !== 'OPEN') throw Object.assign(new Error('This item is not open'), { statusCode: 400 });
  if (d.action === 'LINK') {
    if (!ora || !q.oracle_line_id || !d.entryNumber) throw Object.assign(new Error('Pick the entry; the line must be in Oracle'), { statusCode: 400 });
    if (q.item_type === 'T8' && d.checkId) {
      const c = (q.detail?.candidates ?? []).find((x: any) => Number(x.checkId) === Number(d.checkId));
      if (!c) throw Object.assign(new Error('That payment is not one of the candidates'), { statusCode: 400 });
      const made = (await db.query(`SELECT 1 FROM app_user u WHERE u.id=$1 AND lower(u.full_name) = lower($2)`, [by, c.createdBy ?? ''])).rowCount;
      if (made) throw Object.assign(new Error('The person who made the payment does not confirm it (section 8)'), { statusCode: 403 });
      const rate = Math.round(Number(q.amount) / Number(c.amount) * 1e6) / 1e6;
      const r = await ora.clearImport({ lineId: Number(q.oracle_line_id), checkId: Number(c.checkId), orgId: Number(c.orgId), currency: c.currency, originalAmount: Number(c.amount), rate, rateDate: c.date });
      if (r.status !== 'S') throw Object.assign(new Error(`Oracle: ${r.message}`), { statusCode: 502 });
      await db.query(`UPDATE brs_line SET status='RECONCILED', oracle_status='RECONCILED', matched_to=$2, org_id=$3, updated_at=now() WHERE id=$1`, [q.lid, `PAYMENT ${c.checkNumber}`, c.orgId]);
      await releaseImportCharges(db, q, Number(c.orgId));
    } else {
      const r = await ora.setLineNumber(Number(q.oracle_line_id), d.entryNumber, d.entryKind === 'MISC' ? q.charge_code : null);
      if (r.status !== 'S') throw Object.assign(new Error(`Oracle: ${r.message}`), { statusCode: 502 });
      await db.query(`UPDATE brs_line SET number_written=$2, status='NUMBERED', matched_to=$3, updated_at=now() WHERE id=$1`, [q.lid, d.entryNumber, `${d.entryKind ?? 'ENTRY'} ${d.entryNumber}`]);
    }
  } else if (d.action === 'UNIT') {
    if (!d.orgId) throw Object.assign(new Error('Pick the unit'), { statusCode: 400 });
    const ref = q.bank_ref ?? /\b(0651[A-Z]{3}\d{9,}|C0\d{3}[A-Z]\d{4})\b/i.exec(String(q.text ?? ''))?.[1];
    if (ref) await db.query(`INSERT INTO brs_ref_unit(bank_ref, org_id, set_by, note) VALUES ($1,$2,$3,$4) ON CONFLICT (bank_ref) DO UPDATE SET org_id=$2, set_by=$3, set_at=now(), note=$4`, [ref, d.orgId, by, d.note]);
    await db.query(`UPDATE brs_line SET org_id=$2, status='WAITING', updated_at=now() WHERE id=$1`, [q.lid, d.orgId]);
  } else if (d.action === 'RULE') {
    if (!d.rule?.words) throw Object.assign(new Error('Give the words and the charge kind'), { statusCode: 400 });
    await db.query(`INSERT INTO brs_charge_rule(bank_code, words, kind, unit_source, fixed_org_id, decided_by, note) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [q.bank_code ?? 'ANY', d.rule.words.toUpperCase(), d.rule.kind, d.rule.unitSource, d.rule.fixedOrgId ?? null, by, `From queue ${q.ref}: ${d.note}`]);
    await db.query(`UPDATE brs_line SET status='NEW', updated_at=now() WHERE id=$1`, [q.lid]);
  }
  await db.query(`UPDATE brs_queue SET status='DONE', resolution=$2, decided_by=$3, decided_at=now() WHERE id=$1`, [queueId, JSON.stringify(d), by]);
  await log(db, { statementId: q.statement_id, lineId: q.lid, queueId, step: `DECIDE_${d.action}`, status: 'OK', message: d.note, detail: d });
  return 'DONE';
}

// ------------------------------------------------------------------ 6. monthly BRS (B14)
export async function monthBrs(db: Q, accountId: number, month: string) {
  const end = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const last = (await db.query(`SELECT closing, statement_number, statement_date::text d FROM brs_statement WHERE account_id=$1 AND statement_date <= $2 ORDER BY statement_date DESC LIMIT 1`, [accountId, end])).rows[0];
  const items = (await db.query(`SELECT l.id, s.statement_number, l.line_no, l.trx_date::text d, l.dc, l.amount, l.text, l.item_type, l.status, ($2::date - l.trx_date) AS age
                                    FROM brs_line l JOIN brs_statement s ON s.id=l.statement_id WHERE s.account_id=$1 AND l.trx_date <= $2 AND l.status <> 'RECONCILED' ORDER BY l.trx_date`, [accountId, end])).rows;
  const bank = last ? Number(last.closing) : null;
  const openDr = items.filter(i => i.dc === 'D').reduce((a, i) => a + Number(i.amount), 0), openCr = items.filter(i => i.dc === 'C').reduce((a, i) => a + Number(i.amount), 0);
  return { month, asOf: end, bankBalance: bank, lastStatement: last ? `${last.statement_number} (${last.d})` : null,
    openDebits: Math.round(openDr * 100) / 100, openCredits: Math.round(openCr * 100) / 100,
    // book balance = bank balance + debits on the bank not yet in the books - credits on the bank not yet in the books (standard BRS format)
    bookBalance: bank == null ? null : Math.round((bank + openDr - openCr) * 100) / 100,
    ageing: [['0 – 7', 0, 7], ['8 – 30', 8, 30], ['31 – 90', 31, 90], ['Above 90', 91, 1e9]].map(([k, lo, hi]) => ({ bucket: k, count: items.filter(i => Number(i.age) >= Number(lo) && Number(i.age) <= Number(hi)).length,
      amount: Math.round(items.filter(i => Number(i.age) >= Number(lo) && Number(i.age) <= Number(hi)).reduce((a, i) => a + (i.dc === 'D' ? 1 : -1) * Number(i.amount), 0) * 100) / 100 })),
    items: items.map(i => ({ ...i, amount: Number(i.amount), age: Number(i.age), typeLabel: i.item_type ? ITEM_TYPES[i.item_type] : null })) };
}


/** v48k (review L7): the receipt method of a charge / drawback receipt: the one set in Settings › BRS activities for the account, else the
 *  account's row of Masters › AR receipt methods (filled from Oracle, views v1.46 V80), else Oracle's primary / most-used method. */
export async function brsMethod(db: Q, acts: any, orgId: number, bankAccountId: unknown): Promise<number | null> {
  // v48l (tracker row 64): the receipt method comes only from Masters › AR Receipt Methods (then Oracle's primary); the Settings
  // per-account methods are gone (acts kept in the signature for the callers)
  void acts;
  if (bankAccountId == null) return null;
  const m = (await db.query(`SELECT r.receipt_method_id FROM ar_receipt_method r JOIN brs_account b ON b.account_num = r.account_num
                              WHERE r.status='ACTIVE' AND r.org_id=$1 AND b.bank_account_id=$2 LIMIT 1`, [orgId, Number(bankAccountId)])).rows[0];
  if (m) return Number(m.receipt_method_id);
  const o = (await db.query(`SELECT attrs->>'methodId' AS id FROM lov_value WHERE set_code='ora_receipt_method' AND enabled AND parent=$1
                              ORDER BY (attrs->>'primary')::boolean DESC, (attrs->>'receipts12m')::int DESC LIMIT 1`, [`${orgId}:${Number(bankAccountId)}`])).rows[0];
  return o ? Number(o.id) : null;
}
