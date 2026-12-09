// v47i (Decision Log 3.78 / 3.79 point 6): "Pending with" on every bill page and list - person, role and since when.
// Source: the open My work items of the bill (approval matrix approvers, Work owners of v44 incl. Out of office hand-over),
// else the stage itself (approval chain, Oracle batch, supplier). Dorf Ketal users only: suppliers see nothing internal.
import type { Q } from '../db.js';
import { WORK_LABEL, ownerFor } from './work.js';
import { nextBatchAt } from './invoices.js';

export type Pending = { who: string; role: string; since: string | null };

const ROLE_LABEL: Record<string, string> = { AP_FINANCE: 'AP Finance', AP_MANAGER: 'AP Manager', INDEXER: 'Indexer', DIRECT_TAX: 'Direct Tax', MASTER_DATA: 'Master Data',
  GST_TAX: 'Tax team', AVP_FINANCE: 'AVP / VP Finance', CFO: 'CFO', APPROVER: 'Approver' };

/** One entry per bill id that is waiting on someone (bills that are finished - paid, rejected, cancelled - get none). */
export async function pendingWith(db: Q, ids: number[]): Promise<Map<number, Pending>> {
  const out = new Map<number, Pending>();
  if (!ids.length) return out;
  const items = (await db.query(`SELECT w.entity_id, w.work_type, w.owner_role, w.started_at, u.full_name
                                   FROM work_item w LEFT JOIN app_user u ON u.id = w.owner_id
                                  WHERE w.entity = 'invoice' AND w.status = 'OPEN' AND w.entity_id = ANY($1::bigint[])
                                  ORDER BY w.started_at DESC`, [ids])).rows;
  for (const w of items) {
    const id = Number(w.entity_id); if (out.has(id)) continue;
    out.set(id, { who: w.full_name ?? `${ROLE_LABEL[w.owner_role] ?? w.owner_role ?? 'AP Finance'} (no owner set)`,
      role: WORK_LABEL[w.work_type] ?? w.work_type, since: w.started_at ? new Date(w.started_at).toISOString() : null });
  }
  const rest = ids.filter(i => !out.has(i));
  if (!rest.length) return out;
  const bills = (await db.query(`SELECT i.id, i.status, i.kind, i.org_id, i.updated_at, i.approval_level, i.oracle_step, l.dashboard_location, u.full_name AS approver,
                                        i.approval_chain
                                   FROM invoice i LEFT JOIN ou_location l ON l.id = i.ou_location_id LEFT JOIN app_user u ON u.id = i.current_approver_id
                                  WHERE i.id = ANY($1::bigint[])`, [rest])).rows;
  let batch: string | null | undefined;
  for (const b of bills) {
    const id = Number(b.id); const since = b.updated_at ? new Date(b.updated_at).toISOString() : null;
    if (b.status === 'PENDING_APPROVAL') out.set(id, { who: b.approver ?? 'Approver not set', role: `Approval, level ${b.approval_level ?? 1}`, since });
    else if (['AP_REVIEW', 'ROUTING_FIX', 'ORACLE_ERROR'].includes(b.status) || (b.status === 'RELEASED' && b.kind === 'PO')) {
      // the work item is made by the next My work run (a few minutes): show the owner it will get
      const pick = await ownerFor(db, 'AP_REVIEW', { location: b.dashboard_location, billKind: b.kind === 'PO' ? 'PO' : 'NONPO', orgId: Number(b.org_id) });
      const who = pick.userId ? (await db.query(`SELECT full_name FROM app_user WHERE id=$1`, [pick.userId])).rows[0]?.full_name : null;
      out.set(id, { who: who ?? 'AP Finance (no owner set)', role: b.status === 'ORACLE_ERROR' ? 'Oracle error on a bill' : b.status === 'ROUTING_FIX' ? 'Routing fix' : 'AP review', since });
    } else if (b.status === 'POSTING') {
      if (batch === undefined) { try { batch = (await nextBatchAt(db)) as any; } catch { batch = null; } }
      const at = batch ? new Date(batch as any).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) : null;
      out.set(id, { who: 'Portal', role: b.oracle_step === 'QUEUED' || !b.oracle_step ? `Sending to Oracle${at ? ` – next batch ${at}` : ''}` : 'Oracle import / validation running', since });
    } else if (['QUERY', 'SUPPLIER_CONFIRM', 'DRAFT'].includes(b.status)) out.set(id, { who: 'Supplier', role: b.status === 'DRAFT' ? 'Saved, not submitted' : 'Supplier reply', since });
  }
  return out;
}
