// v48b (Decision Log 4.12, Mitesh 11-Dec 20:55 Document2 point 2): Customs master page.
// View and search: AP Finance, AP Manager, Tax team, Admin (and the Auditor, view only). Re-read a PDF, upload PDFs and the one-time
// backlog job: Admin only. Suppliers: no access.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { pool } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';
import { customsCfg, customsReadTick, readerHealth, readFile, storeFile, normRef } from '../lib/customs.js';
import { resumeBacklog, startBacklog, stopBacklog } from '../lib/customsBacklog.js';
import { graphConfigured } from '../lib/mailIntake.js';
import { config } from '../config.js';

const VIEW = ['AP_FINANCE', 'AP_MANAGER', 'GST_TAX', 'ADMIN', 'AUDITOR'];
const me = (req: FastifyRequest) => req.user!.id;
const day = (d: any) => d ? new Date(d).toISOString().slice(0, 10) : null;

const ListQ = z.object({
  type: z.enum(['BOE', 'SB', 'ALL']).default('ALL'), q: z.string().trim().max(80).optional(), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), dkcil: z.enum(['Y', 'N', 'ALL']).default('ALL'), copy: z.enum(['FINAL', 'FIRST', 'ALL']).default('ALL'),
  check: z.enum(['OK', 'NOT_OK', 'ALL']).default('ALL'), page: z.coerce.number().int().min(1).default(1), size: z.coerce.number().int().min(10).max(500).default(50),
});

function listWhere(p: z.infer<typeof ListQ>) {
  const w: string[] = []; const a: any[] = [];
  const add = (sql: string, v: any) => { a.push(v); w.push(sql.replace('?', `$${a.length}`)); };
  if (p.type !== 'ALL') add('d.doc_type = ?', p.type);
  if (p.dkcil !== 'ALL') add('d.is_dkcil = ?', p.dkcil === 'Y');
  if (p.copy !== 'ALL') add('d.copy = ?', p.copy);
  if (p.check === 'OK') w.push(`d.check_result = 'OK'`); else if (p.check === 'NOT_OK') w.push(`d.check_result <> 'OK'`);
  if (p.from) add('d.doc_date >= ?::date', p.from);
  if (p.to) add('d.doc_date <= ?::date', p.to);
  if (p.q) {
    const n = normRef(p.q);
    a.push(n); const i1 = a.length; a.push(`%${p.q}%`); const i2 = a.length;
    // v48d (4.18 point 10): any part of a number from 4 characters (2607005001 finds DKCIPL/EXP/2607005001); shorter = start of a number
    w.push(`(EXISTS (SELECT 1 FROM customs_ref r WHERE r.doc_id=d.id AND r.norm LIKE ${n.length >= 4 ? `'%' || ` : ''}$${i1} || '%') OR d.party_name ILIKE $${i2} OR d.counterparty ILIKE $${i2} OR d.cb_name ILIKE $${i2})`);
  }
  return { where: w.length ? `WHERE ${w.join(' AND ')}` : '', args: a };
}

const listRow = (r: any) => ({ id: Number(r.id), docType: r.doc_type, docNo: r.doc_no, docDate: day(r.doc_date), port: r.port_code, copy: r.copy, beType: r.be_type, mode: r.mode,
  isDkcil: r.is_dkcil, gstin: r.gstin, party: r.party_name, counterparty: r.counterparty, cbName: r.cb_name, masterBl: r.mawb_no, houseBl: r.hawb_no,
  containers: r.container_nos, invoices: r.invoice_nos, amounts: r.amounts, leoOocDate: day(r.leo_ooc_date), check: r.check_result, bills: Number(r.bills ?? 0) });

