// Oracle read-back screens and the TDS check (Release 2 part 1). READ-ONLY towards Oracle.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db.js';
import { requireUser } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { oracle, oracleConfigured, oracleSettings } from '../lib/oracle.js';
import { checkTds, runJob, type JobName } from '../lib/oracleSync.js';
import { oracleVersions } from '../lib/oracleVersion.js';

export default async function oracleRoutes(app: FastifyInstance) {
  // Connection and job status (Admin and AP Finance can see it; only Admin can start a job)
  app.get('/api/oracle/status', { preHandler: requireUser('ADMIN', 'AP_FINANCE') }, async (req) => {
    const s = oracleSettings();
    // last runs: 20 a page, filters for job, result, text and date (Mitesh 20-Nov)
    const { job = '', result = '', q = '', from = '', to = '', offset = '0' } = req.query as Record<string, string>;
    const d = (x: string) => /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : '';
    const args = [job.toUpperCase(), result.toUpperCase(), q.trim(), d(from), d(to)];
    const where = `WHERE ($1 = '' OR r.job = $1) AND ($2 = '' OR r.status = $2)
                     AND ($3 = '' OR r.detail::text ILIKE '%'||$3||'%' OR r.error ILIKE '%'||$3||'%' OR COALESCE(u.full_name,'scheduler') ILIKE '%'||$3||'%')
                     AND ($4 = '' OR r.started_at >= $4::date) AND ($5 = '' OR r.started_at < $5::date + 1)`;
    const runs = (await pool.query(
      `SELECT r.id, r.job, r.started_at, r.finished_at, r.status, r.rows_read, r.detail, r.error, u.full_name AS started_by
         FROM ora_sync_run r LEFT JOIN app_user u ON u.id = r.started_by ${where}
        ORDER BY r.id DESC LIMIT 20 OFFSET ${Math.max(Number(offset) || 0, 0)}`, args)).rows;
    const runsTotal = (await pool.query(`SELECT count(*)::int n FROM ora_sync_run r LEFT JOIN app_user u ON u.id = r.started_by ${where}`, args)).rows[0].n;
    const latest = (await pool.query(
      `SELECT DISTINCT ON (r.job) r.id, r.job, r.started_at, r.status, r.rows_read FROM ora_sync_run r ORDER BY r.job, r.id DESC`)).rows;
    const copies = (await pool.query(
      `SELECT (SELECT count(*)::int FROM ora_invoice) AS invoices, (SELECT count(*)::int FROM ora_hold) AS holds,
              (SELECT count(*)::int FROM ora_payment) AS payments,
              (SELECT count(*)::int FROM ora_payment WHERE utr IS NOT NULL) AS payments_with_utr`)).rows[0];
    const lists = (await pool.query(
      `SELECT set_code, count(*)::int AS values, max(source) AS source, max(loaded_at) AS loaded_at
         FROM lov_value WHERE source LIKE 'Oracle EBS%' GROUP BY set_code ORDER BY set_code`)).rows;
    const settings = (await pool.query(
      `SELECT key, value FROM setting WHERE key LIKE 'oracle\\_%' ORDER BY key`)).rows;
    // v46e: package / views version in Oracle against what this portal needs (Mitesh 30-Nov)
    let versions: any = null;
    try { versions = await oracleVersions((req.query as any).recheck === '1'); } catch (e) { versions = { error: (e as Error).message }; }
    // v46g point 7: the portal's copy of Oracle data (state per part and OU, last runs with their time)
    const { copyStatus } = await import('../lib/mirror.js');
    const copy = await copyStatus(pool).catch(() => null);
    return { configured: oracleConfigured(), connect: s.connectString, user: s.user, runs, runsTotal, latest, copies, lists, settings, versions, copy };
  });

  // v46i (3.41): invoice mailbox read through Microsoft Graph - status for Admin / AP Finance, "Read now" for Admin
  app.get('/api/mail-intake/status', { preHandler: requireUser('ADMIN', 'AP_FINANCE') }, async () => {
    const { intakeStatus } = await import('../lib/mailIntake.js');
    return intakeStatus(pool);
  });
  app.post('/api/mail-intake/run', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const { intakeRun, graphConfigured } = await import('../lib/mailIntake.js');
    if (!graphConfigured()) return reply.code(409).send({ error: 'The invoice mailbox is not set up on this server (GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET, INTAKE_MAILBOX)' });
    try {
      const r = await intakeRun(pool);
      await audit(pool, { actorId: req.user!.id, action: 'MAIL_INTAKE_RUN', entity: 'mail_intake', entityKey: 'run', newValue: r, ip: req.ip });
      return r;
    } catch (e: any) { return reply.code(502).send({ error: e.message }); }
  });

  // v48c1 (Decision Log 4.20): how current the portal copy of Oracle data is - for the banner every Dorf Ketal user sees when it falls behind
  app.get('/api/oracle/copy-age', { preHandler: requireUser() }, async (req) => {
    if (req.user!.userType !== 'STAFF' || !oracleConfigured()) return { minutes: null, asOf: null, warnAfter: 60, enabled: false };
    const { copyAge } = await import('../lib/mirror.js');
    try { return await copyAge(pool); } catch { return { minutes: null, asOf: null, warnAfter: 60, enabled: false }; }
  });

  app.post('/api/oracle/copy/full', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    if (!oracleConfigured()) return reply.code(409).send({ error: 'Oracle is not configured on this server' });
    const { requestFullLoad } = await import('../lib/mirror.js');
    requestFullLoad();
    await audit(pool, { actorId: req.user!.id, action: 'ORACLE_COPY_FULL_REQUESTED', entity: 'oracle_copy', entityKey: 'full', ip: req.ip });
    return { ok: true, note: 'The full load starts within a minute, one OU at a time; the screens keep reading the current copy until it has finished.' };
  });

  app.post('/api/oracle/run/:job', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const job = String((req.params as { job: string }).job).toUpperCase();
    if (job !== 'LOV' && job !== 'STATUS' && job !== 'UTR') return reply.code(400).send({ error: 'Unknown job' });
    if (!oracleConfigured()) return reply.code(409).send({ error: 'Oracle is not configured on this server' });
    const { asBackground } = await import('../lib/oracle.js');
    return asBackground(() => runJob(job as JobName, req.user!.id));   // v48c1: background limits (a status run reads ~350,000 rows)
  });

  // TDS match rule: what Oracle will apply for the supplier site, and whether the invoice matches
  const tdsQ = z.object({
    siteId: z.coerce.number().int().positive(),
    invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    section: z.string().max(40).optional(),
    rate: z.coerce.number().min(0).max(100).optional(),
  });
  app.get('/api/oracle/tds-check', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const p = tdsQ.safeParse(req.query);
    if (!p.success) return reply.code(400).send({ error: 'Give siteId, invoiceDate (YYYY-MM-DD) and optionally section and rate' });
    if (!oracleConfigured()) return reply.code(409).send({ error: 'Oracle is not configured on this server' });
    return checkTds(p.data.siteId, { section: p.data.section ?? null, rate: p.data.rate ?? null, invoiceDate: p.data.invoiceDate });
  });

  // Supplier and site search for the TDS check (and later the AP screens): finance users know the
  // supplier name or number, not the site ID (Mitesh 20-Nov). Live, read-only, from V11.
  app.get('/api/oracle/suppliers', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const q = String((req.query as { q?: string }).q ?? '').trim();
    if (q.length < 3) return reply.code(400).send({ error: 'Type at least 3 letters of the supplier name, or the supplier number' });
    if (!oracleConfigured()) return reply.code(409).send({ error: 'Oracle is not configured on this server' });
    const ous: number[] = (await pool.query('SELECT ou_access FROM app_user WHERE id=$1', [req.user!.id])).rows[0]?.ou_access ?? [];
    const orgs = ous.length ? ous : [722, 102, 1193, 1499, 1801];
    const binds: Record<string, unknown> = { q: '%' + q.toUpperCase() + '%', n: q };
    orgs.forEach((o, i) => { binds['o' + i] = o; });
    const ora = await oracle();
    return ora.select(
      `SELECT * FROM (
         SELECT vendor_id, supplier_number, vendor_name, vendor_site_id, vendor_site_code, org_id, gstin, tds_section, city
           FROM apps.xxdk_ap_portal_sup_v
          WHERE (UPPER(vendor_name) LIKE :q OR supplier_number = :n)
            AND org_id IN (${orgs.map((_, i) => ':o' + i).join(',')})
            AND (inactive_date IS NULL OR inactive_date > SYSDATE)
          ORDER BY vendor_name, org_id, vendor_site_code)
        WHERE ROWNUM <= 60`, binds);
  });

  // Invoice status from the copies (holds, payments with UTR), for AP and later the supplier screens
  const invQ = z.object({
    vendorId: z.coerce.number().int().positive().optional(),
    orgId: z.coerce.number().int().positive().optional(),
    invoiceNum: z.string().max(60).optional(),
  });
  app.get('/api/oracle/invoices', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const p = invQ.safeParse(req.query);
    if (!p.success || (!p.data.vendorId && !p.data.invoiceNum)) return reply.code(400).send({ error: 'Give vendorId or invoiceNum' });
    const ous: number[] = (await pool.query('SELECT ou_access FROM app_user WHERE id=$1', [req.user!.id])).rows[0]?.ou_access ?? [];
    const rows = (await pool.query(
      `SELECT i.*,
              COALESCE((SELECT jsonb_agg(jsonb_build_object('code', h.hold_code, 'reason', h.hold_reason, 'date', h.hold_date,
                                 'released', h.release_code IS NOT NULL) ORDER BY h.hold_date)
                          FROM ora_hold h WHERE h.invoice_id = i.invoice_id), '[]') AS holds,
              COALESCE((SELECT jsonb_agg(jsonb_build_object('amount', p.amount_paid, 'date', p.check_date, 'document', p.check_number,
                                 'voucher', p.payment_voucher, 'utr', p.utr, 'void', p.void_date IS NOT NULL) ORDER BY p.check_date)
                          FROM ora_payment p WHERE p.invoice_id = i.invoice_id), '[]') AS payments
         FROM ora_invoice i
        WHERE ($1::bigint IS NULL OR i.vendor_id = $1)
          AND ($2::int IS NULL OR i.org_id = $2)
          AND ($3::text IS NULL OR upper(i.invoice_num) = upper($3))
          AND (cardinality($4::int[]) = 0 OR i.org_id = ANY($4))
        ORDER BY i.invoice_date DESC NULLS LAST, i.invoice_id DESC
        LIMIT 200`,
      [p.data.vendorId ?? null, p.data.orgId ?? null, p.data.invoiceNum ?? null, ous])).rows;
    return rows;
  });
}
