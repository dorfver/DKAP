import type { FastifyInstance } from 'fastify';
import { ouName, ouNames } from '../lib/ou.js';
import { z } from 'zod';
import { pool, settingNum, tx, type Q } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';
import { issueSetPasswordLink } from './auth.js';
import { inLov } from '../lib/lov.js';
import { config } from '../config.js';

// Segregation of duties (TSD s.4): an Admin may not also approve bills, suppliers or changes.
// Roles that may not be held together with Admin. AP Finance is allowed with Admin only when
// ADMIN_WITH_FINANCE=true outside PROD (UAT decision 19-Nov).
/** Segregation-of-duties conflicts the portal enforces (Admin vs AP Finance / Approver / Master Data), for held + asked roles. */
function sodOf(held: string[], asked: string[]): string[] {
  const all = new Set([...held, ...asked]); const out: string[] = [];
  if (all.has('ADMIN')) for (const r of ADMIN_CONFLICTS()) if (all.has(r))
    out.push(`ADMIN with ${r}${asked.includes('ADMIN') || asked.includes(r) ? ' (asked now)' : ''}: not allowed – reject one of them`);
  // v48a point 11 (Decision Log 4.05 / 4.06, Mitesh "warn"): pairs that are allowed but shown in red for the second Admin
  for (const [a, b, why] of SOD_WARN) if (all.has(a) && all.has(b))
    out.push(`Warning – ${a} with ${b}${[a, b].some(x => asked.includes(x)) ? ' (asked now)' : ''}: ${why}`);
  if (BRS_BOTH(all)) out.push(`BRS_PREPARER with BRS_REVIEWER${['BRS_PREPARER', 'BRS_REVIEWER'].some(x => asked.includes(x)) ? ' (asked now)' : ''}: not allowed – reject one of them`);
  // v47 (ITGC A8): the Auditor holds no other role
  if (all.has('AUDITOR') && all.size > 1) out.push(`AUDITOR with ${[...all].filter(r => r !== 'AUDITOR').join(', ')}: the Auditor holds no other role – reject one of them`);
  return out;
}
/** v47 (ITGC A8, 3.48): the Auditor alone, and only for a user with an end date (Valid until). */
function auditorProblem(after: Set<string>, validUntil: string | Date | null | undefined): string | null {
  if (!after.has('AUDITOR')) return null;
  if (after.size > 1) return 'The Auditor role is read-only and is not combined with any other role';
  if (!validUntil) return 'The Auditor role needs an end date: set "Valid until" for this user first';
  return null;
}
/** v48a point 11: segregation-of-duties pairs that only warn (the second Admin decides). Same-OU pairs are named so. */
const SOD_WARN: [string, string, string][] = [
  ['AP_FINANCE', 'APPROVER', 'the same person could approve a bill and then code and send it to Oracle (the portal still stops this on each bill)'],
  ['AP_FINANCE', 'MASTER_DATA', 'the same person could invite or approve a supplier and also create it in Oracle'],
  ['MASTER_DATA', 'APPROVER', 'the same person could create a supplier in Oracle and approve its bills'],
  // v48e (4.32, Mitesh 15-Dec 13:14 "1b waring for Segregation of duties"): AP Admin sets the rules the others work by
  ['AP_ADMIN', 'AP_FINANCE', 'the same person could change a rule (setting, owner, contact) and then work bills under it'],
  ['AP_ADMIN', 'APPROVER', 'the same person could change a rule (SLA, HOD, owner) and approve bills under it'],
  // v48g (AR design note, roles and SoD): the person who prepares a receipt never approves it - the portal stops it on each receipt
  ['AR_TEAM', 'AR_APPROVER', 'the same person could prepare a customer receipt and approve receipts (the portal still stops it on each receipt)'],
  ['AR_TEAM', 'AR_HEAD', 'the same person could prepare a customer receipt and approve receipts above the limit (the portal still stops it on each receipt)'],
];
// v48l (tracker row 63, Mitesh 31-Dec 16:52 "finalized"): the BRS Preparer never also reviews - one person cannot hold both
const BRS_BOTH = (set: Set<string>) => set.has('BRS_PREPARER') && set.has('BRS_REVIEWER');
const BRS_BOTH_MSG = 'BRS Preparer and BRS Reviewer cannot be held by one person (the preparer never reviews the monthly BRS)';
const ADMIN_CONFLICTS = () => config.adminWithFinance ? ['APPROVER', 'MASTER_DATA'] : ['AP_FINANCE', 'APPROVER', 'MASTER_DATA'];

async function activeRoles(db: Q, userId: number): Promise<string[]> {
  return (await db.query(`SELECT role_code FROM role_grant WHERE app_user_id=$1 AND status IN ('ACTIVE','PENDING')`, [userId]))
    .rows.map(r => r.role_code);
}

