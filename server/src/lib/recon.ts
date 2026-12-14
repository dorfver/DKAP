// v47 ITGC A5 (Decision Log 3.48): daily portal <-> Oracle reconciliation per OU. For every day a bill was sent to Oracle: how many
// were sent, imported, validated, rejected (Oracle error) and still on the way, with amounts and GST; and the exceptions - a bill on
// the way longer than the cut-off, an Oracle error, an imported amount that is not the portal's, a portal bill Oracle does not show,
// an Oracle invoice of the portal's source that no portal bill stands for. The AP Managers get the exceptions by e-mail once a day.
import type { Q } from '../db.js';
import { sendMail } from './mail.js';
import { textTable, xlsxAttachment } from './mailText.js';
import { roleUsers } from './work.js';
import { ouName } from './ou.js';
import { todayIst } from './advances.js';
import { goLive } from './po.js';

export async function reconCfg(db: Q) {
  const v = ((await db.query(`SELECT value FROM setting WHERE key='recon'`)).rows[0]?.value ?? {}) as Record<string, number>;
  return { cutoffHours: Number(v.cutoffHours ?? 24), mailHour: Number(v.mailHour ?? 9) };
}
const SENT = `COALESCE((i.oracle_log->0->>'at')::timestamptz, i.queued_at, i.reviewed_at, i.updated_at)`;

/** One row per OU and day (IST) between from and to. orgs: [null] = all. */
export async function reconDaily(db: Q, from: string, to: string, orgs: (number | null)[]) {
  const all = orgs.includes(null);
  const rows = (await db.query(`SELECT i.org_id, to_char(${SENT} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day,
        count(*)::int AS sent, COALESCE(sum(i.invoice_total),0) AS sent_amount, COALESCE(sum(i.gst_total),0) AS sent_gst,
        count(*) FILTER (WHERE i.oracle_invoice_id IS NOT NULL)::int AS imported, COALESCE(sum(i.invoice_total) FILTER (WHERE i.oracle_invoice_id IS NOT NULL),0) AS imported_amount,
        COALESCE(sum(i.gst_total) FILTER (WHERE i.oracle_invoice_id IS NOT NULL),0) AS imported_gst,
        count(*) FILTER (WHERE i.status='IN_ORACLE')::int AS validated,
        count(*) FILTER (WHERE i.status='ORACLE_ERROR')::int AS rejected, COALESCE(sum(i.invoice_total) FILTER (WHERE i.status='ORACLE_ERROR'),0) AS rejected_amount,
        count(*) FILTER (WHERE i.status='POSTING')::int AS pending, COALESCE(sum(i.invoice_total) FILTER (WHERE i.status='POSTING'),0) AS pending_amount
      FROM invoice i
     WHERE i.kind <> 'PO' AND (i.status IN ('POSTING','ORACLE_ERROR','IN_ORACLE') OR i.oracle_invoice_id IS NOT NULL)
       AND (${SENT} AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1::date AND $2::date AND ($3::boolean OR i.org_id = ANY($4))
     GROUP BY 1, 2 ORDER BY 2 DESC, 1`, [from, to, all, orgs.filter(o => o != null)])).rows;
  return rows.map(r => ({ orgId: Number(r.org_id), unit: ouName(r.org_id), day: r.day, sent: r.sent, sentAmount: Number(r.sent_amount), sentGst: Number(r.sent_gst),
    imported: r.imported, importedAmount: Number(r.imported_amount), importedGst: Number(r.imported_gst), validated: r.validated,
    rejected: r.rejected, rejectedAmount: Number(r.rejected_amount), pending: r.pending, pendingAmount: Number(r.pending_amount) }));
}

export type ReconException = { kind: string; orgId: number; unit: string; ref: string | null; invoiceId: number | null; oracleInvoiceId: number | null;
  invoiceNum: string | null; supplier: string | null; amount: number | null; since: string | null; detail: string };

