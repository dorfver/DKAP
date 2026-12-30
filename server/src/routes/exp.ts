// v48h employee expenses (replaces SAP Concur; design FINALIZED 28-Dec 22:21, 5.99zzzk; v48h scope 5.99zzzm): My expenses (bills, monthly and
// special claims), approvals, AP Finance audit and Oracle load, travel requests and the Travel Desk, advances, the employee file load and
// sign-ins, and the monthly GST credit list. Everything ships switched off (setting expenses.enabled) until UAT.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { pool, tx } from '../db.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { ouName } from '../lib/ou.js';
import { issueSetPasswordLink } from './auth.js';
import { expCfg, levelRow } from '../lib/exp/master.js';
import { batchDetail, decideLoad, decideLogins, loginCandidates, requestLogins, uploadLoad } from '../lib/exp/empload.js';
import { addReceipt, aiBillsReader, readReceipt } from '../lib/exp/bills.js';
import { book, createTravel, decide, decideAdvance, decideTravel, deleteLine, mayAct, me as empOf, monthClaim, recall, releaseAdvance, requestAdvance, requireEnabled, saveLine, specialClaim, submitClaim, type LineBody } from '../lib/exp/claims.js';
import { retry } from '../lib/exp/oracleExp.js';
import { batchXlsx, decideBatch, journal, matchGst, prepareBatch, readyLines } from '../lib/exp/gst.js';
import { expOra } from '../lib/exp/jobs.js';

const AP = ['AP_FINANCE', 'AP_MANAGER', 'CFO', 'AVP_FINANCE'];
const uid = (req: FastifyRequest) => req.user!.id;
const usr = (req: FastifyRequest) => ({ id: req.user!.id, name: req.user!.fullName });
const bad = (reply: any, e: any) => reply.code(e?.status ?? 400).send({ error: e?.message ?? String(e) });
const num = (v: unknown) => v == null ? null : Number(v);
const ds = (d: any) => d == null ? null : d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);
const money = (r: any, ks: string[]) => { for (const k of ks) if (r[k] != null) r[k] = Number(r[k]); return r; };

const lineSchema = z.object({
  type_code: z.string().min(2).max(30), expense_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), purpose: z.string().max(300).nullish(), merchant: z.string().max(200).nullish(),
  merchant_gstin: z.string().trim().regex(/^\d{2}[A-Z0-9]{13}$/i, 'GSTIN has 15 characters').nullish().or(z.literal('').transform(() => null)), bill_number: z.string().max(60).nullish(), city: z.string().max(80).nullish(),
  amount: z.coerce.number().min(0), currency: z.string().length(3).default('INR'), fx_rate: z.coerce.number().positive().nullish(),
  taxable: z.coerce.number().min(0).nullish(), cgst: z.coerce.number().min(0).nullish(), sgst: z.coerce.number().min(0).nullish(), igst: z.coerce.number().min(0).nullish(),
  dk_gstin: z.string().trim().regex(/^\d{2}[A-Z0-9]{13}$/i).nullish().or(z.literal('').transform(() => null)), nights: z.coerce.number().int().min(0).max(366).nullish(), days: z.coerce.number().int().min(0).max(366).nullish(),
  km: z.coerce.number().min(0).max(10000).nullish(), vehicle: z.enum(['CAR_PETROL', 'CAR_DIESEL', 'CAR_EV_CNG', 'BIKE_PETROL', 'BIKE_EV_CNG']).nullish(),
  from_place: z.string().max(120).nullish(), to_place: z.string().max(120).nullish(), attendees: z.array(z.object({ name: z.string().max(120), company: z.string().max(120).nullish(), kind: z.string().max(30).nullish() })).max(50).default([]),
  no_bill: z.boolean().default(false), declaration: z.string().max(500).nullish(), payee: z.string().max(200).nullish(), payment_proof_receipt_id: z.coerce.number().int().nullish(),
  receipt_id: z.coerce.number().int().nullish(), personal: z.boolean().default(false),
  split: z.array(z.object({ product: z.string().regex(/^\d{4}$/).optional(), client: z.string().regex(/^\d{4}$/).optional(), costCentre: z.string().regex(/^\d{3}$/).optional(), location: z.string().regex(/^\d{3}$/).optional(), pct: z.coerce.number().positive() })).max(10).default([]),
});

