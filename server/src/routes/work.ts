// v44 My work (item 7): one list of everything waiting on a person, its SLA clock and escalations; reassignment within the same role.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool, tx } from '../db.js';
import { audit } from '../lib/audit.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { WORK_LABEL, WORK_ROLES, roleUsers } from '../lib/work.js';

const me = (req: FastifyRequest) => req.user!.id;
const STAFF = ['REQUESTER', 'APPROVER', 'AP_FINANCE', 'MASTER_DATA', 'ADMIN', 'INDEXER', 'DIRECT_TAX', 'CFO', 'AP_MANAGER', 'AVP_FINANCE', 'GST_TAX'];
const NO_REASSIGN = ['APPROVAL', 'SUPPLIER_REPLY'];   // approvals follow the matrix (and Out of office delegates); the supplier's own work

const view = (r: any, now = Date.now()) => ({
  id: Number(r.id), type: r.work_type, typeLabel: WORK_LABEL[r.work_type] ?? r.work_type, entity: r.entity, entityId: Number(r.entity_id), step: r.step,
  title: r.title, location: r.location, orgId: r.org_id, ownerId: r.owner_id ? Number(r.owner_id) : null, ownerName: r.owner_name ?? null,
  ownerRole: r.owner_role, assignedBy: r.assigned_by, startedAt: r.started_at, slaDays: r.sla_days, dueAt: r.due_at,
  overdue: !!r.due_at && new Date(r.due_at).getTime() < now, dueToday: !!r.due_at && new Date(r.due_at).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10),
  remindedAt: r.reminded_at, esc1At: r.esc1_at, esc1To: r.esc1_to, esc1Note: r.esc1_note, esc2At: r.esc2_at, esc2To: r.esc2_to, esc2Note: r.esc2_note,
  status: r.status, closedAt: r.closed_at, canReassign: !NO_REASSIGN.includes(r.work_type),
});

