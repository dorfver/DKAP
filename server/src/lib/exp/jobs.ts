// v48h employee expenses: background work (every minute, one server at a time) and the My work items of the expense flow.
import type { Q } from '../../db.js';
import { oracle, oracleConfigured, type OracleSource } from '../oracle.js';
import { emailOk } from './empload.js';
import { expCfg } from './master.js';
import type { Step } from './claims.js';
import { paidReadBack, stepDoc } from './oracleExp.js';
import { matchGst } from './gst.js';

let testOra: OracleSource | null = null;
export function setExpOracle(o: OracleSource | null) { testOra = o; }
export async function expOra(): Promise<OracleSource | null> { return testOra ?? (oracleConfigured() ? await oracle() : null); }
let lastGst = 0;

export async function expTick(db: Q, info: (m: string) => void = () => {}): Promise<void> {
  const cfg = await expCfg(db);
  if (!cfg.enabled) return;
  // audited claims go to Oracle by themselves (stage 3); the load is claimed per document, so two servers never load one claim twice
  const q = await db.query(`UPDATE exp_claim SET status='POSTING', oracle_step='LOAD', updated_at=now() WHERE status='APPROVED' RETURNING id`);
  if (q.rowCount) info(`Expenses: ${q.rowCount} approved claim(s) queued for Oracle`);
  const ora = await expOra();
  if (ora) {
    for (const t of ['exp_claim', 'exp_advance'] as const)
      for (const r of (await db.query(`SELECT id FROM ${t} WHERE status='POSTING' ORDER BY updated_at LIMIT 40`)).rows)
        await stepDoc(db, ora, { table: t, id: Number(r.id) }).catch(e => info(`Expenses ${t} ${r.id}: ${(e as Error).message}`));
  }
  const paid = await paidReadBack(db);
  if (paid) info(`Expenses: ${paid} claim(s) / advance(s) paid`);
  if (Date.now() - lastGst > 3_600_000) { lastGst = Date.now(); const g = await matchGst(db); if (g.matched || g.cost || g.noItc) info(`Expenses GST: ${JSON.stringify(g)}`); }
}

