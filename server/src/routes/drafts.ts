// Saved forms (Mitesh 24-Nov, Document2 points 20 and 25): every page that adds a transaction has "Save"; the saved,
// part-filled form is kept for the user who saved it and listed under that page until it is sent or deleted.
// Drafts are the user's own working copies: nothing in them is checked, approved or sent anywhere.
// v46g point 8: a saved invoice keeps its file (the reading it came from, or the file itself); see lib/drafts.ts for the 30 / 60 days.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';
import { readFile } from './invoices.js';
import { INVOICE_FORMS, draftCfg } from '../lib/drafts.js';

const FORM = z.string().trim().regex(/^[a-z_]+(:[a-z_]+)?$/).max(60);

export default async function draftRoutes(app: FastifyInstance) {
  app.get('/api/drafts', { preHandler: requireUser() }, async (req) => {
    const form = FORM.safeParse((req.query as { form?: string }).form);
    if (!form.success) return [];
    const cfg = await draftCfg(pool);
    return (await pool.query(`SELECT id, form, title, data, created_at, updated_at, file_name, reading_id, (file_content IS NOT NULL OR reading_id IS NOT NULL) AS has_file
                                FROM form_draft WHERE app_user_id=$1 AND form=$2 ORDER BY updated_at DESC LIMIT 50`,
      [req.user!.id, form.data])).rows.map(r => ({ id: Number(r.id), form: r.form, title: r.title, data: r.data, created_at: r.created_at, updated_at: r.updated_at,
        fileName: r.file_name ?? null, hasFile: !!r.has_file,
        removeOn: INVOICE_FORMS.includes(r.form) ? new Date(new Date(r.updated_at).getTime() + cfg.removeDays * 86_400_000).toISOString() : null }));
  });
  // v46g point 8: the file kept with a saved invoice
  app.get('/api/drafts/:id/file', { preHandler: requireUser() }, async (req, reply) => {
    const r = (await pool.query(`SELECT f.file_name, f.file_mime, f.file_content, f.reading_id, d.file_name AS r_name, d.mime AS r_mime, d.content AS r_content
                                   FROM form_draft f LEFT JOIN doc_reading d ON d.id=f.reading_id AND d.owner_id=f.app_user_id
                                  WHERE f.id=$1 AND f.app_user_id=$2`, [Number((req.params as { id: string }).id), req.user!.id])).rows[0];
    const buf: Buffer | null = r?.r_content ?? r?.file_content ?? null;
    if (!r || !buf) return reply.code(404).send({ error: 'No file kept with this saved invoice' });
    return { fileName: r.r_name ?? r.file_name, mime: r.r_mime ?? r.file_mime, base64: buf.toString('base64'), readingId: r.r_content ? Number(r.reading_id) : null };
  });
  const body = z.object({ id: z.number().int().optional(), form: FORM, title: z.string().trim().min(1).max(200), data: z.record(z.string(), z.unknown()),
    readingId: z.number().int().optional(), file: z.any().optional() });
  app.put('/api/drafts', { preHandler: requireUser(), bodyLimit: 12 * 1024 * 1024 }, async (req, reply) => {
    const p = body.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Nothing to save' });
    const d = p.data;
    // v46g point 8: the file goes with a saved invoice - its reading (already held by the portal) or the file itself
    let rid: number | null = null; let f: Awaited<ReturnType<typeof readFile>> | null = null;
    if (INVOICE_FORMS.includes(d.form)) {
      if (d.readingId && (await pool.query('SELECT 1 FROM doc_reading WHERE id=$1 AND owner_id=$2', [d.readingId, req.user!.id])).rowCount) rid = d.readingId;
      else if (d.file) { try { f = await readFile(d.file); } catch (e: any) { return reply.code(400).send({ error: e.message }); } }
    }
    const keepFile = async (id: number) => { if (rid || f) await pool.query(`UPDATE form_draft SET reading_id=$2, file_name=$3, file_mime=$4, file_content=$5 WHERE id=$1`,
      [id, rid, rid ? null : f!.fileName, rid ? null : f!.mime, rid ? null : f!.buf]); };
    if (d.id) {
      const r = await pool.query(`UPDATE form_draft SET title=$3, data=$4, updated_at=now(), reminded_at=NULL WHERE id=$1 AND app_user_id=$2 RETURNING id`, [d.id, req.user!.id, d.title, JSON.stringify(d.data)]);
      if (r.rowCount) { await keepFile(d.id); return { id: d.id }; }
    }
    if (Number((await pool.query('SELECT count(*) n FROM form_draft WHERE app_user_id=$1', [req.user!.id])).rows[0].n) >= 200)
      return reply.code(400).send({ error: 'You have 200 saved forms: send or delete some first' });
    const id = Number((await pool.query(`INSERT INTO form_draft(app_user_id, form, title, data) VALUES ($1,$2,$3,$4) RETURNING id`,
      [req.user!.id, d.form, d.title, JSON.stringify(d.data)])).rows[0].id);
    await keepFile(id);
    await audit(pool, { actorId: req.user!.id, action: 'FORM_SAVED', entity: 'form_draft', entityKey: String(id), newValue: { form: d.form, title: d.title }, ip: req.ip });
    return { id };
  });
  app.delete('/api/drafts/:id', { preHandler: requireUser() }, async (req, reply) => {
    const r = await pool.query('DELETE FROM form_draft WHERE id=$1 AND app_user_id=$2', [Number((req.params as { id: string }).id), req.user!.id]);
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'Not found' });
  });
}
