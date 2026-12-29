// v48h tracker row 55 (Decision Log 5.99zzy - 5.99zzza, finalized 28-Dec 15:48): AR receipts from bank credit-alert e-mails.
// The alert (Kotak bankalerts@kotak.bank.in, ICICI alert@icici.bank.in; redirected to a new mailbox in PROD, cutover item 75) becomes a
// receipt item: credit date, amount, account, UTR, payer, mode; one item per UTR. The portal suggests the customer and unit from history
// (payer map, past receipts on the account) and the advice upload fills invoices and deductions (G4 / G5). NOTHING IS POSTED ON THE E-MAIL
// ALONE: the AR team confirms the credit from the statement or online banking (who and when recorded), prepares, and an approver who did not
// prepare approves (G6); the receipt is posted with the existing receipt API (number = UTR). The statement line, when it arrives, is linked by
// UTR + amount + account and AutoReconciliation closes it; no line in 2 working days, or the credit returned -> My work (and reversal).
import { createHash } from 'node:crypto';
import type { Q } from '../../db.js';
import { audit } from '../audit.js';
import { addWorkingDays } from '../work.js';
import { arLog, payerOf, suggest } from './engine.js';
import type { ArOracle } from './oracleAr.js';

export type AlertCfg = { enabled: boolean; mailbox: string | null; folder: string; doneFolder: string; refusedFolder: string; senders: Record<string, string[]>;
  requireAuthPass: boolean; statementDays: number; maxPerRun: number };
