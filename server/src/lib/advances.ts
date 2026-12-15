// v47 advances (Decision Log 3.49 - 3.53, D32):
//  * v47a (Decision Log 3.60, Mitesh 07-Dec 13:20 / 13:44): the portal does NOT apply advances (phase 2). Once the Oracle invoice of
//    a bill is validated, AP sees the supplier's open advances in the OU (read-only, with the suggested order: a PO advance first on
//    bills of its own PO, its balance on the supplier's other PO bills, other advances on any bill) and the applications Oracle shows
//    (V55); My work reminds the AP user to apply them in the Invoice Workbench until Oracle shows one, or AP marks "Not needed".
//  * repeat advances: every request has an expected invoice date; a request while another advance of the supplier is past its date
//    goes to the AP Manager and then the AVP / VP Finance after the requester's approver. Advances paid before the portal count
//    with prepayment date + 120 days (setting advance_control). Reminders 7 days before, on the date, weekly; escalation after 30 days.
//  * closing without an invoice: refund, write-off or debit note, approved by the AP Manager.
//  * v47b (Decision Log 3.64, Mitesh 07-Dec 14:29): advances paid before the portal (about 1,584 already past prepayment date + 120 days
//    on EBS_TEST) get no individual mails (none to AP, none to the supplier); instead one consolidated mail a week to each AP Manager
//    with all the suppliers' overdue old advances of the AP Manager's OUs (summary per supplier + CSV of every advance).
import type { Q } from '../db.js';
import { pool, tx } from '../db.js';
import { audit } from './audit.js';
import { sendMail } from './mail.js';
import { dmy, xlsxAttachment } from './mailText.js';
import { reportingManager, roleUsers, isAway } from './work.js';
import { ouName } from './ou.js';

const inr = (n: unknown) => '₹' + Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const iso = (d: unknown) => d == null ? null : d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);
const IST = 330 * 60_000;
export const todayIst = (now = new Date()) => new Date(now.getTime() + IST).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const daysBetween = (a: string, b: string) => Math.round((new Date(b + 'T00:00:00Z').getTime() - new Date(a + 'T00:00:00Z').getTime()) / 86_400_000);

export async function advanceCfg(db: Q) {
  const v = ((await db.query(`SELECT value FROM setting WHERE key='advance_control'`)).rows[0]?.value ?? {}) as Record<string, number>;
  return { oldAdvanceDays: Number(v.oldAdvanceDays ?? 120), remindBeforeDays: Number(v.remindBeforeDays ?? 7), escalateAfterDays: Number(v.escalateAfterDays ?? 30),
    oldDigestWeekday: Number(v.oldDigestWeekday ?? 1) };   // v47b: 0 Sunday … 6 Saturday (IST); 1 = Monday
}

export type OpenAdvance = {
  prepayInvoiceId: number; prepayNum: string; orgId: number; vendorId: number; glDate: string | null; amount: number; leftInOracle: number;
  pending: number; left: number; advanceId: number | null; portalRef: string | null; poNumber: string | null; againstKind: string | null;
  expectedDate: string | null; expectedFrom: 'REQUEST' | 'OLD_ADVANCE'; requesterId: number | null; closed: number;
};

/** Open advances of a supplier (Oracle vendor id): Oracle's open prepayments (V56) less applications the portal has asked for and
 *  Oracle does not show yet, and less approved closings. Optionally one OU. */
