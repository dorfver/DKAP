// v46h (Mitesh 01-Dec; Decision Log 3.36 v46h). All off until Admin switches them on at go-live (setting po_reminders).
// (5) PO leaving the portal: notice 30 and again 15 days before an open PO passes po_months from its PO date - buyer (one e-mail
//     listing their POs), supplier (one consolidated e-mail), AP (one summary per OU).
// (2) Reapproval: every Monday, one e-mail per buyer listing their POs under revision for more than 7 days; copy AP of the OU when
//     one of those POs has a portal bill waiting.
// (3) Closure: on the 1st of each month, one e-mail per buyer listing open POs of the last po_months that are older than noReceiptMonths
//     and had no receipt for noReceiptMonths (view V53, views v1.36a); the AP manager gets a summary per OU. Nothing is ever sent about
//     POs older than po_months - they are not on the portal at all (Mitesh 01-Dec 21:13, v46h1).
import type { Q } from '../db.js';
import type { OracleSource, Row } from './oracle.js';
import { audit } from './audit.js';
import { sendMail } from './mail.js';
import { leavesOn, poMonths } from './poAge.js';
import { UNDER_REVISION } from './po.js';

const ORGS = [722, 102, 1193, 1499, 1801];
const OU: Record<number, string> = { 722: 'Taloja', 102: 'Dadra', 1193: 'Dahej', 1499: 'Lote', 1801: 'Mundra' };
export type RemCfg = { ageNotice: { enabled: boolean; firstDays: number; secondDays: number }; reapproval: { enabled: boolean; weekday: number; minDays: number };
  closure: { enabled: boolean; dayOfMonth: number; noReceiptMonths: number }; hour: number };
export async function remCfg(db: Q): Promise<RemCfg> {
  const v = ((await db.query(`SELECT value FROM setting WHERE key='po_reminders'`)).rows[0]?.value ?? {}) as any;
  return { hour: Number(v.hour ?? 9),
    ageNotice: { enabled: !!v.ageNotice?.enabled, firstDays: Number(v.ageNotice?.firstDays ?? 30), secondDays: Number(v.ageNotice?.secondDays ?? 15) },
    reapproval: { enabled: !!v.reapproval?.enabled, weekday: Number(v.reapproval?.weekday ?? 1), minDays: Number(v.reapproval?.minDays ?? 7) },
    closure: { enabled: !!v.closure?.enabled, dayOfMonth: Number(v.closure?.dayOfMonth ?? 1), noReceiptMonths: Number(v.closure?.noReceiptMonths ?? 12) } };
}
const istNow = () => { const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', weekday: 'short', hour12: false }).formatToParts(new Date());
  const g = (t: string) => p.find(x => x.type === t)?.value ?? '';
  return { date: `${g('year')}-${g('month')}-${g('day')}`, day: Number(g('day')), hour: Number(g('hour')) % 24, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(g('weekday')) }; };
