// v44 work engine (Mitesh 26-Nov, DK_AP_SLA_Escalation_Proposal.xlsx + Document2): every piece of waiting work has ONE owner from
// the moment it arrives (work owner master by location and bill kind, 1st owner then 2nd owner; both away -> the 1st owner's reporting
// manager, then the AP Manager; no master row -> the least-loaded user of the role). A reminder goes to the owner on the due day,
// level 1 when the SLA is missed, level 2 two working days later. Working days = Monday to Saturday, no holidays.
// The work is read from the portal's own tables every few minutes (sync), so no screen has to remember to create it.
import type { Q } from '../db.js';
import { sendMail } from './mail.js';
import { MAX_ROWS_IN_BODY, REGARDS, dear, dmy, textTable, xlsxAttachment } from './mailText.js';
import { oracle, oracleConfigured } from './oracle.js';
import { approverRole } from './owners.js';

/** daily (v48e, 4.31 point 1): a reminder every day from the due day until the item is decided, to every owner */
export type Sla = { days: number; esc1: string | null; esc2: string | null; daily?: boolean };
type Cand = { type: string; entity: string; entityId: number; step?: string; orgId?: number | null; location?: string | null; title: string;
  start: Date; ownerId?: number | null; ownerRole?: string | null; assignedBy?: string; ctx?: { billKind?: string; ownerType?: string; role?: string } };

const IST = 330 * 60_000;
/** n working days (Monday to Saturday) after a moment, same clock time; Sundays are skipped. */
export function addWorkingDays(from: Date, n: number): Date {
  let t = new Date(from.getTime());
  let left = n;
  while (left > 0) {
    t = new Date(t.getTime() + 86_400_000);
    if (new Date(t.getTime() + IST).getUTCDay() !== 0) left--;
  }
  return t;
}
/** Start of the day (IST) of a moment. */
const dayStart = (d: Date) => { const l = new Date(d.getTime() + IST); l.setUTCHours(0, 0, 0, 0); return new Date(l.getTime() - IST); };

/** Role(s) that may own each kind of work (an owner without the role is skipped). */
export const WORK_ROLES: Record<string, string[]> = {
  AP_REVIEW: ['AP_FINANCE'], INDEXING: ['INDEXER', 'AP_FINANCE'], DIRECT_TAX: ['DIRECT_TAX'], MSME_UPDATE: ['MASTER_DATA', 'AP_FINANCE'],
  BANK_CHANGE: ['AP_FINANCE'], ORACLE_ERROR: ['AP_FINANCE'], REGISTRATION: ['AP_FINANCE'], ORACLE_SUPPLIER_ERROR: ['MASTER_DATA', 'AP_FINANCE'],
  APPROVAL: ['APPROVER', 'REQUESTER'], SANCTION: ['AP_FINANCE', 'CFO'], CHANGE_REQUEST: ['AP_FINANCE', 'AP_ADMIN', 'ADMIN'], ROLE_GRANT: ['ADMIN'], DOC_EXPIRY: ['AP_FINANCE'],
  // v48e (4.31 point 2, Mitesh 15-Dec 12:58): a PO copy that could not be printed goes to Master Data (Work owners), escalation to their reporting manager
  SUPPLIER_REPLY: ['SUPPLIER'], PO_COPY_FAILED: ['MASTER_DATA'],
  // v47
  GST_HOLD: ['AP_FINANCE'], GST_RELEASE: ['AP_FINANCE'], GST_PAID_NOT_IN_2B: ['AP_FINANCE', 'AP_MANAGER'], GST_2B_OVERDUE: ['AP_FINANCE', 'GST_TAX'],
  ADVANCE_APPLY: ['AP_FINANCE'], ADVANCE_CLOSE: ['AP_MANAGER'], BUYER_FLAG: ['AP_FINANCE'],
  // v47g (3.70 - 3.72 point 6)
  INTAKE_SUPPLIER: ['AP_FINANCE'],
  // v48f (tracker rows 5 / 36 / 9 / 27)
  ADVANCE_APM: ['AP_MANAGER'], EXIM_REVIEW: ['EXIM_TEAM'], ONE_TIME_VENDOR: ['AP_MANAGER'], BRS_ITEM: ['BRS_PREPARER', 'EXIM_TEAM', 'BRS_REVIEWER'],
  AGREEMENT_EXPIRY: ['AP_FINANCE', 'REQUESTER', 'APPROVER'],
  // v48g AR receipts (G6 / G11) and bank guarantees (rows 14 / 15)
  // v48h employee expenses
  EXP_APPROVE: ['EMPLOYEE', 'APPROVER', 'AP_MANAGER'], EXP_AUDIT: ['AP_FINANCE'], EXP_ERROR: ['AP_FINANCE'], EXP_SUPPLIER: ['MASTER_DATA'], EXP_EMP_DATA: ['MASTER_DATA'],
  EXP_TRAVEL: ['EMPLOYEE', 'APPROVER'], EXP_TRAVEL_DESK: ['TRAVEL_DESK'], EXP_ADVANCE: ['EMPLOYEE', 'APPROVER', 'AP_FINANCE'], EXP_GST: ['GST_TAX', 'AP_FINANCE'], EXP_LOAD: ['EXP_ADMIN'], EXP_LOGINS: ['ADMIN'],
  AR_ALERT_NOLINE: ['AR_TEAM'], AR_ALERT_RETURNED: ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD'],
  AR_PREPARE: ['AR_TEAM'], AR_APPROVE: ['AR_APPROVER', 'AR_HEAD'], AR_DEDUCTION: ['SALES_HOD', 'SUPPLY_CHAIN'], AR_ERROR: ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD'], AR_MOVE: ['AR_APPROVER', 'AR_HEAD'],
  BG_RECORD: ['AP_FINANCE'], BG_HOLD: ['AP_FINANCE'], BG_EXPIRY: ['AP_FINANCE'], BG_ACTION: ['AP_MANAGER'], BG_UPLOAD: ['AP_FINANCE'],
};
export const WORK_LABEL: Record<string, string> = {
  INDEXING: 'Indexing', APPROVAL: 'Approval', AP_REVIEW: 'AP review', DIRECT_TAX: 'Direct Tax review', ORACLE_ERROR: 'Oracle error on a bill',
  SUPPLIER_REPLY: 'Waiting on the supplier', MSME_UPDATE: 'MSME master update', REGISTRATION: 'Supplier registration approval',
  ORACLE_SUPPLIER_ERROR: 'Oracle supplier creation error', BANK_CHANGE: 'Bank change request', SANCTION: 'Sanction-list match',
  DOC_EXPIRY: 'Expiring document', CHANGE_REQUEST: 'Change request (maker-checker)', ROLE_GRANT: 'Role grant request',
  PO_COPY_FAILED: 'PO copy could not be printed',
  GST_HOLD: 'GST not in 2B: hold the GST?', GST_RELEASE: 'In 2B now: release the held GST', GST_PAID_NOT_IN_2B: 'Paid while not in GSTR-2B',
  GST_2B_OVERDUE: 'Not in GSTR-2B for months', ADVANCE_APPLY: 'Open advances: apply in Oracle', ADVANCE_CLOSE: 'Advance closing to approve', BUYER_FLAG: 'Flagged to the buyer',
  INTAKE_SUPPLIER: 'E-mailed bill: add the supplier / GST site',
  ADVANCE_APM: 'Advance: AP Manager approval', EXIM_REVIEW: 'EXIM review (advance with duty drawback)', ONE_TIME_VENDOR: 'One-time vendor payment to approve',
  BRS_ITEM: 'Bank reconciliation item', AGREEMENT_EXPIRY: 'Agreement expiring',
  AR_PREPARE: 'Customer receipt to prepare', AR_APPROVE: 'Customer receipt to approve', AR_DEDUCTION: 'Customer deduction to approve (KPI / LD)', AR_ERROR: 'Customer receipt: Oracle refused / held / not reconciled',
  EXP_APPROVE: 'Expense claim to approve', EXP_AUDIT: 'Expense claim to audit (AP Finance)', EXP_ERROR: 'Expense claim / advance: Oracle refused', EXP_SUPPLIER: 'Employee supplier / pay site missing in Oracle',
  EXP_EMP_DATA: 'Employee data to correct (e-mail / manager)', EXP_TRAVEL: 'Travel request to approve', EXP_TRAVEL_DESK: 'Travel to book (Travel Desk)', EXP_ADVANCE: 'Employee advance: approve / send to Oracle',
  EXP_GST: 'Employee claims GST credit list', EXP_LOAD: 'Employee file to approve', EXP_LOGINS: 'Expenses sign-ins to approve',
  AR_ALERT_NOLINE: 'Credit alert: no statement line yet', AR_ALERT_RETURNED: 'Credit alert: credit returned / reverse the receipt',
  AR_MOVE: 'Advance to apply to invoices (approve)', BG_RECORD: 'Bank guarantee to record', BG_HOLD: 'Bank guarantee hold: apply / release in the Workbench', BG_EXPIRY: 'Bank guarantee expiring / expired',
  BG_ACTION: 'Bank guarantee release / invocation to approve', BG_UPLOAD: 'Bank guarantee upload to approve',
};

