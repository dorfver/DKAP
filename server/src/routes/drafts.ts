// Saved forms (Mitesh 24-Nov, Document2 points 20 and 25): every page that adds a transaction has "Save"; the saved,
// part-filled form is kept for the user who saved it and listed under that page until it is sent or deleted.
// Drafts are the user's own working copies: nothing in them is checked, approved or sent anywhere. Files are not kept.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';

const FORM = z.string().trim().regex(/^[a-z_]+(:[a-z_]+)?$/).max(60);

export default async function draftRoutes(app: FastifyInstance) {
  app.get('/api/drafts', { preHandler: requireUser() }, async (req) => {
    const form = FORM.safeParse((req.query as { form?: string }).form);
    if (!form.success) return [];
    return (await pool.query(`SELECT id, form, title, data, created_at, updated_at FROM form_draft WHERE app_user_id=$1 AND form=$2 ORDER BY updated_at DESC LIMIT 50`,
      [req.user!.id, form.data])).rows.map(r => ({ ...r, id: Number(r.id) }));
  });
  const body = z.object({ id: z.number().int().optional(), form: FORM, title: z.string().trim().min(1).max(200), data: z.record(z.string(), z.unknown()) });
  app.put('/api/drafts', { preHandler: requireUser(), bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const p = body.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Nothing to save' });
    const d = p.data;
    if (d.id) {
      const r = await pool.query(`UPDATE form_draft SET title=$3, data=$4, updated_at=now() WHERE id=$1 AND app_user_id=$2 RETURNING id`, [d.id, req.user!.id, d.title, JSON.stringify(d.data)]);
      if (r.rowCount) return { id: d.id };
    }
    if (Number((await pool.query('SELECT count(*) n FROM form_draft WHERE app_user_id=$1', [req.user!.id])).rows[0].n) >= 200)
      return reply.code(400).send({ error: 'You have 200 saved forms: send or delete some first' });
    const id = Number((await pool.query(`INSERT INTO form_draft(app_user_id, form, title, data) VALUES ($1,$2,$3,$4) RETURNING id`,
      [req.user!.id, d.form, d.title, JSON.stringify(d.data)])).rows[0].id);
    await audit(pool, { actorId: req.user!.id, action: 'FORM_SAVED', entity: 'form_draft', entityKey: String(id), newValue: { form: d.form, title: d.title }, ip: req.ip });
    return { id };
  });
  app.delete('/api/drafts/:id', { preHandler: requireUser() }, async (req, reply) => {
    const r = await pool.query('DELETE FROM form_draft WHERE id=$1 AND app_user_id=$2', [Number((req.params as { id: string }).id), req.user!.id]);
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'Not found' });
  });
}
