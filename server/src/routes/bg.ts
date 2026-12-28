// v48g bank guarantees (tracker rows 14 / 15): register, PO card, requirement per PO, extension, release / invocation (buyer + AP Manager),
// return letter and POD, Excel template upload (second AP user approves), holds to apply / release in the Workbench.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool, tx } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';
import { oracle, oracleConfigured } from '../lib/oracle.js';
import { ouName } from '../lib/ou.js';
import { bgCfg, checkBg, nextLetter, parseUpload, pbgToHold, poInfo, returnLetter, template, type BgInput } from '../lib/bg.js';

const VIEW = ['AP_FINANCE', 'AP_MANAGER', 'CFO', 'AVP_FINANCE', 'AP_ADMIN'];
const AP = ['AP_FINANCE'];
const me = (req: FastifyRequest) => req.user!.id;
const ds = (d: any) => d == null ? null : d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const optDate = date.nullish().or(z.literal('').transform(() => null));
const bgBody = z.object({ kind: z.enum(['PBG', 'ABG']), orgId: z.coerce.number().int(), plant: z.string().trim().max(80).nullish(), poNumber: z.string().trim().min(3).max(30), bgNumber: z.string().trim().min(3).max(60),
  bankName: z.string().trim().max(120).nullish(), bankBranch: z.string().trim().max(120).nullish(), amount: z.coerce.number().positive(), currency: z.string().length(3).default('INR'),
  issueDate: optDate, expiryDate: date, claimDate: optDate, electronic: z.boolean().default(false), receivedFrom: z.string().trim().max(120).nullish(), receivedDate: optDate,
  handoverTo: z.string().trim().max(120).nullish(), handoverDate: optDate, bankConfirmedBy: z.string().trim().max(120).nullish(), bankConfirmedAt: optDate, remarks: z.string().trim().max(500).nullish(),
  supplierName: z.string().trim().max(240).optional(), supplierNumber: z.string().trim().max(30).nullish() });
const fmt = (r: any) => ({ ...r, id: Number(r.id), amount: Number(r.amount), unit: ouName(r.org_id), issue_date: ds(r.issue_date), expiry_date: ds(r.expiry_date), claim_date: ds(r.claim_date),
  received_date: ds(r.received_date), handover_date: ds(r.handover_date), returned_date: ds(r.returned_date), invoked_date: ds(r.invoked_date), bank_confirmed_at: ds(r.bank_confirmed_at) });

async function insertBg(db: any, b: BgInput & { vendorId?: number | null }, by: number, src: 'ENTRY' | 'UPLOAD', uploadId: number | null) {
  return Number((await db.query(`INSERT INTO bank_guarantee(kind, org_id, plant, vendor_id, supplier_number, supplier_name, po_number, bg_number, bank_name, bank_branch, amount, currency, issue_date, expiry_date, claim_date,
      electronic, received_from, received_date, handover_to, handover_date, bank_confirmed_by, bank_confirmed_at, remarks, source, upload_id, created_by,
      status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26, CASE WHEN $14::date < CURRENT_DATE THEN 'EXPIRED' ELSE 'ACTIVE' END) RETURNING id`,
    [b.kind, b.orgId, b.plant ?? null, b.vendorId ?? null, b.supplierNumber ?? null, b.supplierName, b.poNumber, b.bgNumber, b.bankName ?? null, b.bankBranch ?? null, b.amount, b.currency ?? 'INR',
     b.issueDate ?? null, b.expiryDate, b.claimDate ?? null, !!b.electronic, b.receivedFrom ?? null, b.receivedDate ?? null, b.handoverTo ?? null, b.handoverDate ?? null,
     b.bankConfirmedBy ?? null, b.bankConfirmedAt ?? null, b.remarks ?? null, src, uploadId, by])).rows[0].id);
}