export async function alertCfg(db: Q): Promise<AlertCfg> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='ar_alerts'`)).rows[0]?.value ?? {};
  return { enabled: false, mailbox: null, folder: 'Inbox', doneFolder: 'Credit alerts - read', refusedFolder: 'Credit alerts - not taken',
    senders: { KOTAK: ['bankalerts@kotak.bank.in'], ICICI: ['alert@icici.bank.in'] }, requireAuthPass: false, statementDays: 2, maxPerRun: 50, ...v };
}

export type ParsedAlert = { bank: 'KOTAK' | 'ICICI'; accountMask: string; amount: number; currency: string; date: string; time: string | null; mode: string | null;
  utr: string | null; payer: string | null; ifsc: string | null };

const MON: Record<string, string> = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
/** 24-DEC-2026, 28-Dec-26, 24/12/2026 -> 2026-12-24 */
export function alertDate(s: string): string | null {
  const t = s.trim().toUpperCase();
  let m = t.match(/^(\d{1,2})[-\s]([A-Z]{3})[-\s](\d{2,4})$/);
  if (m && MON[m[2]]) return `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${MON[m[2]]}-${m[1].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (m) return `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}
const money = (s: string) => Number(s.replace(/,/g, ''));
const clean = (s: string) => s.replace(/\r/g, '').replace(/[\t ]+/g, ' ');

/** Reads one credit alert. Only the two layouts the banks send (samples of 24-Dec and 28-Dec); anything else -> null (not read, kept). */
export function parseAlert(bank: string, text: string): ParsedAlert | { error: string } {
  const t = clean(text);
  if (bank === 'KOTAK') {
    // "Rs. 1234567.00 has been credited to your Kotak Bank a/c XX4945 on 24-DEC-2026 18:07:25 via NEFT transaction from MANGALORE REFINERY AND
    //  PETROCHEMICA. Your Unique Transaction Reference Number (UTR) is: ABCD123456. " + table AMOUNT / SENDER / SENDER BRANCH IFSC / UTR / DATE OF CREDIT
    const m = t.match(/Rs\.?\s*([\d,]+(?:\.\d{1,2})?)\s+has been credited to your Kotak Bank a\/c\s*([X*]*\d{3,6})\s+on\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})(?:\s+(\d{1,2}:\d{2}(?::\d{2})?))?\s+via\s+([A-Za-z]+)\s+transaction\s+from\s+(.+?)\.\s*Your Unique/i);
    if (!m) return /has been debited/i.test(t) ? { error: 'Debit alert - not a credit' } : { error: 'Kotak alert layout not recognised' };
    const utr = (t.match(/\(UTR\)\s*(?:is)?\s*:\s*([A-Z0-9]{6,30})/i) ?? t.match(/UNIQUE TRANSACTION REFERENCE NUMBER \(UTR\)\s*:\s*([A-Z0-9]{6,30})/i) ?? [])[1] ?? null;
    const sender = (t.match(/SENDER\s*:\s*([^\n]+?)\s*(?:\n|SENDER BRANCH)/i) ?? [])[1]?.trim() ?? null;
    const ifsc = (t.match(/IFSC\s*:\s*([A-Z]{4}0[A-Z0-9]{6})/i) ?? [])[1] ?? null;
    const amtTable = (t.match(/AMOUNT\s*:\s*(?:INR)?\s*([\d,]+(?:\.\d{1,2})?)/i) ?? [])[1];
    return { bank: 'KOTAK', accountMask: m[2].toUpperCase(), amount: money(amtTable ?? m[1]), currency: 'INR', date: alertDate(m[3])!, time: m[4] ?? null,
      mode: m[5].toUpperCase(), utr: utr?.toUpperCase() ?? null, payer: (sender || m[6]).trim().replace(/\s+/g, ' ').slice(0, 120), ifsc };
  }
  if (bank === 'ICICI') {
    // "Your ICICI Bank Account XX279 has been credited with Rs. 1,30,000.00 on 28-Dec-26. Info: NEFT-<UTR>-<PAYER>-<nnnn>."
    const m = t.match(/Account\s+([X*]*\d{3,6})\s+has been credited with\s+(?:Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?)\s+on\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})\.\s*Info:\s*([^\n]+?)\.?\s*(?:\n|The Available|$)/i);
    if (!m) return /has been debited/i.test(t) ? { error: 'Debit alert - not a credit' } : { error: 'ICICI alert layout not recognised' };
    const info = m[4].trim().replace(/\.$/, '');
    const parts = info.split('-').map(s => s.trim()).filter(Boolean);
    const mode = /^(NEFT|RTGS|IMPS|UPI|IFT|INF|MMT)$/i.test(parts[0] ?? '') ? parts[0].toUpperCase() : null;
    let utr: string | null = null; let payer: string | null = null;
    if (mode && parts.length >= 2) {
      utr = /^[A-Z0-9]{6,30}$/i.test(parts[1]) ? parts[1].toUpperCase() : null;
      const rest = parts.slice(2);
      if (rest.length && /^\d{1,6}$/.test(rest[rest.length - 1])) rest.pop();        // trailing bank code (e.g. -5911)
      payer = rest.join(' - ').trim() || null;
    } else payer = payerOf(info);
    return { bank: 'ICICI', accountMask: m[1].toUpperCase(), amount: money(m[2]), currency: 'INR', date: alertDate(m[3])!, time: null, mode, utr, payer: payer?.slice(0, 120) ?? null, ifsc: null };
  }
  return { error: `No alert layout for ${bank}` };
}

/** Bank of a sender address (Masters › Settings › ar_alerts.senders); null = not a bank sender we take. */
export function bankOfSender(cfg: AlertCfg, from: string | null | undefined): string | null {
  const f = String(from ?? '').trim().toLowerCase();
  for (const [bank, list] of Object.entries(cfg.senders ?? {})) if ((list ?? []).some(s => s.toLowerCase() === f)) return bank;
  return null;
}
/** SPF / DKIM / DMARC verdicts from Authentication-Results; failed = any of them fail (cutover item 75). */
export function authVerdict(headers: { name: string; value: string }[] | null | undefined): { text: string | null; failed: boolean } {
  const h = (headers ?? []).filter(x => /^authentication-results$/i.test(x.name)).map(x => x.value).join(' ; ');
  if (!h) return { text: null, failed: false };
  const v = (k: string) => (h.match(new RegExp(`${k}=(\\w+)`, 'i')) ?? [])[1]?.toLowerCase() ?? null;
  const spf = v('spf'), dkim = v('dkim'), dmarc = v('dmarc');
  return { text: `spf=${spf ?? '-'} dkim=${dkim ?? '-'} dmarc=${dmarc ?? '-'}`, failed: [spf, dkim, dmarc].some(x => x === 'fail' || x === 'softfail' || x === 'permerror') };
}

/** The bank account of the masked number: same bank, account number ending in the digits shown. Several -> null (AR team picks). */
async function accountOf(db: Q, bank: string, mask: string): Promise<{ id: number | null; candidates: number }> {
  const digits = mask.replace(/\D/g, '');
  const rows = (await db.query(`SELECT id FROM brs_account WHERE active AND upper(bank_code)=$1 AND account_num LIKE '%'||$2`, [bank, digits])).rows;
  return { id: rows.length === 1 ? Number(rows[0].id) : null, candidates: rows.length };
}

export type AlertMail = { messageId: string; from: string | null; subject: string | null; receivedAt: string | null; text: string; headers?: { name: string; value: string }[] | null };
/** One alert e-mail into ar_alert (and a receipt item when it is a credit to one of our accounts). Returns the alert row. */
export async function takeAlert(db: Q, ora: ArOracle | null, m: AlertMail, o: { channel?: 'MAILBOX' | 'UPLOAD'; by?: number | null } = {}): Promise<{ id: number; status: string; itemId: number | null; note: string | null }> {
  const cfg = await alertCfg(db);
  const ex = (await db.query(`SELECT id, status, item_id, note FROM ar_alert WHERE message_id=$1`, [m.messageId])).rows[0];
  if (ex) return { id: Number(ex.id), status: ex.status, itemId: ex.item_id ? Number(ex.item_id) : null, note: ex.note };
  const ins = async (f: Record<string, unknown>) => {
    const cols = { message_id: m.messageId, sender: m.from, subject: m.subject?.slice(0, 300) ?? null, received_at: m.receivedAt, body_text: m.text.slice(0, 20_000),
      channel: o.channel ?? 'MAILBOX', uploaded_by: o.by ?? null, ...f };
    const k = Object.keys(cols);
    return Number((await db.query(`INSERT INTO ar_alert(${k.join(',')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(cols))).rows[0].id);
  };
  const bank = bankOfSender(cfg, m.from);
  if (!bank) { const note = `Sender ${m.from ?? '?'} is not a bank alert sender (Masters › Settings › ar_alerts.senders)`; return { id: await ins({ status: 'SENDER_REFUSED', note }), status: 'SENDER_REFUSED', itemId: null, note }; }
  const auth = authVerdict(m.headers);
  if (cfg.requireAuthPass && auth.failed) { const note = `Authentication failed (${auth.text}) - not taken`; return { id: await ins({ bank_code: bank, auth_result: auth.text, status: 'AUTH_FAILED', note }), status: 'AUTH_FAILED', itemId: null, note }; }
  const p = parseAlert(bank, m.text);
  if ('error' in p) {
    const st = /Debit/.test(p.error) ? 'NOT_CREDIT' : 'NOT_READ';
    return { id: await ins({ bank_code: bank, auth_result: auth.text, status: st, note: p.error }), status: st, itemId: null, note: p.error };
  }
  const base = { bank_code: bank, auth_result: auth.text, account_mask: p.accountMask, amount: p.amount, currency: p.currency, credit_date: p.date, credit_time: p.time,
    mode: p.mode, utr: p.utr, payer: p.payer, payer_ifsc: p.ifsc };
  if (p.utr && (await db.query(`SELECT 1 FROM ar_alert WHERE bank_code=$1 AND utr=$2 AND status='TAKEN'`, [bank, p.utr])).rowCount) {
    const note = `UTR ${p.utr} already taken from an earlier alert`; return { id: await ins({ ...base, status: 'DUPLICATE', note }), status: 'DUPLICATE', itemId: null, note };
  }
  const acct = await accountOf(db, bank, p.accountMask);
  if (!acct.id) {
    const note = acct.candidates ? `${acct.candidates} bank accounts end in ${p.accountMask.replace(/\D/g, '')}: AR team picks the account` : `No active ${bank} account ending in ${p.accountMask.replace(/\D/g, '')} in Masters › Bank accounts (BRS)`;
    return { id: await ins({ ...base, status: 'NO_ACCOUNT', note }), status: 'NO_ACCOUNT', itemId: null, note };
  }
  const id = await ins({ ...base, account_id: acct.id, status: 'TAKEN' });
  const itemId = await itemFromAlert(db, ora, id);
  return { id, status: 'TAKEN', itemId, note: null };
}