export default async function workRoutes(app: FastifyInstance) {
  /** scope: mine (owned, delegated to me, or my role's team items) | escalated (sent to me, or every overdue item for the AP Manager) | all (AP Manager / Admin) */
  app.get('/api/work', { preHandler: requireUser(...STAFF) }, async req => {
    const q = req.query as { scope?: string; done?: string };
    const u = req.user!; const roles = u.roles.map(r => r.role);
    const status = q.done === '1' ? `w.status='DONE' AND w.closed_at > now() - interval '30 days'` : `w.status='OPEN'`;
    let where: string; const params: unknown[] = [me(req)];
    if (q.scope === 'escalated') {
      params.push(u.loginId.toLowerCase());
      where = hasRole(u, 'AP_MANAGER', 'CFO') ? `(w.esc1_at IS NOT NULL AND (lower(w.esc1_to) LIKE '%'||$2||'%' OR lower(coalesce(w.esc2_to,'')) LIKE '%'||$2||'%' OR ${hasRole(u, 'AP_MANAGER') ? 'true' : 'false'}))`
        : `(lower(coalesce(w.esc1_to,'')) LIKE '%'||$2||'%' OR lower(coalesce(w.esc2_to,'')) LIKE '%'||$2||'%') AND $1::bigint IS NOT NULL`;
    } else if (q.scope === 'all' && hasRole(u, 'AP_MANAGER', 'ADMIN', 'CFO')) {
      where = '$1::bigint IS NOT NULL';
    } else {
      params.push(roles);
      where = `(w.owner_id=$1 OR (w.owner_id IS NULL AND w.owner_role = ANY($2))
                OR w.owner_id IN (SELECT user_id FROM delegation WHERE delegate_id=$1 AND status='ACTIVE' AND CURRENT_DATE BETWEEN from_date AND to_date))`;
    }
    const rows = (await pool.query(`SELECT w.*, u.full_name AS owner_name FROM work_item w LEFT JOIN app_user u ON u.id=w.owner_id
                                     WHERE ${status} AND ${where} ORDER BY w.due_at NULLS LAST, w.id LIMIT 2000`, params)).rows;
    return rows.map(r => view(r));
  });

  /** Tiles: my open items, due today, overdue, escalated to me; per work type. */
  app.get('/api/work/summary', { preHandler: requireUser(...STAFF) }, async req => {
    const u = req.user!; const roles = u.roles.map(r => r.role);
    const r = (await pool.query(`
      SELECT w.work_type, count(*)::int AS open,
             count(*) FILTER (WHERE w.due_at < now())::int AS overdue,
             count(*) FILTER (WHERE w.due_at >= now() AND w.due_at < date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' + interval '1 day')::int AS due_today
        FROM work_item w WHERE w.status='OPEN' AND (w.owner_id=$1 OR (w.owner_id IS NULL AND w.owner_role = ANY($2))
             OR w.owner_id IN (SELECT user_id FROM delegation WHERE delegate_id=$1 AND status='ACTIVE' AND CURRENT_DATE BETWEEN from_date AND to_date))
       GROUP BY 1 ORDER BY 1`, [me(req), roles])).rows;
    const esc = Number((await pool.query(`SELECT count(*) n FROM work_item WHERE status='OPEN' AND esc1_at IS NOT NULL AND
        (lower(coalesce(esc1_to,'')) LIKE '%'||$1||'%' OR lower(coalesce(esc2_to,'')) LIKE '%'||$1||'%' OR $2)`, [u.loginId.toLowerCase(), hasRole(u, 'AP_MANAGER')])).rows[0].n);
    return {
      open: r.reduce((a, x) => a + x.open, 0), overdue: r.reduce((a, x) => a + x.overdue, 0), dueToday: r.reduce((a, x) => a + x.due_today, 0), escalated: esc,
      byType: r.map(x => ({ type: x.work_type, label: WORK_LABEL[x.work_type] ?? x.work_type, open: x.open, overdue: x.overdue, dueToday: x.due_today })),
    };
  });

  /** Users an item can be handed to: same role as the work (Mitesh 26-Nov). */
  app.get('/api/work/:id/candidates', { preHandler: requireUser(...STAFF) }, async (req, reply) => {
    const w = (await pool.query('SELECT * FROM work_item WHERE id=$1', [Number((req.params as any).id)])).rows[0];
    if (!w) return reply.code(404).send({ error: 'Not found' });
    return (await roleUsers(pool, WORK_ROLES[w.work_type] ?? ['AP_FINANCE'], w.org_id)).filter(u => Number(u.id) !== Number(w.owner_id))
      .map(u => ({ id: Number(u.id), name: u.full_name, login: u.login_id }));
  });

  /** Reassign: the owner, the escalation receiver, the AP Manager or an Admin; the new owner must hold the work's role. Audit-trailed. */
  app.post('/api/work/:id/reassign', { preHandler: requireUser(...STAFF) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ userId: z.number().int().positive(), reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the new owner and give a reason' });
    return tx(async db => {
      const w = (await db.query('SELECT * FROM work_item WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!w || w.status !== 'OPEN') return reply.code(404).send({ error: 'This item is no longer open' });
      if (NO_REASSIGN.includes(w.work_type)) return reply.code(400).send({ error: 'Approvals follow the approval matrix (use Out of office to hand them on)' });
      const u = req.user!; const login = u.loginId.toLowerCase();
      const allowed = Number(w.owner_id) === u.id || hasRole(u, 'AP_MANAGER', 'ADMIN')
        || String(w.esc1_to ?? '').toLowerCase().includes(login) || String(w.esc2_to ?? '').toLowerCase().includes(login);
      if (!allowed) return reply.code(403).send({ error: 'Only the owner, the person it was escalated to, the AP Manager or an Admin can reassign it' });
      const ok = (await roleUsers(db, WORK_ROLES[w.work_type] ?? ['AP_FINANCE'], w.org_id)).find(x => Number(x.id) === b.data.userId);
      if (!ok) return reply.code(400).send({ error: 'The new owner must hold the role for this work' });
      await db.query(`UPDATE work_item SET owner_id=$2, owner_role=NULL, assigned_by=$3 WHERE id=$1`, [id, b.data.userId, `Reassigned by ${u.fullName}: ${b.data.reason}`]);
      await audit(db, { actorId: u.id, action: 'WORK_REASSIGNED', entity: 'work_item', entityKey: String(id),
        oldValue: { ownerId: w.owner_id }, newValue: { ownerId: b.data.userId, reason: b.data.reason }, ip: req.ip });
      return { ok: true };
    });
  });

  /** MSME master update (item 8): open tasks; marked done by Master Data / AP (it also closes itself when Oracle matches). */
  app.get('/api/work/msme', { preHandler: requireUser('MASTER_DATA', 'AP_FINANCE', 'AP_MANAGER') }, async () =>
    (await pool.query(`SELECT t.*, c.legal_name, c.supplier_number, i.portal_ref, i.invoice_num, i.msme_due FROM msme_task t JOIN supplier_case c ON c.id=t.case_id
                        LEFT JOIN invoice i ON i.id=t.invoice_id ORDER BY t.status DESC, t.created_at DESC LIMIT 500`)).rows);
  app.post('/api/work/msme/:id/done', { preHandler: requireUser('MASTER_DATA', 'AP_FINANCE', 'AP_MANAGER') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ note: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Say what was updated in Oracle' });
    const r = await pool.query(`UPDATE msme_task SET status='DONE', done_at=now(), done_by=$2, note=$3 WHERE id=$1 AND status='OPEN'`, [id, me(req), b.data.note]);
    if (!r.rowCount) return reply.code(404).send({ error: 'This task is no longer open' });
    await audit(pool, { actorId: me(req), action: 'MSME_TASK_DONE', entity: 'msme_task', entityKey: String(id), newValue: { note: b.data.note }, ip: req.ip });
    await pool.query(`UPDATE work_item SET status='DONE', closed_at=now() WHERE entity='msme_task' AND entity_id=$1`, [id]);
    return { ok: true };
  });
}