export async function openAdvances(db: Q, vendorId: number, orgId?: number | null): Promise<OpenAdvance[]> {
  const cfg = await advanceCfg(db);
  const rows = (await db.query(`SELECT o.*, i.id AS adv_id, i.portal_ref, i.po_number, i.against_kind, i.expected_invoice_date, i.created_by_dk,
        (SELECT COALESCE(sum(a.amount),0) FROM advance_application a WHERE a.prepay_invoice_id=o.invoice_id AND a.status IN ('APPLYING','APPLIED','MANUAL')) AS pending,
        (SELECT COALESCE(sum(x.amount),0) FROM advance_close x WHERE x.prepay_invoice_id=o.invoice_id AND x.status='APPROVED') AS closed
      FROM ora_open_prepay o LEFT JOIN invoice i ON i.kind='ADVANCE' AND i.oracle_invoice_id=o.invoice_id
     WHERE o.vendor_id=$1 AND ($2::int IS NULL OR o.org_id=$2) ORDER BY o.gl_date NULLS LAST, o.invoice_id`, [vendorId, orgId ?? null])).rows;
  return rows.map(r => {
    const leftInOracle = Number(r.left_to_apply ?? 0), pending = Number(r.pending), closed = Number(r.closed);
    const gl = iso(r.gl_date);
    const exp = iso(r.expected_invoice_date) ?? (gl ? addDays(gl, cfg.oldAdvanceDays) : null);
    return { prepayInvoiceId: Number(r.invoice_id), prepayNum: String(r.invoice_num), orgId: Number(r.org_id), vendorId: Number(r.vendor_id), glDate: gl,
      amount: Number(r.invoice_amount ?? 0), leftInOracle, pending, closed, left: Math.max(0, Math.round((leftInOracle - pending - closed) * 100) / 100),
      advanceId: r.adv_id ? Number(r.adv_id) : null, portalRef: r.portal_ref ?? null, poNumber: r.po_number ?? null, againstKind: r.against_kind ?? null,
      expectedDate: exp, expectedFrom: r.expected_invoice_date ? 'REQUEST' as const : 'OLD_ADVANCE' as const, requesterId: r.created_by_dk ? Number(r.created_by_dk) : null };
  }).filter(a => a.left > 0.004);
}

/** Advances of the supplier past their expected invoice date (all OUs): what blocks a new request without the extra approvals. */
export async function overdueAdvances(db: Q, vendorId: number, today = todayIst()) {
  return (await openAdvances(db, vendorId)).filter(a => a.expectedDate && a.expectedDate < today)
    .map(a => ({ ...a, daysOverdue: daysBetween(a.expectedDate!, today) }));
}

/** Oracle invoices a portal bill stands for: its own, or for a PO bill the ERS invoice(s) linked to it. */
export async function oracleInvoicesOf(db: Q, inv: any): Promise<number[]> {
  if (inv.kind === 'PO') {
    const e = (await db.query(`SELECT ers_invoice_id FROM po_ers_link WHERE invoice_id=$1 AND active ORDER BY ers_invoice_id`, [inv.id])).rows.map(r => Number(r.ers_invoice_id));
    if (e.length) return e;
  }
  return inv.oracle_invoice_id ? [Number(inv.oracle_invoice_id)] : [];
}

export type Target = { oracleInvoiceId: number; invoiceNum: string; remaining: number; validated: boolean; paid: boolean; dueDate: string | null };
async function targetsOf(db: Q, inv: any): Promise<Target[]> {
  const ids = await oracleInvoicesOf(db, inv);
  if (!ids.length) return [];
  return (await db.query(`SELECT invoice_id, invoice_num, amount_remaining, validation_status, payment_status_flag, first_due_date, cancelled_date FROM ora_invoice WHERE invoice_id = ANY($1)`, [ids])).rows
    .filter(r => !r.cancelled_date)
    .map(r => ({ oracleInvoiceId: Number(r.invoice_id), invoiceNum: r.invoice_num, remaining: Number(r.amount_remaining ?? 0),
      validated: ['APPROVED', 'AVAILABLE'].includes(String(r.validation_status ?? '')), paid: r.payment_status_flag === 'Y', dueDate: iso(r.first_due_date) }));
}