export async function slaOf(db: Q): Promise<Record<string, Sla>> {
  return ((await db.query(`SELECT value FROM setting WHERE key='work_sla'`)).rows[0]?.value ?? {}) as Record<string, Sla>;
}

// ---------------------------------------------------------------- people
type U = { id: number; login_id: string; full_name: string; employee_code: string | null };
const nu = (u: any): U | null => u ? { ...u, id: Number(u.id) } : null;
const activeUser = async (db: Q, id: number | null | undefined): Promise<U | null> => !id ? null
  : nu((await db.query(`SELECT id, login_id, full_name, employee_code FROM app_user WHERE id=$1 AND status='ACTIVE'`, [id])).rows[0]);
async function userByLoginOrName(db: Q, login?: string | null, name?: string | null): Promise<U | null> {
  if (login) { const u = (await db.query(`SELECT id, login_id, full_name, employee_code FROM app_user WHERE lower(login_id)=lower($1) AND status='ACTIVE'`, [login])).rows[0]; if (u) return nu(u); }
  if (name) { const r = (await db.query(`SELECT id, login_id, full_name, employee_code FROM app_user WHERE lower(full_name)=lower($1) AND status='ACTIVE' AND user_type <> 'SUPPLIER'`, [name.trim()])).rows; if (r.length === 1) return nu(r[0]); }
  return null;
}
export async function isAway(db: Q, userId: number, when = new Date()) {
  const d = new Date(when.getTime() + IST).toISOString().slice(0, 10);
  return (await db.query(`SELECT 1 FROM delegation WHERE user_id=$1 AND status='ACTIVE' AND $2::date BETWEEN from_date AND to_date`, [userId, d])).rowCount! > 0;
}
async function hasAnyRole(db: Q, userId: number, roles: string[], orgId?: number | null) {
  return (await db.query(`SELECT 1 FROM role_grant WHERE app_user_id=$1 AND status='ACTIVE' AND role_code = ANY($2) AND (org_id IS NULL OR $3::int IS NULL OR org_id=$3)`,
    [userId, roles, orgId ?? null])).rowCount! > 0;
}
export async function roleUsers(db: Q, roles: string[], orgId?: number | null): Promise<U[]> {
  return (await db.query(`SELECT DISTINCT u.id, u.login_id, u.full_name, u.employee_code FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE'
                           WHERE u.status='ACTIVE' AND g.role_code = ANY($1) AND (g.org_id IS NULL OR $2::int IS NULL OR g.org_id=$2) ORDER BY u.full_name`, [roles, orgId ?? null])).rows.map(r => nu(r)!);
}
/** Reporting manager of a user: employee master code (Mitesh will load codes and e-mails), else the name if it is one employee. */
export async function reportingManager(db: Q, userId: number): Promise<{ email: string; name: string; userId: number | null } | null> {
  const e = (await db.query(`SELECT e.reporting_manager_code, e.reporting_manager FROM app_user u JOIN employee e ON e.code=u.employee_code WHERE u.id=$1`, [userId])).rows[0];
  if (!e) return null;
  let m = e.reporting_manager_code ? (await db.query(`SELECT code, name, email FROM employee WHERE code=$1`, [e.reporting_manager_code])).rows[0] : null;
  if (!m && e.reporting_manager) { const r = (await db.query(`SELECT code, name, email FROM employee WHERE lower(name)=lower($1) AND status='ACTIVE'`, [e.reporting_manager])).rows; if (r.length === 1) m = r[0]; }
  if (!m) return null;
  const u = (await db.query(`SELECT id, login_id FROM app_user WHERE employee_code=$1 AND status='ACTIVE'`, [m.code])).rows[0];
  const email = m.email || u?.login_id; if (!email) return null;
  return { email, name: m.name, userId: u ? Number(u.id) : null };
}
/** HOD of the user's department. v46d: by the employee's OU (company segment) + cost centre, then the same cost centre for all OUs,
 *  then the old Department HOD master by department name. */
export async function hodOf(db: Q, userId: number): Promise<{ email: string; name: string } | null> {
  const h = (await db.query(`SELECT h.hod_login, h.hod_name FROM app_user u JOIN employee e ON e.code=u.employee_code
                               JOIN cost_centre_hod h ON h.cost_centre=e.seg_cost_centre AND h.status='ACTIVE'
                                AND (h.org_id IS NULL OR h.org_id = CASE e.seg_company WHEN '11' THEN 722 WHEN '12' THEN 102 WHEN '13' THEN 1193 WHEN '14' THEN 1499 WHEN '21' THEN 1801 END)
                              WHERE u.id=$1 ORDER BY h.org_id NULLS LAST LIMIT 1`, [userId])).rows[0]
    ?? (await db.query(`SELECT h.hod_login, h.hod_name FROM app_user u JOIN employee e ON e.code=u.employee_code JOIN department_hod h ON lower(h.department)=lower(e.department) AND h.status='ACTIVE' WHERE u.id=$1`, [userId])).rows[0];
  return h ? { email: h.hod_login, name: h.hod_name ?? h.hod_login } : null;
}

const openCount = async (db: Q, userId: number) => Number((await db.query(`SELECT count(*) n FROM work_item WHERE status='OPEN' AND owner_id=$1`, [userId])).rows[0].n);

/** Owner of new work: master row (location, bill kind) -> 1st / 2nd owner -> 1st owner's reporting manager -> AP Manager; no row -> least loaded. */
export async function ownerFor(db: Q, type: string, o: { location?: string | null; billKind?: string; orgId?: number | null }): Promise<{ userId: number | null; how: string }> {
  const roles = WORK_ROLES[type] ?? ['AP_FINANCE'];
  const rows = (await db.query(`SELECT * FROM work_owner WHERE work_type=$1 AND status='ACTIVE' AND (location IS NULL OR lower(location)=lower($2)) AND bill_kind IN ('ALL', $3)
                                 ORDER BY (location IS NULL), (bill_kind='ALL')`, [type, o.location ?? '', o.billKind ?? 'NONPO'])).rows;
  const row = rows[0];
  if (row && (row.owner1_login || row.owner1_name || row.owner2_login || row.owner2_name)) {
    const cands = [[row.owner1_login, row.owner1_name, '1st owner'], [row.owner2_login, row.owner2_name, '2nd owner']];
    let first: U | null = null;
    for (const [l, n, lab] of cands) {
      const u = await userByLoginOrName(db, l, n);
      if (!first && u) first = u;
      if (u && !(await isAway(db, u.id)) && await hasAnyRole(db, u.id, roles, o.orgId)) return { userId: u.id, how: `${lab} (${row.location ?? 'all locations'})` };
    }
    // both away or not usable: the 1st owner's reporting manager, then the AP Manager (Mitesh 26-Nov 14:41)
    if (first) { const m = await reportingManager(db, first.id); if (m?.userId && !(await isAway(db, m.userId))) return { userId: m.userId, how: 'Both owners away: reporting manager' }; }
    for (const u of await roleUsers(db, ['AP_MANAGER'], o.orgId)) if (!(await isAway(db, u.id))) return { userId: u.id, how: 'Both owners away: AP Manager' };
    return { userId: null, how: 'No owner available' };
  }
  // no row for this work: the least-loaded user of the role (not away)
  let best: { id: number; n: number } | null = null;
  for (const u of await roleUsers(db, roles, o.orgId)) {
    if (await isAway(db, u.id)) continue;
    const n = await openCount(db, u.id);
    if (!best || n < best.n) best = { id: u.id, n };
  }
  return best ? { userId: best.id, how: 'Least-loaded user of the role' } : { userId: null, how: 'No user with the role' };
}

