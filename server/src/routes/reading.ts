// Reading of uploaded files (v42, AI1-AI4): the supplier's Submit invoice page and the Indexer upload a file, get a
// reading id at once, and poll until it is DONE; the agreement page does the same for an agreement PDF (A6).
// AI service status and the call log (AI3) are for AP Finance and Admin.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool, settingNum } from '../db.js';
import { audit } from '../lib/audit.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { readFile } from './invoices.js';
import { aiSettings, monthSpend } from '../lib/reader/reader.js';
import { XLSX_MIME } from '../lib/reader/sheet.js';
import { createHash } from 'node:crypto';

async function readXlsx(file: any, max: number) {
  const name = String(file?.fileName ?? '').trim().slice(0, 200);
  const buf = Buffer.from(String(file?.base64 ?? ''), 'base64');
  if (!name || buf.length < 100) throw Object.assign(new Error('Attach the file'), { statusCode: 400 });
  if (buf.length > max * 1024 * 1024) throw Object.assign(new Error(`The file is larger than ${max} MB – split it or save it as a smaller file`), { statusCode: 400 });
  if (buf.subarray(0, 4).toString('hex') !== '504b0304') throw Object.assign(new Error('The file content is not a real .xlsx'), { statusCode: 400 });
  return { fileName: name, mime: XLSX_MIME, buf, sha: createHash('sha256').update(buf).digest('hex') };
}

const me = (req: FastifyRequest) => req.user!.id;
const body = z.object({ purpose: z.enum(['INVOICE', 'AGREEMENT']).default('INVOICE'), file: z.any() });

const FIELD_LABEL: Record<string, string> = {
  seller_gstin: 'Supplier GSTIN', buyer_gstin: 'Dorf Ketal GSTIN (bill-to)', invoice_number: 'Invoice number', invoice_date: 'Invoice date',
  total_amount: 'Invoice total payable (incl. GST)', taxable_amount: 'Taxable value', irn: 'IRN', po_number: 'PO number' };

async function mine(req: FastifyRequest, id: number) {
  const r = (await pool.query(`SELECT id, purpose, owner_id, case_id, file_name, mime, status, pages, pages_sent, qr, result, sources, checks, status_level,
                                      model, fallback_used, cost_usd, api_seconds, wall_seconds, error, created_at, done_at FROM doc_reading WHERE id=$1`, [id])).rows[0];
  if (!r) return null;
  if (Number(r.owner_id) !== me(req) && !hasRole(req.user, 'AP_FINANCE', 'ADMIN') && !(r.purpose === 'INVOICE' && hasRole(req.user, 'INDEXER'))) return null;
  return r;
}
export function readingView(r: any) {
  return {
    id: Number(r.id), purpose: r.purpose, fileName: r.file_name, mime: r.mime, status: r.status, pages: r.pages, pagesSent: r.pages_sent,
    qr: r.qr, result: r.result ?? {}, sources: r.sources ?? {}, checks: r.checks ?? [], level: r.status_level, model: r.model, fallback: r.fallback_used,
    costUsd: Number(r.cost_usd ?? 0), apiSeconds: Number(r.api_seconds ?? 0), wallSeconds: r.wall_seconds != null ? Number(r.wall_seconds) : null,
    error: r.error, createdAt: r.created_at, doneAt: r.done_at, fieldLabels: FIELD_LABEL,
  };
}