/** Suggested split of the open advances over the bill's Oracle invoice(s) (3.52). */
export function suggest(bill: { kind: string; poNumber: string | null }, targets: Target[], advances: OpenAdvance[]) {
  const left = new Map(advances.map(a => [a.prepayInvoiceId, a.left]));
  const out: { oracleInvoiceId: number; prepayInvoiceId: number; amount: number; why: string }[] = [];
  const usable = (a: OpenAdvance) => {
    if (a.againstKind === 'PO' && a.poNumber) {
      if (bill.kind === 'PO' && bill.poNumber === a.poNumber) return 1;                 // its own PO first
      if (bill.kind === 'PO') return 2;                                                // its balance on the supplier's other PO bills
      return 0;                                                                        // a PO advance is not suggested on a non-PO bill
    }
    return 3;                                                                          // non-PO / agreement / paid before the portal
  };
  const order = [...advances].filter(a => usable(a) > 0).sort((x, y) => usable(x) - usable(y) || String(x.glDate).localeCompare(String(y.glDate)));
  for (const t of targets.filter(t => t.validated && !t.paid && t.remaining > 0.004)) {
    let room = t.remaining;
    for (const a of order) {
      const l = left.get(a.prepayInvoiceId) ?? 0; if (l <= 0.004 || room <= 0.004) continue;
      const amt = Math.round(Math.min(l, room) * 100) / 100;
      out.push({ oracleInvoiceId: t.oracleInvoiceId, prepayInvoiceId: a.prepayInvoiceId, amount: amt,
        why: usable(a) === 1 ? `Advance on PO ${a.poNumber}` : usable(a) === 2 ? `Balance of the advance on PO ${a.poNumber}` : a.advanceId ? 'Advance of this supplier' : 'Advance paid before the portal' });
      left.set(a.prepayInvoiceId, l - amt); room -= amt;
    }
  }
  return out;
}

/** What the bill page shows (read-only, v47a): Oracle invoice(s), open advances in the suggested order, applications Oracle shows. */
export async function advanceView(db: Q, invoiceId: number) {
  const inv = (await db.query(`SELECT i.*, c.vendor_id FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1`, [invoiceId])).rows[0];
  if (!inv || inv.kind === 'ADVANCE' || inv.kind === 'LD' || inv.doc_type === 'Credit Note') return null;
  const ids = await oracleInvoicesOf(db, inv);
  const applied = ids.length ? (await db.query(`SELECT a.invoice_id, a.line_number, a.prepay_invoice_id, -a.amount AS amount, a.ora_created,
        COALESCE(o.invoice_num, oi.invoice_num) AS prepay_num
      FROM ora_prepay_appl a LEFT JOIN ora_open_prepay o ON o.invoice_id=a.prepay_invoice_id LEFT JOIN ora_invoice oi ON oi.invoice_id=a.prepay_invoice_id
     WHERE a.invoice_id = ANY($1) AND COALESCE(a.cancelled_flag,'N')<>'Y' ORDER BY a.invoice_id, a.line_number`, [ids])).rows
    .map(a => ({ oracleInvoiceId: Number(a.invoice_id), line: Number(a.line_number), prepayInvoiceId: Number(a.prepay_invoice_id), prepayNum: a.prepay_num ?? String(a.prepay_invoice_id),
      amount: Number(a.amount), at: a.ora_created })) : [];
  const decision = inv.adv_decision ? { kind: inv.adv_decision, note: inv.adv_decision_note, at: inv.adv_decision_at } : null;
  if (inv.status !== 'IN_ORACLE' || !inv.vendor_id) return { ready: false, why: 'Shown once the bill is in Oracle', targets: [], advances: [], suggestion: [], applied, decision };
  const targets = await targetsOf(db, inv);
  const advances = await openAdvances(db, Number(inv.vendor_id), Number(inv.org_id));
  const ready = targets.some(t => t.validated && !t.paid && t.remaining > 0.004);
  return { ready, why: ready ? null : targets.length ? 'The Oracle invoice is not validated yet, or is already paid' : 'The Oracle invoice is not in the read-back yet',
    targets, advances, suggestion: ready ? suggest({ kind: inv.kind, poNumber: inv.po_number }, targets, advances) : [], applied, decision };
}

const bad = (m: string) => Object.assign(new Error(m), { statusCode: 400 });

/** v47a: AP says the open advances need not be applied on this bill (with the reason): the My work reminder closes. */
export async function notNow(invoiceId: number, note: string, by: number, ip?: string) {
  await pool.query(`UPDATE invoice SET adv_decision='NOT_NOW', adv_decision_note=$2, adv_decision_by=$3, adv_decision_at=now() WHERE id=$1`, [invoiceId, note, by]);
  await audit(pool, { actorId: by, action: 'ADVANCE_NOT_APPLIED', entity: 'invoice', entityKey: String(invoiceId), newValue: { note }, ip });
}