// ---------------------------------------------------------------- what is waiting
const locOf = async (db: Q, ouLocationId: number | null) => ouLocationId ? (await db.query('SELECT dashboard_location FROM ou_location WHERE id=$1', [ouLocationId])).rows[0]?.dashboard_location ?? null : null;
const firstLocOfOrg = async (db: Q, orgId: number | null) => orgId ? (await db.query('SELECT dashboard_location FROM ou_location WHERE org_id=$1 ORDER BY id LIMIT 1', [orgId])).rows[0]?.dashboard_location ?? null : null;

async function candidates(db: Q): Promise<Cand[]> {
  const out: Cand[] = [];
  const bills = (await db.query(`SELECT i.id, i.portal_ref, i.invoice_num, i.kind, i.status, i.org_id, i.ou_location_id, i.approval_chain, i.dt_status, i.reviewed_by,
                                        i.created_at, i.updated_at, i.po_stage, i.po_stage_at, i.review_team, (i.otv IS NOT NULL) AS is_otv, c.legal_name, c.app_user_id
                                   FROM invoice i JOIN supplier_case c ON c.id=i.case_id
                                  WHERE i.status IN ('PENDING_APPROVAL','AP_REVIEW','ORACLE_ERROR','SUPPLIER_CONFIRM','ROUTING_FIX') OR (i.status='RELEASED' AND i.po_stage='AP_TO_KEY') OR i.dt_status='PENDING'`)).rows;
  for (const b of bills) {
    const title = `${b.portal_ref ?? ''} ${b.invoice_num ?? ''} – ${b.legal_name}`.trim();
    const chain: any[] = Array.isArray(b.approval_chain) ? b.approval_chain : [];
    const lastAt = chain.filter(s => s.status === 'APPROVED' && s.at).map(s => new Date(s.at)).sort((x, y) => +y - +x)[0];
    const location = await locOf(db, b.ou_location_id) ?? await firstLocOfOrg(db, b.org_id);
    const base = { entity: 'invoice', entityId: Number(b.id), orgId: b.org_id, location, title };
    if (b.status === 'PENDING_APPROVAL') {
      const cur = chain.find(s => s.status === 'PENDING');
      if (cur) out.push({ ...base, type: b.is_otv && cur.role === 'AP_MANAGER' ? 'ONE_TIME_VENDOR' : b.kind === 'ADVANCE' && cur.role === 'AP_MANAGER' ? 'ADVANCE_APM' : 'APPROVAL', step: `L${cur.level}`, start: lastAt ?? new Date(b.created_at), ownerId: cur.userId ? Number(cur.userId) : null,
        assignedBy: b.kind === 'ADVANCE' && cur.role === 'AP_MANAGER' ? 'AP Manager of the unit (2nd advance approval)' : `Approval matrix level ${cur.level}` });
    }
    // v46: a PO bill is AP's work only at the stages AP acts on; the waits (Oracle fix, delivery, ERS) are chased by e-mail
    // v46a (prototype "PO invoices come straight here"): every PO bill in AP review is AP's; after release, again when the ERS invoice is to be keyed
    if (b.kind === 'PO' && (b.status === 'AP_REVIEW' || (b.status === 'RELEASED' && b.po_stage === 'AP_TO_KEY'))) {
      out.push({ ...base, type: 'AP_REVIEW', step: b.status === 'RELEASED' ? 'AP_TO_KEY' : (b.po_stage ?? 'CHECKS'), start: new Date(b.status === 'RELEASED' ? b.po_stage_at ?? b.updated_at : lastAt ?? b.updated_at), ctx: { billKind: 'PO' } });
    } else if (b.status === 'AP_REVIEW' && b.review_team === 'EXIM') out.push({ ...base, type: 'EXIM_REVIEW', start: lastAt ?? new Date(b.updated_at), ownerRole: 'EXIM_TEAM', assignedBy: 'EXIM Team (duty drawback claimed by Dorf Ketal)' });
    else if (b.status === 'AP_REVIEW') out.push({ ...base, type: 'AP_REVIEW', start: lastAt ?? new Date(b.updated_at), ctx: { billKind: 'NONPO' } });
    else if (b.status === 'ROUTING_FIX') out.push({ ...base, type: 'AP_REVIEW', step: 'ROUTING_FIX', start: new Date(b.updated_at), ctx: { billKind: 'NONPO' } });   // v46e point 4
    if (b.dt_status === 'PENDING') out.push({ ...base, type: 'DIRECT_TAX', start: new Date(b.updated_at), ctx: { billKind: 'NONPO' } });
    if (b.status === 'ORACLE_ERROR') out.push({ ...base, type: 'ORACLE_ERROR', start: new Date(b.updated_at), ownerId: b.reviewed_by ? Number(b.reviewed_by) : null, assignedBy: 'AP user who sent it to Oracle', ctx: { billKind: 'NONPO' } });
    if (b.status === 'SUPPLIER_CONFIRM' && b.app_user_id) out.push({ ...base, type: 'SUPPLIER_REPLY', start: new Date(b.updated_at), ownerId: Number(b.app_user_id), assignedBy: 'The supplier' });
  }
  for (const r of (await db.query(`SELECT x.id, x.ref, x.org_id, x.created_at, x.mail_from, r.result->>'dk_location_id' AS loc FROM index_item x JOIN doc_reading r ON r.id=x.reading_id WHERE x.status='TO_INDEX'`)).rows)
    out.push({ type: 'INDEXING', entity: 'index_item', entityId: Number(r.id), orgId: r.org_id ? Number(r.org_id) : null, location: await locOf(db, r.loc ? Number(r.loc) : null) ?? await firstLocOfOrg(db, r.org_id ? Number(r.org_id) : null),
      title: `${r.ref}${r.mail_from ? ` from ${r.mail_from}` : ''}`, start: new Date(r.created_at), ctx: { billKind: 'NONPO' } });
  // v47g (point 6): a bill e-mailed by a supplier not in Oracle, or without a site for its GSTIN: AP Finance adds and starts it
  for (const t of (await db.query(`SELECT t.id, t.kind, t.item_id, t.name, t.gstin, t.org_id, t.created_at, x.ref FROM intake_supplier_task t JOIN index_item x ON x.id=t.item_id WHERE t.status='OPEN'`)).rows)
    out.push({ type: 'INTAKE_SUPPLIER', entity: 'index_item', entityId: Number(t.item_id), orgId: t.org_id ? Number(t.org_id) : null, location: await firstLocOfOrg(db, t.org_id ? Number(t.org_id) : null),
      title: `${t.ref}: ${t.kind === 'NEW_SITE' ? 'add GST site' : 'add supplier'} ${t.name ?? ''} (${t.gstin ?? '—'})`, start: new Date(t.created_at) });
  for (const t of (await db.query(`SELECT t.id, t.created_at, c.legal_name, c.supplier_number, c.ou_ids FROM msme_task t JOIN supplier_case c ON c.id=t.case_id WHERE t.status='OPEN'`)).rows)
    out.push({ type: 'MSME_UPDATE', entity: 'msme_task', entityId: Number(t.id), orgId: null, title: `${t.legal_name} (${t.supplier_number ?? '—'}): mark MSME in Oracle`, start: new Date(t.created_at) });
  for (const c of (await db.query(`SELECT id, portal_ref, legal_name, status, invited_by, master_by, approved_by, submitted_at, updated_at, ou_ids FROM supplier_case WHERE status IN ('SUBMITTED','ORACLE_ERROR') AND NOT oracle_only`)).rows) {
    if (c.status === 'SUBMITTED') out.push({ type: 'REGISTRATION', entity: 'supplier_case', entityId: Number(c.id), orgId: c.ou_ids?.[0] ?? null, title: `${c.portal_ref} ${c.legal_name}`,
      start: new Date(c.submitted_at ?? c.updated_at), ownerId: Number(c.invited_by), assignedBy: 'Inviter' });
    else out.push({ type: 'ORACLE_SUPPLIER_ERROR', entity: 'supplier_case', entityId: Number(c.id), orgId: c.ou_ids?.[0] ?? null, title: `${c.portal_ref} ${c.legal_name}`,
      start: new Date(c.updated_at), ownerId: c.master_by ? Number(c.master_by) : c.approved_by ? Number(c.approved_by) : null, assignedBy: 'Master Data user who ran the creation' });
  }
  for (const b of (await db.query(`SELECT b.id, b.ref, b.requested_at, c.legal_name, c.ou_ids FROM bank_change b JOIN supplier_case c ON c.id=b.case_id WHERE b.status='OPEN'`)).rows) {
    // one location: that location's AP owners; several: the multi-location owners (Mitesh 26-Nov)
    const locs = (await db.query(`SELECT DISTINCT dashboard_location FROM ou_location WHERE org_id = ANY($1)`, [b.ou_ids ?? []])).rows.map(r => r.dashboard_location);
    out.push({ type: 'BANK_CHANGE', entity: 'bank_change', entityId: Number(b.id), orgId: (b.ou_ids ?? []).length === 1 ? b.ou_ids[0] : null,
      location: locs.length === 1 ? locs[0] : null, title: `${b.ref ?? 'Bank change'} ${b.legal_name}`, start: new Date(b.requested_at), ctx: { ownerType: locs.length === 1 ? 'AP_REVIEW' : 'BANK_CHANGE' } });
  }
  for (const h of (await db.query(`SELECT id, name, status, created_at FROM sanction_hit WHERE status IN ('POSSIBLE','AWAITING_CFO')`)).rows)
    out.push({ type: 'SANCTION', entity: 'sanction_hit', entityId: Number(h.id), title: `Possible sanction match: ${h.name}`, start: new Date(h.created_at),
      ownerRole: h.status === 'AWAITING_CFO' ? 'CFO' : 'AP_FINANCE', assignedBy: h.status === 'AWAITING_CFO' ? 'CFO' : 'AP Finance team' });
  for (const d of (await db.query(`SELECT d.id, d.kind, d.valid_to, c.legal_name, c.invited_by FROM supplier_doc d JOIN supplier_case c ON c.id=d.case_id
                                    WHERE d.valid_to IS NOT NULL AND d.valid_to <= CURRENT_DATE + 30 AND c.status NOT IN ('REJECTED','CANCELLED') AND d.kind NOT LIKE 'UPDATE:%'`)).rows)
    out.push({ type: 'DOC_EXPIRY', entity: 'supplier_doc', entityId: Number(d.id), title: `${d.kind} of ${d.legal_name} expires ${String(d.valid_to instanceof Date ? d.valid_to.toISOString().slice(0, 10) : d.valid_to)}`,
      start: new Date(d.valid_to), ownerId: Number(d.invited_by), assignedBy: 'Inviter' });
  for (const r of (await db.query(`SELECT id, entity, entity_key, requested_at, requested_by FROM change_request WHERE status='PENDING'`)).rows)
    out.push({ type: 'CHANGE_REQUEST', entity: 'change_request', entityId: Number(r.id), title: `Change to ${r.entity} ${r.entity_key}`, start: new Date(r.requested_at), ownerRole: approverRole(r.entity, r.entity_key), assignedBy: 'Any checker other than the maker' });
  // v48e (4.31 point 1): role grants and role removals waiting for the second Admin - every Admin is reminded each day, no escalation
  for (const g of (await db.query(`SELECT g.id, g.role_code, g.status, COALESCE(g.remove_requested_at, g.requested_at) AS created_at, u.full_name FROM role_grant g JOIN app_user u ON u.id=g.app_user_id
                                    WHERE g.status='PENDING' OR (g.status='ACTIVE' AND g.remove_request_id IS NOT NULL)`)).rows)
    out.push({ type: 'ROLE_GRANT', entity: 'role_grant', entityId: Number(g.id), step: g.status === 'PENDING' ? undefined : 'REMOVE', title: `${g.status === 'PENDING' ? '' : 'Remove '}${g.role_code} ${g.status === 'PENDING' ? 'for' : 'from'} ${g.full_name}`, start: new Date(g.created_at), ownerRole: 'ADMIN', assignedBy: 'Any other Admin' });
  // v47 GSTR-2B option A1 (3.56): the AP user who sent the bill decides / releases / follows up; Tax is told by e-mail
  for (const g of (await db.query(`SELECT m.*, i.portal_ref, i.invoice_num, i.org_id, i.ou_location_id, i.reviewed_by, i.updated_at, c.legal_name
                                    FROM gst_match m JOIN invoice i ON i.id=m.invoice_id JOIN supplier_case c ON c.id=i.case_id
                                   WHERE m.hold_state IN ('TO_DECIDE','TO_RELEASE') OR (m.hold_state='HELD' AND m.held_seen_at IS NULL)
                                      OR (m.paid_alert_at IS NOT NULL AND m.paid_alert_ack_at IS NULL) OR (m.overdue_at IS NOT NULL AND m.overdue_done_at IS NULL AND m.status<>'MATCHED')`)).rows) {
    const location = await locOf(db, g.ou_location_id) ?? await firstLocOfOrg(db, g.org_id);
    const base = { entity: 'invoice', entityId: Number(g.invoice_id), orgId: g.org_id, location, title: `${g.portal_ref} ${g.invoice_num} – ${g.legal_name}`,
      ownerId: g.reviewed_by ? Number(g.reviewed_by) : null, assignedBy: 'AP user who sent the bill to Oracle', ctx: { billKind: 'NONPO' } };
    if (g.hold_state === 'TO_DECIDE') out.push({ ...base, type: 'GST_HOLD', step: 'DECIDE', start: new Date(g.checked_at ?? g.first_checked_at) });
    if (g.hold_state === 'HELD' && !g.held_seen_at) out.push({ ...base, type: 'GST_HOLD', step: 'CHECK', start: new Date(g.hold_at ?? g.checked_at) });
    if (g.hold_state === 'TO_RELEASE') out.push({ ...base, type: 'GST_RELEASE', step: g.release_at ? 'CHECK' : '', start: new Date(g.matched_at ?? g.checked_at) });
    if (g.paid_alert_at && !g.paid_alert_ack_at) out.push({ ...base, type: 'GST_PAID_NOT_IN_2B', start: new Date(g.paid_alert_at) });
    if (g.overdue_at && !g.overdue_done_at && g.status !== 'MATCHED') out.push({ ...base, type: 'GST_2B_OVERDUE', start: new Date(g.overdue_at), assignedBy: 'AP user who sent the bill (Tax team told by e-mail)' });
  }
  // v47a advances (3.52 / 3.60): a validated, unpaid bill of a supplier with open advances in the OU reminds the AP user who sent it to
  // apply them in the Invoice Workbench - until Oracle shows an application on the bill (V55) or AP marks "Not needed" with the reason
  for (const b of (await db.query(`SELECT i.id, i.portal_ref, i.invoice_num, i.org_id, i.ou_location_id, i.reviewed_by, i.updated_at, i.kind, c.legal_name
      FROM invoice i JOIN supplier_case c ON c.id=i.case_id
     WHERE i.status='IN_ORACLE' AND i.kind NOT IN ('ADVANCE','LD') AND i.doc_type <> 'Credit Note' AND i.adv_decision IS NULL
       AND EXISTS (SELECT 1 FROM ora_open_prepay o WHERE o.vendor_id=c.vendor_id AND o.org_id=i.org_id AND o.left_to_apply > 0)
       AND EXISTS (SELECT 1 FROM ora_invoice oi WHERE oi.invoice_id=i.oracle_invoice_id AND oi.validation_status IN ('APPROVED','AVAILABLE') AND COALESCE(oi.payment_status_flag,'N')<>'Y' AND oi.cancelled_date IS NULL)
       AND NOT EXISTS (SELECT 1 FROM ora_prepay_appl a WHERE COALESCE(a.cancelled_flag,'N')<>'Y'
                        AND (a.invoice_id=i.oracle_invoice_id OR a.invoice_id IN (SELECT ers_invoice_id FROM po_ers_link l WHERE l.invoice_id=i.id AND l.active)))`)).rows)
    out.push({ type: 'ADVANCE_APPLY', entity: 'invoice', entityId: Number(b.id), orgId: b.org_id,
      location: await locOf(db, b.ou_location_id) ?? await firstLocOfOrg(db, b.org_id), title: `${b.portal_ref} ${b.invoice_num} – ${b.legal_name}`, start: new Date(b.updated_at),
      ownerId: b.reviewed_by ? Number(b.reviewed_by) : null, assignedBy: 'AP user who sent the bill to Oracle', ctx: { billKind: b.kind === 'PO' ? 'PO' : 'NONPO' } });
  for (const x of (await db.query(`SELECT x.id, x.ref, x.org_id, x.how, x.amount, x.requested_at, o.invoice_num FROM advance_close x LEFT JOIN ora_open_prepay o ON o.invoice_id=x.prepay_invoice_id WHERE x.status='PENDING'`)).rows)
    out.push({ type: 'ADVANCE_CLOSE', entity: 'advance_close', entityId: Number(x.id), orgId: x.org_id, title: `${x.ref} ${String(x.how).replace('_', '-').toLowerCase()} ₹${Number(x.amount)} on advance ${x.invoice_num ?? ''}`,
      start: new Date(x.requested_at), ownerRole: 'AP_MANAGER', assignedBy: 'AP Manager (not the AP user who asked)' });
  for (const f of (await db.query(`SELECT f.id, f.ref, f.invoice_id, f.po_number, f.sent_by, f.sent_at, i.org_id FROM buyer_flag f JOIN invoice i ON i.id=f.invoice_id WHERE f.status='OPEN'`)).rows)
    out.push({ type: 'BUYER_FLAG', entity: 'invoice', entityId: Number(f.invoice_id), step: f.ref, orgId: f.org_id, title: `${f.ref} PO ${f.po_number ?? '—'}: waiting for the buyer`,
      start: new Date(f.sent_at), ownerId: Number(f.sent_by), assignedBy: 'AP user who flagged it' });
  for (const p of (await db.query(`SELECT id, ref, org_id, po_number, revision_num, created_at FROM po_copy WHERE status='FAILED'`)).rows)
    out.push({ type: 'PO_COPY_FAILED', entity: 'po_copy', entityId: Number(p.id), orgId: Number(p.org_id), location: await firstLocOfOrg(db, Number(p.org_id)),
      title: `PO ${p.po_number} rev ${p.revision_num}: copy not printed (${p.ref})`, start: new Date(p.created_at), ownerRole: 'AP_FINANCE', assignedBy: 'Any AP user of the unit' });
  // v48f (tracker row 37): agreement ending within its renewal alert days (notice e-mailed by agreementExpiryTick)
  for (const a of (await db.query(`SELECT a.id, a.agreement_no, a.org_id, a.valid_to, n.sent_at FROM agreement a JOIN agreement_notice n ON n.agreement_id=a.id
                                    WHERE a.status='ACTIVE' AND a.valid_to >= CURRENT_DATE AND n.stage = (SELECT min(stage) FROM agreement_notice x WHERE x.agreement_id=a.id)`)).rows)
    out.push({ type: 'AGREEMENT_EXPIRY', entity: 'agreement', entityId: Number(a.id), orgId: Number(a.org_id), location: await firstLocOfOrg(db, Number(a.org_id)),
      title: `Agreement ${a.agreement_no} ends ${String(a.valid_to instanceof Date ? a.valid_to.toISOString().slice(0, 10) : a.valid_to)}`, start: new Date(a.sent_at), ownerRole: 'AP_FINANCE', assignedBy: 'AP Finance of the unit (owner told by e-mail)' });
  // v48f BRS (tracker row 27): open reconciliation queue items, owner from Masters > BRS owners
  try {
    for (const q of (await db.query(`SELECT q.id, q.item_type, q.title, q.created_at, q.owner_id, q.owner_role, a.org_id FROM brs_queue q JOIN brs_account a ON a.id=q.account_id WHERE q.status='OPEN'`)).rows)
      out.push({ type: 'BRS_ITEM', entity: 'brs_queue', entityId: Number(q.id), step: q.item_type, orgId: q.org_id ? Number(q.org_id) : null, title: q.title, start: new Date(q.created_at),
        ownerId: q.owner_id ? Number(q.owner_id) : null, ownerRole: q.owner_id ? null : q.owner_role ?? 'AP_FINANCE', assignedBy: 'Masters › BRS owners' });
  } catch { /* BRS tables come with migration 062 */ }
  // v48g AR receipts: preparing, approving, owners of KPI / LD deductions, Oracle refusals / held / not reconciled, advance moves
  try {
    for (const i of (await db.query(`SELECT i.id, i.ref, i.status, i.amount, i.currency, i.customer_name, i.payer_text, i.created_at, i.updated_at, i.prepared_by, i.approver_level, i.error, i.posted_at, a.org_id
                                      FROM ar_item i JOIN brs_account a ON a.id=i.account_id
                                     WHERE i.status IN ('NEW','TO_PREPARE','RETURNED','PREPARED','ERROR','HELD') OR (i.status='POSTED' AND i.error IS NOT NULL)`)).rows) {
      if (i.status === 'REVERSAL') continue;
      const title = `${i.ref} ${Number(i.amount).toFixed(2)} ${i.currency} – ${i.customer_name ?? i.payer_text ?? 'payer not known'}`;
      const base = { entity: 'ar_item', entityId: Number(i.id), orgId: i.org_id ? Number(i.org_id) : null, title };
      if (['NEW', 'TO_PREPARE', 'RETURNED'].includes(i.status)) out.push({ ...base, type: 'AR_PREPARE', step: i.status, start: new Date(i.status === 'RETURNED' ? i.updated_at : i.created_at),
        ownerId: i.status === 'RETURNED' && i.prepared_by ? Number(i.prepared_by) : null, ownerRole: i.status === 'RETURNED' && i.prepared_by ? null : 'AR_TEAM', assignedBy: i.status === 'RETURNED' ? 'AR user who prepared it' : 'AR team' });
      else if (i.status === 'PREPARED') {
        const waiting = (await db.query(`SELECT 1 FROM ar_deduction WHERE item_id=$1 AND owner_status='PENDING'`, [i.id])).rowCount;
        if (!waiting) out.push({ ...base, type: 'AR_APPROVE', step: i.approver_level ?? 'APPROVER', start: new Date(i.updated_at), ownerRole: i.approver_level === 'HEAD' ? 'AR_HEAD' : 'AR_APPROVER', assignedBy: i.approver_level === 'HEAD' ? 'AR Head (above the AR approver\'s limit)' : 'AR approver' });
      } else out.push({ ...base, type: 'AR_ERROR', step: i.status, start: new Date(i.updated_at), ownerRole: i.status === 'HELD' ? 'AR_APPROVER' : 'AR_TEAM', ownerId: i.status !== 'HELD' && i.prepared_by ? Number(i.prepared_by) : null,
        assignedBy: i.status === 'HELD' ? 'AR approver decides the GL date' : 'AR user who prepared it' });
    }
    // v48h (row 55): alert items without their statement line after 2 working days; credits returned (REVERSAL: approver reverses)
    const { noLineItems } = await import('./ar/alerts.js');
    for (const r of await noLineItems(db))
      out.push({ type: 'AR_ALERT_NOLINE', entity: 'ar_item', entityId: r.id, step: 'NOLINE', orgId: r.org_id, title: `${r.ref} ${r.amount.toFixed(2)} ${r.currency} of ${r.trx_date} – ${r.payer ?? 'payer not known'}: no statement line – received? returned?`,
        start: r.due, ownerRole: 'AR_TEAM', assignedBy: 'AR team' });
    for (const r of (await db.query(`SELECT i.id, i.ref, i.amount, i.currency, i.status, i.returned_note, i.updated_at, a.org_id FROM ar_item i JOIN brs_account a ON a.id=i.account_id
                                      WHERE i.source='ALERT' AND (i.status='REVERSAL' OR (i.returned_note IS NOT NULL AND i.status NOT IN ('CANCELLED','NOT_RECEIPT')))`)).rows)
      out.push({ type: 'AR_ALERT_RETURNED', entity: 'ar_item', entityId: Number(r.id), step: r.status === 'REVERSAL' ? 'REVERSE' : 'CHECK', orgId: r.org_id ? Number(r.org_id) : null,
        title: `${r.ref} ${Number(r.amount).toFixed(2)} ${r.currency}: ${r.status === 'REVERSAL' ? 'credit returned – reverse the receipt in Oracle' : r.returned_note}`, start: new Date(r.updated_at),
        ownerRole: r.status === 'REVERSAL' ? 'AR_APPROVER' : 'AR_TEAM', assignedBy: r.status === 'REVERSAL' ? 'AR approver (reversal)' : 'AR team' });
    for (const d of (await db.query(`SELECT d.id, d.code, d.amount, c.owner, i.ref, i.customer_name, i.updated_at, l.trx_number, l.org_id FROM ar_deduction d JOIN ar_deduction_code c ON c.code=d.code JOIN ar_item i ON i.id=d.item_id JOIN ar_line l ON l.id=d.line_id
                                     WHERE d.owner_status='PENDING' AND i.status='PREPARED'`)).rows)
      out.push({ type: 'AR_DEDUCTION', entity: 'ar_deduction', entityId: Number(d.id), step: d.code, orgId: Number(d.org_id), title: `${d.ref} ${d.code} ${Number(d.amount).toFixed(2)} on ${d.trx_number} – ${d.customer_name ?? ''}`,
        start: new Date(d.updated_at), ownerRole: d.owner === 'KPI' ? 'SALES_HOD' : 'SUPPLY_CHAIN', assignedBy: d.owner === 'KPI' ? 'Sales HOD' : 'Supply Chain' });
    for (const m of (await db.query(`SELECT id, ref, org_id, customer_name, on_account, prepared_at FROM ar_move WHERE status='PREPARED'`)).rows)
      out.push({ type: 'AR_MOVE', entity: 'ar_move', entityId: Number(m.id), orgId: Number(m.org_id), title: `${m.ref} advance of ${m.customer_name ?? ''} to invoices`, start: new Date(m.prepared_at), ownerRole: 'AR_APPROVER', assignedBy: 'AR approver (not the preparer)' });
  } catch { /* AR tables come with migration 063 */ }
  // v48g bank guarantees
  try {
    for (const r of (await db.query(`SELECT r.id, r.org_id, r.po_number, r.pbg_required, r.abg_required, r.decided_at, r.decided_by FROM bg_requirement r
                                      WHERE (r.pbg_required AND NOT EXISTS (SELECT 1 FROM bank_guarantee g WHERE g.org_id=r.org_id AND g.po_number=r.po_number AND g.kind='PBG' AND g.status IN ('ACTIVE','RETURNED','INVOKED')))
                                         OR (r.abg_required AND NOT EXISTS (SELECT 1 FROM bank_guarantee g WHERE g.org_id=r.org_id AND g.po_number=r.po_number AND g.kind='ABG' AND g.status IN ('ACTIVE','RETURNED','INVOKED')))`)).rows)
      out.push({ type: 'BG_RECORD', entity: 'bg_requirement', entityId: Number(r.id), orgId: Number(r.org_id), location: await firstLocOfOrg(db, Number(r.org_id)), title: `PO ${r.po_number}: ${[r.pbg_required && 'PBG', r.abg_required && 'ABG'].filter(Boolean).join(' + ')} not recorded`,
        start: new Date(r.decided_at), ownerId: r.decided_by ? Number(r.decided_by) : null, ownerRole: 'AP_FINANCE', assignedBy: 'AP user who set the requirement' });
    for (const h of (await db.query(`SELECT h.id, h.kind, h.state, h.amount, h.org_id, h.po_number, h.created_at, i.portal_ref, i.reviewed_by FROM bg_hold h JOIN invoice i ON i.id=h.invoice_id WHERE h.state IN ('TO_HOLD','TO_RELEASE')`)).rows)
      out.push({ type: 'BG_HOLD', entity: 'bg_hold', entityId: Number(h.id), step: h.state, orgId: Number(h.org_id), location: await firstLocOfOrg(db, Number(h.org_id)),
        title: `${h.portal_ref} PO ${h.po_number}: ${h.state === 'TO_HOLD' ? 'hold' : 'release'} ${Number(h.amount).toFixed(2)} (${h.kind === 'PBG_RETENTION' ? 'PBG not received' : 'BG expired'})`, start: new Date(h.created_at),
        ownerId: h.reviewed_by ? Number(h.reviewed_by) : null, assignedBy: 'AP user who sent the bill to Oracle' });
    for (const g of (await db.query(`SELECT id, ref, bg_number, po_number, org_id, expiry_date, status, created_by FROM bank_guarantee WHERE (status='ACTIVE' AND expiry_date <= CURRENT_DATE + 15) OR status='EXPIRED'`)).rows)
      out.push({ type: 'BG_EXPIRY', entity: 'bank_guarantee', entityId: Number(g.id), step: g.status, orgId: Number(g.org_id), location: await firstLocOfOrg(db, Number(g.org_id)),
        title: `${g.bg_number} PO ${g.po_number} ${g.status === 'EXPIRED' ? 'expired' : 'expires'} ${String(g.expiry_date instanceof Date ? g.expiry_date.toISOString().slice(0, 10) : g.expiry_date)}: extension, return or invocation`,
        start: new Date(g.expiry_date), ownerRole: 'AP_FINANCE', assignedBy: 'AP Finance of the unit' });
    for (const a of (await db.query(`SELECT a.id, a.kind, a.requested_at, b.bg_number, b.po_number, b.org_id FROM bg_action a JOIN bank_guarantee b ON b.id=a.bg_id WHERE a.status='PENDING'`)).rows)
      out.push({ type: 'BG_ACTION', entity: 'bg_action', entityId: Number(a.id), step: a.kind, orgId: Number(a.org_id), title: `${a.kind === 'RETURN' ? 'Return' : 'Invoke'} ${a.bg_number} (PO ${a.po_number})`, start: new Date(a.requested_at), ownerRole: 'AP_MANAGER', assignedBy: 'AP Manager (buyer confirmed)' });
    for (const u of (await db.query(`SELECT id, file_name, uploaded_at FROM bg_upload WHERE status='PENDING'`)).rows)
      out.push({ type: 'BG_UPLOAD', entity: 'bg_upload', entityId: Number(u.id), title: `Bank guarantee upload ${u.file_name}`, start: new Date(u.uploaded_at), ownerRole: 'AP_FINANCE', assignedBy: 'A second AP user (not the uploader)' });
  } catch { /* BG tables come with migration 063 */ }
  // v48h employee expenses (approvals, audit, Oracle errors, employee supplier, advances, travel requests / Travel Desk, GST list, loads, sign-ins, data)
  try { const { expWork } = await import('./exp/jobs.js'); out.push(...await expWork(db)); } catch { /* expense tables come with migration 064 */ }
  return out;
}

