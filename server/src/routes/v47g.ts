// v47g (Decision Log 3.70 - 3.72, Mitesh 08-Dec 14:40 "finalized. also include GSTR-6A")
// - Approval set-up check (point 7): per OU, what the approval routes still miss.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool, tx } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';
import { OU_NAMES } from '../lib/ou.js';
import { GSTIN_RE, oracleSites } from '../lib/intake.js';
import { runChecks } from '../lib/onboarding.js';
import { refCaseFromRows } from './nonpo.js';
import { nextBatchAt } from '../lib/invoices.js';
import ExcelJS from 'exceljs';
import { preloadCfg } from '../lib/intake.js';
import { refreshPreloadSnapshot } from '../lib/preloadView.js';
import { maskGstin, maskPan } from '../lib/kyc.js';

const me = (req: FastifyRequest) => req.user!.id;
const bad = (reply: any, m: string, code = 400) => reply.code(code).send({ error: m });

type Gap = { orgId: number | null; unit: string; area: string; item: string; detail: string; where: string; severity: 'STOPS' | 'WARN' };

/** Point 7: what stops or weakens approval routing, per OU. Read-only; each row says where to fix it. */
export async function approvalSetupGaps(): Promise<Gap[]> {
  const out: Gap[] = [];
  const unit = (o: number | null) => o == null ? 'All units' : OU_NAMES[o] ?? String(o);
  const roleHolders = async (role: string) => (await pool.query(`SELECT g.org_id FROM role_grant g JOIN app_user u ON u.id=g.app_user_id
      WHERE g.role_code=$1 AND g.status='ACTIVE' AND u.status='ACTIVE'`, [role])).rows.map(r => r.org_id == null ? null : Number(r.org_id));
  const orgs = Object.keys(OU_NAMES).map(Number);
  // roles every OU needs
  for (const [role, label, where, sev] of [
    ['AP_MANAGER', 'AP Manager', 'Administration › Users and roles (a second Admin approves)', 'STOPS'],
    ['AP_FINANCE', 'AP Finance', 'Administration › Users and roles', 'STOPS'],
    ['AVP_FINANCE', 'AVP / VP Finance', 'Administration › Users and roles (a second Admin approves)', 'STOPS'],
  ] as const) {
    const h = await roleHolders(role);
    for (const o of orgs) if (!h.some(x => x == null || x === o))
      out.push({ orgId: o, unit: unit(o), area: 'Roles', item: label, detail: `No active ${label} for ${unit(o)}${role === 'AVP_FINANCE' ? ': a repeat advance cannot be approved' : role === 'AP_MANAGER' ? ': repeat advances, advance closing and reconciliation mails stop' : ': bills wait at AP review'}`, where, severity: sev });
  }
  if (!(await roleHolders('GST_TAX')).length) out.push({ orgId: null, unit: 'All units', area: 'Roles', item: 'Tax team (GST)', detail: 'No Tax team user: nobody can upload GSTR-2B / 6A or link bills by hand', where: 'Administration › Users and roles', severity: 'WARN' });
  // advance requesters whose approver is not an active portal approver
  for (const r of (await pool.query(`SELECT a.org_id, a.employee_code, e.name, a.approver_code, ae.name AS approver_name,
        (SELECT u.id FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.role_code='APPROVER' AND g.status='ACTIVE' WHERE u.employee_code=a.approver_code AND u.status='ACTIVE' LIMIT 1) AS approver_user,
        (SELECT u.id FROM app_user u WHERE u.employee_code=a.employee_code AND u.status='ACTIVE' LIMIT 1) AS requester_user
      FROM advance_requester a JOIN employee e ON e.code=a.employee_code JOIN employee ae ON ae.code=a.approver_code
     WHERE a.valid_from <= CURRENT_DATE AND (a.valid_to IS NULL OR a.valid_to >= CURRENT_DATE)`)).rows) {
    if (!r.requester_user) out.push({ orgId: Number(r.org_id), unit: unit(Number(r.org_id)), area: 'Advances', item: `${r.name} (${r.employee_code})`, detail: 'Advance requester has no portal login with this employee code', where: 'Administration › Users and roles (employee code on the login)', severity: 'WARN' });
    if (!r.approver_user) out.push({ orgId: Number(r.org_id), unit: unit(Number(r.org_id)), area: 'Advances', item: `${r.name} (${r.employee_code})`, detail: `Approver ${r.approver_name} (${r.approver_code}) is not an active portal user with the Approver role`, where: 'Administration › Users and roles, then Masters › Advance requesters', severity: 'STOPS' });
  }
  // approval matrix rows whose approvers are not active portal users
  for (const r of (await pool.query(`SELECT m.id, m.org_id, m.supplier_number, m.supplier_name, m.expense_type, x.email
      FROM approval_matrix m CROSS JOIN LATERAL unnest(ARRAY[m.approver1_email, m.approver2_email, m.approver3_email, m.approver4_email, m.approver5_email]) AS x(email)
     WHERE m.status='ACTIVE' AND x.email IS NOT NULL AND x.email <> ''
       AND NOT EXISTS (SELECT 1 FROM app_user u WHERE lower(u.login_id)=lower(x.email) AND u.status='ACTIVE')
     ORDER BY m.org_id, m.supplier_name LIMIT 500`)).rows)
    out.push({ orgId: Number(r.org_id), unit: unit(Number(r.org_id)), area: 'Approval matrix', item: `${r.supplier_name ?? r.supplier_number} · ${r.expense_type}`, detail: `Approver ${r.email} has no active portal login`, where: 'Administration › Users and roles, or Masters › Approval & GL matrix', severity: 'STOPS' });
  // portal suppliers (registered or Oracle-only) with no matrix row in an OU they were billed in during the last 90 days
  for (const r of (await pool.query(`SELECT DISTINCT i.org_id, c.supplier_number, c.legal_name FROM invoice i JOIN supplier_case c ON c.id=i.case_id
      WHERE i.kind='NONPO' AND i.created_at > now() - interval '90 days' AND c.supplier_number IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM approval_matrix m WHERE m.status='ACTIVE' AND m.org_id=i.org_id AND m.supplier_number=c.supplier_number)
      ORDER BY 1, 3 LIMIT 500`)).rows)
    out.push({ orgId: Number(r.org_id), unit: unit(Number(r.org_id)), area: 'Approval matrix', item: `${r.legal_name} (${r.supplier_number})`, detail: 'Non-PO bills in the last 90 days but no matrix row: such a bill cannot be sent', where: 'Masters › Approval & GL matrix', severity: 'STOPS' });
  // employees in use without reporting manager / e-mail (escalations)
  const emp = (await pool.query(`SELECT e.code, e.name, e.unit FROM employee e JOIN app_user u ON u.employee_code=e.code AND u.status='ACTIVE'
      WHERE e.status='ACTIVE' AND (COALESCE(e.reporting_manager_code,'')='' OR COALESCE(e.email,'')='') ORDER BY e.name LIMIT 500`)).rows;
  for (const e of emp) out.push({ orgId: null, unit: e.unit ?? 'All units', area: 'Escalations', item: `${e.name} (${e.code})`, detail: 'Reporting manager code or e-mail missing in the employee master: escalations and the paid-not-in-2B alert cannot reach the manager', where: 'Masters › Employee master', severity: 'WARN' });
  // work owners and stores contacts without a login
  for (const w of (await pool.query(`SELECT work_type, location, bill_kind FROM work_owner WHERE status='ACTIVE' AND COALESCE(owner1_login,'')='' ORDER BY 1, 2`)).rows)
    out.push({ orgId: null, unit: w.location ?? 'Any location', area: 'Work owners', item: `${String(w.work_type).replace(/_/g, ' ').toLowerCase()} ${w.bill_kind !== 'ALL' ? `(${w.bill_kind})` : ''}`.trim(), detail: '1st owner has no portal login picked', where: 'Masters › Work owners', severity: 'WARN' });
  const sc = (await pool.query(`SELECT org_id FROM stores_contact WHERE status='ACTIVE' AND COALESCE(owner1_login,'')<>''`)).rows.map(r => Number(r.org_id));
  for (const o of orgs) if (!sc.includes(o)) out.push({ orgId: o, unit: unit(o), area: 'Stores contacts', item: 'Stores contact', detail: 'No Stores contact with a login: GRN fixes fall back to the po_contacts setting', where: 'Masters › Stores contacts', severity: 'WARN' });
  return out;
}