/** Receipt item of a taken alert (receipt number = UTR, or BA ref when the alert has none). A statement item with the same UTR on the
 *  account already exists -> the alert is linked to it, no second item. */
export async function itemFromAlert(db: Q, ora: ArOracle | null, alertId: number): Promise<number | null> {
  const a = (await db.query(`SELECT a.*, b.currency AS acct_currency FROM ar_alert a JOIN brs_account b ON b.id=a.account_id WHERE a.id=$1`, [alertId])).rows[0];
  if (!a || a.item_id) return a?.item_id ? Number(a.item_id) : null;
  const number = a.utr ?? a.ref;
  const same = (await db.query(`SELECT id FROM ar_item WHERE account_id=$1 AND receipt_number=$2`, [a.account_id, number])).rows[0];
  if (same) {
    await db.query(`UPDATE ar_alert SET item_id=$2, note='The statement line had already made the receipt item' WHERE id=$1`, [alertId, same.id]);
    await arLog(db, { itemId: Number(same.id), step: 'ALERT', status: 'OK', message: `Credit alert ${a.ref} (${a.bank_code}) for the same UTR` });
    return Number(same.id);
  }
  const text = `${a.mode ?? ''} ${a.utr ?? ''} ${a.payer ?? ''}`.trim();
  const id = Number((await db.query(`INSERT INTO ar_item(source, account_id, trx_date, amount, currency, bank_text, receipt_number, payer_text, alert_mode, kind, gl_date, status)
                                       VALUES ('ALERT',$1,$2,$3,$4,$5,$6,$7,$8,'CUSTOMER',$2,'NEW') RETURNING id`,
    [a.account_id, a.credit_date, a.amount, a.acct_currency ?? a.currency, `Credit alert ${a.ref}: ${text}`.slice(0, 500), number, a.payer ? String(a.payer).toUpperCase() : null, a.mode])).rows[0].id);
  await db.query(`UPDATE ar_alert SET item_id=$2 WHERE id=$1`, [alertId, id]);
  await arLog(db, { itemId: id, step: 'ALERT', status: 'OK', message: `From ${a.bank_code} credit alert ${a.ref}: ${Number(a.amount).toFixed(2)} ${a.currency} on ${String(a.credit_date instanceof Date ? a.credit_date.toISOString().slice(0, 10) : a.credit_date).slice(0, 10)}${a.credit_time ? ` ${a.credit_time}` : ''}, ${a.mode ?? ''} UTR ${a.utr ?? '-'}, payer ${a.payer ?? '-'}` });
  await suggest(db, ora, id).catch(() => []);
  await unitHint(db, id);
  return id;
}