async function claimView(id: number, viewer: number) {
  const c = (await pool.query(`SELECT c.*, e.name AS employee_name, e.grade_code, e.department, t.ref AS travel_ref, t.to_city, t.from_date::text AS travel_from, t.to_date::text AS travel_to
                                 FROM exp_claim c JOIN employee e ON e.code=c.employee_code LEFT JOIN exp_travel t ON t.id=c.travel_id WHERE c.id=$1`, [id])).rows[0];
  if (!c) return null;
  const lines = (await pool.query(`SELECT l.*, l.expense_date::text AS expense_date, t.name AS type_name, t.grp, t.limit_kind, t.bill_rule, t.special, r.file_name AS receipt_name, r.ref AS receipt_ref
                                     FROM exp_line l JOIN exp_type t ON t.code=l.type_code LEFT JOIN exp_receipt r ON r.id=l.receipt_id WHERE l.claim_id=$1 ORDER BY l.line_no`, [id])).rows
    .map(l => money({ ...l, id: Number(l.id) }, ['amount', 'amount_inr', 'taxable', 'cgst', 'sgst', 'igst', 'limit_amount', 'allowed_amount', 'gst_amount', 'km', 'fx_rate']));
  const log = (await pool.query(`SELECT g.at, g.step, g.status, g.message, u.full_name AS by FROM exp_log g LEFT JOIN app_user u ON u.id=g.actor_id WHERE g.claim_id=$1 ORDER BY g.id`, [id])).rows;
  const may = await mayAct(pool, c, viewer);
  return { ...money({ ...c }, ['total', 'approved_total', 'paid_amount']), id: Number(c.id), unit: ouName(c.org_id), lines, log, mayAct: may.ok, mayActWhy: may.why ?? null, mine: Number(c.app_user_id) === viewer };
}
/** Who may open a claim: the claimant, anyone who is or was on its route, AP / Finance roles, Auditor (read only through requireUser). */
async function maySee(req: FastifyRequest, c: any): Promise<boolean> {
  if (Number(c.app_user_id) === uid(req)) return true;
  if (hasRole(req.user, ...AP, 'GST_TAX', 'AUDITOR')) return true;
  if (((c.chain ?? []) as any[]).some(s => s.userId === uid(req) || s.by === uid(req))) return true;
  if ((await pool.query(`SELECT 1 FROM exp_log WHERE claim_id=$1 AND actor_id=$2`, [c.id, uid(req)])).rowCount) return true;
  return (await mayAct(pool, c, uid(req))).ok;
}