export default async function readingRoutes(app: FastifyInstance) {
  app.post('/api/reading', { preHandler: requireUser('SUPPLIER', 'AP_FINANCE'), bodyLimit: 45 * 1024 * 1024 }, async (req, reply) => {
    const p = body.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Attach a PDF, JPG or PNG file (agreements: also .xlsx)' });
    if (p.data.purpose === 'AGREEMENT' && !hasRole(req.user, 'AP_FINANCE')) return reply.code(403).send({ error: 'Your role does not allow this' });
    // agreements may also be a spreadsheet rate contract (Rego, Wowtruck)
    const isX = p.data.purpose === 'AGREEMENT' && p.data.file?.mime === XLSX_MIME;
    // v46g point 3: agreement files up to agreement_doc_max_mb (30); a 30 MB file is about 40 MB as base64, hence the 45 MB body limit.
    // Invoices keep supplier_doc_max_mb, checked in readFile.
    const isA = p.data.purpose === 'AGREEMENT';
    const f = isX ? await readXlsx(p.data.file, await settingNum(pool, 'agreement_doc_max_mb')) : await readFile(p.data.file, isA ? 'agreement_doc_max_mb' : 'supplier_doc_max_mb');
    const caseId = (await pool.query('SELECT id FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0]?.id ?? null;
    const id = Number((await pool.query(`INSERT INTO doc_reading(purpose, owner_id, case_id, file_name, mime, size_bytes, sha256, content)
                                          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [p.data.purpose, me(req), caseId, f.fileName, f.mime, f.buf.length, f.sha, f.buf])).rows[0].id);
    await audit(pool, { actorId: me(req), action: 'DOC_READING_QUEUED', entity: 'doc_reading', entityKey: String(id), newValue: { purpose: p.data.purpose, file: f.fileName }, ip: req.ip });
    return { id, status: 'QUEUED' };
  });

  app.get('/api/reading/:id', { preHandler: requireUser() }, async (req, reply) => {
    const r = await mine(req, Number((req.params as any).id));
    return r ? readingView(r) : reply.code(404).send({ error: 'Not found' });
  });

  app.get('/api/reading/:id/file', { preHandler: requireUser() }, async (req, reply) => {
    const r = await mine(req, Number((req.params as any).id));
    if (!r) return reply.code(404).send({ error: 'Not found' });
    const f = (await pool.query('SELECT content FROM doc_reading WHERE id=$1', [r.id])).rows[0];
    return reply.header('content-type', r.mime).header('content-disposition', `inline; filename="${String(r.file_name).replace(/"/g, '')}"`).send(f.content);
  });

  app.post('/api/reading/:id/again', { preHandler: requireUser() }, async (req, reply) => {
    const r = await mine(req, Number((req.params as any).id));
    if (!r) return reply.code(404).send({ error: 'Not found' });
    if (r.status === 'READING') return reply.code(400).send({ error: 'It is being read now' });
    await pool.query(`UPDATE doc_reading SET status='QUEUED', error=NULL, created_at=now() WHERE id=$1`, [r.id]);
    return { id: Number(r.id), status: 'QUEUED' };
  });

  // AI service status and spend (AI3)
  app.get('/api/ai/status', { preHandler: requireUser('AP_FINANCE', 'ADMIN') }, async () => {
    const s = await aiSettings(pool);
    const month = await monthSpend(pool);
    const last = (await pool.query(`SELECT count(*)::int AS calls, COALESCE(sum(cost_usd),0) AS cost, COALESCE(avg(seconds),0) AS secs,
                                           count(*) FILTER (WHERE result LIKE 'error%')::int AS errors
                                      FROM ai_call WHERE created_at > now() - interval '30 days'`)).rows[0];
    const readings = (await pool.query(`SELECT status_level, count(*)::int AS n FROM doc_reading WHERE created_at > now() - interval '30 days' AND status='DONE' GROUP BY 1`)).rows;
    return { settings: s, keySet: !!process.env.ANTHROPIC_API_KEY, monthSpendUsd: Number(month.toFixed(4)), capLeftUsd: Number(Math.max(0, s.monthlyCapUsd - month).toFixed(4)),
      last30: { calls: last.calls, costUsd: Number(Number(last.cost).toFixed(4)), avgSeconds: Number(Number(last.secs).toFixed(1)), errors: last.errors },
      readings30: Object.fromEntries(readings.map(r => [r.status_level, r.n])) };
  });

  app.get('/api/ai/calls', { preHandler: requireUser('AP_FINANCE', 'ADMIN') }, async (req) => {
    const q = req.query as any; const page = Math.max(1, Number(q.page) || 1);
    const rows = (await pool.query(`SELECT c.id, c.created_at, c.model, c.input_tokens, c.output_tokens, c.cost_usd, c.seconds, c.result,
                                           r.id AS reading_id, r.purpose, r.file_name, r.status_level
                                      FROM ai_call c LEFT JOIN doc_reading r ON r.id=c.reading_id ORDER BY c.id DESC LIMIT 50 OFFSET $1`, [(page - 1) * 50])).rows;
    const total = (await pool.query('SELECT count(*)::int AS n FROM ai_call')).rows[0].n;
    return { rows: rows.map(r => ({ ...r, id: Number(r.id), reading_id: r.reading_id ? Number(r.reading_id) : null, cost_usd: Number(r.cost_usd), seconds: r.seconds != null ? Number(r.seconds) : null })), total, page };
  });
}