const dmy = (d: unknown) => { if (!d) return '—'; const x = new Date(d as string); return `${String(x.getDate()).padStart(2, '0')}-${String(x.getMonth() + 1).padStart(2, '0')}-${x.getFullYear()}`; };
const inr = (n: unknown) => `₹${Number(n ?? 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const ins = (ids: number[], p = 'p') => ({ sql: ids.map((_, i) => `:${p}${i}`).join(', '), b: Object.fromEntries(ids.map((x, i) => [`${p}${i}`, x])) });

async function once(db: Q, kind: string, period: string): Promise<boolean> {
  return !!(await db.query(`INSERT INTO po_reminder_run(kind, period) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING kind`, [kind, period])).rowCount;
}
async function buyerEmails(ora: OracleSource, agentIds: number[]): Promise<Map<number, string>> {
  const m = new Map<number, string>(); const ids = [...new Set(agentIds.filter(Boolean))];
  for (let i = 0; i < ids.length; i += 200) { const l = ins(ids.slice(i, i + 200), 'a');
    for (const r of await ora.select(`SELECT agent_id, email_address FROM apps.xxdk_ap_portal_po_buyer_v WHERE agent_id IN (${l.sql})`, l.b).catch(() => [] as Row[]))
      if (r.email_address) m.set(Number(r.agent_id), String(r.email_address).toLowerCase()); }
  return m;
}
async function roleMails(db: Q, role: string, org: number): Promise<string[]> {
  return (await db.query(`SELECT DISTINCT u.login_id FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code=$1
                           WHERE u.status='ACTIVE' AND (g.org_id IS NULL OR g.org_id=$2)`, [role, org])).rows.map(r => String(r.login_id));
}
async function totals(ora: OracleSource, org: number, ids: number[]): Promise<Map<number, Row>> {
  const m = new Map<number, Row>();
  for (let i = 0; i < ids.length; i += 100) { const part = ids.slice(i, i + 100);
    for (const r of await ora.select(`SELECT po_header_id, po_value, received_value, billed_value FROM apps.xxdk_ap_portal_po_tot_v WHERE org_id = :o AND po_header_id IN (${part.map(Number).join(', ')})`, { o: org }).catch(() => [] as Row[]))
      m.set(Number(r.po_header_id), r); }
  return m;
}

/** (5) Notices 30 / 15 days before an open PO leaves the portal. Returns e-mails sent. */
export async function ageNotices(db: Q, ora: OracleSource, cfg: RemCfg): Promise<number> {
  const months = await poMonths(db); let sent = 0;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const due: (Row & { stage: 'AGE1' | 'AGE2'; leaves: Date; tot?: Row })[] = [];
  for (const o of ORGS) {
    const rows = await ora.select(`SELECT po_header_id, org_id, po_number, po_date, vendor_id, vendor_name, agent_id, buyer_name, authorization_status FROM apps.xxdk_ap_portal_po_hdr_v
                                    WHERE org_id = :o AND po_date >= ADD_MONTHS(TRUNC(SYSDATE), -${months}) AND po_date < ADD_MONTHS(TRUNC(SYSDATE), -${months - 2})
                                      AND NVL(closed_code, 'OPEN') NOT IN ('CLOSED', 'FINALLY CLOSED') AND NVL(cancel_flag, 'N') = 'N'`, { o });
    const pick: typeof due = [];
    for (const r of rows) {
      const leaves = leavesOn(r.po_date, months); const days = Math.round((leaves.getTime() - today.getTime()) / 86_400_000);
      const stage = days <= cfg.ageNotice.secondDays ? 'AGE2' : days <= cfg.ageNotice.firstDays ? 'AGE1' : null;
      if (!stage || days < 0) continue;
      const done = (await db.query(`SELECT kind FROM po_notice WHERE po_header_id=$1`, [Number(r.po_header_id)])).rows.map(x => x.kind);
      if (done.includes(stage) || (stage === 'AGE1' && done.includes('AGE2'))) continue;
      pick.push({ ...r, stage, leaves });
    }
    const tot = await totals(ora, o, pick.map(p => Number(p.po_header_id)));
    for (const p of pick) due.push({ ...p, tot: tot.get(Number(p.po_header_id)) });
  }
  if (!due.length) return 0;
  const line = (p: typeof due[number]) => `- PO ${p.po_number} (${OU[Number(p.org_id)] ?? p.org_id}) dated ${dmy(p.po_date)}, leaves the portal on ${dmy(p.leaves)}`
    + (p.tot ? ` – ordered ${inr(p.tot.po_value)}, received ${inr(p.tot.received_value)}, billed ${inr(p.tot.billed_value)}` : '');
  // buyers: one e-mail each
  const mails = await buyerEmails(ora, due.map(p => Number(p.agent_id)));
  const byBuyer = new Map<string, typeof due>();
  for (const p of due) { const to = mails.get(Number(p.agent_id)); if (to) { if (!byBuyer.has(to)) byBuyer.set(to, []); byBuyer.get(to)!.push(p); } }
  for (const [to, list] of byBuyer) {
    await sendMail(db, to, `${list.length} open PO(s) leave the AP portal soon – please close or act`,
      `These purchase orders are still open in Oracle and will no longer show on the AP portal (suppliers cannot bill them there) from the date given:\n\n${list.map(line).join('\n')}\n\n`
      + 'Please finally close each PO in Oracle that is complete, or raise a new PO for any balance still to be supplied.\n');
    sent++;
  }
  // suppliers on the portal: one consolidated e-mail each
  const vendors = [...new Set(due.map(p => Number(p.vendor_id)))];
  const sup = (await db.query(`SELECT c.vendor_id, u.login_id FROM supplier_case c JOIN app_user u ON u.id=c.app_user_id WHERE c.vendor_id = ANY($1) AND c.status='ACTIVE' AND u.status='ACTIVE'`, [vendors])).rows;
  for (const s of sup) {
    // suppliers only hear of POs they could see (approved, or under revision after an approval) - OLD_PO_PRECHECK OP4: many open POs are incomplete / rejected
    const list = due.filter(p => Number(p.vendor_id) === Number(s.vendor_id) && (p.authorization_status === 'APPROVED' || UNDER_REVISION.includes(String(p.authorization_status))));
    if (!list.length) continue;
    await sendMail(db, s.login_id, `Dorf Ketal POs leaving the supplier portal soon`,
      `The following Dorf Ketal purchase orders will no longer be available on the supplier portal from the date given:\n\n${list.map(line).join('\n')}\n\n`
      + 'If you have supplied goods or services against them that are not yet invoiced, please submit your invoice on the portal before that date. After it, these POs cannot be billed through the portal.\n');
    sent++;
  }
  // AP: one summary per OU
  for (const o of ORGS) {
    const list = due.filter(p => Number(p.org_id) === o); if (!list.length) continue;
    for (const to of await roleMails(db, 'AP_FINANCE', o))
      await sendMail(db, to, `${OU[o]}: ${list.length} open PO(s) leave the AP portal soon`, `Open POs of ${OU[o]} that will no longer show on the AP portal (buyers and suppliers told):\n\n${list.map(p => `${line(p)} – buyer ${p.buyer_name ?? '—'}, supplier ${p.vendor_name ?? '—'}`).join('\n')}\n`);
    sent++;
  }
  for (const p of due) await db.query(`INSERT INTO po_notice(po_header_id, org_id, kind) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [Number(p.po_header_id), Number(p.org_id), p.stage]);
  await audit(db, { actorId: null, action: 'PO_AGE_NOTICES', entity: 'po_reminder', entityKey: 'age', newValue: { pos: due.length, emails: sent } });
  return sent;
}