/** What does not reconcile today. */
export async function reconExceptions(db: Q, orgs: (number | null)[], now = new Date()): Promise<ReconException[]> {
  const cfg = await reconCfg(db); const all = orgs.includes(null); const ok = (o: number) => all || orgs.includes(o);
  const out: ReconException[] = [];
  const push = (e: Omit<ReconException, 'unit'>) => { if (ok(e.orgId)) out.push({ ...e, unit: ouName(e.orgId) }); };
  const cut = new Date(now.getTime() - cfg.cutoffHours * 3_600_000);
  for (const r of (await db.query(`SELECT i.id, i.portal_ref, i.invoice_num, i.org_id, i.invoice_total, i.status, i.oracle_step, ${SENT} AS sent_at, c.legal_name,
        (SELECT x->>'message' FROM jsonb_array_elements(i.oracle_log) x WHERE x->>'status'='ERROR' ORDER BY x->>'at' DESC LIMIT 1) AS err
      FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.kind <> 'PO' AND i.status IN ('POSTING','ORACLE_ERROR')`)).rows) {
    const base = { orgId: Number(r.org_id), ref: r.portal_ref, invoiceId: Number(r.id), oracleInvoiceId: null, invoiceNum: r.invoice_num, supplier: r.legal_name, amount: Number(r.invoice_total), since: new Date(r.sent_at).toISOString() };
    if (r.status === 'ORACLE_ERROR') push({ ...base, kind: 'ORACLE_ERROR', detail: `Oracle error: ${String(r.err ?? '').slice(0, 300)}` });
    else if (new Date(r.sent_at) < cut) push({ ...base, kind: 'STUCK', detail: `On the way to Oracle for more than ${cfg.cutoffHours} hours (step ${r.oracle_step ?? '—'})` });
  }
  for (const r of (await db.query(`SELECT i.id, i.portal_ref, i.invoice_num, i.org_id, i.invoice_total, i.kind, i.oracle_invoice_id, i.updated_at, c.legal_name, o.invoice_id AS seen, o.invoice_amount, o.cancelled_date
      FROM invoice i JOIN supplier_case c ON c.id=i.case_id LEFT JOIN ora_invoice o ON o.invoice_id=i.oracle_invoice_id
     WHERE i.status='IN_ORACLE' AND i.kind <> 'PO' AND i.oracle_invoice_id IS NOT NULL AND i.updated_at > now() - interval '90 days'`)).rows) {
    const base = { orgId: Number(r.org_id), ref: r.portal_ref, invoiceId: Number(r.id), oracleInvoiceId: Number(r.oracle_invoice_id), invoiceNum: r.invoice_num, supplier: r.legal_name, amount: Number(r.invoice_total), since: new Date(r.updated_at).toISOString() };
    if (!r.seen) { if (new Date(r.updated_at) < cut) push({ ...base, kind: 'NOT_IN_READBACK', detail: `Oracle invoice ${r.oracle_invoice_id} is not in the portal's read-back after ${cfg.cutoffHours} hours` }); }
    else if (r.cancelled_date) push({ ...base, kind: 'CANCELLED_IN_ORACLE', detail: `Cancelled in Oracle on ${String(r.cancelled_date).slice(0, 10)} while the portal shows it in Oracle` });
    // v47g (3.70 point 9a): Oracle keeps credit / debit memos as negative amounts, the portal keeps them positive: compare the sizes
    else if (Math.abs(Math.abs(Number(r.invoice_amount ?? 0)) - Math.abs(Number(r.invoice_total))) > 1) push({ ...base, kind: 'AMOUNT_DIFFERS', detail: `Oracle invoice amount ${Number(r.invoice_amount)} – portal ${Number(r.invoice_total)}` });
  }
  // v47g (3.70 point 9b): only Oracle invoices created on or after the go-live date (setting portal_go_live) - test loads before it are not portal bills
  const live = await goLive(db);
  for (const r of (await db.query(`SELECT o.invoice_id, o.invoice_num, o.org_id, o.invoice_amount, o.ora_created FROM ora_invoice o
      WHERE o.source='DK_AP_PORTAL' AND o.cancelled_date IS NULL AND NOT EXISTS (SELECT 1 FROM invoice i WHERE i.oracle_invoice_id=o.invoice_id)
        AND COALESCE(o.ora_created, now()) < $1 AND ($2::date IS NULL OR o.ora_created >= $2::date)`, [cut, live])).rows)
    push({ kind: 'NO_PORTAL_BILL', orgId: Number(r.org_id), ref: null, invoiceId: null, oracleInvoiceId: Number(r.invoice_id), invoiceNum: r.invoice_num, supplier: null,
      amount: Number(r.invoice_amount ?? 0), since: r.ora_created ? new Date(r.ora_created).toISOString() : null, detail: 'Oracle invoice of source DK_AP_PORTAL that no portal bill stands for' });
  // v47g (3.70 point 9b): exceptions the AP Manager marked as explained drop out of the list and the daily mail
  const done = new Set((await db.query(`SELECT key FROM recon_explained`)).rows.map(r => r.key));
  return out.filter(e => !done.has(reconKey(e)));
}
export const reconKey = (e: { kind: string; invoiceId: number | null; oracleInvoiceId: number | null }) => `${e.kind}|${e.invoiceId ?? ''}|${e.oracleInvoiceId ?? ''}`;

/** Once a day at mailHour (IST): the exceptions to the AP Managers of each OU. */
export async function reconMailTick(db: Q, now = new Date()) {
  const cfg = await reconCfg(db); const today = todayIst(now);
  const hour = new Date(now.getTime() + 330 * 60_000).getUTCHours();
  if (hour < cfg.mailHour) return 0;
  if (!(await db.query(`INSERT INTO gst_notice(kind, key) VALUES ('RECON', $1) ON CONFLICT DO NOTHING RETURNING 1`, [today])).rowCount) return 0;
  const ex = await reconExceptions(db, [null], now);
  if (!ex.length) return 0;
  const managers = await roleUsers(db, ['AP_MANAGER'], null);
  let n = 0;
  for (const m of managers) {
    const orgs = (await db.query(`SELECT org_id FROM role_grant WHERE app_user_id=$1 AND role_code='AP_MANAGER' AND status='ACTIVE'`, [m.id])).rows.map(r => r.org_id == null ? null : Number(r.org_id));
    const mine = orgs.includes(null) ? ex : ex.filter(e => orgs.includes(e.orgId));
    if (!mine.length) continue;
    // v48d (4.19 E77: an Excel report; the body names only the count per unit)
    const units = [...new Set(mine.map(e => e.unit))].map(u => [u, mine.filter(e => e.unit === u).length] as [string, number]);
    await sendMail(db, m.login_id, `Portal ↔ Oracle reconciliation ${today}: ${mine.length} exception(s)`,
      `The reconciliation of ${today} found these exceptions:\n\n${textTable(['Unit', 'Exceptions'], units)}\n\nEvery exception is in the attached Excel file (Administration › Portal ↔ Oracle reconciliation).`, false,
      [await xlsxAttachment(`Portal_Oracle_reconciliation_${today}.xlsx`, 'Exceptions', ['Unit', 'Portal reference number', 'Invoice number', 'Supplier', 'Detail'],
        mine.map(e => [e.unit, e.ref ?? '', e.invoiceNum ?? '', e.supplier ?? '', e.detail]))]);
    n++;
  }
  return n;
}