export default async function bgRoutes(app: FastifyInstance) {
  app.get('/api/bg', { preHandler: requireUser(...VIEW) }, async (req) => {
    const q = req.query as { status?: string; q?: string; orgId?: string; kind?: string };
    return (await pool.query(`SELECT b.*, (b.expiry_date - CURRENT_DATE) AS days_left, u.full_name AS created_by_name,
                                     (SELECT count(*) FROM bg_action a WHERE a.bg_id=b.id AND a.status='PENDING')::int AS pending_actions
                                FROM bank_guarantee b LEFT JOIN app_user u ON u.id=b.created_by
                               WHERE ($1::text IS NULL OR b.status = ANY(string_to_array($1, ','))) AND ($2::int IS NULL OR b.org_id=$2) AND ($3::text IS NULL OR b.kind=$3)
                                 AND ($4::text IS NULL OR b.bg_number ILIKE '%'||$4||'%' OR b.po_number ILIKE '%'||$4||'%' OR b.supplier_name ILIKE '%'||$4||'%' OR b.ref ILIKE '%'||$4||'%')
                               ORDER BY b.expiry_date, b.id LIMIT 5000`, [q.status || null, q.orgId ? Number(q.orgId) : null, q.kind || null, q.q || null])).rows.map(r => ({ ...fmt(r), days_left: Number(r.days_left) }));
  });
  app.get('/api/bg/:id', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const g = (await pool.query(`SELECT b.*, u.full_name AS created_by_name FROM bank_guarantee b LEFT JOIN app_user u ON u.id=b.created_by WHERE b.id=$1`, [id])).rows[0];
    if (!g) return reply.code(404).send({ error: 'Not found' });
    const actions = (await pool.query(`SELECT a.id, a.kind, a.buyer_name, a.buyer_confirmed_at::text AS buyer_confirmed_at, a.evidence_name, a.reason, a.status, a.requested_at, a.decided_at, a.decision_note,
                                              r.full_name AS requested_by_name, d.full_name AS decided_by_name FROM bg_action a LEFT JOIN app_user r ON r.id=a.requested_by LEFT JOIN app_user d ON d.id=a.decided_by WHERE a.bg_id=$1 ORDER BY a.id`, [id])).rows;
    const history = (await pool.query(`SELECT a.at, COALESCE(u.full_name,'system') AS who, a.action, a.new_value FROM audit_event a LEFT JOIN app_user u ON u.id=a.actor_id WHERE a.entity='bank_guarantee' AND a.entity_key=$1 ORDER BY a.id`, [String(id)])).rows;
    const chain = (await pool.query(`SELECT id, ref, bg_number, expiry_date::text AS expiry_date, status FROM bank_guarantee WHERE org_id=$1 AND po_number=$2 AND kind=$3 AND id<>$4 ORDER BY id`, [g.org_id, g.po_number, g.kind, id])).rows;
    return { ...fmt(g), actions, history, chain, check: checkBg({ kind: g.kind, poNumber: g.po_number, bgNumber: g.bg_number, amount: Number(g.amount), issueDate: ds(g.issue_date), expiryDate: ds(g.expiry_date)!, claimDate: ds(g.claim_date), receivedDate: ds(g.received_date), handoverDate: ds(g.handover_date) }) };
  });

  // PO card (design §7): requirement, guarantees, holds and the PO's Note to Vendor
  app.get('/api/bg/po/:orgId/:po', { preHandler: requireUser(...VIEW, 'REQUESTER', 'APPROVER') }, async (req) => {
    const { orgId, po } = req.params as { orgId: string; po: string };
    const o = Number(orgId);
    let info = null as Awaited<ReturnType<typeof poInfo>>;
    if (oracleConfigured()) { try { info = await poInfo(await oracle(), o, po); } catch { info = null; } }
    const cfg = await bgCfg(pool);
    return { po: info, requirement: (await pool.query(`SELECT * FROM bg_requirement WHERE org_id=$1 AND po_number=$2`, [o, po])).rows[0] ?? null,
      suggestedPbg: info ? Math.round(info.basic * cfg.pbgDefaultPct) / 100 : null,
      guarantees: (await pool.query(`SELECT * FROM bank_guarantee WHERE org_id=$1 AND po_number=$2 ORDER BY id`, [o, po])).rows.map(fmt),
      holds: (await pool.query(`SELECT h.*, i.portal_ref, i.invoice_num FROM bg_hold h JOIN invoice i ON i.id=h.invoice_id WHERE h.org_id=$1 AND h.po_number=$2 ORDER BY h.id`, [o, po])).rows.map(h => ({ ...h, id: Number(h.id), amount: Number(h.amount) })),
      pbgLeftToHold: await pbgToHold(pool, o, po) };
  });
  app.post('/api/bg/requirement', { preHandler: requireUser(...AP) }, async (req, reply) => {
    const b = z.object({ orgId: z.coerce.number().int(), poNumber: z.string().trim().min(3).max(30), pbgRequired: z.boolean(), pbgAmount: z.coerce.number().min(0).nullish(), abgRequired: z.boolean(), note: z.string().trim().max(500).nullish() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'PO, PBG yes / no (with its amount) and ABG yes / no are needed' });
    if (b.data.pbgRequired && !(Number(b.data.pbgAmount) > 0)) return reply.code(400).send({ error: 'Give the PBG amount (usually 10 % of the PO basic value, or as the Note to Vendor says)' });
    const old = (await pool.query(`SELECT * FROM bg_requirement WHERE org_id=$1 AND po_number=$2`, [b.data.orgId, b.data.poNumber])).rows[0];
    await pool.query(`INSERT INTO bg_requirement(org_id, po_number, pbg_required, pbg_amount, abg_required, note, decided_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
                       ON CONFLICT (org_id, po_number) DO UPDATE SET pbg_required=$3, pbg_amount=$4, abg_required=$5, note=$6, decided_by=$7, decided_at=now()`,
      [b.data.orgId, b.data.poNumber, b.data.pbgRequired, b.data.pbgRequired ? b.data.pbgAmount : null, b.data.abgRequired, b.data.note ?? null, me(req)]);
    await audit(pool, { actorId: me(req), action: 'BG_REQUIREMENT_SET', entity: 'bg_requirement', entityKey: `${b.data.orgId}/${b.data.poNumber}`, oldValue: old ?? undefined, newValue: b.data, ip: req.ip });
    return { ok: true };
  });

  // ------------------------------------------------------------------ record / change / extend
  app.post('/api/bg', { preHandler: requireUser(...AP) }, async (req, reply) => {
    const p = bgBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const b = p.data; const c = checkBg(b as BgInput);
    if (c.problems.length) return reply.code(400).send({ error: c.problems.join('; ') });
    let vendorId: number | null = null; let supplierName = b.supplierName ?? '';
    if (oracleConfigured()) {
      const info = await poInfo(await oracle(), b.orgId, b.poNumber).catch(() => null);
      if (!info) return reply.code(400).send({ error: `PO ${b.poNumber} not found in ${ouName(b.orgId)}` });
      vendorId = info.vendorId; supplierName = info.vendorName;
    } else if (!supplierName) return reply.code(400).send({ error: 'Supplier name is needed while Oracle is not connected' });
    if ((await pool.query(`SELECT 1 FROM bank_guarantee WHERE bg_number=$1 AND po_number=$2 AND status<>'REPLACED'`, [b.bgNumber, b.poNumber])).rowCount) return reply.code(409).send({ error: 'This BG number is already recorded for this PO' });
    const id = await insertBg(pool, { ...(b as BgInput), supplierName, vendorId }, me(req), 'ENTRY', null);
    await audit(pool, { actorId: me(req), action: 'BG_RECORDED', entity: 'bank_guarantee', entityKey: String(id), newValue: b, ip: req.ip });
    return { id, warnings: c.warnings };
  });
  app.post('/api/bg/:id/change', { preHandler: requireUser(...AP) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const p = bgBody.partial().extend({ reason: z.string().trim().min(5).max(300) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Give the change and its reason' });
    const g = (await pool.query(`SELECT * FROM bank_guarantee WHERE id=$1`, [id])).rows[0];
    if (!g || !['ACTIVE', 'EXPIRED'].includes(g.status)) return reply.code(400).send({ error: 'Only an active or expired guarantee can change' });
    const map: Record<string, string> = { plant: 'plant', bankName: 'bank_name', bankBranch: 'bank_branch', issueDate: 'issue_date', claimDate: 'claim_date', electronic: 'electronic', receivedFrom: 'received_from',
      receivedDate: 'received_date', handoverTo: 'handover_to', handoverDate: 'handover_date', bankConfirmedBy: 'bank_confirmed_by', bankConfirmedAt: 'bank_confirmed_at', remarks: 'remarks' };
    const sets: string[] = []; const vals: unknown[] = [id]; const before: Record<string, unknown> = {};
    for (const [k, col] of Object.entries(map)) if (k in (req.body as any)) { vals.push((p.data as any)[k] ?? null); sets.push(`${col}=$${vals.length}`); before[k] = g[col]; }
    if (!sets.length) return reply.code(400).send({ error: 'Nothing to change (amount, number and expiry change by an extension)' });
    await pool.query(`UPDATE bank_guarantee SET ${sets.join(', ')}, updated_at=now() WHERE id=$1`, vals);
    await audit(pool, { actorId: me(req), action: 'BG_CHANGED', entity: 'bank_guarantee', entityKey: String(id), oldValue: before, newValue: p.data, ip: req.ip });
    return { ok: true };
  });
  // extension (or amendment of amount / number / expiry): a new record; the old one REPLACED (history kept)
  app.post('/api/bg/:id/extend', { preHandler: requireUser(...AP) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const p = z.object({ bgNumber: z.string().trim().min(3).max(60).optional(), amount: z.coerce.number().positive().optional(), expiryDate: date, claimDate: optDate, issueDate: optDate, receivedDate: optDate, remarks: z.string().max(500).nullish() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'The new expiry date is needed' });
    const g = (await pool.query(`SELECT * FROM bank_guarantee WHERE id=$1`, [id])).rows[0];
    if (!g || !['ACTIVE', 'EXPIRED'].includes(g.status)) return reply.code(400).send({ error: 'Only an active or expired guarantee can be extended' });
    if (p.data.expiryDate <= ds(g.expiry_date)!) return reply.code(400).send({ error: 'The new expiry date must be after the current one' });
    const nid = await tx(async db => {
      await db.query(`UPDATE bank_guarantee SET status='REPLACED', updated_at=now() WHERE id=$1`, [id]);   // first: the BG number may stay the same
      const n = await insertBg(db, { kind: g.kind, orgId: g.org_id, plant: g.plant, vendorId: g.vendor_id, supplierNumber: g.supplier_number, supplierName: g.supplier_name, poNumber: g.po_number,
        bgNumber: p.data.bgNumber ?? g.bg_number, bankName: g.bank_name, bankBranch: g.bank_branch, amount: p.data.amount ?? Number(g.amount), currency: g.currency, issueDate: p.data.issueDate ?? ds(g.issue_date),
        expiryDate: p.data.expiryDate, claimDate: p.data.claimDate ?? null, electronic: g.electronic, receivedFrom: g.received_from, receivedDate: p.data.receivedDate ?? ds(g.received_date),
        handoverTo: g.handover_to, handoverDate: ds(g.handover_date), remarks: p.data.remarks ?? `Extension of ${g.ref}` } as any, me(req), 'ENTRY', null);
      await db.query(`UPDATE bank_guarantee SET replaced_by=$2 WHERE id=$1`, [id, n]);
      await audit(db, { actorId: me(req), action: 'BG_EXTENDED', entity: 'bank_guarantee', entityKey: String(id), newValue: { newRecord: n, ...p.data }, ip: req.ip });
      return n;
    });
    return { id: nid };
  });

  // ------------------------------------------------------------------ release (return) / invocation: AP records the buyer's confirmation, AP Manager approves
  app.post('/api/bg/:id/actions', { preHandler: requireUser(...AP) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const p = z.object({ kind: z.enum(['RETURN', 'INVOKE']), buyerName: z.string().trim().min(2).max(120), buyerConfirmedAt: date, reason: z.string().trim().min(5).max(500),
      evidence: z.object({ fileName: z.string().max(200), base64: z.string().min(4) }).nullish() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Buyer, date of the buyer\'s confirmation and reason are needed' });
    const g = (await pool.query(`SELECT * FROM bank_guarantee WHERE id=$1`, [id])).rows[0];
    if (!g || !['ACTIVE', 'EXPIRED'].includes(g.status)) return reply.code(400).send({ error: 'Only an active or expired guarantee' });
    if ((await pool.query(`SELECT 1 FROM bg_action WHERE bg_id=$1 AND status IN ('PENDING','APPROVED')`, [id])).rowCount) return reply.code(409).send({ error: 'A release / invocation of this guarantee already waits' });
    // design §3: an ABG is returned only at its expiry date
    if (p.data.kind === 'RETURN' && g.kind === 'ABG' && ds(g.expiry_date)! > new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10) && !/\bearly\b/i.test(p.data.reason))
      return reply.code(400).send({ error: 'An ABG is returned only at its expiry date (Mitesh 25-Dec). If the AP Manager agrees to an early return, say "early" in the reason.' });
    const ev = p.data.evidence ? Buffer.from(p.data.evidence.base64, 'base64') : null;
    if (ev && ev.length > 10 * 1024 * 1024) return reply.code(400).send({ error: 'The evidence file is larger than 10 MB' });
    const aid = Number((await pool.query(`INSERT INTO bg_action(bg_id, kind, buyer_name, buyer_confirmed_at, evidence_name, evidence, reason, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [id, p.data.kind, p.data.buyerName, p.data.buyerConfirmedAt, p.data.evidence?.fileName ?? null, ev, p.data.reason, me(req)])).rows[0].id);
    await audit(pool, { actorId: me(req), action: `BG_${p.data.kind}_REQUESTED`, entity: 'bank_guarantee', entityKey: String(id), newValue: { buyer: p.data.buyerName, at: p.data.buyerConfirmedAt, reason: p.data.reason, evidence: p.data.evidence?.fileName ?? null }, ip: req.ip });
    return { id: aid };
  });
  app.post('/api/bg/actions/:aid/:verdict', { preHandler: requireUser('AP_MANAGER') }, async (req, reply) => {
    const { aid, verdict } = req.params as { aid: string; verdict: string };
    if (!['approve', 'reject'].includes(verdict)) return reply.code(404).send({ error: 'Unknown' });
    const note = String((req.body as any)?.note ?? '').trim();
    const a = (await pool.query(`SELECT * FROM bg_action WHERE id=$1`, [Number(aid)])).rows[0];
    if (!a || a.status !== 'PENDING') return reply.code(400).send({ error: 'Nothing waiting' });
    if (Number(a.requested_by) === me(req)) return reply.code(403).send({ error: 'The AP Manager approves a request of another person' });
    if (verdict === 'reject' && note.length < 5) return reply.code(400).send({ error: 'Give the reason' });
    await pool.query(`UPDATE bg_action SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1`, [a.id, verdict === 'approve' ? 'APPROVED' : 'REJECTED', me(req), note || null]);
    let letter: string | null = null;
    if (verdict === 'approve' && a.kind === 'RETURN') {
      try { letter = await nextLetter(pool); } catch (e) { await pool.query(`UPDATE bg_action SET status='PENDING', decided_by=NULL, decided_at=NULL WHERE id=$1`, [a.id]); return reply.code(400).send({ error: (e as Error).message }); }
      await pool.query(`UPDATE bank_guarantee SET letter_ref=$2, updated_at=now() WHERE id=$1`, [a.bg_id, letter]);
    }
    await audit(pool, { actorId: me(req), action: `BG_${a.kind}_${verdict === 'approve' ? 'APPROVED' : 'REJECTED'}`, entity: 'bank_guarantee', entityKey: String(a.bg_id), newValue: { note, letter }, ip: req.ip });
    return { ok: true, letter };
  });
  app.get('/api/bg/actions/:aid/evidence', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const a = (await pool.query(`SELECT evidence_name, evidence FROM bg_action WHERE id=$1`, [Number((req.params as any).aid)])).rows[0];
    if (!a?.evidence) return reply.code(404).send({ error: 'No file' });
    return reply.header('content-type', 'application/octet-stream').header('content-disposition', `attachment; filename="${String(a.evidence_name).replace(/[^\w. -]/g, '_')}"`).send(a.evidence);
  });
  app.get('/api/bg/:id/letter', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const g = (await pool.query(`SELECT * FROM bank_guarantee WHERE id=$1`, [Number((req.params as any).id)])).rows[0];
    if (!g?.letter_ref) return reply.code(400).send({ error: 'The return is not approved yet (no letter number)' });
    const addr = (await pool.query(`SELECT address FROM ou_location WHERE org_id=$1 AND active ORDER BY id LIMIT 1`, [g.org_id]).catch(() => ({ rows: [] as any[] }))).rows[0]?.address ?? null;
    return reply.header('content-type', 'text/html; charset=utf-8').send(returnLetter(g, addr));
  });
  // AP sends the original (or the bank is told for an e-BG) and enters the courier / POD; an invocation gets its bank reference
  app.post('/api/bg/:id/close', { preHandler: requireUser(...AP) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const g = (await pool.query(`SELECT * FROM bank_guarantee WHERE id=$1`, [id])).rows[0];
    const a = (await pool.query(`SELECT * FROM bg_action WHERE bg_id=$1 AND status='APPROVED' ORDER BY id DESC LIMIT 1`, [id])).rows[0];
    if (!g || !a) return reply.code(400).send({ error: 'The release / invocation is not approved by the AP Manager yet' });
    if (a.kind === 'RETURN') {
      const p = z.object({ returnedTo: z.string().trim().min(2).max(120), address: z.string().trim().min(5).max(500), mobile: z.string().trim().max(20).nullish(), returnedDate: date, courier: z.string().trim().max(80).nullish(), pod: z.string().trim().max(80).nullish() }).safeParse(req.body);
      if (!p.success) return reply.code(400).send({ error: 'Returned to, address and date are needed (courier and POD for a paper original)' });
      if (!g.electronic && !p.data.pod) return reply.code(400).send({ error: 'Enter the courier POD of the original' });
      await pool.query(`UPDATE bank_guarantee SET status='RETURNED', returned_to=$2, returned_address=$3, returned_mobile=$4, returned_date=$5, courier=$6, pod=$7, updated_at=now() WHERE id=$1`,
        [id, p.data.returnedTo, p.data.address, p.data.mobile ?? null, p.data.returnedDate, p.data.courier ?? null, p.data.pod ?? null]);
      await audit(pool, { actorId: me(req), action: 'BG_RETURNED', entity: 'bank_guarantee', entityKey: String(id), newValue: { ...p.data, letter: g.letter_ref }, ip: req.ip });
    } else {
      const p = z.object({ invokeRef: z.string().trim().min(3).max(80), invokedDate: date }).safeParse(req.body);
      if (!p.success) return reply.code(400).send({ error: 'Bank reference and date of the invocation are needed' });
      await pool.query(`UPDATE bank_guarantee SET status='INVOKED', invoke_ref=$2, invoked_date=$3, updated_at=now() WHERE id=$1`, [id, p.data.invokeRef, p.data.invokedDate]);
      await audit(pool, { actorId: me(req), action: 'BG_INVOKED', entity: 'bank_guarantee', entityKey: String(id), newValue: p.data, ip: req.ip });
    }
    await pool.query(`UPDATE bg_action SET status='DONE' WHERE id=$1`, [a.id]);
    return { ok: true };
  });

  // ------------------------------------------------------------------ holds: AP applies / releases in the Invoice Workbench and confirms here
  app.get('/api/bg/holds', { preHandler: requireUser(...VIEW) }, async (req) => (await pool.query(`SELECT h.*, i.portal_ref, i.invoice_num, i.invoice_total, b.bg_number FROM bg_hold h JOIN invoice i ON i.id=h.invoice_id LEFT JOIN bank_guarantee b ON b.id=h.bg_id
      WHERE ($1::text IS NULL OR h.state = ANY(string_to_array($1, ','))) ORDER BY h.id DESC LIMIT 2000`, [((req.query as any).state as string) || null])).rows.map(h => ({ ...h, id: Number(h.id), amount: Number(h.amount), unit: ouName(h.org_id) })));
  app.post('/api/bg/holds/:id/:step', { preHandler: requireUser(...AP) }, async (req, reply) => {
    const { id, step } = req.params as { id: string; step: string };
    const h = (await pool.query(`SELECT * FROM bg_hold WHERE id=$1`, [Number(id)])).rows[0];
    if (!h) return reply.code(404).send({ error: 'Not found' });
    const note = String((req.body as any)?.note ?? '').trim();
    if (step === 'held' && h.state === 'TO_HOLD') await pool.query(`UPDATE bg_hold SET state='HELD', held_by=$2, held_at=now(), note=COALESCE(NULLIF($3,''), note) WHERE id=$1`, [h.id, me(req), note]);
    else if (step === 'released' && h.state === 'TO_RELEASE') await pool.query(`UPDATE bg_hold SET state='RELEASED', released_by=$2, released_at=now() WHERE id=$1`, [h.id, me(req)]);
    else return reply.code(400).send({ error: 'Not this step now' });
    await audit(pool, { actorId: me(req), action: `BG_HOLD_${step.toUpperCase()}`, entity: 'invoice', entityKey: String(h.invoice_id), newValue: { kind: h.kind, amount: Number(h.amount), note }, ip: req.ip });
    return { ok: true };
  });

  // ------------------------------------------------------------------ Excel template upload (existing guarantees), second AP user approves
  app.get('/api/bg/template', { preHandler: requireUser(...VIEW) }, async (_req, reply) =>
    reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('content-disposition', 'attachment; filename="BG_Register_Template.xlsx"').send(await template()));
  app.post('/api/bg/uploads', { preHandler: requireUser(...AP), bodyLimit: 15 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ fileName: z.string().max(200), base64: z.string().min(4) }).safeParse(req.body);
    if (!b.success || !/\.xlsx$/i.test(b.data.fileName)) return reply.code(400).send({ error: 'Pick the filled template (.xlsx)' });
    const buf = Buffer.from(b.data.base64, 'base64');
    const sha = createHash('sha256').update(buf).digest('hex');
    if ((await pool.query(`SELECT 1 FROM bg_upload WHERE sha256=$1`, [sha])).rowCount) return reply.code(409).send({ error: 'This file was already uploaded' });
    let r; try { r = await parseUpload(buf); } catch (e) { return reply.code(400).send({ error: `The file could not be read: ${(e as Error).message}` }); }
    if (oracleConfigured() && r.rows.length) {
      const ora = await oracle();
      for (const x of r.rows) { const i = await poInfo(ora, x.orgId, x.poNumber).catch(() => null); if (!i) r.problems.push(`Row ${x.row}: PO ${x.poNumber} not found in ${ouName(x.orgId)}`); else { x.vendorId = i.vendorId; x.supplierName = i.vendorName; } }
    }
    for (const x of r.rows) if ((await pool.query(`SELECT 1 FROM bank_guarantee WHERE bg_number=$1 AND po_number=$2 AND status<>'REPLACED'`, [x.bgNumber, x.poNumber])).rowCount) r.problems.push(`Row ${x.row}: BG ${x.bgNumber} of PO ${x.poNumber} is already recorded`);
    const id = Number((await pool.query(`INSERT INTO bg_upload(file_name, sha256, rows, problems, uploaded_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [b.data.fileName, sha, JSON.stringify(r.rows), JSON.stringify(r.problems), me(req)])).rows[0].id);
    await audit(pool, { actorId: me(req), action: 'BG_UPLOADED', entity: 'bg_upload', entityKey: String(id), newValue: { file: b.data.fileName, rows: r.rows.length, problems: r.problems.length }, ip: req.ip });
    return { id, rows: r.rows.length, problems: r.problems };
  });
  app.get('/api/bg/uploads', { preHandler: requireUser(...VIEW) }, async () => (await pool.query(`SELECT u.id, u.file_name, u.status, u.uploaded_at, u.decided_at, u.decision_note, jsonb_array_length(u.rows) AS rows, u.problems, u.rows AS data,
      a.full_name AS uploaded_by_name, d.full_name AS decided_by_name, u.uploaded_by FROM bg_upload u LEFT JOIN app_user a ON a.id=u.uploaded_by LEFT JOIN app_user d ON d.id=u.decided_by ORDER BY u.id DESC LIMIT 200`)).rows.map(r => ({ ...r, id: Number(r.id) })));
  app.post('/api/bg/uploads/:id/:verdict', { preHandler: requireUser(...AP) }, async (req, reply) => {
    const { id, verdict } = req.params as { id: string; verdict: string };
    const u = (await pool.query(`SELECT * FROM bg_upload WHERE id=$1`, [Number(id)])).rows[0];
    if (!u || u.status !== 'PENDING' || !['approve', 'reject'].includes(verdict)) return reply.code(400).send({ error: 'Nothing waiting' });
    if (Number(u.uploaded_by) === me(req)) return reply.code(403).send({ error: 'A second AP user approves the load' });
    const note = String((req.body as any)?.note ?? '').trim();
    if (verdict === 'approve' && (u.problems ?? []).length) return reply.code(400).send({ error: 'The file has problems: reject it and upload the corrected file' });
    const n = await tx(async db => {
      let k = 0;
      if (verdict === 'approve') for (const x of u.rows) {
        const gid = await insertBg(db, x, Number(u.uploaded_by), 'UPLOAD', Number(u.id));
        if (x.returned?.returnedDate) await db.query(`UPDATE bank_guarantee SET status='RETURNED', returned_date=$2, returned_to=$3, returned_address=$4, returned_mobile=$5, letter_ref=$6, pod=$7 WHERE id=$1`,
          [gid, x.returned.returnedDate, x.returned.returnedTo, x.returned.address, x.returned.mobile, x.returned.letterRef || null, x.returned.pod]);
        k++;
      }
      await db.query(`UPDATE bg_upload SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1`, [u.id, verdict === 'approve' ? 'APPROVED' : 'REJECTED', me(req), note || null]);
      await audit(db, { actorId: me(req), action: verdict === 'approve' ? 'BG_UPLOAD_APPROVED' : 'BG_UPLOAD_REJECTED', entity: 'bg_upload', entityKey: id, newValue: { rows: k, note }, ip: req.ip });
      return k;
    });
    return { ok: true, loaded: n };
  });
}