/** (2) Monday: POs under revision for more than minDays, one e-mail per buyer; copy AP when a portal bill waits on one of them. */
export async function reapprovalReminders(db: Q, ora: OracleSource, cfg: RemCfg): Promise<number> {
  const months = await poMonths(db); let sent = 0;
  const all: Row[] = [];
  for (const o of ORGS) {
    const rows = await ora.select(`SELECT po_header_id, org_id, po_number, po_date, authorization_status, revision_num, agent_id, buyer_name, vendor_name FROM apps.xxdk_ap_portal_po_hdr_v
                                    WHERE org_id = :o AND po_date >= ADD_MONTHS(TRUNC(SYSDATE), -${months})
                                      AND authorization_status IN (${UNDER_REVISION.map(s => `'${s}'`).join(', ')})`, { o });
    if (!rows.length) continue;
    const ids = rows.map(r => Number(r.po_header_id));
    const last = new Map<number, Date>();
    for (let i = 0; i < ids.length; i += 200) { const l = ins(ids.slice(i, i + 200));
      for (const r of await ora.select(`SELECT po_header_id, MAX(po_last_update_date) AS changed FROM apps.xxdk_ap_portal_po_v WHERE org_id = :o AND po_header_id IN (${l.sql}) GROUP BY po_header_id`, { o, ...l.b }).catch(() => [] as Row[]))
        last.set(Number(r.po_header_id), r.changed as Date); }
    for (const r of rows) {
      const since = last.get(Number(r.po_header_id)); const days = since ? Math.floor((Date.now() - new Date(since).getTime()) / 86_400_000) : null;
      if (days == null || days >= cfg.reapproval.minDays) all.push({ ...r, days });
    }
  }
  if (!all.length) return 0;
  const bills = new Set((await db.query(`SELECT DISTINCT po_header_id FROM invoice WHERE kind='PO' AND status='AP_REVIEW' AND po_header_id = ANY($1)`, [all.map(r => Number(r.po_header_id))])).rows.map(r => Number(r.po_header_id)));
  const mails = await buyerEmails(ora, all.map(r => Number(r.agent_id)));
  const by = new Map<string, Row[]>();
  for (const r of all) { const to = mails.get(Number(r.agent_id)); if (to) { if (!by.has(to)) by.set(to, []); by.get(to)!.push(r); } }
  for (const [to, list] of by) {
    const body = `These purchase orders are waiting for reapproval in Oracle:\n\n`
      + list.map(r => `- PO ${r.po_number} (${OU[Number(r.org_id)] ?? r.org_id}), ${String(r.authorization_status).toLowerCase()}, revision ${r.revision_num}`
        + `${r.days != null ? `, last changed ${r.days} days ago` : ''}${bills.has(Number(r.po_header_id)) ? ' – a supplier bill waits with Accounts Payable for it' : ''}`).join('\n')
      + `\n\nUntil a PO is approved again the supplier sees the last approved revision and cannot submit invoices against it, and Accounts Payable cannot release its bills. Please complete the approval (or cancel the revision).\n`;
    await sendMail(db, to, `${list.length} PO(s) waiting for reapproval`, body); sent++;
    // copy AP of the OU for POs with a bill waiting
    for (const o of [...new Set(list.filter(r => bills.has(Number(r.po_header_id))).map(r => Number(r.org_id)))])
      for (const ap of await roleMails(db, 'AP_FINANCE', o)) { await sendMail(db, ap, `Copy: ${to} – PO(s) waiting for reapproval with bills on hold (${OU[o]})`, body); sent++; }
  }
  await audit(db, { actorId: null, action: 'PO_REAPPROVAL_REMINDERS', entity: 'po_reminder', entityKey: 'reapproval', newValue: { pos: all.length, buyers: by.size } });
  return sent;
}