/** Read-back: an application Oracle shows (V55, not cancelled, enough on that prepayment and invoice) is CONFIRMED. */
export async function confirmApplications(db: Q) {
  let n = 0;
  for (const a of (await db.query(`SELECT * FROM advance_application WHERE status IN ('APPLYING','APPLIED','MANUAL','FAILED') ORDER BY id`)).rows) {
    const seen = Number((await db.query(`SELECT COALESCE(-sum(amount),0) AS s FROM ora_prepay_appl WHERE invoice_id=$1 AND prepay_invoice_id=$2 AND COALESCE(cancelled_flag,'N')<>'Y'`,
      [a.oracle_invoice_id, a.prepay_invoice_id])).rows[0].s);
    const before = Number((await db.query(`SELECT COALESCE(sum(amount),0) AS s FROM advance_application WHERE oracle_invoice_id=$1 AND prepay_invoice_id=$2 AND status='CONFIRMED'`,
      [a.oracle_invoice_id, a.prepay_invoice_id])).rows[0].s);
    if (seen + 0.005 >= before + Number(a.amount)) {
      await db.query(`UPDATE advance_application SET status='CONFIRMED', confirmed_at=now(), updated_at=now() WHERE id=$1`, [a.id]);
      await audit(db, { actorId: null, action: 'ADVANCE_APPLICATION_CONFIRMED', entity: 'invoice', entityKey: String(a.invoice_id), newValue: { application: a.ref, amount: Number(a.amount), seenInOracle: seen } });
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- repeat-advance control (3.50 / 3.51 / 3.53)
/** First user of a role for the OU who is not away (AP Manager, AVP / VP Finance). */
export async function roleApprover(db: Q, role: string, orgId: number | null) {
  for (const u of await roleUsers(db, [role], orgId)) if (!(await isAway(db, u.id))) return u;
  return (await roleUsers(db, [role], orgId))[0] ?? null;
}

// ---------------------------------------------------------------- reminders, escalation, monthly ageing
/** Daily: 7 days before the expected invoice date, on the date, then every 7 days; after 30 days overdue the AP Manager.
 *  To the requester (portal advances) and the supplier's portal contact; old advances only to AP (no requester). */
export async function advanceReminderTick(db: Q, now = new Date()) {
  const cfg = await advanceCfg(db); const today = todayIst(now); let n = 0;
  const vendors = (await db.query(`SELECT DISTINCT vendor_id FROM ora_open_prepay WHERE left_to_apply > 0`)).rows.map(r => Number(r.vendor_id));
  const once = async (pp: number, kind: string) => (await db.query(`INSERT INTO advance_reminder(prepay_invoice_id, kind) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1`, [pp, kind])).rowCount! > 0;
  for (const v of vendors) {
    const sup = (await db.query(`SELECT c.legal_name, c.contact_email, u.login_id FROM supplier_case c LEFT JOIN app_user u ON u.id=c.app_user_id AND u.status='ACTIVE'
                                  WHERE c.vendor_id=$1 ORDER BY c.id DESC LIMIT 1`, [v])).rows[0];
    for (const a of await openAdvances(db, v)) {
      if (!a.expectedDate) continue;
      if (a.expectedFrom === 'OLD_ADVANCE') continue;   // v47b (3.64): old advances only in the weekly consolidated mail
      const d = daysBetween(today, a.expectedDate);   // > 0 before, 0 on the date, < 0 overdue
      let kind: string | null = null;
      if (d <= cfg.remindBeforeDays && d > 0) kind = 'BEFORE';
      else if (d === 0) kind = 'ON_DATE';
      else if (d < 0 && (-d) % 7 === 0) kind = `WEEK:${-d / 7}`;
      const esc = d < 0 && -d >= cfg.escalateAfterDays;
      const who = a.requesterId ? (await db.query(`SELECT login_id, full_name FROM app_user WHERE id=$1 AND status='ACTIVE'`, [a.requesterId])).rows[0] : null;
      const what = `Advance ${a.portalRef ?? a.prepayNum} (${ouName(a.orgId)}) to ${sup?.legal_name ?? `supplier ${a.vendorId}`}: ${inr(a.left)} not yet covered by an invoice`;
      if (kind && await once(a.prepayInvoiceId, kind)) {
        const when = d > 0 ? `is expected by ${a.expectedDate}` : d === 0 ? `is expected today (${a.expectedDate})` : `was expected by ${a.expectedDate} (${-d} days ago)`;
        if (who) await sendMail(db, who.login_id, `Advance: invoice ${d >= 0 ? 'due' : 'overdue'} – ${sup?.legal_name ?? a.prepayNum}`, `${what}. The supplier's invoice ${when}. Ask the supplier to submit it on the portal; a new advance to this supplier needs the AP Manager and the AVP / VP Finance while this one is overdue.`);
        const to = sup?.login_id ?? sup?.contact_email;
        if (to) await sendMail(db, to, `Dorf Ketal advance ${a.prepayNum}: invoice ${d >= 0 ? 'due by' : 'overdue since'} ${a.expectedDate}`,
          `Dear ${sup.legal_name},\n\nDorf Ketal paid you an advance (${a.prepayNum}, ${ouName(a.orgId)}); ${inr(a.left)} of it is not yet covered by your invoice. Your invoice ${when}. Please submit it on the Dorf Ketal supplier portal (Invoices › Submit invoice).`);   // v48e: "Regards / Dorf Ketal" added by sendMail (4.19) – no second sign-off
        n++;
      }
      if (esc && await once(a.prepayInvoiceId, 'ESC30')) {
        for (const m of await roleUsers(db, ['AP_MANAGER'], a.orgId))
          await sendMail(db, m.login_id, `Advance overdue ${-d} days – ${sup?.legal_name ?? a.prepayNum}`, `${what}. The invoice was expected by ${a.expectedDate} (${-d} days ago)${who ? `; requested by ${who.full_name}` : ''}. Close it by an invoice, a refund, a write-off or a debit note (Advances › Advance ledger & ageing).`);
        if (who && a.requesterId) { const rm = await reportingManager(db, a.requesterId); if (rm) await sendMail(db, rm.email, `Advance overdue ${-d} days – ${sup?.legal_name ?? a.prepayNum}`, `${what}. Requested by ${who.full_name}; the invoice was expected by ${a.expectedDate}.`); }
        n++;
      }
    }
  }
  n += await oldAdvanceDigest(db, now);
  // monthly ageing to the AP Managers on the 1st (3.53)
  const month = today.slice(0, 7);
  if (today.endsWith('-01') && (await db.query(`INSERT INTO advance_reminder(prepay_invoice_id, kind) VALUES (0, $1) ON CONFLICT DO NOTHING RETURNING 1`, [`MONTHLY:${month}`])).rowCount) {
    const ag = await ageing(db);
    const text = ag.buckets.map(b => `${b.label}: ${b.count} advance(s), ${inr(b.amount)}`).join('\n');
    // v48d (4.19 E67: an Excel report with all the details)
    const xl = await xlsxAttachment(`DK_open_advances_ageing_${month}.xlsx`, 'Open advances', ['Unit', 'Oracle supplier id', 'Prepayment', 'Prepayment GL date', 'Expected invoice date', 'Days past the date', 'Left to apply (INR)'],
      ag.advances.map(a => [ouName(a.orgId), a.vendorId, a.prepayNum, dmy(a.glDate), dmy(a.expectedDate), a.daysOverdue, Number(a.left.toFixed(2))]));
    for (const m of await roleUsers(db, ['AP_MANAGER'], null)) await sendMail(db, m.login_id, `Open advances – ageing ${month}`, `Open advances by days past the expected invoice date:\n${text}\n\nEvery advance is in the attached Excel file (Advances › Advance ledger & ageing).`, false, [xl]);
    n++;
  }
  return n;
}

/** v47b (3.64): once a week (setting advance_control.oldDigestWeekday, Monday by default) one mail to each AP Manager with every
 *  overdue advance paid before the portal in the AP Manager's OUs: totals per OU, the 25 largest suppliers, and a CSV of every advance. */
export async function oldAdvanceDigest(db: Q, now = new Date()) {
  const cfg = await advanceCfg(db); const today = todayIst(now);
  if (new Date(today + 'T00:00:00Z').getUTCDay() !== cfg.oldDigestWeekday) return 0;
  const old = (await ageing(db, [null], today)).advances.filter(a => a.expectedFrom === 'OLD_ADVANCE' && a.daysOverdue > 0);
  if (!old.length) return 0;
  const names = new Map((await db.query(`SELECT DISTINCT ON (vendor_id) vendor_id, legal_name FROM supplier_case WHERE vendor_id IS NOT NULL ORDER BY vendor_id, id DESC`)).rows.map(r => [Number(r.vendor_id), String(r.legal_name)]));
  const oraNames = new Map((await db.query(`SELECT (attrs->>'vendorId')::bigint AS v, meaning FROM lov_value WHERE set_code='oracle_supplier'`)).rows.map(r => [Number(r.v), String(r.meaning)]));
  const nameOf = (v: number) => names.get(v) ?? oraNames.get(v) ?? `Oracle supplier ${v}`;
  const managers = (await db.query(`SELECT u.id, u.login_id, array_agg(g.org_id) AS orgs FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code='AP_MANAGER'
                                     WHERE u.status='ACTIVE' GROUP BY u.id, u.login_id ORDER BY u.id`)).rows;
  let n = 0;
  for (const m of managers) {
    const orgs = (m.orgs as (number | null)[]).map(o => o == null ? null : Number(o));
    const mine = old.filter(a => orgs.includes(null) || orgs.includes(a.orgId));
    if (!mine.length) continue;
    if (!(await db.query(`INSERT INTO advance_reminder(prepay_invoice_id, kind) VALUES (0, $1) ON CONFLICT DO NOTHING RETURNING 1`, [`OLDDIGEST:${today}:${m.id}`])).rowCount) continue;
    const total = mine.reduce((s, a) => s + a.left, 0);
    const perOu = [...new Set(mine.map(a => a.orgId))].sort((x, y) => x - y).map(o => { const x = mine.filter(a => a.orgId === o); return `${ouName(o)}: ${x.length} advance(s), ${inr(x.reduce((s, a) => s + a.left, 0))}`; });
    const bySup = new Map<string, { count: number; left: number; oldest: number }>();
    for (const a of mine) { const k = `${nameOf(a.vendorId)} (${ouName(a.orgId)})`; const e = bySup.get(k) ?? { count: 0, left: 0, oldest: 0 }; e.count++; e.left += a.left; e.oldest = Math.max(e.oldest, a.daysOverdue); bySup.set(k, e); }
    const top = [...bySup.entries()].sort((x, y) => y[1].left - x[1].left).slice(0, 25).map(([k, e]) => `${k}: ${e.count} advance(s), ${inr(e.left)}, oldest ${e.oldest} days past the date`);
    await sendMail(db, m.login_id, `Old advances past their date – ${mine.length} advance(s), ${inr(total)} (${today})`,
      `Advances paid before the portal, ${cfg.oldAdvanceDays} days after the prepayment date and still not covered by an invoice, in your units. `
      + `These suppliers are not mailed one by one.\n\nBy unit:\n${perOu.join('\n')}\n\nLargest ${top.length} of ${bySup.size} supplier(s):\n${top.join('\n')}\n\n`
      + `Every advance is in the attached Excel file. Close them by an invoice, a refund, a write-off or a debit note (Advances › Advance ledger & ageing).`,
      false, [await xlsxAttachment(`DK_old_advances_${today}.xlsx`, 'Old advances', ['Unit', 'Supplier', 'Oracle supplier id', 'Prepayment', 'Prepayment GL date', 'Expected invoice date', 'Days past the date', 'Left to apply (INR)'],
        mine.sort((x, y) => x.orgId - y.orgId || nameOf(x.vendorId).localeCompare(nameOf(y.vendorId)) || y.daysOverdue - x.daysOverdue)
          .map(a => [ouName(a.orgId), nameOf(a.vendorId), a.vendorId, a.prepayNum, dmy(a.glDate), dmy(a.expectedDate), a.daysOverdue, Number(a.left.toFixed(2))]))]);   // v48d (4.19 E68: xlsx, not CSV)
    n++;
  }
  return n;
}

/** Ageing of the open advances by days past the expected invoice date. */
export async function ageing(db: Q, orgs: (number | null)[] = [null], today = todayIst()) {
  const vendors = (await db.query(`SELECT DISTINCT vendor_id FROM ora_open_prepay WHERE left_to_apply > 0`)).rows.map(r => Number(r.vendor_id));
  const all: (OpenAdvance & { daysOverdue: number })[] = [];
  for (const v of vendors) for (const a of await openAdvances(db, v)) if (orgs.includes(null) || orgs.includes(a.orgId)) all.push({ ...a, daysOverdue: a.expectedDate ? daysBetween(a.expectedDate, today) : 0 });
  const B = [['Not yet due', -1e9, 0], ['1–30 days', 1, 30], ['31–60 days', 31, 60], ['61–90 days', 61, 90], ['91–180 days', 91, 180], ['Over 180 days', 181, 1e9]] as const;
  return { advances: all, buckets: B.map(([label, lo, hi]) => { const x = all.filter(a => a.daysOverdue >= lo && a.daysOverdue <= hi); return { label, count: x.length, amount: Math.round(x.reduce((s, a) => s + a.left, 0) * 100) / 100 }; }) };
}

// ---------------------------------------------------------------- closing without an invoice (3.53)
export async function requestClose(d: { prepayInvoiceId: number; how: string; amount: number; docRef?: string | null; note: string }, by: number, ip?: string) {
  const o = (await pool.query(`SELECT * FROM ora_open_prepay WHERE invoice_id=$1`, [d.prepayInvoiceId])).rows[0];
  if (!o) throw bad('Not an open advance in Oracle');
  const a = (await openAdvances(pool, Number(o.vendor_id), Number(o.org_id))).find(x => x.prepayInvoiceId === d.prepayInvoiceId);
  if (!a || d.amount > a.left + 0.005) throw bad(`At most ${inr(a?.left ?? 0)} is open on this advance`);
  if ((await pool.query(`SELECT 1 FROM advance_close WHERE prepay_invoice_id=$1 AND status='PENDING'`, [d.prepayInvoiceId])).rowCount) throw bad('A closing of this advance already waits for the AP Manager');
  const r = (await pool.query(`INSERT INTO advance_close(prepay_invoice_id, org_id, advance_id, how, amount, doc_ref, note, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [d.prepayInvoiceId, o.org_id, a.advanceId, d.how, d.amount, d.docRef ?? null, d.note, by])).rows[0];
  await audit(pool, { actorId: by, action: 'ADVANCE_CLOSE_REQUESTED', entity: 'advance_close', entityKey: r.ref, newValue: { prepayment: a.prepayNum, how: d.how, amount: d.amount, docRef: d.docRef, note: d.note }, ip });
  for (const m of await roleUsers(pool, ['AP_MANAGER'], Number(o.org_id))) if (m.id !== by)
    await sendMail(pool, m.login_id, `Advance closing to approve: ${a.prepayNum}`, `${d.how.replace('_', '-').toLowerCase()} of ${inr(d.amount)} on advance ${a.prepayNum} (${ouName(o.org_id)}): ${d.note}. Advances › Advance ledger & ageing.`);
  return r;
}
export async function decideClose(id: number, approve: boolean, note: string | null, by: number, ip?: string) {
  const r = (await pool.query(`SELECT * FROM advance_close WHERE id=$1`, [id])).rows[0];
  if (!r || r.status !== 'PENDING') throw bad('Nothing pending with this id');
  if (Number(r.requested_by) === by) throw bad('Another person (the AP Manager) approves your own request');
  if (!approve && (!note || note.length < 3)) throw bad('Give the reason for rejecting');
  return tx(async c => {
    await c.query(`UPDATE advance_close SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1`, [id, approve ? 'APPROVED' : 'REJECTED', by, note]);
    await audit(c, { actorId: by, action: approve ? 'ADVANCE_CLOSE_APPROVED' : 'ADVANCE_CLOSE_REJECTED', entity: 'advance_close', entityKey: r.ref, newValue: { how: r.how, amount: Number(r.amount), note }, ip });
    return { ok: true };
  });
}
