// Direct Tax review of foreign-supplier invoices (coverage C5, decision 10o, Mitesh 24-Nov 14:32 – for Direct Tax team review,
// not final): the Direct Tax team confirms the TDS section and rate, and whether a treaty rate applies (TRC and Form 10F on file),
// right after the invoice is submitted; AP cannot send the invoice to Oracle before that. Form 15CA / 15CB is recorded before payment.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, tx } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';

const me = (req: any) => Number(req.user!.id);

export default async function directTaxRoutes(app: FastifyInstance) {
  app.get('/api/direct-tax', { preHandler: requireUser('DIRECT_TAX', 'AP_FINANCE') }, async (req) => {
    const tab = String((req.query as any)?.tab ?? 'PENDING');
    const where = tab === 'PENDING' ? `i.dt_status IN ('PENDING','QUERY')` : tab === 'FORM15' ? `i.dt_status='CONFIRMED' AND (i.form15 IS NULL) AND i.status NOT IN ('REJECTED','CANCELLED')` : `i.dt_status IS NOT NULL`;
    const rows = (await pool.query(`SELECT i.id, i.portal_ref, i.invoice_num, i.invoice_date::text AS invoice_date, i.currency, i.invoice_total, i.taxable_total, i.status, i.org_id,
                                           i.dt_status, i.dt_review, i.dt_at, i.form15, c.legal_name, c.supplier_number, c.data->>'country' AS country,
                                           (SELECT string_agg(DISTINCT o.tds_section, ', ') FROM supplier_oracle_site o WHERE o.case_id=c.id AND o.org_id=i.org_id) AS site_tds,
                                           (SELECT string_agg(l.description, ' | ') FROM invoice_line l WHERE l.invoice_id=i.id) AS lines, u.full_name AS dt_by_name
                                      FROM invoice i JOIN supplier_case c ON c.id=i.case_id LEFT JOIN app_user u ON u.id=i.dt_by
                                     WHERE ${where} ORDER BY i.id DESC LIMIT 300`)).rows;
    return rows.map(r => ({ ...r, id: Number(r.id), total: Number(r.invoice_total), taxable: Number(r.taxable_total) }));
  });

  const reviewBody = z.object({
    decision: z.enum(['CONFIRMED', 'QUERY']),
    section: z.string().trim().max(40).optional(), rate: z.coerce.number().min(0).max(60).optional(),
    treaty: z.enum(['YES', 'NO']).optional(), trc: z.boolean().optional(), form10f: z.boolean().optional(), pe: z.enum(['YES', 'NO']).optional(),
    note: z.string().trim().max(500).optional(),
  });
  app.post('/api/direct-tax/:id/review', { preHandler: requireUser('DIRECT_TAX') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const p = reviewBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => i.message).join('; ') });
    const d = p.data;
    const inv = (await pool.query('SELECT id, dt_status, status, submitted_by FROM invoice WHERE id=$1', [id])).rows[0];
    if (!inv?.dt_status) return reply.code(404).send({ error: 'Not a foreign-supplier invoice for Direct Tax review' });
    if (['IN_ORACLE', 'POSTING', 'PAID'].includes(inv.status)) return reply.code(400).send({ error: 'Already sent to Oracle' });
    if (d.decision === 'CONFIRMED') {
      if (!d.section || d.rate == null) return reply.code(400).send({ error: 'Give the TDS section and rate (0 if no TDS)' });
      if (d.treaty === 'YES' && (!d.trc || !d.form10f)) return reply.code(400).send({ error: 'Treaty rate needs the TRC and Form 10F on file' });
    } else if (!d.note || d.note.length < 3) return reply.code(400).send({ error: 'Write the query' });
    await tx(async c => {
      await c.query(`UPDATE invoice SET dt_status=$2, dt_review=$3, dt_by=$4, dt_at=now(), updated_at=now() WHERE id=$1`, [id, d.decision, JSON.stringify(d), me(req)]);
      await audit(c, { actorId: me(req), action: d.decision === 'CONFIRMED' ? 'DIRECT_TAX_CONFIRMED' : 'DIRECT_TAX_QUERY', entity: 'invoice', entityKey: String(id), newValue: d, ip: req.ip });
    });
    return { ok: true };
  });

  const f15 = z.object({ kind: z.enum(['15CA', '15CB', '15CA_15CB', 'NOT_NEEDED']), ackNo: z.string().trim().max(40).optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    note: z.string().trim().max(300).optional() });
  app.post('/api/direct-tax/:id/form15', { preHandler: requireUser('DIRECT_TAX') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const p = f15.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Form, acknowledgement number and date' });
    if (p.data.kind !== 'NOT_NEEDED' && (!p.data.ackNo || !p.data.date)) return reply.code(400).send({ error: 'Give the acknowledgement number and date' });
    if (p.data.kind === 'NOT_NEEDED' && (!p.data.note || p.data.note.length < 3)) return reply.code(400).send({ error: 'Say why it is not needed' });
    const r = await pool.query(`UPDATE invoice SET form15=$2, updated_at=now() WHERE id=$1 AND dt_status='CONFIRMED' RETURNING id`, [id, JSON.stringify({ ...p.data, by: me(req), at: new Date().toISOString() })]);
    if (!r.rowCount) return reply.code(400).send({ error: 'Direct Tax review must be confirmed first' });
    await audit(pool, { actorId: me(req), action: 'FORM15_RECORDED', entity: 'invoice', entityKey: String(id), newValue: p.data, ip: req.ip });
    return { ok: true };
  });
}
