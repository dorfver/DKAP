// v48f one-time vendor payments (tracker row 9; design claude/DK_AP_One_Time_Vendor_Design.md; Decision Log 4.56 - 4.60,
// finalized by Mitesh 18-Dec 22:42). A request comes by e-mail with "One Time Vendor" and the approval in the mail chain;
// the Indexer completes payee, bank and amount; the AP Manager of the unit approves; AP review does the accounting; Oracle
// supplier 10649 on the unit's site, invoice header DFF "One Time Supplier" (ATTRIBUTE10 account, 11 payee, 13 IFSC).
// No TDS, no GST (tax team to note). Refunds / credit memos stay in Oracle.
import type { Q } from '../db.js';
import { accountHash } from './kyc.js';
import { roleUsers, isAway } from './work.js';
import { ouName } from './ou.js';

export type OtvCfg = { limit: number; maxPerPayee: number; supplierNumber: string; sites: Record<string, string>; elecMethod: string; onlineMethod: string; dffContext: string };
export async function otvCfg(db: Q): Promise<OtvCfg> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='one_time_vendor'`)).rows[0]?.value ?? {};
  return { limit: 50000, maxPerPayee: 3, supplierNumber: '10649', sites: { 102: 'DADRA', 722: 'TALOJA', 1193: 'DAHEJ', 1499: 'FILTRA', 1801: 'MUNDRA' },
    elecMethod: 'DK_ELEC_METHOD', onlineMethod: 'DK_CHECK_METHOD', dffContext: 'One Time Supplier', ...v };
}

export const OTV_WORDS = /one[\s-]*time[\s-]*vendor/i;

/** The approval in the mail chain: the latest quoted or forwarded mail whose text approves, with its sender and date. */
export function parseApproval(text: string): { email: string | null; name: string | null; at: string | null; words: string | null } {
  const t = String(text ?? '').replace(/\r/g, '');
  const blocks = t.split(/\n(?=\s*(?:-{2,}\s*Original Message\s*-{2,}|From:\s))/i);
  const words = /\b(approved|i approve|approval granted|ok to pay|okay to pay|please (?:pay|process)|go ahead|kindly (?:pay|process)|sanctioned)\b/i;
  const ordered = [...blocks.filter(b => /From:\s/i.test(b)), ...blocks.filter(b => !/From:\s/i.test(b))];
  for (const b of ordered) {
    const body = b.replace(/^(\s*(?:-{2,}.*-{2,}\s*\n)?(?:From|Sent|Date|To|Cc|Subject):.*\n?)+/gim, '');
    const w = words.exec(body);
    if (!w) continue;
    const from = /From:\s*(?:"?([^"<\n]*?)"?\s*)?<?([\w.+-]+@[\w.-]+\.[a-z]{2,})>?/i.exec(b);
    const sent = /(?:Sent|Date):\s*(.+)/i.exec(b);
    const line = body.split('\n').map(x => x.trim()).find(x => words.test(x)) ?? w[0];
    let at: string | null = null;
    if (sent) { const d = new Date(sent[1].replace(/\s+at\s+/i, ' ').trim()); if (!isNaN(d.getTime())) at = d.toISOString(); }
    return { email: from?.[2]?.toLowerCase() ?? null, name: from?.[1]?.trim() || null, at, words: line.slice(0, 300) };
  }
  return { email: null, name: null, at: null, words: null };
}

export type OtvIn = { orgId: number; payeeName: string; online: boolean; account?: string | null; ifsc?: string | null; amount: number; purpose: string;
  docRef?: string | null; docDate?: string | null; approverEmail: string; approvedAt: string; approvalWords: string; gstOnBill?: boolean; tdsApplies?: boolean;
  bankCheck?: { done: boolean; nameAtBank?: string | null; note?: string | null } | null };
export type OtvCheck = { area: string; check: string; result: 'PASS' | 'WARN' | 'FAIL' | 'INFO'; message: string; owner: string };
const norm = (s: unknown) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const inr = (n: number) => `₹ ${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Who the payee is for the repeat rule: bank account + IFSC; online payments by payee name. */
export const payeeKey = (d: { online: boolean; account?: string | null; ifsc?: string | null; payeeName: string }) =>
  d.online || !d.account ? `NAME:${norm(d.payeeName)}` : `BANK:${String(d.ifsc ?? '').toUpperCase()}:${accountHash(String(d.account))}`;

export async function otvChecks(db: Q, d: OtvIn, o: { forwardedBy?: string | null; indexerId?: number | null; selfId?: number | null } = {}): Promise<{ checks: OtvCheck[]; apm: { id: number; full_name: string } | null; sameDay: number }> {
  const cfg = await otvCfg(db);
  const out: OtvCheck[] = [];
  const add = (check: string, result: OtvCheck['result'], message: string, owner = 'Indexer') => out.push({ area: 'One-time vendor', check, result, message, owner });
  if (!cfg.sites[String(d.orgId)]) add('Unit', 'FAIL', `No one-time supplier site for ${ouName(d.orgId)} (setting one_time_vendor.sites)`);
  if (d.payeeName.trim().length < 3) add('Payee', 'FAIL', 'Give the payee name');
  if (!d.online) {
    if (!/^[0-9]{9,18}$/.test(String(d.account ?? '').replace(/\s/g, ''))) add('Bank account', 'FAIL', 'Bank account of 9 - 18 digits (from the cancelled cheque or the mail)');
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(String(d.ifsc ?? '').toUpperCase())) add('IFSC', 'FAIL', 'IFSC of 11 characters (4 letters, 0, 6 letters / digits)');
    // design §3: penny drop through EY; until the connector is live AP checks by hand and the portal records it
    if (!d.bankCheck?.done) add('Bank account check', 'FAIL', 'Check the account holder name with the bank (penny drop / bank letter) and record it');
    else if (d.bankCheck.nameAtBank && norm(d.bankCheck.nameAtBank) !== norm(d.payeeName) && !norm(d.bankCheck.nameAtBank).includes(norm(d.payeeName)) && !norm(d.payeeName).includes(norm(d.bankCheck.nameAtBank)))
      add('Bank account check', 'FAIL', `Name at the bank "${d.bankCheck.nameAtBank}" is not the payee "${d.payeeName}": the payment is stopped`);
    else add('Bank account check', 'PASS', `Checked${d.bankCheck.nameAtBank ? `: name at the bank ${d.bankCheck.nameAtBank}` : ''}${d.bankCheck.note ? ` (${d.bankCheck.note})` : ''}`);
  } else add('Payment', 'INFO', `Online payment (government fee / portal): no bank details, payment method ${cfg.onlineMethod}; attach the receipt / challan`);
  if (!(d.amount > 0)) add('Amount', 'FAIL', 'Give the amount');
  else add('Limit per payment', d.amount <= cfg.limit + 0.005 ? 'PASS' : 'FAIL', d.amount <= cfg.limit + 0.005 ? `${inr(d.amount)} within ${inr(cfg.limit)}` : `${inr(d.amount)} is above ${inr(cfg.limit)}: a vendor code is needed (no exception)`);
  if (d.gstOnBill) add('No GST', 'FAIL', 'The bill shows GST: one-time payments carry no GST – a vendor code is needed');
  if (d.tdsApplies) add('No TDS', 'FAIL', 'TDS applies to this payee / purpose: a vendor code is needed (tax team to note)');
  else add('No TDS / no GST', 'INFO', 'Paid without TDS and without GST (one-time supplier 10649; tax team to note)');
  // approval read from the mail chain: the approver must be in the employee master
  const emp = d.approverEmail ? (await db.query(`SELECT code, name FROM employee WHERE lower(email)=lower($1) AND status='ACTIVE' LIMIT 1`, [d.approverEmail])).rows[0] : null;
  if (!d.approverEmail || !d.approvalWords?.trim()) add('Approval in the mail', 'FAIL', 'Give who approved, when and the approval words from the mail chain');
  else add('Approval in the mail', emp ? 'PASS' : 'FAIL', emp ? `${emp.name} (${emp.code}) approved${d.approvedAt ? ` on ${d.approvedAt.slice(0, 10)}` : ''}: "${d.approvalWords.slice(0, 120)}"` : `${d.approverEmail} is not in the employee master`);
  // repeat payee: 3 payments allowed, the 4th stopped
  const key = payeeKey(d);
  const prev = (await db.query(`SELECT i.portal_ref FROM invoice i WHERE i.otv->>'payeeKey' = $1 AND i.status NOT IN ('REJECTED','CANCELLED','DRAFT') AND i.id IS DISTINCT FROM $2 ORDER BY i.id`, [key, o.selfId ?? null])).rows;
  add('Same payee', prev.length < cfg.maxPerPayee ? (prev.length ? 'WARN' : 'PASS') : 'FAIL', prev.length < cfg.maxPerPayee
    ? `${prev.length ? `Paid ${prev.length} time(s) before (${prev.map(p => p.portal_ref).join(', ')}); ` : ''}payment ${prev.length + 1} of ${cfg.maxPerPayee} allowed to a one-time payee`
    : `Already paid ${prev.length} times (${prev.map(p => p.portal_ref).join(', ')}): from the ${cfg.maxPerPayee + 1}th payment a vendor code is needed`);
  // same day: the payee's payments of the day added up; above the limit the AP Manager approves or stops (the AP Manager approves anyway)
  const today = (await db.query(`SELECT COALESCE(sum(invoice_total),0) t FROM invoice WHERE otv->>'payeeKey'=$1 AND status NOT IN ('REJECTED','CANCELLED','DRAFT')
                                   AND (created_at AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date AND id IS DISTINCT FROM $2`, [key, o.selfId ?? null])).rows[0].t;
  const sameDay = Number(today) + Number(d.amount || 0);
  if (Number(today) > 0) add('Same payee today', sameDay > cfg.limit ? 'WARN' : 'PASS', `Payments to this payee today ${inr(sameDay)}${sameDay > cfg.limit ? `, above ${inr(cfg.limit)}: the AP Manager approves or stops it` : ''}`);
  // duplicate: same payee + amount + reference / date
  const dup = (await db.query(`SELECT portal_ref FROM invoice WHERE otv->>'payeeKey'=$1 AND abs(invoice_total-$2) < 1 AND (invoice_num=$3 OR invoice_date=$4::date)
                                 AND status NOT IN ('REJECTED','CANCELLED') AND id IS DISTINCT FROM $5 LIMIT 1`, [key, d.amount, d.docRef ?? '-', d.docDate || null, o.selfId ?? null])).rows[0];
  if (dup) add('Duplicate', 'WARN', `Same payee, amount and reference / date as ${dup.portal_ref}`);
  // sanction list: the payee name screened like a new supplier
  try {
    const { screenName } = await import('./sanctions.js');
    const subj = `OTV:${norm(d.payeeName)}`;
    await screenName(db, subj, d.payeeName, 'IN', 'One-time vendor payee');
    const open = (await db.query(`SELECT entry_name, status FROM sanction_hit WHERE subject=$1 AND status IN ('POSSIBLE','AWAITING_CFO','TRUE_MATCH')`, [subj])).rows;
    if (open.length) add('Sanction list', 'FAIL', `${open.some(h => h.status === 'TRUE_MATCH') ? 'True match' : 'Possible match'}: ${open.slice(0, 3).map(h => h.entry_name).join(', ')} – cleared in Sanction screening first`, 'AP Finance');
    else add('Sanction list', 'PASS', 'No match');
  } catch { add('Sanction list', 'WARN', 'Screening not available now: AP checks the payee by hand', 'AP Finance'); }
  // AP Manager of the unit approves: never the person who forwarded or indexed it
  const fwd = o.forwardedBy ? (await db.query(`SELECT id FROM app_user WHERE lower(login_id)=lower($1)`, [o.forwardedBy])).rows[0]?.id : null;
  const notIds = [Number(fwd ?? 0), Number(o.indexerId ?? 0)];
  let apm: { id: number; full_name: string } | null = null;
  for (const u of (await roleUsers(db, ['AP_MANAGER'], d.orgId)).filter(u => !notIds.includes(Number(u.id)))) { if (!apm || !(await isAway(db, u.id))) apm = { id: Number(u.id), full_name: u.full_name }; if (!(await isAway(db, u.id))) break; }
  add('AP Manager approval', apm ? 'INFO' : 'FAIL', apm ? `Approved by ${apm.full_name} (AP Manager of ${ouName(d.orgId)})` : `No AP Manager for ${ouName(d.orgId)} other than the person who forwarded or indexed it`);
  return { checks: out, apm, sameDay };
}