type Cand = { type: string; entity: string; entityId: number; step?: string; orgId?: number | null; title: string; start: Date; ownerId?: number | null; ownerRole?: string | null; assignedBy?: string };
/** My work items of the expense flow (lib/work.ts candidates). */
export async function expWork(db: Q): Promise<Cand[]> {
  const out: Cand[] = [];
  const cfg = await expCfg(db);
  for (const c of (await db.query(`SELECT c.id, c.ref, c.status, c.org_id, c.chain, c.total, c.updated_at, c.submitted_at, c.error, e.name FROM exp_claim c JOIN employee e ON e.code=c.employee_code
                                    WHERE c.status IN ('SUBMITTED','AUDIT','ERROR')`)).rows) {
    const title = `${c.ref} ${e(c.name)} ₹${Number(c.total).toFixed(2)}`;
    if (c.status === 'ERROR') {
      const sup = /employee supplier/i.test(String(c.error ?? ''));
      out.push({ type: sup ? 'EXP_SUPPLIER' : 'EXP_ERROR', entity: 'exp_claim', entityId: Number(c.id), step: 'ERROR', orgId: c.org_id, title: `${title}: ${String(c.error ?? '').slice(0, 160)}`, start: new Date(c.updated_at),
        ownerRole: sup ? 'MASTER_DATA' : 'AP_FINANCE', assignedBy: sup ? 'Master Data (employee supplier / pay site)' : 'AP Finance of the unit' });
      continue;
    }
    const s = ((c.chain ?? []) as Step[]).find(x => x.status === 'PENDING');
    if (!s) continue;
    const pending = (c.chain as Step[]).filter(x => x.status === 'APPROVED').pop();
    out.push({ type: s.step === 'AUDIT' ? 'EXP_AUDIT' : 'EXP_APPROVE', entity: 'exp_claim', entityId: Number(c.id), step: s.step, orgId: c.org_id, title: `${title} – ${s.label}`,
      start: new Date(pending?.at ?? c.submitted_at ?? c.updated_at), ownerId: s.userId ?? null, ownerRole: s.userId ? null : s.role ?? 'AP_FINANCE', assignedBy: s.label });
  }
  for (const a of (await db.query(`SELECT a.id, a.ref, a.status, a.org_id, a.amount, a.hod_id, a.error, a.updated_at, a.created_at, e.name FROM exp_advance a JOIN employee e ON e.code=a.employee_code
                                    WHERE a.status IN ('REQUESTED','HOD_APPROVED','ERROR')`)).rows) {
    const title = `${a.ref} advance ${e(a.name)} ₹${Number(a.amount).toFixed(2)}`;
    if (a.status === 'REQUESTED') out.push({ type: 'EXP_ADVANCE', entity: 'exp_advance', entityId: Number(a.id), step: 'HOD', orgId: a.org_id, title: `${title} – HOD approval`, start: new Date(a.created_at), ownerId: Number(a.hod_id), assignedBy: 'HOD' });
    else if (a.status === 'HOD_APPROVED') out.push({ type: 'EXP_ADVANCE', entity: 'exp_advance', entityId: Number(a.id), step: 'RELEASE', orgId: a.org_id, title: `${title} – AP Finance: send to Oracle`, start: new Date(a.updated_at), ownerRole: 'AP_FINANCE', assignedBy: 'AP Finance of the unit' });
    else { const sup = /employee supplier/i.test(String(a.error ?? '')); out.push({ type: sup ? 'EXP_SUPPLIER' : 'EXP_ERROR', entity: 'exp_advance', entityId: Number(a.id), step: 'ERROR', orgId: a.org_id, title: `${title}: ${String(a.error ?? '').slice(0, 160)}`, start: new Date(a.updated_at), ownerRole: sup ? 'MASTER_DATA' : 'AP_FINANCE', assignedBy: sup ? 'Master Data' : 'AP Finance' }); }
  }
  for (const t of (await db.query(`SELECT t.id, t.ref, t.status, t.approver_id, t.to_city, t.from_date::text AS f, t.services, t.bookings, t.created_at, t.decided_at, e.name FROM exp_travel t JOIN employee e ON e.code=t.employee_code
                                    WHERE t.status='SUBMITTED' OR (t.status='APPROVED' AND jsonb_array_length(t.services) > 0 AND jsonb_array_length(t.bookings) = 0)`)).rows) {
    if (t.status === 'SUBMITTED') out.push({ type: 'EXP_TRAVEL', entity: 'exp_travel', entityId: Number(t.id), step: 'APPROVE', title: `${t.ref} ${e(t.name)} to ${t.to_city} from ${t.f}`, start: new Date(t.created_at), ownerId: Number(t.approver_id), assignedBy: 'Approver named on the request' });
    else out.push({ type: 'EXP_TRAVEL_DESK', entity: 'exp_travel', entityId: Number(t.id), step: 'BOOK', title: `${t.ref} ${e(t.name)} to ${t.to_city} from ${t.f}: book ${(t.services ?? []).join(', ')}`, start: new Date(t.decided_at ?? t.created_at), ownerRole: 'TRAVEL_DESK', assignedBy: 'Travel Desk' });
  }
  for (const b of (await db.query(`SELECT id, ref, period, status, prepared_at, approved_at FROM exp_gst_batch WHERE status IN ('PREPARED','APPROVED','ERROR')`)).rows)
    out.push({ type: 'EXP_GST', entity: 'exp_gst_batch', entityId: Number(b.id), step: b.status, title: `${b.ref} employee GST credit ${b.period}: ${b.status === 'PREPARED' ? 'Tax team approves' : 'AP Finance sends the journals'}`,
      start: new Date(b.approved_at ?? b.prepared_at), ownerRole: b.status === 'PREPARED' ? cfg.gstApproveRole : cfg.gstPrepareRole, assignedBy: b.status === 'PREPARED' ? 'Tax team (not the preparer)' : 'AP Finance' });
  for (const l of (await db.query(`SELECT id, ref, file_name, uploaded_at FROM exp_emp_load WHERE status='PENDING'`)).rows)
    out.push({ type: 'EXP_LOAD', entity: 'exp_emp_load', entityId: Number(l.id), title: `${l.ref} employee file ${l.file_name}: approve the load`, start: new Date(l.uploaded_at), ownerRole: 'EXP_ADMIN', assignedBy: 'A second person (not the uploader)' });
  for (const l of (await db.query(`SELECT id, jsonb_array_length(codes) AS n, requested_at FROM exp_login_batch WHERE status='PENDING'`)).rows)
    out.push({ type: 'EXP_LOGINS', entity: 'exp_login_batch', entityId: Number(l.id), title: `Expenses sign-ins for ${l.n} employee(s): approve`, start: new Date(l.requested_at), ownerRole: 'ADMIN', assignedBy: 'A second Admin' });
  // employee data Master Data must fix before an employee can sign in or be routed (E3; plan point 2) - only once Expenses is on
  if (cfg.enabled) {
    for (const r of (await db.query(`SELECT e.code, e.name, e.email, e.reporting_manager_code, e.updated_at, m.status AS mgr_status, m.code AS mgr FROM employee e LEFT JOIN employee m ON m.code=e.reporting_manager_code
                                      WHERE e.status='ACTIVE' AND e.grade_code IS NOT NULL AND upper(e.grade_code) <> 'L0'`)).rows) {
      const why = !emailOk(r.email) ? 'no usable e-mail (cannot sign in)' : !r.reporting_manager_code ? 'no reporting manager code' : !r.mgr ? `manager code ${r.reporting_manager_code} not in the master` : r.mgr_status !== 'ACTIVE' ? `manager ${r.reporting_manager_code} has left (claims go to the HOD)` : null;
      if (why) out.push({ type: 'EXP_EMP_DATA', entity: 'employee_exp', entityId: hash(r.code), step: r.code, title: `Employee ${r.code} ${r.name}: ${why}`, start: new Date(r.updated_at), ownerRole: 'MASTER_DATA', assignedBy: 'Master Data' });
    }
  }
  return out;
}
const e = (s: string | null) => s ?? '';
/** stable numeric id of an employee code (work_item.entity_id is a number) */
const hash = (s: string) => { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 2_000_000_000; return h; };