/** "Customer and unit from history" (5.99zzz): past receipts on the same account from the same payer -> their customer and units. */
export async function unitHint(db: Q, itemId: number): Promise<void> {
  const it = (await db.query(`SELECT account_id, payer_text, suggestion FROM ar_item WHERE id=$1`, [itemId])).rows[0];
  if (!it?.payer_text) return;
  const past = (await db.query(`SELECT i.customer_id, i.customer_number, i.customer_name, array_agg(DISTINCT l.org_id) AS orgs, count(DISTINCT i.id)::int AS n
                                  FROM ar_item i JOIN ar_line l ON l.item_id=i.id
                                 WHERE i.account_id=$1 AND i.payer_text=$2 AND i.status IN ('POSTED','RECONCILED') AND i.customer_id IS NOT NULL AND i.id<>$3
                                 GROUP BY i.customer_id, i.customer_number, i.customer_name ORDER BY n DESC LIMIT 3`, [it.account_id, it.payer_text, itemId])).rows;
  if (!past.length) return;
  const list: any[] = Array.isArray(it.suggestion) ? it.suggestion : [];
  for (const p of past) {
    const ex = list.find(s => Number(s.customerId) === Number(p.customer_id));
    const why = `Paid ${p.n} time(s) before from this payer into this account (unit ${p.orgs.join(', ')})`;
    if (ex) { ex.why = `${ex.why}; ${why}`; ex.units = p.orgs; ex.score = Number(ex.score) + 50; }
    else list.push({ customerId: Number(p.customer_id), customerNumber: p.customer_number, customerName: p.customer_name, orgId: p.orgs[0] ?? null, units: p.orgs, why, score: 140 + p.n });
  }
  list.sort((a, b) => b.score - a.score);
  await db.query(`UPDATE ar_item SET suggestion=$2 WHERE id=$1`, [itemId, JSON.stringify(list.slice(0, 8))]);
}