const taskOut = (t: any) => ({ id: Number(t.id), ref: t.ref, itemId: Number(t.item_id), itemRef: t.item_ref, kind: t.kind, status: t.status, orgId: t.org_id == null ? null : Number(t.org_id),
  unit: t.org_id == null ? null : OU_NAMES[Number(t.org_id)] ?? null, gstin: t.gstin, pan: t.pan, name: t.name, address: t.address, state: t.state, pin: t.pin, email: t.email,
  vendorId: t.vendor_id == null ? null : Number(t.vendor_id), supplierNumber: t.supplier_number, caseId: t.case_id == null ? null : Number(t.case_id), caseRef: t.case_ref ?? null,
  startedBy: t.started_name ?? null, startedAt: t.started_at, createdAt: t.created_at, mailFrom: t.mail_from ?? null });

export default async function v47gRoutes(app: FastifyInstance) {
  // v47i (3.78 point 7): home card "Sending to Oracle" for AP - per unit of the user: queued (next batch), importing / validating,
  // Oracle errors today, in Oracle today
  app.get('/api/home/oracle-sending', { preHandler: requireUser('AP_FINANCE', 'AP_MANAGER', 'ADMIN') }, async (req) => {
    const orgs = req.user!.roles.filter(r => ['AP_FINANCE', 'AP_MANAGER', 'ADMIN'].includes(r.role)).map(r => r.orgId);
    const all = orgs.includes(null);
    const rows = (await pool.query(`SELECT i.org_id,
         count(*) FILTER (WHERE i.status='POSTING' AND COALESCE(i.oracle_step,'QUEUED') = 'QUEUED')::int AS queued,
         count(*) FILTER (WHERE i.status='POSTING' AND COALESCE(i.oracle_step,'QUEUED') <> 'QUEUED')::int AS running,
         count(*) FILTER (WHERE i.status='ORACLE_ERROR')::int AS errors,
         count(*) FILTER (WHERE i.status='IN_ORACLE' AND i.updated_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')::int AS today
       FROM invoice i WHERE i.status IN ('POSTING','ORACLE_ERROR','IN_ORACLE') AND ($1 OR i.org_id = ANY($2::int[]))
       GROUP BY i.org_id ORDER BY i.org_id`, [all, orgs.filter(x => x !== null)])).rows;
    let next: string | null = null;
    try { const n = await nextBatchAt(pool); next = n ? new Date(n).toISOString() : null; } catch { /* batches off */ }
    const units = rows.map(r => ({ orgId: Number(r.org_id), ou: OU_NAMES[Number(r.org_id)] ?? String(r.org_id), queued: r.queued, running: r.running, errors: r.errors, today: r.today }));
    const sum = (k: 'queued' | 'running' | 'errors' | 'today') => units.reduce((a, u) => a + u[k], 0);
    return { queued: sum('queued'), running: sum('running'), errors: sum('errors'), today: sum('today'), nextBatchAt: next, units };
  });
  // ------------------------------------------------------------ point 6: e-mail intake - AP Finance adds a missing supplier / GST site
  const TASK_SQL = `SELECT t.*, x.ref AS item_ref, x.mail_from, c.portal_ref AS case_ref, u.full_name AS started_name FROM intake_supplier_task t JOIN index_item x ON x.id=t.item_id
      LEFT JOIN supplier_case c ON c.id=t.case_id LEFT JOIN app_user u ON u.id=t.started_by`;
  app.get('/api/intake-tasks', { preHandler: requireUser('AP_FINANCE', 'INDEXER', 'MASTER_DATA') }, async () =>
    (await pool.query(`${TASK_SQL} WHERE t.status IN ('OPEN','STARTED') ORDER BY t.created_at`)).rows.map(taskOut));
  app.get('/api/intake-tasks/by-item/:itemId', { preHandler: requireUser('AP_FINANCE', 'INDEXER', 'MASTER_DATA') }, async (req) => {
    const t = (await pool.query(`${TASK_SQL} WHERE t.item_id=$1 ORDER BY t.id DESC LIMIT 1`, [Number((req.params as any).itemId)])).rows[0];
    return t ? taskOut(t) : null;
  });
  const startBody = z.object({
    legalName: z.string().trim().min(3, 'Supplier name').max(240).optional(), email: z.string().trim().toLowerCase().email('Supplier e-mail is not valid').optional(),
    gstin: z.string().trim().toUpperCase().regex(GSTIN_RE, 'GSTIN is not valid'), stateCode: z.string().trim().regex(/^\d{2}$/).optional(),
    addressLine1: z.string().trim().min(3, 'Address line 1').max(240), addressLine2: z.string().trim().max(240).optional(), city: z.string().trim().min(2, 'City').max(60),
    pin: z.string().trim().regex(/^\d{6}$/, 'PIN code: 6 digits'), orgId: z.coerce.number().int(),
  });
  const openTask = async (id: number) => (await pool.query(`SELECT * FROM intake_supplier_task WHERE id=$1`, [id])).rows[0];
  // a new supplier: an internal-entry registration (as for foreign suppliers), pre-filled from the invoice; AP Finance completes it under
  // Vendor onboarding, then the usual approval and Master Data creation in Oracle. The item links by itself once the supplier is in Oracle.
  app.post('/api/intake-tasks/:id/start-supplier', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const t = await openTask(Number((req.params as any).id));
    if (!t || t.kind !== 'NEW_SUPPLIER' || t.status !== 'OPEN') return bad(reply, 'Not an open new-supplier task');
    const p = startBody.safeParse(req.body); if (!p.success) return bad(reply, p.error.issues.map(i => i.message).join('; '));
    const d = p.data;
    if (!d.legalName || !d.email) return bad(reply, 'Enter the supplier name and the supplier e-mail');
    if (d.email.endsWith('@dorfketal.com')) return bad(reply, 'The supplier e-mail cannot be a @dorfketal.com address');
    if (!OU_NAMES[d.orgId]) return bad(reply, 'Pick the operating unit');
    if ((await pool.query(`SELECT 1 FROM supplier_site s JOIN supplier_case c ON c.id=s.case_id WHERE upper(s.gstin)=$1 AND c.status NOT IN ('REJECTED','CANCELLED')`, [d.gstin])).rowCount)
      return bad(reply, 'This GSTIN is already on a supplier record in the portal');
    const out = await tx(async c => {
      const id = Number((await c.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, pan, invited_by, internal_entry, data)
          VALUES ('NEW','DRAFT',$1,$2,$3,'PURCHASE & PAYMENT','E-mail intake',$4,$5,$6,true,$7) RETURNING id`,
        [d.legalName, d.email, [d.orgId], `Bill ${t.ref} e-mailed by a supplier not in Oracle`, d.gstin.slice(2, 12), me(req),
         JSON.stringify({ legalName: d.legalName, domestic: 'Domestic', currency: 'INR', pan: d.gstin.slice(2, 12), cemail: d.email })])).rows[0].id);
      await c.query(`UPDATE supplier_case SET portal_ref = next_ref('SP') WHERE id=$1 AND portal_ref IS NULL`, [id]);
      await c.query(`INSERT INTO supplier_site(case_id, reg_type, gst_registered, gstin, state_code, address_line1, address_line2, city, pin)
                     VALUES ($1,'Registered',true,$2,$3,$4,$5,$6,$7)`, [id, d.gstin, d.stateCode ?? d.gstin.slice(0, 2), d.addressLine1, d.addressLine2 ?? null, d.city, d.pin]);
      await c.query(`UPDATE intake_supplier_task SET status='STARTED', case_id=$2, started_by=$3, started_at=now() WHERE id=$1`, [t.id, id, me(req)]);
      await audit(c, { actorId: me(req), action: 'INTAKE_SUPPLIER_STARTED', entity: 'supplier_case', entityKey: String(id), newValue: { task: t.ref, item: t.item_id, legalName: d.legalName, gstin: d.gstin }, ip: req.ip });
      return { id, ref: (await c.query(`SELECT portal_ref FROM supplier_case WHERE id=$1`, [id])).rows[0].portal_ref };
    });
    return { ...out, next: `Complete ${out.ref} under Vendor › Vendor onboarding (filled by Dorf Ketal), then submit it for approval.` };
  });
  // a new GST site of a supplier already in Oracle: the site is added to its reference record (made now if needed) and submitted for
  // approval as an added site (the same path as a supplier's own "add a site"); Master Data then creates it in Oracle.
  app.post('/api/intake-tasks/:id/start-site', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const t = await openTask(Number((req.params as any).id));
    if (!t || t.kind !== 'NEW_SITE' || t.status !== 'OPEN') return bad(reply, 'Not an open new-site task');
    const p = startBody.safeParse(req.body); if (!p.success) return bad(reply, p.error.issues.map(i => i.message).join('; '));
    const d = p.data;
    if (!OU_NAMES[d.orgId]) return bad(reply, 'Pick the operating unit');
    let caseId = Number((await pool.query(`SELECT id FROM supplier_case WHERE vendor_id=$1 AND (status='ACTIVE' OR oracle_only OR change_kind IS NOT NULL) ORDER BY oracle_only, id DESC LIMIT 1`, [t.vendor_id])).rows[0]?.id ?? 0);
    if (!caseId) {
      const rows = await oracleSites(pool, 'number', String(t.supplier_number));
      if (!rows.length) return bad(reply, 'The Oracle supplier is not in the nightly copy any more');
      caseId = await refCaseFromRows(pool, rows, me(req), 'INTAKE');
    }
    const k = (await pool.query(`SELECT * FROM supplier_case WHERE id=$1`, [caseId])).rows[0];
    if (k.status !== 'ACTIVE' || k.change_kind) return bad(reply, `${k.portal_ref}: a request for this supplier is already with Dorf Ketal`);
    if ((await pool.query(`SELECT 1 FROM supplier_site WHERE case_id=$1 AND upper(gstin)=$2`, [caseId, d.gstin])).rowCount) return bad(reply, 'This GSTIN is already a site of the supplier');
    await tx(async c => {
      await c.query(`INSERT INTO supplier_site(case_id, reg_type, gst_registered, gstin, state_code, address_line1, address_line2, city, pin)
                     VALUES ($1,'Registered',true,$2,$3,$4,$5,$6,$7)`, [caseId, d.gstin, d.stateCode ?? d.gstin.slice(0, 2), d.addressLine1, d.addressLine2 ?? null, d.city, d.pin]);
      await c.query(`UPDATE supplier_case SET oracle_only=false, internal_entry=true, invited_by=COALESCE(invited_by,$2), contact_email=CASE WHEN contact_email='' THEN COALESCE($3,'') ELSE contact_email END,
                       ou_ids=(SELECT array_agg(DISTINCT x) FROM unnest(ou_ids || $4::int[]) x), status='SUBMITTED', change_kind='ADD_SITE', submitted_at=now(),
                       approved_by=NULL, master_by=NULL, review_note=NULL, updated_at=now() WHERE id=$1`,
        [caseId, me(req), d.email && !d.email.endsWith('@dorfketal.com') ? d.email : null, [d.orgId]]);
      await c.query(`UPDATE intake_supplier_task SET status='STARTED', case_id=$2, started_by=$3, started_at=now() WHERE id=$1`, [t.id, caseId, me(req)]);
      await audit(c, { actorId: me(req), action: 'INTAKE_SITE_STARTED', entity: 'supplier_case', entityKey: String(caseId), newValue: { task: t.ref, item: t.item_id, gstin: d.gstin, orgId: d.orgId }, ip: req.ip });
    });
    await runChecks(pool, caseId);
    return { id: caseId, ref: k.portal_ref, next: `${k.portal_ref}: the new GST site goes for approval (a second AP Finance user), then Master Data creates it in Oracle.` };
  });

  // ------------------------------------------------------------ 12-month pre-load (3.70 - 3.72): Oracle reference records in one batch
  // Admin uploads the supplier numbers (RS7 of DK_AP_v47g_Recent_Suppliers_Count_v1.2.sql, .xlsx or .csv with a SUPPLIER_NUMBER column);
  // the portal applies the exclusions (setting supplier_preload) and the nightly Oracle copy; a second Admin approves; then the records
  // are made together. No e-mails go out.
  const numbersOf = async (file: { fileName: string; base64: string }): Promise<string[]> => {
    const buf = Buffer.from(file.base64, 'base64');
    let rows: string[][] = [];
    if (/\.csv$/i.test(file.fileName)) rows = buf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.split(',').map(x => x.replace(/^"|"$/g, '').trim()));
    else { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any); const ws = wb.worksheets[0];
      ws?.eachRow(r => { rows.push((r.values as any[]).slice(1).map(v => String(v?.text ?? v?.result ?? v ?? '').trim())); }); }
    const h = rows.findIndex(r => r.some(c => /^SUPPLIER_NUMBER$/i.test(c)));
    if (h < 0) throw Object.assign(new Error('The file needs a SUPPLIER_NUMBER column'), { statusCode: 400 });
    const col = rows[h].findIndex(c => /^SUPPLIER_NUMBER$/i.test(c));
    return [...new Set(rows.slice(h + 1).map(r => String(r[col] ?? '').trim()).filter(x => /^\w+$/.test(x)))];
  };
  const planOf = async (numbers: string[]) => {
    const cfg = await preloadCfg(pool);
    const have = new Set((await pool.query(`SELECT supplier_number FROM supplier_case WHERE supplier_number = ANY($1) AND (status='ACTIVE' OR oracle_only OR change_kind IS NOT NULL)`, [numbers])).rows.map(r => r.supplier_number));
    const load: string[] = [], excluded: string[] = [], notActive: string[] = [], already: string[] = []; const byOu: Record<string, number> = {};
    for (const n of numbers) {
      if (cfg.excludeSuppliers.includes(n)) { excluded.push(n); continue; }
      if (have.has(n)) { already.push(n); continue; }
      const rows = await oracleSites(pool, 'number', n);
      if (!rows.length) { (await pool.query(`SELECT 1 FROM mx.sup_v WHERE supplier_number=$1 LIMIT 1`, [n]).catch(() => ({ rowCount: 0 }))).rowCount ? excluded.push(n) : notActive.push(n); continue; }
      load.push(n); for (const o of new Set(rows.map(r => Number(r.org_id)))) byOu[OU_NAMES[o] ?? String(o)] = (byOu[OU_NAMES[o] ?? String(o)] ?? 0) + 1;
    }
    return { total: numbers.length, load, excluded, notActive, already, byOu };
  };
  app.post('/api/preload', { preHandler: requireUser('ADMIN'), bodyLimit: 12 * 1024 * 1024 }, async (req, reply) => {
    const f = z.object({ fileName: z.string().min(1).max(200), base64: z.string().min(10) }).safeParse((req.body as any)?.file);
    if (!f.success) return bad(reply, 'Attach the .xlsx or .csv with the SUPPLIER_NUMBER column');
    if (!(await pool.query(`SELECT to_regclass('mx.sup_v') AS t`)).rows[0]?.t) return bad(reply, 'The nightly copy of Oracle suppliers is not loaded yet (Administration › Oracle connection › Full load now)');
    const numbers = await numbersOf(f.data);
    if (!numbers.length) return bad(reply, 'No supplier numbers in the file');
    const plan = await planOf(numbers);
    const r = (await pool.query(`INSERT INTO supplier_preload(file_name, numbers, plan, requested_by) VALUES ($1,$2,$3,$4) RETURNING id, ref`, [f.data.fileName, numbers,
      JSON.stringify({ ...plan, counts: { total: plan.total, load: plan.load.length, excluded: plan.excluded.length, notActive: plan.notActive.length, already: plan.already.length } }), me(req)])).rows[0];
    await audit(pool, { actorId: me(req), action: 'PRELOAD_PROPOSED', entity: 'supplier_preload', entityKey: String(r.id), newValue: { file: f.data.fileName, total: numbers.length, load: plan.load.length }, ip: req.ip });
    return { id: Number(r.id), ref: r.ref, counts: { total: plan.total, load: plan.load.length, excluded: plan.excluded.length, notActive: plan.notActive.length, already: plan.already.length }, byOu: plan.byOu };
  });
  app.get('/api/preload', { preHandler: requireUser('ADMIN', 'AP_FINANCE', 'MASTER_DATA') }, async () => (await pool.query(`SELECT p.id, p.ref, p.status, p.file_name, p.plan->'counts' AS counts, p.plan->'byOu' AS by_ou,
      p.requested_at, ru.full_name AS requested_by, p.decided_at, du.full_name AS decided_by, p.decision_note, p.loaded, p.loaded_at
      FROM supplier_preload p JOIN app_user ru ON ru.id=p.requested_by LEFT JOIN app_user du ON du.id=p.decided_by ORDER BY p.id DESC LIMIT 50`)).rows);
  app.post('/api/preload/:id/decide', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ approve: z.boolean(), note: z.string().trim().max(300).default('') }).safeParse(req.body);
    if (!b.success) return bad(reply, 'Approve or reject');
    const p = (await pool.query(`SELECT * FROM supplier_preload WHERE id=$1`, [id])).rows[0];
    if (!p || p.status !== 'PROPOSED') return bad(reply, 'Not waiting for approval');
    if (Number(p.requested_by) === me(req)) return bad(reply, 'A second Admin approves the load (maker-checker)', 403);
    if (!b.data.approve) {
      await pool.query(`UPDATE supplier_preload SET status='REJECTED', decided_by=$2, decided_at=now(), decision_note=$3 WHERE id=$1`, [id, me(req), b.data.note]);
      await audit(pool, { actorId: me(req), action: 'PRELOAD_REJECTED', entity: 'supplier_preload', entityKey: String(id), newValue: { note: b.data.note }, ip: req.ip });
      return { status: 'REJECTED' };
    }
    await pool.query(`UPDATE supplier_preload SET status='APPROVED', decided_by=$2, decided_at=now(), decision_note=$3 WHERE id=$1`, [id, me(req), b.data.note]);
    let n = 0;
    for (const num of (p.plan?.load ?? []) as string[]) {
      const rows = await oracleSites(pool, 'number', num);
      if (!rows.length) continue;
      try { await tx(async c => { const cid = await refCaseFromRows(c, rows, me(req), 'PRELOAD'); await c.query(`UPDATE supplier_case SET preload_id=COALESCE(preload_id,$2) WHERE id=$1`, [cid, id]); }); n++; }
      catch (e) { req.log.warn(e, `pre-load of ${num} failed`); }
    }
    await pool.query(`UPDATE supplier_preload SET status='LOADED', loaded=$2, loaded_at=now() WHERE id=$1`, [id, n]);
    // v48a point 25: the Pre-loaded suppliers tab has the new ones at once (then every hour)
    void refreshPreloadSnapshot(pool).catch(e => req.log.warn(e, 'pre-loaded suppliers snapshot failed'));
    await audit(pool, { actorId: me(req), action: 'PRELOAD_LOADED', entity: 'supplier_preload', entityKey: String(id), newValue: { loaded: n }, ip: req.ip });
    return { status: 'LOADED', loaded: n };
  });

  // v48a point 25 (Decision Log 4.05 - 4.08): every supplier added by any pre-load, with the minimum Oracle data (refreshed hourly)
  app.get('/api/preload/suppliers', { preHandler: requireUser('ADMIN', 'AP_FINANCE', 'MASTER_DATA') }, async () => {
    const rows = (await pool.query(
      `SELECT c.id, c.supplier_number, c.status, c.oracle_only, c.portal_ref, COALESCE(s.vendor_name, c.legal_name) AS name, s.pan, s.gstins, s.units, s.active_sites,
              s.oracle_status, s.last_txn_date::text AS last_txn_date, s.refreshed_at, s.last_txn_read_at, p.ref AS preload_ref, COALESCE(p.loaded_at, c.invited_at) AS loaded_at
         FROM supplier_case c LEFT JOIN preload_snapshot s ON s.case_id = c.id LEFT JOIN supplier_preload p ON p.id = c.preload_id
        WHERE c.ref_source = 'PRELOAD' ORDER BY name`)).rows;
    const STAT: Record<string, string> = { PENDING_INVITE: 'Invite awaiting approval', INVITED: 'Invited', DRAFT: 'Registration in progress', SUBMITTED: 'Submitted',
      RETURNED: 'Changes requested', APPROVED: 'With Master Data', CREATING: 'Being created in Oracle', ORACLE_ERROR: 'Oracle error', ACTIVE: 'On the portal', REJECTED: 'Rejected' };
    const times = rows.map(r => r.refreshed_at).filter(Boolean).map(x => new Date(x).getTime());
    const txn = rows.map(r => r.last_txn_read_at).filter(Boolean).map(x => new Date(x).getTime());
    return {
      asOf: times.length ? new Date(Math.min(...times)).toISOString() : null,
      lastTxnAsOf: txn.length ? new Date(Math.max(...txn)).toISOString() : null,
      rows: rows.map(r => ({ id: Number(r.id), supplierNumber: r.supplier_number, name: r.name, pan: maskPan(r.pan), gstins: (r.gstins ?? []).map((g: string) => maskGstin(g)).join(', '),
        units: r.units ?? '', activeSites: r.active_sites == null ? null : Number(r.active_sites), oracleStatus: r.oracle_status ?? 'Not refreshed yet',
        lastTxnDate: r.last_txn_date, preloadRef: r.preload_ref ?? '', loadedAt: r.loaded_at,
        portalStatus: r.oracle_only ? 'Reference only (no login)' : STAT[r.status] ?? r.status, portalRef: r.portal_ref })),
    };
  });

  app.get('/api/admin/approval-setup', { preHandler: requireUser('ADMIN', 'AP_MANAGER', 'AP_FINANCE', 'CFO') }, async () => {
    const gaps = await approvalSetupGaps();
    return { checkedAt: new Date().toISOString(), stops: gaps.filter(g => g.severity === 'STOPS').length, warns: gaps.filter(g => g.severity === 'WARN').length, gaps };
  });
}