export default async function userRoutes(app: FastifyInstance) {
  // User administration belongs to the Admin (Mitesh, 19-Nov); AP Finance no longer sees users or roles.
  app.get('/api/users', { preHandler: requireUser('ADMIN') }, async (req) => {
    const q = (req.query as { q?: string }).q?.trim().toLowerCase() ?? '';
    const r = await pool.query(
      `SELECT u.id, u.login_id, u.full_name, u.user_type, u.employee_code, u.status, u.last_login_at, u.end_date, u.created_at,
              u.mobile, u.ou_access, u.valid_until, u.request_ref, e.unit, e.department, e.location,
              cb.full_name AS created_by_name, sc.supplier_number, sc.legal_name AS supplier_name, sc.portal_ref AS supplier_ref, sc.status AS supplier_status,
              COALESCE(json_agg(json_build_object('id', g.id, 'role', g.role_code, 'orgId', g.org_id, 'status', CASE WHEN g.status='ACTIVE' AND g.remove_request_id IS NOT NULL THEN 'PENDING_REMOVE' ELSE g.status END))
                       FILTER (WHERE g.id IS NOT NULL), '[]') AS roles
         FROM app_user u
         LEFT JOIN employee e ON e.code = u.employee_code
         LEFT JOIN app_user cb ON cb.id = u.created_by
         LEFT JOIN supplier_case sc ON sc.app_user_id = u.id          -- v47h (3.75 point 6): the supplier of a supplier login
         LEFT JOIN role_grant g ON g.app_user_id = u.id AND g.status IN ('ACTIVE','PENDING')
        WHERE ($1 = '' OR u.login_id LIKE '%'||$1||'%' OR lower(u.full_name) LIKE '%'||$1||'%')
        GROUP BY u.id, e.unit, e.department, e.location, cb.full_name, sc.supplier_number, sc.legal_name, sc.portal_ref, sc.status ORDER BY u.full_name LIMIT 2000`, [q]);
    return r.rows;
  });

  // DK staff users only; supplier users are created by supplier onboarding (Release 2).
  const createBody = z.object({
    employeeCode: z.string().trim().min(2).max(20),
    loginId: z.string().trim().toLowerCase().email().optional().or(z.literal('')),   // v48k (E1): empty = the employee master e-mail
    mobile: z.string().trim().regex(/^\+?[0-9 ]{10,15}$/, 'mobile: 10 to 15 digits').optional().or(z.literal('')),
    ouAccess: z.array(z.number().int()).min(1, 'pick at least one operating unit'),
    validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),
    requestRef: z.string().trim().min(3, 'request reference is required').max(300),
    // roles asked for with the user (Mitesh 24-Nov): requested in the same step, each still approved by a second Admin
    roles: z.array(z.object({ role: z.string().trim().min(2).max(30), orgIds: z.array(z.number().int()).optional() })).max(10).optional(),
  });
  app.post('/api/users', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const p = createBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => i.message).join('; ') });
    const d = { ...p.data, loginId: p.data.loginId ?? '' };
    const emp = (await pool.query(`SELECT code, name, lower(email) AS email, mobile FROM employee WHERE code=$1 AND status='ACTIVE'`, [d.employeeCode])).rows[0];
    if (!emp) return reply.code(400).send({ error: 'Employee code is not an active employee in the employee master' });
    // v48k (review E1): the user ID and mobile come from the employee master; a different user ID only for a test login (…test@dorfketal.com)
    const isTest = (l: string) => /test\d*@dorfketal\.com$/.test(l);
    if (!d.loginId) {
      if (!emp.email || !emp.email.endsWith('@dorfketal.com')) return reply.code(400).send({ error: `The employee master has no Dorf Ketal e-mail for ${emp.name} (${emp.code}): Master Data updates the employee master first` });
      d.loginId = emp.email;
    } else if (d.loginId !== emp.email && !isTest(d.loginId)) return reply.code(400).send({ error: `The user ID is the employee's e-mail in the employee master (${emp.email ?? 'none yet'}); another ID only for a test login (…test@dorfketal.com)` });
    if (!d.loginId.endsWith('@dorfketal.com')) return reply.code(400).send({ error: 'Staff user IDs must be @dorfketal.com addresses' });
    if (!d.mobile && emp.mobile) d.mobile = String(emp.mobile);
    for (const o of d.ouAccess) if (!(await inLov(pool, 'ou', o))) return reply.code(400).send({ error: `ORG_ID ${o} is not an operating unit in scope` });
    if (d.validUntil && d.validUntil < new Date().toISOString().slice(0, 10)) return reply.code(400).send({ error: 'Valid until is in the past' });
    if ((await pool.query('SELECT 1 FROM app_user WHERE login_id=$1', [d.loginId])).rowCount)
      return reply.code(409).send({ error: 'This user ID already exists' });
    if ((await pool.query(`SELECT 1 FROM app_user WHERE employee_code=$1 AND status <> 'ENDED'`, [d.employeeCode])).rowCount)
      return reply.code(409).send({ error: 'This employee already has a portal user' });
    const roles = d.roles ?? [];
    const known = (await pool.query(`SELECT code FROM role WHERE code <> 'SUPPLIER'`)).rows.map(r => r.code);
    for (const r of roles) {
      if (!known.includes(r.role)) return reply.code(400).send({ error: `Role ${r.role} is not a staff role` });
      for (const o of r.orgIds ?? []) if (!d.ouAccess.includes(o)) return reply.code(400).send({ error: `${r.role}: ORG_ID ${o} is not in the user's OU access` });
    }
    const set = new Set(roles.map(r => r.role));
    if (set.has('ADMIN') && [...set].some(x => ADMIN_CONFLICTS().includes(x)))
      return reply.code(400).send({ error: config.adminWithFinance ? 'Admin cannot be combined with Approver or Master Data' : 'Admin cannot be combined with AP Finance, Approver or Master Data' });
    if (BRS_BOTH(set)) return reply.code(400).send({ error: BRS_BOTH_MSG });
    if (set.size !== roles.length) return reply.code(400).send({ error: 'Each role once (pick several OUs inside the role)' });
    const id = await tx(async c => {
      const r = await c.query(
        `INSERT INTO app_user(login_id, full_name, user_type, employee_code, mobile, ou_access, valid_until, request_ref, created_by)
         VALUES ($1,$2,'STAFF',$3,$4,$5,$6,$7,$8) RETURNING id`,
        [d.loginId, emp.name, d.employeeCode, d.mobile || null, d.ouAccess, d.validUntil || null, d.requestRef, req.user!.id]);
      const uid = Number(r.rows[0].id);
      await audit(c, { actorId: req.user!.id, action: 'USER_CREATED', entity: 'app_user', entityKey: d.loginId, newValue: { ...d, fullName: emp.name }, ip: req.ip });
      await issueSetPasswordLink(c, uid, d.loginId, 'INVITE');
      const rid = roles.length ? Number((await c.query(`INSERT INTO access_request(app_user_id, kind, reason, ou_after, requested_by) VALUES ($1,'NEW_USER',$2,$3,$4) RETURNING id`,
        [uid, d.requestRef, d.ouAccess, req.user!.id])).rows[0].id) : null;
      for (const ro of roles) for (const o of (ro.orgIds?.length ? [...new Set(ro.orgIds)] : [null])) {
        const g = await c.query(`INSERT INTO role_grant(app_user_id, role_code, org_id, status, reason, requested_by, request_id) VALUES ($1,$2,$3,'PENDING',$4,$5,$6) RETURNING id`,
          [uid, ro.role, o, d.requestRef, req.user!.id, rid]);
        await audit(c, { actorId: req.user!.id, action: 'ROLE_REQUESTED', entity: 'role_grant', entityKey: String(g.rows[0].id),
          newValue: { user: d.loginId, role: ro.role, orgId: o, reason: d.requestRef }, ip: req.ip });
      }
      return uid;
    });
    return { id, rolesRequested: roles.length };
  });

  const detailBody = z.object({
    mobile: z.string().trim().regex(/^\+?[0-9 ]{10,15}$/).optional().or(z.literal('')),
    ouAccess: z.array(z.number().int()).min(1),
    validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),
    reason: z.string().trim().min(3).max(300),
    employeeCode: z.string().trim().max(20).optional().or(z.literal('')),
  });
  // OU access, mobile and valid-until can be changed by the Admin; audited (access to data, not a role)
  app.post('/api/users/:id/details', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const p = detailBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'OU access and a reason are required' });
    for (const o of p.data.ouAccess) if (!(await inLov(pool, 'ou', o))) return reply.code(400).send({ error: `ORG_ID ${o} is not in scope` });
    await tx(async c => {
      const before = (await c.query('SELECT login_id, full_name, user_type, employee_code, mobile, ou_access, valid_until FROM app_user WHERE id=$1', [id])).rows[0];
      if (!before) throw Object.assign(new Error('User not found'), { statusCode: 404 });
      // link an employee code once, to a staff user created at install without one (Mitesh 21-Nov)
      const code = p.data.employeeCode?.toUpperCase();
      if (code) {
        const bad = (m: string) => Object.assign(new Error(m), { statusCode: 400 });
        if (before.employee_code) throw bad('This user already has an employee code; it cannot be changed');
        if (before.user_type !== 'STAFF') throw bad('Only Dorf Ketal staff users have an employee code');
        if (id === req.user!.id) throw bad('Another Admin links your own employee code');
        const emp = (await c.query(`SELECT code, name FROM employee WHERE code=$1 AND status='ACTIVE'`, [code])).rows[0];
        if (!emp) throw bad(`${code} is not an active employee in the employee master`);
        if ((await c.query(`SELECT 1 FROM app_user WHERE employee_code=$1 AND status <> 'ENDED'`, [code])).rowCount) throw bad(`${code} already has a portal user`);
        await c.query('UPDATE app_user SET employee_code=$2, full_name=$3 WHERE id=$1', [id, emp.code, emp.name]);
      }
      await c.query('UPDATE app_user SET mobile=$2, ou_access=$3, valid_until=$4 WHERE id=$1',
        [id, p.data.mobile || null, p.data.ouAccess, p.data.validUntil || null]);
      await audit(c, { actorId: req.user!.id, action: 'USER_DETAILS_CHANGED', entity: 'app_user', entityKey: before.login_id,
                       oldValue: before, newValue: p.data, ip: req.ip });
    });
    return { ok: true };
  });

  app.post('/api/users/:id/resend-invite', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const u = (await pool.query(`SELECT id, login_id, status FROM app_user WHERE id=$1`, [id])).rows[0];
    if (!u || ['DISABLED', 'ENDED'].includes(u.status)) return reply.code(400).send({ error: 'User not found or ended' });
    await tx(async c => {
      await issueSetPasswordLink(c, id, u.login_id, u.status === 'INVITED' ? 'INVITE' : 'RESET');
      await audit(c, { actorId: req.user!.id, action: 'SETPW_LINK_SENT', entity: 'app_user', entityKey: u.login_id, ip: req.ip });
    });
    return { ok: true };
  });

  app.post('/api/users/:id/unlock', { preHandler: requireUser('ADMIN') }, async (req) => {
    const id = Number((req.params as { id: string }).id);
    await tx(async c => {
      const r = await c.query(`UPDATE app_user SET status='ACTIVE', failed_attempts=0, locked_until=NULL WHERE id=$1 AND status='LOCKED' RETURNING login_id`, [id]);
      if (r.rowCount) await audit(c, { actorId: req.user!.id, action: 'USER_UNLOCKED', entity: 'app_user', entityKey: r.rows[0].login_id, ip: req.ip });
    });
    return { ok: true };
  });

  const endBody = z.object({ endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reason: z.string().trim().min(3).max(300) });
  app.post('/api/users/:id/end', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const p = endBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'End date and reason are required' });
    if (id === req.user!.id) return reply.code(400).send({ error: 'You cannot end your own account' });
    await tx(async c => {
      const r = await c.query(`UPDATE app_user SET status='ENDED', end_date=$2, disabled_reason=$3 WHERE id=$1 RETURNING login_id`, [id, p.data.endDate, p.data.reason]);
      if (!r.rowCount) throw new Error('User not found');
      await c.query(`UPDATE user_session SET ended_at=now() WHERE app_user_id=$1 AND ended_at IS NULL`, [id]);
      await c.query(`UPDATE role_grant SET status='REVOKED', revoked_by=$2, revoked_at=now() WHERE app_user_id=$1 AND status IN ('ACTIVE','PENDING')`, [id, req.user!.id]);
      await audit(c, { actorId: req.user!.id, action: 'USER_ENDED', entity: 'app_user', entityKey: r.rows[0].login_id, newValue: p.data, ip: req.ip });
    });
    return { ok: true };
  });

  // ---- role grants: requested by an Admin, approved by a second Admin (D36, changed 19-Nov)
  const grantBody = z.object({
    role: z.enum(['SUPPLIER', 'REQUESTER', 'APPROVER', 'AP_FINANCE', 'MASTER_DATA', 'ADMIN', 'INDEXER', 'CFO', 'DIRECT_TAX', 'AP_MANAGER', 'AUDITOR', 'AVP_FINANCE', 'GST_TAX']),   // v44: CFO, Direct Tax, AP Manager; v47: Auditor, AVP / VP Finance, Tax team (GST)
    orgId: z.number().int().nullable().optional(),
    orgIds: z.array(z.number().int()).optional(),          // several OUs in one request (Mitesh 20-Nov): one grant per OU
    reason: z.string().trim().min(3).max(300),
  });
  app.post('/api/users/:id/roles', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const p = grantBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Role and reason are required' });
    const u = (await pool.query('SELECT id, login_id, user_type, status, ou_access, valid_until FROM app_user WHERE id=$1', [id])).rows[0];
    if (!u || ['DISABLED', 'ENDED'].includes(u.status)) return reply.code(400).send({ error: 'User not found or ended' });
    const aud = auditorProblem(new Set([...(await activeRoles(pool, id)), p.data.role]), u.valid_until);
    if (aud) return reply.code(400).send({ error: aud });
    const orgs: (number | null)[] = p.data.orgIds?.length ? [...new Set(p.data.orgIds)] : [p.data.orgId ?? null];
    for (const o of orgs) if (o && u.ou_access.length && !u.ou_access.includes(o))
      return reply.code(400).send({ error: `The user has no access to ORG_ID ${o}; add it to the user's OU access first` });
    if ((u.user_type === 'SUPPLIER') !== (p.data.role === 'SUPPLIER'))
      return reply.code(400).send({ error: 'Suppliers get only the Supplier role; staff never get it' });
    const have = await activeRoles(pool, id);
    const same = (await pool.query(`SELECT org_id FROM role_grant WHERE app_user_id=$1 AND role_code=$2 AND status IN ('ACTIVE','PENDING')`,
      [id, p.data.role])).rows.map(r => r.org_id == null ? null : Number(r.org_id));
    if (same.includes(null) || orgs.some(o => same.includes(o)))
      return reply.code(409).send({ error: 'This role is already granted or pending for this operating unit' });
    if ((p.data.role === 'ADMIN' && have.some(r => ADMIN_CONFLICTS().includes(r))) ||
        (ADMIN_CONFLICTS().includes(p.data.role) && have.includes('ADMIN')))
      return reply.code(400).send({ error: config.adminWithFinance ? 'Admin cannot be combined with Approver or Master Data' : 'Admin cannot be combined with AP Finance, Approver or Master Data' });
    if (BRS_BOTH(new Set([...have, p.data.role]))) return reply.code(400).send({ error: BRS_BOTH_MSG });
    const ids = await tx(async c => {
      const out: number[] = [];
      const rid = Number((await c.query(`INSERT INTO access_request(app_user_id, kind, reason, requested_by) VALUES ($1,'CHANGE',$2,$3) RETURNING id`, [id, p.data.reason, req.user!.id])).rows[0].id);
      for (const o of orgs) {
        const g = await c.query(
          `INSERT INTO role_grant(app_user_id, role_code, org_id, status, reason, requested_by, request_id) VALUES ($1,$2,$3,'PENDING',$4,$5,$6) RETURNING id`,
          [id, p.data.role, o, p.data.reason, req.user!.id, rid]);
        await audit(c, { actorId: req.user!.id, action: 'ROLE_REQUESTED', entity: 'role_grant', entityKey: String(g.rows[0].id),
                         newValue: { user: u.login_id, role: p.data.role, orgId: o, reason: p.data.reason }, ip: req.ip });
        out.push(Number(g.rows[0].id));
      }
      return out;
    });
    return { id: ids[0], ids, status: 'PENDING' };
  });

  app.get('/api/role-grants', { preHandler: requireUser('ADMIN') }, async (req) => {
    const status = (req.query as { status?: string }).status ?? 'PENDING';
    return (await pool.query(
      `SELECT g.id, g.role_code, g.org_id, g.status, g.reason, g.requested_at, u.login_id, u.full_name, ar.ref AS request_ref,
              rq.login_id AS requested_by, g.requested_by AS requested_by_id
         FROM role_grant g JOIN app_user u ON u.id=g.app_user_id JOIN app_user rq ON rq.id=g.requested_by LEFT JOIN access_request ar ON ar.id=g.request_id
        WHERE g.status=$1 ORDER BY g.requested_at DESC LIMIT 500`, [status])).rows;
  });

  const decideBody = z.object({ note: z.string().trim().max(300).optional() });
  for (const verdict of ['approve', 'reject'] as const) {
    app.post(`/api/role-grants/:id/${verdict}`, { preHandler: requireUser('ADMIN') }, async (req, reply) => {
      const id = Number((req.params as { id: string }).id);
      const note = decideBody.safeParse(req.body ?? {}).data?.note ?? null;
      const g = (await pool.query(
        `SELECT g.*, u.login_id FROM role_grant g JOIN app_user u ON u.id=g.app_user_id WHERE g.id=$1`, [id])).rows[0];
      const removal = !!g && g.status === 'ACTIVE' && g.remove_request_id != null;
      if (!g || (g.status !== 'PENDING' && !removal)) return reply.code(400).send({ error: 'Nothing pending with this id' });
      if (Number(removal ? g.remove_requested_by : g.requested_by) === req.user!.id) return reply.code(403).send({ error: 'A second user must approve your own request' });
      if (Number(g.app_user_id) === req.user!.id) return reply.code(403).send({ error: 'You cannot decide a role for yourself' });
      // v46d (Mitesh 30-Nov point 17): a role rejected on its own needs the reason (kept in the audit trail)
      if (verdict === 'reject' && (!note || note.length < 3)) return reply.code(400).send({ error: 'Give the reason for rejecting this role' });
      if (removal) {   // v48a point 10: one removal approved (role ends) or rejected (role stays)
        await tx(async c => {
          await decideRemovals(c, `id=$1`, [id], verdict === 'approve', req.user!.id, note, g.login_id, req.ip);
          await closeRequest(c, Number(g.remove_request_id), req.user!.id);
        });
        return { ok: true };
      }
      if (verdict === 'approve') {
        const have = (await pool.query(`SELECT role_code FROM role_grant WHERE app_user_id=$1 AND status='ACTIVE'`, [g.app_user_id])).rows.map(r => r.role_code as string);
        if ((g.role_code === 'ADMIN' && have.some(r => ADMIN_CONFLICTS().includes(r))) || (ADMIN_CONFLICTS().includes(g.role_code) && have.includes('ADMIN')))
          return reply.code(400).send({ error: `Segregation of duties: ${g.role_code} cannot be held together with ${g.role_code === 'ADMIN' ? have.filter(r => ADMIN_CONFLICTS().includes(r)).join(', ') : 'ADMIN'}` });
        if (BRS_BOTH(new Set([...have, g.role_code]))) return reply.code(400).send({ error: `Segregation of duties: ${BRS_BOTH_MSG}` });
        const vu = (await pool.query('SELECT valid_until FROM app_user WHERE id=$1', [g.app_user_id])).rows[0]?.valid_until;
        const aud = auditorProblem(new Set([...have, g.role_code]), vu);
        if (aud) return reply.code(400).send({ error: aud });
      }
      await tx(async c => {
        await c.query(`UPDATE role_grant SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1`,
          [id, verdict === 'approve' ? 'ACTIVE' : 'REJECTED', req.user!.id, note]);
        await audit(c, { actorId: req.user!.id, action: verdict === 'approve' ? 'ROLE_GRANTED' : 'ROLE_REJECTED',
                         entity: 'role_grant', entityKey: String(id), newValue: { user: g.login_id, role: g.role_code, orgId: g.org_id, note }, ip: req.ip });
        if (g.request_id) await closeRequest(c, Number(g.request_id), req.user!.id);
      });
      return { ok: true };
    });
  }

  // ---- one form for a user's access (Mitesh 24-Nov): details, OU access, roles to add and roles to remove, in one request.
  // Roles to add wait for a second Admin (all together). v48a point 10 (Decision Log 4.05 / 4.06): removals wait too - the role stays held
  // and shows 'to remove – waiting' until the second Admin approves; a role only asked for (not yet approved) is withdrawn at once.
  // Ending a user (leaver) stays immediate.
  const accessBody = z.object({
    mobile: z.string().trim().regex(/^\+?[0-9 ]{10,15}$/, 'mobile: 10 to 15 digits').optional().or(z.literal('')),
    ouAccess: z.array(z.number().int()).min(1, 'pick at least one operating unit'),
    validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),
    reason: z.string().trim().min(3, 'request reference is required').max(300),
    employeeCode: z.string().trim().max(20).optional().or(z.literal('')),
    add: z.array(z.object({ role: z.string().trim().min(2).max(30), orgId: z.number().int().nullable() })).max(60).default([]),
    remove: z.array(z.number().int()).max(60).default([]),
  });
  app.post('/api/users/:id/access', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const p = accessBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => i.message).join('; ') });
    const d = p.data;
    const u = (await pool.query('SELECT id, login_id, full_name, user_type, status, employee_code, mobile, ou_access, valid_until FROM app_user WHERE id=$1', [id])).rows[0];
    if (!u || ['DISABLED', 'ENDED'].includes(u.status)) return reply.code(400).send({ error: 'User not found or ended' });
    // v48e (4.34, Mitesh 15-Dec 14:32): an Admin may ask for their own role changes; the other Admin approves (never the person changed)
    for (const o of d.ouAccess) if (!(await inLov(pool, 'ou', o))) return reply.code(400).send({ error: `ORG_ID ${o} is not an operating unit in scope` });
    const grants = (await pool.query(`SELECT id, role_code, org_id, status, remove_request_id FROM role_grant WHERE app_user_id=$1 AND status IN ('ACTIVE','PENDING')`, [id])).rows
      .map(g => ({ id: Number(g.id), role: g.role_code as string, orgId: g.org_id == null ? null : Number(g.org_id), status: g.status as string, removing: g.remove_request_id != null }));
    for (const r of d.remove) if (grants.find(g => g.id === r)?.removing) return reply.code(409).send({ error: 'This role is already waiting to be removed' });
    for (const r of d.remove) if (!grants.some(g => g.id === r)) return reply.code(400).send({ error: 'A role to remove is not held by this user' });
    const keep = grants.filter(g => !d.remove.includes(g.id));
    const known = (await pool.query(`SELECT code FROM role`)).rows.map(r => r.code);
    const add = d.add.filter((x, i, a) => a.findIndex(y => y.role === x.role && y.orgId === x.orgId) === i);
    for (const a of add) {
      if (!known.includes(a.role)) return reply.code(400).send({ error: `Role ${a.role} does not exist` });
      if ((u.user_type === 'SUPPLIER') !== (a.role === 'SUPPLIER')) return reply.code(400).send({ error: 'Suppliers get only the Supplier role; staff never get it' });
      if (a.orgId != null && !d.ouAccess.includes(a.orgId)) return reply.code(400).send({ error: `${a.role}: ${ouName(a.orgId)} is not in the user's unit access` });
      if (keep.some(g => g.role === a.role && (g.orgId == null || g.orgId === a.orgId))) return reply.code(409).send({ error: `${a.role} is already granted or pending for ${a.orgId ?? 'all OUs'}` });
    }
    const after = new Set([...keep.map(g => g.role), ...add.map(a => a.role)]);
    if (after.has('ADMIN') && [...after].some(x => ADMIN_CONFLICTS().includes(x)))
      return reply.code(400).send({ error: config.adminWithFinance ? 'Admin cannot be combined with Approver or Master Data' : 'Admin cannot be combined with AP Finance, Approver or Master Data' });
    if (BRS_BOTH(after)) return reply.code(400).send({ error: BRS_BOTH_MSG });
    const aud = auditorProblem(after, d.validUntil || null);
    if (aud) return reply.code(400).send({ error: aud });
    const out = await tx(async c => {
      const code = d.employeeCode?.toUpperCase();
      if (code && !u.employee_code) {
        const bad = (m: string) => Object.assign(new Error(m), { statusCode: 400 });
        if (u.user_type !== 'STAFF') throw bad('Only Dorf Ketal staff users have an employee code');
        if (id === req.user!.id) throw bad('Another Admin links your own employee code');
        const emp = (await c.query(`SELECT code, name FROM employee WHERE code=$1 AND status='ACTIVE'`, [code])).rows[0];
        if (!emp) throw bad(`${code} is not an active employee in the employee master`);
        if ((await c.query(`SELECT 1 FROM app_user WHERE employee_code=$1 AND status <> 'ENDED'`, [code])).rowCount) throw bad(`${code} already has a portal user`);
        await c.query('UPDATE app_user SET employee_code=$2, full_name=$3 WHERE id=$1', [id, emp.code, emp.name]);
      }
      // an OU taken away stays in the user's access until the second Admin approves the removal of its roles
      const outside = keep.filter(g => g.orgId != null && !d.ouAccess.includes(g.orgId) && g.status === 'ACTIVE');
      const ouNow = [...new Set([...d.ouAccess, ...outside.map(g => g.orgId as number)])];
      await c.query('UPDATE app_user SET mobile=$2, ou_access=$3, valid_until=$4 WHERE id=$1', [id, d.mobile || null, ouNow, d.validUntil || null]);
      await audit(c, { actorId: req.user!.id, action: 'USER_DETAILS_CHANGED', entity: 'app_user', entityKey: u.login_id,
                       oldValue: { mobile: u.mobile, ouAccess: u.ou_access, validUntil: u.valid_until }, newValue: { mobile: d.mobile, ouAccess: d.ouAccess, validUntil: d.validUntil, reason: d.reason }, ip: req.ip });
      const removed = grants.filter(g => d.remove.includes(g.id));
      // a role only asked for (not approved yet) is withdrawn at once - it gives no access
      const withdrawn = [...removed, ...keep.filter(g => g.orgId != null && !d.ouAccess.includes(g.orgId))].filter(g => g.status === 'PENDING');
      for (const g of withdrawn) {
        await c.query(`UPDATE role_grant SET status='REVOKED', revoked_by=$2, revoked_at=now() WHERE id=$1`, [g.id, req.user!.id]);
        await audit(c, { actorId: req.user!.id, action: 'ROLE_REVOKED', entity: 'role_grant', entityKey: String(g.id), oldValue: { user: u.login_id, role: g.role, orgId: g.orgId, why: 'withdrawn before approval' }, ip: req.ip });
      }
      const toRemove = [...removed.filter(g => g.status === 'ACTIVE'), ...outside];
      let rid: number | null = null;
      if (add.length || toRemove.length) {
        rid = Number((await c.query(`INSERT INTO access_request(app_user_id, kind, reason, removed, ou_before, ou_after, requested_by) VALUES ($1,'CHANGE',$2,$3,$4,$5,$6) RETURNING id`,
          [id, d.reason, JSON.stringify(toRemove.map(g => ({ role: g.role, orgId: g.orgId, waiting: true }))), u.ou_access, d.ouAccess, req.user!.id])).rows[0].id);
        for (const g of toRemove) {
          await c.query(`UPDATE role_grant SET remove_request_id=$2, remove_requested_by=$3, remove_requested_at=now() WHERE id=$1`, [g.id, rid, req.user!.id]);
          await audit(c, { actorId: req.user!.id, action: 'ROLE_REMOVAL_REQUESTED', entity: 'role_grant', entityKey: String(g.id),
                           oldValue: { user: u.login_id, role: g.role, orgId: g.orgId }, newValue: { request: rid, reason: d.reason, why: outside.includes(g) ? 'OU access removed' : undefined }, ip: req.ip });
        }
        for (const a of add) {
          const g = await c.query(`INSERT INTO role_grant(app_user_id, role_code, org_id, status, reason, requested_by, request_id) VALUES ($1,$2,$3,'PENDING',$4,$5,$6) RETURNING id`,
            [id, a.role, a.orgId, d.reason, req.user!.id, rid]);
          await audit(c, { actorId: req.user!.id, action: 'ROLE_REQUESTED', entity: 'role_grant', entityKey: String(g.rows[0].id), newValue: { user: u.login_id, role: a.role, orgId: a.orgId, reason: d.reason, request: rid }, ip: req.ip });
        }
      }
      return { requestId: rid, added: add.length, removed: toRemove.length, withdrawn: withdrawn.length };
    });
    return out;
  });

  /** Waiting access requests, one row per request with the roles asked for and what the user holds now. */
  app.get('/api/access-requests', { preHandler: requireUser('ADMIN') }, async () => {
    const reqs = (await pool.query(
      `SELECT r.*, u.login_id, u.full_name, u.ou_access, u.employee_code, u.valid_until, u.status AS user_status, u.user_type, u.mobile,
              e.department, e.seg_cost_centre, e.location AS emp_location, e.unit AS emp_unit, e.reporting_manager, e.reporting_manager_code, e.email AS emp_email,
              (SELECT m.email FROM employee m WHERE m.code = e.reporting_manager_code LIMIT 1) AS manager_email,
              rq.full_name AS requested_by_name, rq.login_id AS requested_by_login
         FROM access_request r JOIN app_user u ON u.id=r.app_user_id JOIN app_user rq ON rq.id=r.requested_by
         LEFT JOIN employee e ON e.code = u.employee_code
        WHERE r.status='PENDING' AND EXISTS (SELECT 1 FROM role_grant g WHERE (g.request_id=r.id AND g.status='PENDING') OR (g.remove_request_id=r.id AND g.status='ACTIVE'))
        ORDER BY r.requested_at DESC LIMIT 200`)).rows;
    const out = [];
    for (const r of reqs) {
      const g = (await pool.query(`SELECT id, role_code, org_id, status, remove_request_id FROM role_grant WHERE app_user_id=$1 AND status IN ('ACTIVE','PENDING') ORDER BY role_code, org_id NULLS FIRST`, [r.app_user_id])).rows;
      out.push({ id: Number(r.id), ref: r.ref, kind: r.kind, userId: Number(r.app_user_id), loginId: r.login_id, fullName: r.full_name, reason: r.reason, requestedAt: r.requested_at,
        requestedBy: r.requested_by_name ?? r.requested_by_login, requestedById: Number(r.requested_by), self: Number(r.requested_by) === Number(r.app_user_id), ouBefore: r.ou_before, ouAfter: r.ou_after ?? r.ou_access, removed: r.removed,
        asked: g.filter(x => x.status === 'PENDING').map(x => ({ grantId: Number(x.id), role: x.role_code, orgId: x.org_id == null ? null : Number(x.org_id) })),
        holds: g.filter(x => x.status === 'ACTIVE').map(x => ({ role: x.role_code, orgId: x.org_id == null ? null : Number(x.org_id), removing: x.remove_request_id != null })),
        // v48a point 10: removals waiting for this request's decision
        removing: g.filter(x => x.status === 'ACTIVE' && Number(x.remove_request_id) === Number(r.id)).map(x => ({ grantId: Number(x.id), role: x.role_code, orgId: x.org_id == null ? null : Number(x.org_id) })),
        // v46d (Mitesh 30-Nov point 17): who the person is, so the second Admin can judge the roles asked for
        person: { employeeCode: r.employee_code, department: r.department, costCentre: r.seg_cost_centre, location: r.emp_location, unit: r.emp_unit,
          manager: r.reporting_manager, managerCode: r.reporting_manager_code, managerEmail: r.manager_email, email: r.emp_email, mobile: r.mobile,
          userType: r.user_type, status: r.user_status, validUntil: r.valid_until, ouAccess: r.ou_access },
        sod: sodOf(g.filter(x => x.status === 'ACTIVE' && x.remove_request_id == null).map(x => x.role_code), g.filter(x => x.status === 'PENDING').map(x => x.role_code)) });
    }
    return out;
  });

  for (const verdict of ['approve', 'reject'] as const) {
    app.post(`/api/access-requests/:id/${verdict}`, { preHandler: requireUser('ADMIN') }, async (req, reply) => {
      const id = Number((req.params as { id: string }).id);
      const note = decideBody.safeParse(req.body ?? {}).data?.note ?? null;
      const r = (await pool.query(`SELECT r.*, u.login_id FROM access_request r JOIN app_user u ON u.id=r.app_user_id WHERE r.id=$1`, [id])).rows[0];
      if (!r || r.status !== 'PENDING') return reply.code(400).send({ error: 'Nothing pending with this id' });
      if (Number(r.requested_by) === req.user!.id) return reply.code(403).send({ error: 'A second Admin must approve your own request' });
      if (Number(r.app_user_id) === req.user!.id) return reply.code(403).send({ error: 'You cannot decide your own access' });
      if (verdict === 'reject' && (!note || note.length < 3)) return reply.code(400).send({ error: 'Give the reason for rejecting' });
      if (verdict === 'approve') {   // v47: the Auditor alone and with an end date, checked again when approved
        const all = (await pool.query(`SELECT role_code FROM role_grant WHERE app_user_id=$1 AND (status='ACTIVE' OR (status='PENDING' AND request_id=$2))`, [r.app_user_id, id])).rows.map(x => x.role_code as string);
        const vu = (await pool.query('SELECT valid_until FROM app_user WHERE id=$1', [r.app_user_id])).rows[0]?.valid_until;
        const aud = auditorProblem(new Set(all), vu);
        if (aud) return reply.code(400).send({ error: aud });
      }
      const n = await tx(async c => {
        const gs = (await c.query(`UPDATE role_grant SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE request_id=$1 AND status='PENDING' RETURNING id, role_code, org_id`,
          [id, verdict === 'approve' ? 'ACTIVE' : 'REJECTED', req.user!.id, note])).rows;
        const rm = await decideRemovals(c, `remove_request_id=$1`, [id], verdict === 'approve', req.user!.id, note, r.login_id, req.ip);
        if (verdict === 'approve' && r.ou_after) await c.query(`UPDATE app_user SET ou_access=$2 WHERE id=$1`, [r.app_user_id, r.ou_after]);
        gs.push(...rm);
        await c.query(`UPDATE access_request SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1`, [id, verdict === 'approve' ? 'APPROVED' : 'REJECTED', req.user!.id, note]);
        await audit(c, { actorId: req.user!.id, action: verdict === 'approve' ? 'ACCESS_APPROVED' : 'ACCESS_REJECTED', entity: 'access_request', entityKey: String(id),
                         newValue: { user: r.login_id, roles: gs.map(g => ({ role: g.role_code, orgId: g.org_id })), note }, ip: req.ip });
        return gs.length;
      });
      return { ok: true, roles: n };
    });
  }

  // v48a point 10: × on a role in the list - an approved role waits for the second Admin to remove it; a role only asked for is withdrawn at once
  app.post('/api/role-grants/:id/revoke', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const g = (await pool.query(`SELECT g.*, u.login_id, u.ou_access FROM role_grant g JOIN app_user u ON u.id=g.app_user_id WHERE g.id=$1 AND g.status IN ('ACTIVE','PENDING')`, [id])).rows[0];
    if (!g) return reply.code(400).send({ error: 'Nothing to revoke' });
    // v48e (4.34): own roles too - an approved role waits for the other Admin to remove it
    if (g.remove_request_id != null) return reply.code(409).send({ error: 'This role is already waiting to be removed' });
    const out = await tx(async c => {
      if (g.status === 'PENDING') {
        await c.query(`UPDATE role_grant SET status='REVOKED', revoked_by=$2, revoked_at=now() WHERE id=$1`, [id, req.user!.id]);
        await audit(c, { actorId: req.user!.id, action: 'ROLE_REVOKED', entity: 'role_grant', entityKey: String(id), oldValue: { user: g.login_id, role: g.role_code, orgId: g.org_id, why: 'withdrawn before approval' }, ip: req.ip });
        return { ok: true, waiting: false };
      }
      const rid = Number((await c.query(`INSERT INTO access_request(app_user_id, kind, reason, removed, ou_before, ou_after, requested_by) VALUES ($1,'CHANGE',$2,$3,$4,$4,$5) RETURNING id`,
        [g.app_user_id, 'Role removed from the user list', JSON.stringify([{ role: g.role_code, orgId: g.org_id == null ? null : Number(g.org_id), waiting: true }]), g.ou_access, req.user!.id])).rows[0].id);
      await c.query(`UPDATE role_grant SET remove_request_id=$2, remove_requested_by=$3, remove_requested_at=now() WHERE id=$1`, [id, rid, req.user!.id]);
      await audit(c, { actorId: req.user!.id, action: 'ROLE_REMOVAL_REQUESTED', entity: 'role_grant', entityKey: String(id), oldValue: { user: g.login_id, role: g.role_code, orgId: g.org_id }, newValue: { request: rid }, ip: req.ip });
      return { ok: true, waiting: true };
    });
    return out;
  });

  app.get('/api/roles', { preHandler: requireUser() }, async () => (await pool.query('SELECT * FROM role ORDER BY name')).rows);
}