/** Reads what is waiting, opens / closes work items and gives new ones an owner. */
export async function syncWork(db: Q) {
  const sla = await slaOf(db);
  const cands = await candidates(db);
  const seen = new Set<string>();
  for (const c of cands) {
    const step = c.step ?? '';
    seen.add(`${c.type}|${c.entity}|${c.entityId}|${step}`);
    const ex = (await db.query(`SELECT id, owner_id, status FROM work_item WHERE work_type=$1 AND entity=$2 AND entity_id=$3 AND step=$4`, [c.type, c.entity, c.entityId, step])).rows[0];
    const s = sla[c.type] ?? { days: 2, esc1: 'AP_MANAGER', esc2: null };
    const due = c.type === 'DOC_EXPIRY' ? c.start : addWorkingDays(c.start, s.days);
    let ownerId = c.ownerId ?? null; let how = c.assignedBy ?? '';
    const sticky = ex && ex.status === 'OPEN' && ex.owner_id && !['APPROVAL', 'SUPPLIER_REPLY'].includes(c.type);
    if (sticky) ownerId = Number(ex.owner_id);
    else if (ownerId === null && !c.ownerRole) {
      const pick = await ownerFor(db, c.ctx?.ownerType ?? c.type, { location: c.location, billKind: c.ctx?.billKind, orgId: c.orgId });
      ownerId = pick.userId; how = pick.how;
    }
    // an owner who went away (Out of office) hands the work on, except approvals (they have the delegate) and the supplier's own work
    if (sticky && ownerId && !['APPROVAL', 'SUPPLIER_REPLY'].includes(c.type) && await isAway(db, ownerId)) {
      const pick = await ownerFor(db, c.ctx?.ownerType ?? c.type, { location: c.location, billKind: c.ctx?.billKind, orgId: c.orgId });
      if (pick.userId && pick.userId !== ownerId) { ownerId = pick.userId; how = `${pick.how} (owner away)`; }
    }
    if (!ex) await db.query(`INSERT INTO work_item(work_type, entity, entity_id, step, org_id, location, title, owner_id, owner_role, assigned_by, started_at, sla_days, due_at)
                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [c.type, c.entity, c.entityId, step, c.orgId ?? null, c.location ?? null, c.title, ownerId, ownerId ? null : c.ownerRole ?? (WORK_ROLES[c.type] ?? [])[0] ?? null, how, c.start, s.days, due]);
    else await db.query(`UPDATE work_item SET status='OPEN', closed_at=NULL, title=$2, location=$3, owner_id=$4, owner_role=$5,
                           assigned_by=CASE WHEN owner_id IS DISTINCT FROM $4 THEN $6 ELSE assigned_by END WHERE id=$1`,
      [ex.id, c.title, c.location ?? null, ownerId, ownerId ? null : c.ownerRole ?? (WORK_ROLES[c.type] ?? [])[0] ?? null, how]);
  }
  for (const w of (await db.query(`SELECT id, work_type, entity, entity_id, step FROM work_item WHERE status='OPEN'`)).rows)
    if (!seen.has(`${w.work_type}|${w.entity}|${w.entity_id}|${w.step}`)) await db.query(`UPDATE work_item SET status='DONE', closed_at=now() WHERE id=$1`, [w.id]);
  return cands.length;
}

// ---------------------------------------------------------------- reminders and escalations
async function target(db: Q, kind: string | null, w: any): Promise<{ emails: string[]; note: string } | null> {
  if (!kind) return null;
  const owner = w.owner_id ? Number(w.owner_id) : null;
  if (kind === 'REPORTING_MANAGER') {
    if (!owner) return null;
    const m = await reportingManager(db, owner);
    if (!m) return { emails: [], note: 'Reporting manager not found in the employee master' };
    if (m.userId === owner) return { emails: [], note: 'The owner is their own escalation level' };
    return { emails: [m.email], note: `Reporting manager ${m.name}` };
  }
  if (kind === 'NEXT_APPROVER') {
    const chain: any[] = (await db.query('SELECT approval_chain FROM invoice WHERE id=$1', [w.entity_id])).rows[0]?.approval_chain ?? [];
    const i = chain.findIndex(s => s.status === 'PENDING');
    const next = i >= 0 ? chain.slice(i + 1).find(s => s.userId) : null;
    if (next) { const u = await activeUser(db, Number(next.userId)); if (u) return { emails: [u.login_id], note: `Next approver ${u.full_name}` }; }
    return target(db, 'REPORTING_MANAGER', w);
  }
  if (kind === 'HOD') {
    if (!owner) return null;
    const h = await hodOf(db, owner);
    return h ? { emails: [h.email], note: `HOD ${h.name}` } : { emails: [], note: 'No HOD for the owner\'s department (Department HOD master)' };
  }
  if (kind === 'AP_MANAGER' || kind === 'CFO') {
    const us = await roleUsers(db, [kind], w.org_id);
    return { emails: us.filter(u => Number(u.id) !== owner).map(u => u.login_id), note: kind === 'CFO' ? 'CFO' : 'AP Manager' };
  }
  if (kind === 'SENDER') {
    const r = (await db.query(`SELECT u.login_id, u.full_name FROM invoice i JOIN app_user u ON u.id=i.reviewed_by WHERE i.id=$1`, [w.entity_id])).rows[0];
    if (r) return { emails: [r.login_id], note: `${r.full_name}, who sent it back` };
    const pick = await ownerFor(db, 'AP_REVIEW', { location: w.location, orgId: w.org_id });
    const u = await activeUser(db, pick.userId); return u ? { emails: [u.login_id], note: `AP owner ${u.full_name}` } : null;
  }
  return null;
}

const ownerEmails = async (db: Q, w: any) => w.owner_id ? [(await activeUser(db, Number(w.owner_id)))?.login_id].filter(Boolean) as string[]
  : (await roleUsers(db, [w.owner_role ?? 'AP_FINANCE'], w.org_id)).map(u => u.login_id);

/** Reminder on the due day, level 1 when the SLA is missed, level 2 two working days after level 1.
 *  v48d (Decision Log 4.21 point 7, Mitesh 14-Dec "do not want HOD emails to fill by portal multiple emails"; 7a "10am IST",
 *  7b "yes one email"): nothing is mailed per item any more – each reminder / escalation is queued in work_digest and
 *  sendWorkDigest sends ONE e-mail a day at 10:00 IST per receiver and activity, listing every item. */
export async function tickWork(db: Q, now = new Date()) {
  const sla = await slaOf(db); let n = 0;
  const queue = async (to: string[], kind: 'DUE' | 'ESC1' | 'ESC2', w: any, line: Record<string, unknown>) => {
    for (const e of [...new Set(to.map(x => x.toLowerCase()))])
      await db.query(`INSERT INTO work_digest(to_email, kind, work_type, work_item_id, line) VALUES ($1,$2,$3,$4,$5)`, [e, kind, w.work_type, w.id, JSON.stringify(line)]);
  };
  for (const w of (await db.query(`SELECT * FROM work_item WHERE status='OPEN' AND due_at IS NOT NULL`)).rows) {
    const s = sla[w.work_type]; if (!s) continue;
    const due = new Date(w.due_at);
    const ownerName = w.owner_id ? (await activeUser(db, Number(w.owner_id)))?.full_name ?? '—' : (w.owner_role ?? '—');
    const base = { title: w.title, due: due.toISOString(), slaDays: w.sla_days, owner: ownerName, location: w.location ?? null };
    // v48e (4.31 point 1): a "daily" item is reminded again each day until it is decided
    const again = s.daily && w.reminded_at && dayStart(new Date(w.reminded_at)) < dayStart(now);
    if ((!w.reminded_at || again) && now >= dayStart(due) && w.work_type !== 'DOC_EXPIRY') {
      await queue(await ownerEmails(db, w), 'DUE', w, base);
      await db.query('UPDATE work_item SET reminded_at=$2 WHERE id=$1', [w.id, now]); n++;
    }
    if (!w.esc1_at && now > due) {
      let t = await target(db, s.esc1, w); let note = t?.note ?? '';
      if (!t || !t.emails.length) { const t2 = await target(db, s.esc2, w); if (t2?.emails.length) { note = `${note ? note + '; ' : ''}straight to ${t2.note}`; t = t2; } }
      const to = t?.emails ?? [];
      await queue(to, 'ESC1', w, { ...base, level: 1 });
      await db.query('UPDATE work_item SET esc1_at=now(), esc1_to=$2, esc1_note=$3 WHERE id=$1', [w.id, to.join(', '), note || 'No receiver']); n++;
    } else if (w.esc1_at && !w.esc2_at && s.esc2 && now > addWorkingDays(new Date(w.esc1_at), 2)) {
      const t = await target(db, s.esc2, w); const to = t?.emails ?? [];
      await queue(to, 'ESC2', w, { ...base, level: 2, level1: `${w.esc1_note} on ${dmy(w.esc1_at)}` });
      await db.query('UPDATE work_item SET esc2_at=now(), esc2_to=$2, esc2_note=$3 WHERE id=$1', [w.id, to.join(', '), t?.note ?? 'No receiver']); n++;
    }
  }
  return n;
}

/** v48d (4.21 point 7): the 10:00 IST daily mail – one per receiver and activity (work type) with all its items still open.
 *  Runs once per India day, at or after digest time (setting work_digest.time, default 10:00). Items closed since they were
 *  queued are left out; a group with nothing left sends nothing. */
export async function sendWorkDigest(db: Q, now = new Date()): Promise<number> {
  const cfg = (await db.query(`SELECT value FROM setting WHERE key='work_digest'`)).rows[0]?.value ?? {};
  const [hh, mm] = String(cfg.time ?? '10:00').split(':').map(Number);
  const ist = new Date(now.getTime() + 330 * 60_000);
  if (ist.getUTCHours() * 60 + ist.getUTCMinutes() < (hh || 10) * 60 + (mm || 0)) return 0;
  const day = ist.toISOString().slice(0, 10);
  if (!(await db.query(`INSERT INTO gst_notice(kind, key) VALUES ('WORK_DIGEST', $1) ON CONFLICT DO NOTHING RETURNING 1`, [day])).rowCount) return 0;
  const rows = (await db.query(`SELECT d.*, w.status AS item_status FROM work_digest d LEFT JOIN work_item w ON w.id=d.work_item_id
                                 WHERE d.sent_at IS NULL ORDER BY d.to_email, d.work_type, d.kind, d.id`)).rows;
  const sla = await slaOf(db);   // v48f (tracker row 17): the wording follows the case - due today, daily reminder or escalated
  const groups = new Map<string, any[]>();
  for (const r of rows) { const k = `${r.to_email}|${r.work_type}`; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(r); }
  let sent = 0;
  for (const [k, g] of groups) {
    const [to, type] = k.split('|');
    const open = g.filter(r => r.item_status === 'OPEN');
    // one line per item: the highest level it reached today
    const best = new Map<string, any>();
    for (const r of open) { const cur = best.get(String(r.work_item_id)); const rank = (x: string) => ({ DUE: 0, ESC1: 1, ESC2: 2 } as Record<string, number>)[x];
      if (!cur || rank(r.kind) > rank(cur.kind)) best.set(String(r.work_item_id), r); }
    const items = [...best.values()];
    if (items.length) {
      const label = WORK_LABEL[type] ?? type;
      const who = (await db.query(`SELECT full_name FROM app_user WHERE lower(login_id)=$1 LIMIT 1`, [to])).rows[0]?.full_name ?? null;
      const n = (kind: string) => items.filter(x => x.kind === kind).length;
      const parts = [n('ESC2') && `${n('ESC2')} still overdue`, n('ESC1') && `${n('ESC1')} overdue`, n('DUE') && `${n('DUE')} ${sla[type]?.daily ? 'waiting for your decision' : 'due today'}`].filter(Boolean).join(', ');
      const KIND: Record<string, string> = { DUE: 'Due today', ESC1: 'Overdue – escalated', ESC2: 'Still overdue (level 2)' };
      const head = ['Status', 'Item', 'Due', 'Owner'];
      const lines = items.map(x => [KIND[x.kind], String(x.line.title), dmy(x.line.due), String(x.line.owner ?? '—')]);
      const attach = items.length > MAX_ROWS_IN_BODY ? [await xlsxAttachment(`My_work_${type}_${day}.xlsx`, label, [...head, 'Level 1 told'], items.map(x => [KIND[x.kind], String(x.line.title), dmy(x.line.due), String(x.line.owner ?? '—'), x.line.level1 ?? '']))] : undefined;
      const body = `${dear(who)}

${label}: ${parts} as of ${dmy(now)}.${n('ESC1') + n('ESC2') ? ' The overdue items are escalated to you because they missed their SLA.' : ''}

`
        + (attach ? `The ${items.length} items are in the attached Excel file.` : textTable(head, lines))
        + `

${n('ESC1') + n('ESC2') ? 'Open them from My work in the AP Portal (overdue items show under "Overdue – escalated").' : sla[type]?.daily ? 'This is the daily reminder until they are decided; nothing is escalated. Open them from My work in the AP Portal.' : 'Open them from My work in the AP Portal.'}

${REGARDS}`;
      await sendMail(db, to, `AP Portal – ${label}: ${parts}`, body, false, attach);
      sent++;
    }
    await db.query(`UPDATE work_digest SET sent_at=now() WHERE id = ANY($1)`, [g.map(r => r.id)]);
  }
  return sent;
}

// ---------------------------------------------------------------- MSME master update (item 8)
/** At submission: the supplier is Micro / Small in the portal but Oracle's MSME field does not say so -> a task (the bill carries on). */
export async function msmeCheck(db: Q, caseId: number, invoiceId: number) {
  if (!oracleConfigured()) return null;
  const c = (await db.query(`SELECT vendor_id, data FROM supplier_case WHERE id=$1`, [caseId])).rows[0];
  const portal = c?.data?.msme === 'Yes' && ['Micro', 'Small'].includes(c?.data?.enterprise) ? String(c.data.enterprise) : null;
  if (!c?.vendor_id || !portal) return null;
  const ora = (await (await oracle()).select(`SELECT msme_flag, msme_type_of_enterprise FROM apps.xxdk_ap_portal_sup_v WHERE vendor_id = :v AND ROWNUM = 1`, { v: Number(c.vendor_id) }))[0];
  const ok = ora && /^Y/i.test(String(ora.msme_flag ?? '')) && String(ora.msme_type_of_enterprise ?? '').toLowerCase().includes(portal.toLowerCase());
  if (ok) return null;
  await db.query(`INSERT INTO msme_task(case_id, invoice_id, vendor_id, portal_msme, oracle_msme) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [caseId, invoiceId, c.vendor_id, portal, ora ? `${ora.msme_flag ?? '—'} ${ora.msme_type_of_enterprise ?? ''}`.trim() : 'not found']);
  return portal;
}
/** v47g (3.71 / 3.72): a Udyam number on the invoice, the master not MSME -> the same MSME master update task (source INVOICE). */
export async function msmeFromInvoice(db: Q, caseId: number, invoiceId: number, udyam: string) {
  const c = (await db.query(`SELECT vendor_id FROM supplier_case WHERE id=$1`, [caseId])).rows[0];
  if (!c?.vendor_id) return null;
  await db.query(`INSERT INTO msme_task(case_id, invoice_id, vendor_id, portal_msme, oracle_msme, source) VALUES ($1,$2,$3,$4,'not MSME in the master','INVOICE') ON CONFLICT DO NOTHING`,
    [caseId, invoiceId, c.vendor_id, `Udyam ${udyam} on the invoice`]);
  return udyam;
}
/** Open MSME tasks close themselves once Oracle shows the supplier as MSME. */
export async function msmeRecheck(db: Q) {
  if (!oracleConfigured()) return 0;
  let n = 0;
  for (const t of (await db.query(`SELECT id, vendor_id, portal_msme, source FROM msme_task WHERE status='OPEN' ORDER BY id LIMIT 30`)).rows) {
    const ora = (await (await oracle()).select(`SELECT msme_flag, msme_type_of_enterprise FROM apps.xxdk_ap_portal_sup_v WHERE vendor_id = :v AND ROWNUM = 1`, { v: Number(t.vendor_id) }).catch(() => []))[0];
    if (ora && /^Y/i.test(String(ora.msme_flag ?? '')) && (t.source === 'INVOICE' || String(ora.msme_type_of_enterprise ?? '').toLowerCase().includes(String(t.portal_msme).toLowerCase()))) {
      await db.query(`UPDATE msme_task SET status='DONE', done_at=now(), note='Oracle shows the MSME status' WHERE id=$1`, [t.id]); n++;
    }
  }
  return n;
}