export default async function expRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------------ me, entitlements
  app.get('/api/exp/me', { preHandler: requireUser() }, async (req, reply) => {
    const cfg = await expCfg(pool);
    let emp: any = null; try { emp = await empOf(pool, uid(req)); } catch (e) { return { enabled: cfg.enabled, employee: null, why: (e as Error).message }; }
    const lv = await levelRow(pool, emp.level);
    const limits = emp.level ? (await pool.query(`SELECT kind, city_class, amount FROM exp_limit WHERE level=$1 AND status='ACTIVE' AND valid_from <= CURRENT_DATE ORDER BY kind, city_class`, [emp.level])).rows : [];
    const dk = (await pool.query(`SELECT DISTINCT dk_gstin, ou_name FROM ou_location WHERE org_id=$1 AND active ORDER BY dk_gstin`, [emp.org_id])).rows;
    void reply;
    return { enabled: cfg.enabled, dueDay: cfg.dueDay, employee: { code: emp.code, name: emp.name, unit: emp.unit, org_id: emp.org_id, unitName: emp.org_id ? ouName(emp.org_id) : null, department: emp.department,
      grade: emp.grade_code, level: emp.level, levelLabel: lv?.label ?? null, travelMode: lv?.travel_mode ?? null, localConveyance: lv?.local_conveyance ?? null, limitsApply: emp.limits, claims: emp.claims },
      limits: limits.map(l => ({ ...l, amount: num(l.amount) })), ourGstins: dk };
  });
  app.get('/api/exp/types', { preHandler: requireUser() }, async () => (await pool.query(`SELECT code, name, grp, limit_kind, special, bill_rule, rule, attendees, gst_possible FROM exp_type WHERE status='ACTIVE' ORDER BY sort, name`)).rows);

  // ------------------------------------------------------------------ bills
  app.post('/api/exp/receipts', { preHandler: requireUser('EMPLOYEE'), bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
    try {
      await requireEnabled(pool);
      const b = z.object({ name: z.string().min(3).max(200), data: z.string().min(10) }).parse(req.body);
      const emp = await empOf(pool, uid(req));
      const buf = Buffer.from(b.data, 'base64');
      const r = await addReceipt(pool, emp, b.name, buf);
      const read = r.again ? { status: 'AGAIN', bills: ((await pool.query(`SELECT read_result FROM exp_receipt WHERE id=$1`, [r.id])).rows[0]?.read_result?.bills ?? []), parts: (await pool.query(`SELECT id FROM exp_receipt WHERE parent_id=$1 ORDER BY id`, [r.id])).rows.map(x => Number(x.id)) }
        : await readReceipt(pool, r.id, await aiBillsReader(pool));
      return { id: r.id, again: r.again, ...read };
    } catch (e) { return bad(reply, e); }
  });
  app.get('/api/exp/receipts', { preHandler: requireUser('EMPLOYEE') }, async (req, reply) => {
    try {
      const emp = await empOf(pool, uid(req));
      return (await pool.query(`SELECT r.id, r.ref, r.file_name, r.mime, r.pages, r.parent_id, r.read_status, r.read_result, r.used, r.uploaded_at FROM exp_receipt r WHERE r.employee_code=$1 AND (NOT r.used OR r.uploaded_at > now() - interval '45 days') ORDER BY r.id DESC LIMIT 300`, [emp.code])).rows.map(r => ({ ...r, id: Number(r.id), parent_id: num(r.parent_id) }));
    } catch (e) { return bad(reply, e); }
  });
  app.get('/api/exp/receipts/:id/file', { preHandler: requireUser() }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const r = (await pool.query(`SELECT r.*, p.content AS parent_content FROM exp_receipt r LEFT JOIN exp_receipt p ON p.id=r.parent_id WHERE r.id=$1`, [id])).rows[0];
    if (!r) return reply.code(404).send({ error: 'Not found' });
    let ok = Number(r.app_user_id) === uid(req) || hasRole(req.user, ...AP, 'GST_TAX', 'AUDITOR');
    if (!ok) for (const c of (await pool.query(`SELECT c.* FROM exp_claim c JOIN exp_line l ON l.claim_id=c.id WHERE l.receipt_id IN ($1, COALESCE($2,-1)) OR l.payment_proof_receipt_id=$1`, [id, r.parent_id])).rows)
      if (await maySee(req, c)) { ok = true; break; }
    if (!ok) return reply.code(403).send({ error: 'Not yours' });
    reply.header('content-type', r.mime).header('content-disposition', `inline; filename="${String(r.file_name).replace(/[^\w.\- ]/g, '_')}"`).header('cache-control', 'private, no-store');
    return reply.send(r.content ?? r.parent_content);
  });

  // ------------------------------------------------------------------ claims (employee)
  app.get('/api/exp/claims', { preHandler: requireUser('EMPLOYEE') }, async (req, reply) => {
    try {
      const emp = await empOf(pool, uid(req));
      return (await pool.query(`SELECT id, ref, kind, period, title, status, total, approved_total, submitted_at, paid_at, utr, created_at, (SELECT count(*) FROM exp_line l WHERE l.claim_id=c.id)::int AS lines
                                  FROM exp_claim c WHERE employee_code=$1 AND status <> 'CANCELLED' ORDER BY COALESCE(period, to_char(created_at,'YYYY-MM')) DESC, id DESC LIMIT 200`, [emp.code])).rows.map(r => money({ ...r, id: Number(r.id) }, ['total', 'approved_total']));
    } catch (e) { return bad(reply, e); }
  });
  app.get('/api/exp/claims/:id', { preHandler: requireUser() }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const c = (await pool.query(`SELECT * FROM exp_claim WHERE id=$1`, [id])).rows[0];
    if (!c) return reply.code(404).send({ error: 'Not found' });
    if (!(await maySee(req, c))) return reply.code(403).send({ error: 'Not yours' });
    return claimView(id, uid(req));
  });
  app.post('/api/exp/claims/open', { preHandler: requireUser('EMPLOYEE') }, async (req, reply) => {
    try {
      await requireEnabled(pool);
      const b = z.object({ kind: z.enum(['MONTHLY', 'INTERNATIONAL', 'MOBILE', 'GOODS_SHIFTING']), period: z.string().regex(/^\d{4}-\d{2}$/).optional(), travelId: z.coerce.number().int().optional() }).parse(req.body);
      const emp = await empOf(pool, uid(req));
      const c = await tx(async db => b.kind === 'MONTHLY' ? monthClaim(db, emp, b.period ?? new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7)) : specialClaim(db, emp, b.kind, b.travelId ?? null));
      return { id: Number(c.id), ref: c.ref, period: c.period, status: c.status };
    } catch (e) { return bad(reply, e); }
  });
  // a line into a claim; without a claim id the bill goes into the monthly claim of its date (or the next open month - 4.48)
  app.post('/api/exp/lines', { preHandler: requireUser('EMPLOYEE') }, async (req, reply) => {
    try {
      await requireEnabled(pool);
      const b = lineSchema.extend({ claimId: z.coerce.number().int().optional() }).parse(req.body);
      const emp = await empOf(pool, uid(req));
      return await tx(async db => {
        const claimId = b.claimId ?? Number((await monthClaim(db, emp, b.expense_date.slice(0, 7))).id);
        const id = await saveLine(db, emp, claimId, null, b as unknown as LineBody);
        return { claimId, lineId: id };
      });
    } catch (e) { return bad(reply, e); }
  });
  app.put('/api/exp/claims/:id/lines/:lineId', { preHandler: requireUser('EMPLOYEE') }, async (req, reply) => {
    try {
      const p = req.params as any; const b = lineSchema.parse(req.body); const emp = await empOf(pool, uid(req));
      await tx(db => saveLine(db, emp, Number(p.id), Number(p.lineId), b as unknown as LineBody)); return { ok: true };
    } catch (e) { return bad(reply, e); }
  });
  app.delete('/api/exp/claims/:id/lines/:lineId', { preHandler: requireUser('EMPLOYEE') }, async (req, reply) => {
    try { const p = req.params as any; const emp = await empOf(pool, uid(req)); await tx(db => deleteLine(db, emp, Number(p.id), Number(p.lineId))); return { ok: true }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/exp/claims/:id/submit', { preHandler: requireUser('EMPLOYEE') }, async (req, reply) => {
    try {
      await requireEnabled(pool);
      const emp = await empOf(pool, uid(req));
      const r = await tx(db => submitClaim(db, emp, Number((req.params as any).id), req.ip));
      if (r.problems.length) return reply.code(400).send({ error: 'Fix these first', problems: r.problems, warnings: r.warnings });
      return { ok: true, warnings: r.warnings };
    } catch (e) { return bad(reply, e); }
  });
  app.post('/api/exp/claims/:id/recall', { preHandler: requireUser('EMPLOYEE') }, async (req, reply) => {
    try { const emp = await empOf(pool, uid(req)); await tx(db => recall(db, emp, Number((req.params as any).id))); return { ok: true }; } catch (e) { return bad(reply, e); }
  });

  // ------------------------------------------------------------------ approvals and audit
  app.get('/api/exp/approvals', { preHandler: requireUser() }, async (req) => {
    const rows = (await pool.query(`SELECT c.*, e.name AS employee_name, e.department FROM exp_claim c JOIN employee e ON e.code=c.employee_code WHERE c.status IN ('SUBMITTED','AUDIT') ORDER BY c.submitted_at`)).rows;
    const out: any[] = [];
    for (const c of rows) if ((await mayAct(pool, c, uid(req))).ok) {
      const s = (c.chain as any[]).find(x => x.status === 'PENDING');
      out.push({ id: Number(c.id), ref: c.ref, kind: c.kind, period: c.period, title: c.title, employee: c.employee_name, department: c.department, unit: ouName(c.org_id), total: Number(c.total),
        step: s?.label, submitted_at: c.submitted_at, late_note: c.late_note,
        exceptions: Number((await pool.query(`SELECT count(*) FROM exp_line WHERE claim_id=$1 AND hod_needed`, [c.id])).rows[0].count) });
    }
    return out;
  });
  app.post('/api/exp/claims/:id/decide', { preHandler: requireUser() }, async (req, reply) => {
    try {
      const b = z.object({ action: z.enum(['APPROVE', 'RETURN', 'REJECT']), note: z.string().max(1000).default(''), hodCuts: z.array(z.coerce.number().int()).default([]) }).parse(req.body);
      return { status: await tx(db => decide(db, Number((req.params as any).id), usr(req), b.action, b.note, b.hodCuts, req.ip)) };
    } catch (e) { return bad(reply, e); }
  });
  app.get('/api/exp/all', { preHandler: requireUser(...AP, 'GST_TAX') }, async (req) => {
    const q = req.query as { status?: string; q?: string; unit?: string };
    return (await pool.query(`SELECT c.id, c.ref, c.kind, c.period, c.status, c.total, c.approved_total, c.org_id, c.submitted_at, c.error, c.paid_at, c.utr, c.invoice_num, c.advance_hint, e.code, e.name,
                                     (SELECT string_agg(x->>'label', ' · ') FROM jsonb_array_elements(c.chain) x WHERE x->>'status'='PENDING') AS pending_with
                                FROM exp_claim c JOIN employee e ON e.code=c.employee_code
                               WHERE c.status <> 'OPEN' AND ($1::text IS NULL OR c.status = ANY(string_to_array($1, ','))) AND ($2::text IS NULL OR c.ref ILIKE '%'||$2||'%' OR e.name ILIKE '%'||$2||'%' OR e.code ILIKE '%'||$2||'%')
                                 AND ($3::int IS NULL OR c.org_id=$3) ORDER BY c.updated_at DESC LIMIT 2000`, [q.status || null, q.q || null, q.unit ? Number(q.unit) : null])).rows
      .map(r => money({ ...r, id: Number(r.id), unit: ouName(r.org_id) }, ['total', 'approved_total']));
  });
  app.post('/api/exp/claims/:id/retry', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    try { await retry(pool, { table: 'exp_claim', id: Number((req.params as any).id) }, uid(req)); return { ok: true }; } catch (e) { return bad(reply, e); }
  });

  // ------------------------------------------------------------------ travel requests and Travel Desk
  app.get('/api/exp/travel', { preHandler: requireUser() }, async (req) => {
    const desk = hasRole(req.user, 'TRAVEL_DESK') || hasRole(req.user, ...AP);
    const rows = (await pool.query(`SELECT t.*, t.from_date::text AS from_date, t.to_date::text AS to_date, e.name AS employee_name, e.grade_code, a.full_name AS approver_name
                                      FROM exp_travel t JOIN employee e ON e.code=t.employee_code LEFT JOIN app_user a ON a.id=t.approver_id
                                     WHERE t.app_user_id=$1 OR t.approver_id=$1 OR ($2 AND t.status IN ('APPROVED','BOOKED','CLOSED')) ORDER BY t.id DESC LIMIT 500`, [uid(req), desk])).rows;
    const out = [];
    for (const t of rows) {
      const lvl = (await pool.query(`SELECT l.label, l.travel_mode, l.level FROM exp_grade_map g JOIN exp_level l ON l.level=g.level WHERE g.status='ACTIVE' AND (upper(g.grade)=upper($1) OR ($1 ILIKE replace(g.grade,'*','%') AND g.grade LIKE '%*')) ORDER BY (g.grade LIKE '%*') LIMIT 1`, [t.grade_code ?? ''])).rows[0];
      const hotel = lvl ? (await pool.query(`SELECT city_class, amount FROM exp_limit WHERE level=$1 AND kind='LODGING' AND status='ACTIVE' ORDER BY city_class`, [lvl.level])).rows : [];
      out.push({ ...money({ ...t, id: Number(t.id) }, ['budget']), mine: Number(t.app_user_id) === uid(req), toApprove: t.status === 'SUBMITTED' && Number(t.approver_id) === uid(req),
        entitlement: lvl ? { level: lvl.label, travelMode: lvl.travel_mode, hotel: hotel.map(h => `${h.city_class}: ₹${Number(h.amount)}`).join(' / ') } : null });
    }
    return out;
  });
  app.post('/api/exp/travel', { preHandler: requireUser('EMPLOYEE') }, async (req, reply) => {
    try {
      await requireEnabled(pool);
      const b = z.object({ kind: z.enum(['DOMESTIC', 'INTERNATIONAL']), from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), purpose: z.string().min(5).max(500),
        why_in_person: z.string().max(500).nullish(), from_city: z.string().min(2).max(80), to_city: z.string().min(2).max(80), country: z.string().max(60).nullish(), budget: z.coerce.number().min(0).nullish(),
        currency: z.string().length(3).nullish(), services: z.array(z.enum(['FLIGHT', 'TRAIN', 'HOTEL', 'CAR'])).default([]) }).parse(req.body);
      const emp = await empOf(pool, uid(req));
      return { id: await tx(db => createTravel(db, emp, b, req.ip)) };
    } catch (e) { return bad(reply, e); }
  });
  app.post('/api/exp/travel/:id/decide', { preHandler: requireUser() }, async (req, reply) => {
    try { const b = z.object({ ok: z.boolean(), note: z.string().max(500).default('') }).parse(req.body); await tx(db => decideTravel(db, Number((req.params as any).id), usr(req), b.ok, b.note)); return { ok: true }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/exp/travel/:id/book', { preHandler: requireUser('TRAVEL_DESK') }, async (req, reply) => {
    try {
      const b = z.object({ kind: z.enum(['FLIGHT', 'TRAIN', 'HOTEL', 'CAR']), reference: z.string().min(2).max(80), vendor: z.string().max(120).nullish(), cost: z.coerce.number().min(0), date: z.string().nullish() }).parse(req.body);
      await tx(db => book(db, Number((req.params as any).id), usr(req), b)); return { ok: true };
    } catch (e) { return bad(reply, e); }
  });

  // ------------------------------------------------------------------ advances (436201)
  app.get('/api/exp/advances', { preHandler: requireUser() }, async (req) => {
    const ap = hasRole(req.user, ...AP);
    return (await pool.query(`SELECT a.*, e.name AS employee_name, h.full_name AS hod_name, t.ref AS travel_ref FROM exp_advance a JOIN employee e ON e.code=a.employee_code LEFT JOIN app_user h ON h.id=a.hod_id LEFT JOIN exp_travel t ON t.id=a.travel_id
                               WHERE a.app_user_id=$1 OR a.hod_id=$1 OR $2 ORDER BY a.id DESC LIMIT 1000`, [uid(req), ap])).rows
      .map(a => money({ ...a, id: Number(a.id), unit: ouName(a.org_id), mine: Number(a.app_user_id) === uid(req), toDecide: a.status === 'REQUESTED' && Number(a.hod_id) === uid(req) }, ['amount']));
  });
  app.post('/api/exp/advances', { preHandler: requireUser('EMPLOYEE') }, async (req, reply) => {
    try {
      await requireEnabled(pool);
      const b = z.object({ kind: z.enum(['TRAVEL', 'ROTATING']), travel_id: z.coerce.number().int().nullish(), amount: z.coerce.number().positive(), purpose: z.string().min(5).max(300) }).parse(req.body);
      const emp = await empOf(pool, uid(req));
      return { id: await tx(db => requestAdvance(db, emp, b, req.ip)) };
    } catch (e) { return bad(reply, e); }
  });
  app.post('/api/exp/advances/:id/decide', { preHandler: requireUser() }, async (req, reply) => {
    try { const b = z.object({ ok: z.boolean(), note: z.string().max(500).default('') }).parse(req.body); await tx(db => decideAdvance(db, Number((req.params as any).id), usr(req), b.ok, b.note)); return { ok: true }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/exp/advances/:id/release', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    try { await tx(db => releaseAdvance(db, Number((req.params as any).id), usr(req))); return { ok: true }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/exp/advances/:id/retry', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    try { await retry(pool, { table: 'exp_advance', id: Number((req.params as any).id) }, uid(req)); return { ok: true }; } catch (e) { return bad(reply, e); }
  });

  // ------------------------------------------------------------------ stage 1: employee file and sign-ins
  app.post('/api/exp/employees/upload', { preHandler: requireUser('EXP_ADMIN'), bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    try {
      const b = z.object({ name: z.string().min(3).max(200), data: z.string().min(10) }).parse(req.body);
      if (!/\.xlsx$/i.test(b.name)) return reply.code(400).send({ error: 'The HR employee file (.xlsx)' });
      const buf = Buffer.from(b.data, 'base64');
      return await uploadLoad(pool, { name: b.name, sha: createHash('sha256').update(buf).digest('hex'), buf }, uid(req));
    } catch (e) { return bad(reply, e); }
  });
  app.get('/api/exp/employees/loads', { preHandler: requireUser('EXP_ADMIN', 'ADMIN', 'MASTER_DATA', ...AP) }, async () =>
    (await pool.query(`SELECT l.id, l.ref, l.file_name, l.status, l.report, l.applied, l.uploaded_at, l.decided_at, l.decision_note, u.full_name AS uploaded_by_name, d.full_name AS decided_by_name, l.uploaded_by
                         FROM exp_emp_load l LEFT JOIN app_user u ON u.id=l.uploaded_by LEFT JOIN app_user d ON d.id=l.decided_by ORDER BY l.id DESC LIMIT 50`)).rows.map(r => ({ ...r, id: Number(r.id), uploaded_by: Number(r.uploaded_by) })));
  app.post('/api/exp/employees/loads/:id/decide', { preHandler: requireUser('EXP_ADMIN') }, async (req, reply) => {
    try { const b = z.object({ ok: z.boolean(), note: z.string().max(500).default('') }).parse(req.body); return await tx(db => decideLoad(db, Number((req.params as any).id), uid(req), b.ok, b.note)); } catch (e) { return bad(reply, e); }
  });
  // the load report as Excel for HR / Master Data (names and codes only, plus the reason - no e-mail or mobile numbers)
  app.get('/api/exp/employees/loads/:id/report.xlsx', { preHandler: requireUser('EXP_ADMIN', 'ADMIN', 'MASTER_DATA', ...AP) }, async (req, reply) => {
    const l = (await pool.query(`SELECT * FROM exp_emp_load WHERE id=$1`, [Number((req.params as any).id)])).rows[0];
    if (!l) return reply.code(404).send({ error: 'Not found' });
    const wb = new ExcelJS.Workbook(); const r = l.report ?? {};
    const sum = wb.addWorksheet('Summary');
    sum.addRow([`Employee file ${l.file_name} (${l.ref}) – ${l.status}`]); sum.addRow([]);
    for (const [k, v] of [['Rows', r.rows], ['Active (Existing / NewJoinee)', r.active], ['Left or leaving', r.leavers], ['Company e-mail', r.email?.company], ['Personal e-mail', r.email?.personal]] as const) sum.addRow([k, v]);
    sum.addRow([]); sum.addRow(['Policy level', 'Active']); for (const [k, v] of Object.entries(r.byLevel ?? {})) sum.addRow([k, v]);
    sum.addRow([]); sum.addRow(['Unit', 'Active']); for (const [k, v] of Object.entries(r.byUnit ?? {})) sum.addRow([k, v]);
    for (const [name, list] of [['E-mail', r.email?.missing], ['Mobile', r.mobile], ['Manager', r.manager], ['Grade', r.grade], ['Company', r.company]] as const) {
      const ws = wb.addWorksheet(name); ws.addRow(['Code', 'Name', 'Unit', 'What to fix']);
      for (const x of (list ?? []) as any[]) ws.addRow([x.code, x.name, x.unit, x.why]);
    }
    reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('content-disposition', `attachment; filename="Employee_load_report_${l.ref}.xlsx"`);
    return reply.send(Buffer.from(await wb.xlsx.writeBuffer()));
  });
  app.get('/api/exp/logins/candidates', { preHandler: requireUser('ADMIN') }, async () => loginCandidates(pool));
  app.get('/api/exp/logins', { preHandler: requireUser('ADMIN') }, async () => (await pool.query(`SELECT b.id, b.status, jsonb_array_length(b.codes) AS n, b.requested_at, b.decided_at, b.result, b.requested_by, u.full_name AS requested_by_name, d.full_name AS decided_by_name
    FROM exp_login_batch b LEFT JOIN app_user u ON u.id=b.requested_by LEFT JOIN app_user d ON d.id=b.decided_by ORDER BY b.id DESC LIMIT 30`)).rows.map(r => ({ ...r, id: Number(r.id), requested_by: Number(r.requested_by) })));
  app.get('/api/exp/logins/:id', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const d = await batchDetail(pool, Number((req.params as any).id)); return d ?? reply.code(404).send({ error: 'Not found' });
  });
  app.post('/api/exp/logins', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    try { const b = z.object({ codes: z.array(z.string().min(2).max(20)).min(1).max(2000) }).parse(req.body); return { id: await requestLogins(pool, b.codes, uid(req)) }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/exp/logins/:id/decide', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    try {
      const b = z.object({ ok: z.boolean(), note: z.string().max(500).default('') }).parse(req.body);
      return await tx(db => decideLogins(db, Number((req.params as any).id), uid(req), b.ok, b.note, (d, id, login) => issueSetPasswordLink(d as any, id, login, 'INVITE')));
    } catch (e) { return bad(reply, e); }
  });

  // ------------------------------------------------------------------ stage 4: GST credit
  app.get('/api/exp/gst', { preHandler: requireUser('AP_FINANCE', 'GST_TAX', 'CFO', 'AUDITOR') }, async () => {
    const counts = (await pool.query(`SELECT gst_status, count(*)::int AS n, COALESCE(sum(COALESCE(cgst,0)+COALESCE(sgst,0)+COALESCE(igst,0)),0) AS gst FROM exp_line WHERE gst_status <> 'NA' GROUP BY gst_status`)).rows.map(r => ({ ...r, gst: Number(r.gst) }));
    const batches = (await pool.query(`SELECT b.*, p.full_name AS prepared_by_name, a.full_name AS approved_by_name FROM exp_gst_batch b LEFT JOIN app_user p ON p.id=b.prepared_by LEFT JOIN app_user a ON a.id=b.approved_by ORDER BY b.id DESC LIMIT 36`)).rows
      .map(b => money({ ...b, id: Number(b.id), prepared_by: Number(b.prepared_by), gl_date: ds(b.gl_date) }, ['total_gst']));
    const ready = (await readyLines(pool)).map(l => money({ ...l, id: Number(l.id), unit: ouName(l.org_id) }, ['taxable', 'cgst', 'sgst', 'igst', 'gst_amount', 'igst_2b', 'cgst_2b', 'sgst_2b']));
    return { counts, batches, ready };
  });
  app.post('/api/exp/gst/match', { preHandler: requireUser('AP_FINANCE', 'GST_TAX') }, async () => matchGst(pool));
  app.post('/api/exp/gst/batches', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    try { const b = z.object({ period: z.string() }).parse(req.body); return { id: await tx(db => prepareBatch(db, b.period, uid(req))) }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/exp/gst/batches/:id/decide', { preHandler: requireUser('GST_TAX') }, async (req, reply) => {
    try { const b = z.object({ ok: z.boolean(), note: z.string().max(500).default('') }).parse(req.body); await tx(db => decideBatch(db, Number((req.params as any).id), uid(req), b.ok, b.note)); return { ok: true }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/exp/gst/batches/:id/journal', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    try {
      const b = z.object({ glDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
      const ora = await expOra(); if (!ora) return reply.code(400).send({ error: 'Oracle is not connected' });
      return { journals: await journal(pool, ora, Number((req.params as any).id), b.glDate, uid(req)) };
    } catch (e) { return bad(reply, e); }
  });
  app.get('/api/exp/gst/batches/:id/xlsx', { preHandler: requireUser('AP_FINANCE', 'GST_TAX', 'CFO', 'AUDITOR') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = (await pool.query(`SELECT ref, period FROM exp_gst_batch WHERE id=$1`, [id])).rows[0];
    if (!b) return reply.code(404).send({ error: 'Not found' });
    reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('content-disposition', `attachment; filename="Employee_GST_credit_${b.period}_${b.ref}.xlsx"`);
    return reply.send(await batchXlsx(pool, id));
  });
}