/** 5.99zzz: the AR team confirms the credit from the bank statement or online banking before the receipt can be sent for approval. */
export async function confirmCredit(db: Q, itemId: number, by: number, how: string, ip?: string): Promise<void> {
  const it = (await db.query(`SELECT * FROM ar_item WHERE id=$1 FOR UPDATE`, [itemId])).rows[0];
  if (!it || it.source !== 'ALERT') throw new Error('Only a receipt item from a credit alert needs the credit confirmed');
  if (!['NEW', 'TO_PREPARE', 'RETURNED'].includes(it.status)) throw new Error('The credit is confirmed while the receipt is being prepared');
  if (it.credit_confirmed_at) throw new Error('The credit is already confirmed');
  if (String(how ?? '').trim().length < 5) throw new Error('Say where you saw the credit (statement / online banking) and what you checked');
  await db.query(`UPDATE ar_item SET credit_confirmed_by=$2, credit_confirmed_at=now(), credit_confirm_how=$3, updated_at=now() WHERE id=$1`, [itemId, by, how.trim().slice(0, 300)]);
  await arLog(db, { itemId, step: 'CREDIT_CONFIRMED', status: 'OK', message: how.trim().slice(0, 300) });
  await audit(db, { actorId: by, action: 'AR_CREDIT_CONFIRMED', entity: 'ar_item', entityKey: String(itemId), newValue: { how: how.trim() }, ip });
}

/** Credit not received or returned. Not posted -> CANCELLED. Posted -> REVERSAL: the AR approver reverses it (existing reverse step). */
export async function creditReturned(db: Q, itemId: number, by: number, note: string, ip?: string): Promise<string> {
  const it = (await db.query(`SELECT * FROM ar_item WHERE id=$1 FOR UPDATE`, [itemId])).rows[0];
  if (!it || it.source !== 'ALERT') throw new Error('Only a receipt item from a credit alert');
  if (String(note ?? '').trim().length < 5) throw new Error('Give the reason');
  let st: string;
  if (['NEW', 'TO_PREPARE', 'RETURNED', 'PREPARED', 'HELD', 'ERROR'].includes(it.status) && !(await db.query(`SELECT 1 FROM ar_receipt WHERE item_id=$1 AND status='POSTED'`, [itemId])).rowCount) {
    st = 'CANCELLED';
    await db.query(`DELETE FROM ar_receipt WHERE item_id=$1 AND status='TO_POST'`, [itemId]);
  } else if (['APPROVED', 'POSTING'].includes(it.status)) throw new Error('The receipt is being posted now - wait until it is posted, then mark it again');
  else st = 'REVERSAL';
  await db.query(`UPDATE ar_item SET status=$2, returned_note=$3, updated_at=now() WHERE id=$1`, [itemId, st, note.trim().slice(0, 500)]);
  await arLog(db, { itemId, step: 'CREDIT_RETURNED', status: st, message: note.trim().slice(0, 500) });
  await audit(db, { actorId: by, action: st === 'CANCELLED' ? 'AR_ALERT_CANCELLED' : 'AR_ALERT_REVERSAL_DUE', entity: 'ar_item', entityKey: String(itemId), newValue: { note }, ip });
  return st;
}