/** v48a point 10: approve (role ends) or reject (role stays) the removals selected by `where`; returns the roles decided. */
async function decideRemovals(c: Q, where: string, args: unknown[], approve: boolean, by: number, note: string | null, login: string, ip?: string) {
  const rows = approve
    ? (await c.query(`UPDATE role_grant SET status='REVOKED', revoked_by=remove_requested_by, revoked_at=now(), decided_by=$${args.length + 1}, decision_note=$${args.length + 2}
                       WHERE ${where} AND status='ACTIVE' AND remove_request_id IS NOT NULL RETURNING id, role_code, org_id`, [...args, by, note])).rows
    : (await c.query(`UPDATE role_grant SET remove_request_id=NULL, remove_requested_by=NULL, remove_requested_at=NULL
                       WHERE ${where} AND status='ACTIVE' AND remove_request_id IS NOT NULL RETURNING id, role_code, org_id`, args)).rows;
  for (const g of rows) await audit(c, { actorId: by, action: approve ? 'ROLE_REVOKED' : 'ROLE_REMOVAL_REJECTED', entity: 'role_grant', entityKey: String(g.id),
    oldValue: { user: login, role: g.role_code, orgId: g.org_id }, newValue: { note }, ip });
  return rows;
}
/** An access request is decided once none of its roles (to add or to remove) waits any more. */
async function closeRequest(c: Q, rid: number, by: number) {
  await c.query(`UPDATE access_request SET status=CASE WHEN EXISTS (SELECT 1 FROM role_grant WHERE (request_id=$1 AND status='ACTIVE') OR (remove_request_id=$1 AND status='REVOKED')) THEN 'APPROVED' ELSE 'REJECTED' END,
                        decided_by=$2, decided_at=now()
                  WHERE id=$1 AND status='PENDING' AND NOT EXISTS (SELECT 1 FROM role_grant WHERE (request_id=$1 AND status='PENDING') OR (remove_request_id=$1 AND status='ACTIVE'))`, [rid, by]);
}