/** (3) 1st of the month: open POs older than po_months and POs with no receipt for noReceiptMonths (V53), per buyer; AP manager summary per OU. */
export async function closureReminders(db: Q, ora: OracleSource, cfg: RemCfg): Promise<number> {
  const months = await poMonths(db); let sent = 0;
  let rows: Row[] = [];
  try { rows = await ora.select(`SELECT * FROM apps.xxdk_ap_portal_po_old_v WHERE org_id IN (722, 102, 1193, 1499, 1801)
                                  AND po_date >= ADD_MONTHS(TRUNC(SYSDATE), -${months}) AND po_date < ADD_MONTHS(TRUNC(SYSDATE), -${cfg.closure.noReceiptMonths})
                                  AND (last_receipt IS NULL OR last_receipt < ADD_MONTHS(TRUNC(SYSDATE), -${cfg.closure.noReceiptMonths}))`); }
  catch { return 0; }                                   // views v1.36 not run yet
  if (!rows.length) return 0;
  const why = (r: Row) => r.last_receipt ? `no receipt for ${cfg.closure.noReceiptMonths} months` : 'nothing received yet';
  const line = (r: Row) => `- PO ${r.po_number} (${OU[Number(r.org_id)] ?? r.org_id}) dated ${dmy(r.po_date)}, ${r.vendor_name ?? ''}: ordered ${inr(r.ordered_value)}, received ${inr(r.received_value)}, billed ${inr(r.billed_value)}, last receipt ${dmy(r.last_receipt)} – ${why(r)}`;
  const mails = await buyerEmails(ora, rows.map(r => Number(r.agent_id)));
  const by = new Map<string, Row[]>();
  for (const r of rows) { const to = mails.get(Number(r.agent_id)); if (to) { if (!by.has(to)) by.set(to, []); by.get(to)!.push(r); } }
  for (const [to, list] of by) {
    await sendMail(db, to, `${list.length} open PO(s) to close in Oracle`, `These purchase orders are still open in Oracle:\n\n${list.slice(0, 300).map(line).join('\n')}${list.length > 300 ? `\n… and ${list.length - 300} more` : ''}\n\n`
      + 'Please finally close each PO that is complete, or tell Accounts Payable why it must stay open.\n'); sent++;
  }
  for (const o of ORGS) {
    const list = rows.filter(r => Number(r.org_id) === o); if (!list.length) continue;
    const buyers = new Map<string, number>(); for (const r of list) buyers.set(String(r.buyer_name ?? r.agent_id ?? '—'), (buyers.get(String(r.buyer_name ?? r.agent_id ?? '—')) ?? 0) + 1);
    for (const to of await roleMails(db, 'AP_MANAGER', o))
      await sendMail(db, to, `${OU[o]}: ${list.length} open PO(s) to close`, `Open POs of ${OU[o]} (last ${months} months) with no receipt for ${cfg.closure.noReceiptMonths} months, per buyer:\n\n`
        + [...buyers].sort((a, b) => b[1] - a[1]).map(([b, n]) => `- ${b}: ${n}`).join('\n') + '\n\nEach buyer received the list of their POs.\n');
    sent++;
  }
  await audit(db, { actorId: null, action: 'PO_CLOSURE_REMINDERS', entity: 'po_reminder', entityKey: 'closure', newValue: { pos: rows.length, buyers: by.size } });
  return sent;
}

/** Hourly: runs what is due (IST), each once per day / week / month. */
export async function poReminderTick(db: Q, ora: OracleSource): Promise<string[]> {
  const cfg = await remCfg(db); const n = istNow(); const out: string[] = [];
  if (n.hour < cfg.hour) return out;
  if (cfg.ageNotice.enabled && await once(db, 'AGE', n.date)) out.push(`age notices ${await ageNotices(db, ora, cfg)}`);
  if (cfg.reapproval.enabled && n.dow === cfg.reapproval.weekday && await once(db, 'REAPPROVAL', n.date)) out.push(`reapproval ${await reapprovalReminders(db, ora, cfg)}`);
  if (cfg.closure.enabled && n.day === cfg.closure.dayOfMonth && await once(db, 'CLOSURE', n.date)) out.push(`closure ${await closureReminders(db, ora, cfg)}`);
  return out;
}