/** Statement credit (BRS T22) for an alert item: same account, same UTR (written on the line or in its text) and the same amount. */
export async function linkLine(db: Q, l: { id: number; account_id: number; amount: number; number_written?: string | null; text?: string | null; utr?: string | null }): Promise<number | null> {
  const cands = (await db.query(`SELECT id, receipt_number, amount, status FROM ar_item WHERE source='ALERT' AND line_id IS NULL AND account_id=$1 AND abs(amount-$2) < 0.005
                                   AND status NOT IN ('CANCELLED','NOT_RECEIPT')`, [l.account_id, l.amount])).rows;
  const hay = `${l.number_written ?? ''} ${l.utr ?? ''} ${l.text ?? ''}`.toUpperCase();
  const hit = cands.find(c => c.receipt_number && hay.includes(String(c.receipt_number).toUpperCase()));
  if (!hit) return null;
  await db.query(`UPDATE ar_item SET line_id=$2, linked_at=now(), updated_at=now() WHERE id=$1`, [hit.id, l.id]);
  await arLog(db, { itemId: Number(hit.id), step: 'LINE_LINKED', status: 'OK', message: `Statement line ${l.id} found (UTR ${hit.receipt_number}, amount ${Number(l.amount).toFixed(2)})` });
  return Number(hit.id);
}

/** Debit lines that return an alert credit (same account, UTR in the text, same amount): the item is flagged for the AR team. */
export async function returnedByStatement(db: Q): Promise<number> {
  const rows = (await db.query(`SELECT i.id, i.receipt_number, l.id AS line_id FROM ar_item i
                                  JOIN brs_statement s ON s.account_id=i.account_id JOIN brs_line l ON l.statement_id=s.id
                                 WHERE i.source='ALERT' AND i.returned_note IS NULL AND i.status NOT IN ('CANCELLED','REVERSAL','NOT_RECEIPT')
                                   AND l.dc='D' AND abs(l.amount - i.amount) < 0.005 AND l.trx_date >= i.trx_date
                                   AND upper(COALESCE(l.text,'') || ' ' || COALESCE(l.utr,'')) LIKE '%'||upper(i.receipt_number)||'%' LIMIT 100`)).rows;
  for (const r of rows) {
    await db.query(`UPDATE ar_item SET returned_note=$2, updated_at=now() WHERE id=$1`, [r.id, `Statement debit line ${r.line_id} carries the same UTR and amount – credit returned? (check and mark)`]);
    await arLog(db, { itemId: Number(r.id), step: 'RETURN_SEEN', status: 'WARN', message: `Debit line ${r.line_id} with UTR ${r.receipt_number}` });
  }
  return rows.length;
}

/** Alert items still without their statement line after statementDays working days (My work AR_ALERT_NOLINE). */
export async function noLineItems(db: Q, now = new Date()): Promise<{ id: number; ref: string; amount: number; currency: string; payer: string | null; trx_date: string; org_id: number | null; due: Date }[]> {
  const cfg = await alertCfg(db);
  const rows = (await db.query(`SELECT i.id, i.ref, i.amount, i.currency, i.payer_text, i.trx_date, i.created_at, a.org_id FROM ar_item i JOIN brs_account a ON a.id=i.account_id
                                 WHERE i.source='ALERT' AND i.line_id IS NULL AND i.status NOT IN ('CANCELLED','NOT_RECEIPT','REVERSAL')`)).rows;
  return rows.map(r => ({ id: Number(r.id), ref: r.ref, amount: Number(r.amount), currency: r.currency, payer: r.payer_text, org_id: r.org_id ? Number(r.org_id) : null,
    trx_date: String(r.trx_date instanceof Date ? r.trx_date.toISOString().slice(0, 10) : r.trx_date), due: addWorkingDays(new Date(r.created_at), cfg.statementDays) }))
    .filter(r => r.due.getTime() <= now.getTime());
}