/** Ends logins whose 'valid until' date has passed (Mitesh, 19-Nov). */
export async function endExpiredUsers(): Promise<number> {
  return tx(async c => {
    const r = await c.query(
      `UPDATE app_user SET status='ENDED', end_date=valid_until, disabled_reason='Valid until ' || valid_until
        WHERE valid_until < CURRENT_DATE AND status NOT IN ('ENDED') RETURNING id, login_id`);
    for (const row of r.rows) {
      await c.query(`UPDATE user_session SET ended_at=now() WHERE app_user_id=$1 AND ended_at IS NULL`, [row.id]);
      await c.query(`UPDATE role_grant SET status='REVOKED', revoked_at=now() WHERE app_user_id=$1 AND status IN ('ACTIVE','PENDING')`, [row.id]);
      await audit(c, { actorId: null, action: 'USER_ENDED_VALIDITY', entity: 'app_user', entityKey: row.login_id });
    }
    return r.rowCount ?? 0;
  });
}

/** Disables accounts not used for N days (TSD s.4, replaces the Microsoft account disable). */
export async function disableInactiveUsers(): Promise<number> {
  const days = await settingNum(pool, 'inactive_disable_days');
  return tx(async c => {
    const r = await c.query(
      `UPDATE app_user SET status='DISABLED', disabled_reason='Not used for ' || $1 || ' days'
        WHERE status='ACTIVE' AND COALESCE(last_login_at, password_set_at, created_at) < now() - make_interval(days => $1)
        RETURNING login_id`, [days]);
    for (const row of r.rows) await audit(c, { actorId: null, action: 'USER_DISABLED_INACTIVE', entity: 'app_user', entityKey: row.login_id });
    return r.rowCount ?? 0;
  });
}