export default async function customsRoutes(app: FastifyInstance) {
  app.get('/api/customs/docs', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const p = ListQ.safeParse(req.query); if (!p.success) return reply.code(400).send({ error: 'Check the filters' });
    const { where, args } = listWhere(p.data);
    const total = Number((await pool.query(`SELECT count(*) AS n FROM customs_doc d ${where}`, args)).rows[0].n);
    const rows = (await pool.query(`SELECT d.*, (SELECT count(DISTINCT invoice_id) FROM invoice_customs_link l WHERE l.doc_id=d.id) AS bills
                                      FROM customs_doc d ${where} ORDER BY d.doc_date DESC NULLS LAST, d.doc_no DESC LIMIT ${p.data.size} OFFSET ${(p.data.page - 1) * p.data.size}`, args)).rows;
    return { total, page: p.data.page, size: p.data.size, rows: rows.map(listRow) };
  });

  app.get('/api/customs/docs.xlsx', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const p = ListQ.safeParse({ ...(req.query as any), page: 1, size: 500 }); if (!p.success) return reply.code(400).send({ error: 'Check the filters' });
    const { where, args } = listWhere(p.data);
    const rows = (await pool.query(`SELECT d.* FROM customs_doc d ${where} ORDER BY d.doc_type, d.doc_date DESC LIMIT 20000`, args)).rows.map(listRow);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Customs master');
    ws.columns = [['Type', 'docType'], ['Number', 'docNo'], ['Date', 'docDate'], ['Port', 'port'], ['Copy', 'copy'], ['BE type', 'beType'], ['Mode', 'mode'], ['Dorf Ketal', 'isDkcil'],
      ['GSTIN', 'gstin'], ['Importer / exporter', 'party'], ['Supplier / buyer', 'counterparty'], ['Customs broker', 'cbName'], ['Master BL / AWB', 'masterBl'], ['House BL / AWB', 'houseBl'],
      ['Containers', 'containers'], ['Invoices', 'invoices'], ['OOC / LEO date', 'leoOocDate'], ['Check', 'check']].map(([header, key]) => ({ header, key, width: 18 }));
    for (const r of rows) ws.addRow({ ...r, isDkcil: r.isDkcil ? 'Y' : 'N' });
    ws.getRow(1).font = { bold: true };
    await audit(pool, { actorId: me(req), action: 'CUSTOMS_EXPORTED', entity: 'customs_doc', entityKey: 'list', newValue: { rows: rows.length, filters: p.data }, ip: req.ip });
    reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('content-disposition', 'attachment; filename="Customs_master.xlsx"');
    return reply.send(Buffer.from(await wb.xlsx.writeBuffer()));
  });

  app.get('/api/customs/docs/:id', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const d = (await pool.query(`SELECT * FROM customs_doc WHERE id=$1`, [id])).rows[0];
    if (!d) return reply.code(404).send({ error: 'Not found' });
    const files = (await pool.query(`SELECT id, file_name, size_bytes, source, mail_from, mail_subject, received_at, status, copy, used, read_at, created_at FROM customs_file
                                       WHERE doc_id=$1 ORDER BY used DESC, id DESC`, [id])).rows.map(f => ({ ...f, id: Number(f.id) }));
    const bills = (await pool.query(`SELECT DISTINCT i.id, i.portal_ref, i.invoice_num, to_char(i.invoice_date,'YYYY-MM-DD') AS invoice_date, i.status, i.invoice_total, c.legal_name, l.ref_kind, l.ref_value, l.charge_key
                                       FROM invoice_customs_link l JOIN invoice i ON i.id=l.invoice_id JOIN supplier_case c ON c.id=i.case_id WHERE l.doc_id=$1 ORDER BY i.id DESC`, [id])).rows
      .map(b => ({ id: Number(b.id), ref: b.portal_ref, num: b.invoice_num, date: b.invoice_date, status: b.status, total: Number(b.invoice_total), supplier: b.legal_name,
        via: `${b.ref_kind} ${b.ref_value}`, charge: String(b.charge_key).replace(/^TYPE:|^SAC:/, '') }));
    return { ...listRow(d), data: d.data, reader: d.reader, igmNo: d.igm_no, igmDate: day(d.igm_date), masterBlDate: day(d.mawb_date), houseBlDate: day(d.hawb_date),
      cbCode: d.cb_code, iec: d.iec, files, bills };
  });

  app.get('/api/customs/files/:id', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const f = (await pool.query(`SELECT file_name, content FROM customs_file WHERE id=$1`, [Number((req.params as any).id)])).rows[0];
    if (!f) return reply.code(404).send({ error: 'Not found' });
    // v48d (4.18 points 6 / 8): the BOE / shipping bill PDF may be shown in the portal's own page (same origin), like invoices and PO copies
    reply.header('X-Frame-Options', 'SAMEORIGIN').header('content-type', 'application/pdf').header('content-disposition', `inline; filename="${String(f.file_name).replace(/[^\w.\-]/g, '_')}"`);
    return reply.send(f.content);
  });

  app.get('/api/customs/files', { preHandler: requireUser(...VIEW) }, async (req) => {
    const status = String((req.query as any)?.status ?? 'NOT_READABLE');
    const rows = (await pool.query(`SELECT id, file_name, size_bytes, source, mail_from, mail_subject, received_at, status, error, tries, created_at, read_at FROM customs_file
                                      WHERE status = $1 ORDER BY id DESC LIMIT 500`, [['NEW', 'NOT_READABLE', 'READ'].includes(status) ? status : 'NOT_READABLE'])).rows;
    return rows.map(r => ({ ...r, id: Number(r.id) }));
  });

  app.get('/api/customs/status', { preHandler: requireUser(...VIEW) }, async () => {
    const cfg = await customsCfg(pool);
    const c = (await pool.query(`SELECT
        (SELECT count(*) FROM customs_doc WHERE doc_type='BOE') AS boe, (SELECT count(*) FROM customs_doc WHERE doc_type='SB') AS sb,
        (SELECT count(*) FROM customs_doc WHERE copy='FIRST') AS first_only, (SELECT count(*) FROM customs_doc WHERE check_result <> 'OK') AS not_ok,
        (SELECT count(*) FROM customs_doc WHERE NOT is_dkcil) AS other_company,
        (SELECT count(*) FROM customs_file) AS files, (SELECT count(*) FROM customs_file WHERE status='NEW') AS waiting,
        (SELECT count(*) FROM customs_file WHERE status='NOT_READABLE') AS not_readable,
        (SELECT max(received_at) FROM customs_file WHERE source='EMAIL') AS last_mail`)).rows[0];
    const runs = (await pool.query(`SELECT r.*, u.full_name AS by_name FROM customs_backlog_run r LEFT JOIN app_user u ON u.id=r.started_by ORDER BY r.id DESC LIMIT 10`)).rows
      .map(r => ({ id: Number(r.id), folder: r.folder, by: r.by_name, startedAt: r.started_at, finishedAt: r.finished_at, mails: r.mails, files: r.files, newFiles: r.new_files, status: r.status, error: r.error }));
    return { counts: Object.fromEntries(Object.entries(c).map(([k, v]) => [k, k === 'last_mail' ? v : Number(v)])), reader: await readerHealth(),
      mailbox: graphConfigured() ? config.graph.mailbox : null, settings: cfg, runs };
  });

  // ---- Admin only
  app.post('/api/customs/files/:id/reread', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    if (!(await pool.query(`UPDATE customs_file SET status='NEW', tries=0, error=NULL WHERE id=$1 RETURNING id`, [id])).rowCount) return reply.code(404).send({ error: 'Not found' });
    await audit(pool, { actorId: me(req), action: 'CUSTOMS_FILE_REREAD', entity: 'customs_file', entityKey: String(id), ip: req.ip });
    return readFile(pool, id, me(req));
  });

  // v48e (Decision Log 4.28): read again every file of the documents whose check is not OK (e.g. after a reader fix); the reader job
  // takes them like new files, a few at a time, and the document keeps its links to bills
  app.post('/api/customs/reread-not-ok', { preHandler: requireUser('ADMIN') }, async (req) => {
    const r = await pool.query(`UPDATE customs_file SET status='NEW', tries=0, error=NULL
                                 WHERE doc_id IN (SELECT id FROM customs_doc WHERE check_result <> 'OK') RETURNING id`);
    await audit(pool, { actorId: me(req), action: 'CUSTOMS_REREAD_NOT_OK', entity: 'customs_file', entityKey: 'not-ok', newValue: { files: r.rowCount }, ip: req.ip });
    return { ok: true, files: r.rowCount };
  });

  app.post('/api/customs/upload', { preHandler: requireUser('ADMIN'), bodyLimit: 60 * 1024 * 1024 }, async (req, reply) => {
    const p = z.object({ files: z.array(z.object({ name: z.string().min(1).max(200), base64: z.string().min(4) })).min(1).max(100) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Pick up to 100 PDF files (about 40 MB in one go)' });
    let fresh = 0, again = 0, skipped = 0;
    for (const f of p.data.files) {
      const bytes = Buffer.from(f.base64, 'base64');
      if (!bytes.subarray(0, 4).equals(Buffer.from('%PDF')) || !/\.pdf$/i.test(f.name)) { skipped++; continue; }
      const r = await storeFile(pool, { name: f.name, bytes, source: 'UPLOAD', uploadedBy: me(req) });
      if (r.isNew) fresh++; else again++;
    }
    await audit(pool, { actorId: me(req), action: 'CUSTOMS_UPLOADED', entity: 'customs_file', entityKey: 'upload', newValue: { new: fresh, alreadyThere: again, skipped }, ip: req.ip });
    customsReadTick(pool, 100).catch(() => 0);                       // read in the background; the clock picks up the rest
    return { new: fresh, alreadyThere: again, skipped };
  });

  app.post('/api/customs/backlog/start', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    try { return { id: await startBacklog(pool, me(req), String((req.body as any)?.folder ?? '')) }; }
    catch (e: any) { return reply.code(400).send({ error: e.message }); }
  });
  app.post('/api/customs/backlog/stop', { preHandler: requireUser('ADMIN') }, async (req) => { await stopBacklog(pool, me(req)); return { ok: true }; });
  app.post('/api/customs/backlog/:id/resume', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    try { await resumeBacklog(pool, me(req), Number((req.params as any).id)); return { ok: true }; }
    catch (e: any) { return reply.code(400).send({ error: e.message }); }
  });
}