/** Mailbox run: new mails of the alert folder; taken ones move to doneFolder, refused ones to refusedFolder. fetchImpl for the tests. */
export async function readAlertMails(db: Q, ora: ArOracle | null, fetchImpl?: typeof fetch): Promise<{ mails: number; items: number; refused: number }> {
  const cfg = await alertCfg(db);
  const { config } = await import('../../config.js');
  const box = cfg.mailbox || config.graph.mailbox;
  if (!config.graph.clientId || !box) return { mails: 0, items: 0, refused: 0 };
  const { token, folderId, htmlToText } = await import('../mailIntake.js');
  const f = fetchImpl ?? fetch;
  const tok = await token(f);
  const base = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(box)}`;
  const g = async (path: string, init: { method?: string; body?: any } = {}) => {
    const r = await f(`${base}${path}`, { method: init.method ?? 'GET', signal: AbortSignal.timeout(60_000), headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', prefer: 'outlook.body-content-type="text"' }, body: init.body ? JSON.stringify(init.body) : undefined });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Alert mailbox ${init.method ?? 'GET'} ${path.split('?')[0]} failed (${r.status}): ${String(j?.error?.message ?? 'error').slice(0, 200)}`);
    return j;
  };
  const src = cfg.folder.toLowerCase() === 'inbox' ? 'inbox' : await folderId(g as any, cfg.folder);
  const done = await folderId(g as any, cfg.doneFolder); const refused = await folderId(g as any, cfg.refusedFolder);
  const list = await g(`/mailFolders/${encodeURIComponent(src)}/messages?$top=${cfg.maxPerRun}&$orderby=receivedDateTime&$select=id,internetMessageId,subject,from,receivedDateTime,body,internetMessageHeaders`);
  let items = 0, nref = 0;
  for (const m of list.value ?? []) {
    const body = m.body?.contentType === 'html' ? htmlToText(String(m.body?.content ?? '')) : String(m.body?.content ?? '');
    const r = await takeAlert(db, ora, { messageId: String(m.internetMessageId ?? m.id), from: m.from?.emailAddress?.address ?? null, subject: m.subject ?? null,
      receivedAt: m.receivedDateTime ?? null, text: body, headers: m.internetMessageHeaders ?? null });
    if (r.status === 'TAKEN') items++; else if (r.status !== 'DUPLICATE') nref++;
    await g(`/messages/${encodeURIComponent(m.id)}/move`, { method: 'POST', body: { destinationId: ['TAKEN', 'DUPLICATE'].includes(r.status) ? done : refused } }).catch(() => null);
  }
  return { mails: (list.value ?? []).length, items, refused: nref };
}

/** Upload of saved alert e-mails (.msg / .eml / .txt) - UAT and for alerts that reached another mailbox. The sender is still checked. */
export async function alertFromFile(db: Q, ora: ArOracle | null, name: string, buf: Buffer, by: number): Promise<{ id: number; status: string; itemId: number | null; note: string | null }> {
  let from: string | null = null, subject: string | null = null, text = '', when: string | null = null, headers: { name: string; value: string }[] | null = null;
  const sha = createHash('sha256').update(buf).digest('hex');
  if (/\.msg$/i.test(name)) {
    const mod: any = await import('@kenjiuno/msgreader');
    const R = mod.default?.default ?? mod.default ?? mod;
    const d = new R(buf).getFileData();
    from = d.senderEmail ?? null; subject = d.subject ?? null; text = String(d.body ?? ''); when = d.messageDeliveryTime ?? d.clientSubmitTime ?? null;
    if (d.headers) headers = String(d.headers).split(/\r?\n(?=\S)/).map((l: string) => { const i = l.indexOf(':'); return { name: l.slice(0, i).trim(), value: l.slice(i + 1).trim() }; });
  } else if (/\.eml$/i.test(name)) {
    const { simpleParser } = await import('mailparser');
    const p: any = await simpleParser(buf);
    from = p.from?.value?.[0]?.address ?? null; subject = p.subject ?? null; text = p.text ?? ''; when = p.date ? new Date(p.date).toISOString() : null;
    headers = (p.headerLines ?? []).map((h: any) => { const i = String(h.line).indexOf(':'); return { name: String(h.key), value: String(h.line).slice(i + 1).trim() }; });
  } else {
    text = buf.toString('utf8');
    from = (text.match(/^From:\s*.*?([\w.+-]+@[\w.-]+)/mi) ?? [])[1] ?? null;
    subject = (text.match(/^Subject:\s*(.+)$/mi) ?? [])[1] ?? null;
  }
  return takeAlert(db, ora, { messageId: `upload:${sha}`, from, subject, receivedAt: when, text, headers }, { channel: 'UPLOAD', by });
}
