// v48f: Help page (tracker row 26, Decision Log 4.76) and Reports > Current ageing (tracker row 39, Decision Log 5.59 / 5.68).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pool } from '../db.js';
import { audit } from '../lib/audit.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { oracle, oracleConfigured } from '../lib/oracle.js';
import { ouName } from '../lib/ou.js';

const me = (req: FastifyRequest) => req.user!.id;
const STAFF = ['AP_FINANCE', 'AP_MANAGER', 'CFO', 'AVP_FINANCE', 'GST_TAX', 'DIRECT_TAX', 'EXIM_TEAM'];

// ------------------------------------------------------------------ Help: manuals per role
/** Manuals shipped with the release (server/help/<ROLE>[_n].pdf) are loaded once; Admins / AP Admins add or replace manuals later. */
export async function seedHelp(dir = resolve(process.cwd(), 'help')): Promise<number> {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const f of readdirSync(dir).filter(x => /\.pdf$/i.test(x))) {
    const buf = readFileSync(join(dir, f)); const sha = createHash('sha256').update(buf).digest('hex');
    const role = f.replace(/\.pdf$/i, '').replace(/_\d+$/, '').toUpperCase();
    const meta = existsSync(join(dir, f.replace(/\.pdf$/i, '.json'))) ? JSON.parse(readFileSync(join(dir, f.replace(/\.pdf$/i, '.json')), 'utf8')) : {};
    const r = await pool.query(`INSERT INTO help_doc(role_code, title, version, file_name, content, sha256, size_bytes, source)
                                SELECT $1,$2,$3,$4,$5,$6,$7,'RELEASE' WHERE NOT EXISTS (SELECT 1 FROM help_doc WHERE sha256=$6)`,
      [role, meta.title ?? `User manual – ${role.replace(/_/g, ' ').toLowerCase()}`, meta.version ?? '1.0', f, buf, sha, buf.length]);
    n += r.rowCount ?? 0;
  }
  return n;
}

export default async function v48fRoutes(app: FastifyInstance) {
  try { await seedHelp(); } catch { /* help table comes with migration 062 */ }
  const myRoles = (req: FastifyRequest) => [...new Set(req.user!.roles.map(r => r.role)), ...(req.user!.userType === 'SUPPLIER' ? ['SUPPLIER'] : [])];
  app.get('/api/help', { preHandler: requireUser() }, async (req) => {
    const admin = hasRole(req.user, 'ADMIN', 'AP_ADMIN');
    const rows = (await pool.query(`SELECT id, role_code, title, version, file_name, size_bytes, uploaded_at FROM help_doc WHERE active
                                     AND ($1 OR role_code = ANY($2) OR role_code='ALL') ORDER BY role_code, title`, [admin, myRoles(req)])).rows;
    return { manuals: rows.map(r => ({ id: Number(r.id), role: r.role_code, title: r.title, version: r.version, fileName: r.file_name, size: Number(r.size_bytes), at: r.uploaded_at, mine: myRoles(req).includes(r.role_code) || r.role_code === 'ALL' })),
      canUpload: admin, videos: 'Videos per module follow later.' };
  });
  app.get('/api/help/:id/file', { preHandler: requireUser() }, async (req, reply) => {
    const d = (await pool.query(`SELECT role_code, file_name, content FROM help_doc WHERE id=$1 AND active`, [Number((req.params as any).id)])).rows[0];
    if (!d || !(hasRole(req.user, 'ADMIN', 'AP_ADMIN') || d.role_code === 'ALL' || myRoles(req).includes(d.role_code))) return reply.code(404).send({ error: 'Not found' });
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${String(d.file_name).replace(/"/g, '')}"`).send(d.content);
  });
  app.post('/api/help', { preHandler: requireUser('ADMIN', 'AP_ADMIN'), bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ role: z.string().trim().toUpperCase().max(40), title: z.string().trim().min(3).max(200), version: z.string().trim().max(20).default('1.0'),
      fileName: z.string().trim().max(200), base64: z.string().min(10) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Role, title and the PDF are needed' });
    const buf = Buffer.from(b.data.base64, 'base64');
    if (buf.subarray(0, 4).toString('latin1') !== '%PDF') return reply.code(400).send({ error: 'The manual must be a PDF' });
    const role = (await pool.query(`SELECT 1 FROM role WHERE code=$1`, [b.data.role])).rowCount || ['SUPPLIER', 'ALL'].includes(b.data.role);
    if (!role) return reply.code(400).send({ error: `Unknown role ${b.data.role}` });
    await pool.query(`UPDATE help_doc SET active=false WHERE role_code=$1 AND lower(title)=lower($2)`, [b.data.role, b.data.title]);
    const id = Number((await pool.query(`INSERT INTO help_doc(role_code, title, version, file_name, content, sha256, size_bytes, source, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,'UPLOAD',$8) RETURNING id`,
      [b.data.role, b.data.title, b.data.version, b.data.fileName, buf, createHash('sha256').update(buf).digest('hex'), buf.length, me(req)])).rows[0].id);
    await audit(pool, { actorId: me(req), action: 'HELP_MANUAL_ADDED', entity: 'help_doc', entityKey: String(id), newValue: { role: b.data.role, title: b.data.title, version: b.data.version }, ip: req.ip });
    return { id };
  });

  // ------------------------------------------------------------------ Reports > Current ageing (tracker row 39)
  // Every open invoice and open prepayment (negative) per supplier and site, aged by invoice date (as Book3.xlsx), from Oracle view
  // V63 (views v1.40, READ-ONLY). Until the view is there: the portal's copy (V01 / V56), fewer columns. Bank account masked.
  const BUCKETS: [string, number, number][] = [['0 – 30', 0, 30], ['31 – 60', 31, 60], ['61 – 90', 61, 90], ['91 – 120', 91, 120], ['121 – 180', 121, 180], ['Above 180', 181, 1e9]];
  const ageing = async (req: FastifyRequest) => {
    const q = req.query as { orgId?: string; supplier?: string; msme?: string; asOf?: string };
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(q.asOf)) ? String(q.asOf) : new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const allowed = req.user!.roles.filter(r => STAFF.includes(r.role)).map(r => r.orgId);
    const orgs = (q.orgId ? [Number(q.orgId)] : [722, 102, 1193, 1499, 1801]).filter(o => allowed.includes(null) || allowed.includes(o));
    let rows: any[] = []; let source = 'Oracle view V63 (views v1.40)';
    if (oracleConfigured()) {
      try {
        rows = await (await oracle()).select(`SELECT * FROM apps.xxdk_ap_portal_ageing_v WHERE org_id IN (${orgs.map((_, i) => ':o' + i).join(',') || '-1'})
                                              ${q.supplier ? 'AND (supplier_number = :s OR UPPER(vendor_name) LIKE UPPER(:sl))' : ''}`,
          { ...Object.fromEntries(orgs.map((o, i) => ['o' + i, o])), ...(q.supplier ? { s: q.supplier, sl: `%${q.supplier}%` } : {}) });
      } catch { rows = []; source = ''; }
    }
    if (!source || !oracleConfigured()) {
      source = "Portal's copy of Oracle (views v1.40 not run yet: liability account, pay group, DBK and GRN date are empty)";
      rows = [
        ...(await pool.query(`SELECT i.org_id, v.code AS supplier_number, v.meaning AS vendor_name, s.attrs->>'siteCode' AS vendor_site_code, i.invoice_id, i.invoice_num, i.invoice_date,
                                     i.invoice_type, i.gl_date, i.currency AS invoice_currency_code, i.invoice_amount, i.amount_paid, i.amount_remaining, i.first_due_date AS due_date, i.validation_status
                                FROM ora_invoice i LEFT JOIN lov_value s ON s.set_code='oracle_site' AND s.code=i.vendor_site_id::text
                                LEFT JOIN lov_value v ON v.set_code='oracle_supplier' AND v.code=s.parent
                               WHERE i.org_id = ANY($1) AND COALESCE(i.amount_remaining,0) <> 0 AND i.cancelled_date IS NULL AND i.invoice_type <> 'PREPAYMENT'`, [orgs])).rows,
        ...(await pool.query(`SELECT p.org_id, v.code AS supplier_number, v.meaning AS vendor_name, s.attrs->>'siteCode' AS vendor_site_code, p.invoice_id, p.invoice_num, p.gl_date AS invoice_date,
                                     'PREPAYMENT' AS invoice_type, p.gl_date, 'INR' AS invoice_currency_code, p.invoice_amount, p.amount_paid, -p.left_to_apply AS amount_remaining, NULL AS due_date, NULL AS validation_status
                                FROM ora_open_prepay p LEFT JOIN lov_value s ON s.set_code='oracle_site' AND s.code=p.vendor_site_id::text
                                LEFT JOIN lov_value v ON v.set_code='oracle_supplier' AND v.code=s.parent WHERE p.org_id = ANY($1) AND p.left_to_apply > 0`, [orgs])).rows,
      ].filter(r => !q.supplier || r.supplier_number === q.supplier || String(r.vendor_name ?? '').toUpperCase().includes(String(q.supplier).toUpperCase()));
    }
    const day = (d: any) => d ? (d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10)) : null;
    const out = rows.map(r => {
      const invDate = day(r.invoice_date); const days = invDate ? Math.floor((Date.parse(asOf) - Date.parse(invDate)) / 86_400_000) : null;
      const rem = Number(r.amount_remaining ?? 0) * (String(r.invoice_type) === 'PREPAYMENT' && Number(r.amount_remaining) > 0 ? -1 : 1);
      const b: Record<string, number> = {}; for (const [k, lo, hi] of BUCKETS) b[k] = days != null && days >= lo && days <= hi ? rem : 0;
      return { unit: ouName(r.org_id), orgId: Number(r.org_id), supplierNumber: r.supplier_number ?? null, supplier: r.vendor_name ?? null, site: r.vendor_site_code ?? null,
        msme: r.msme_flag ?? null, msmeType: r.msme_type_of_enterprise ?? null, udyam: r.msme_udyam_number ?? null, payGroup: r.pay_group_lookup_code ?? null,
        voucher: r.doc_sequence_value ?? null, invoiceNum: r.invoice_num, invoiceDate: invDate, type: r.invoice_type, status: r.validation_status ?? r.approval_status ?? null,
        glDate: day(r.gl_date), terms: r.terms_name ?? null, dueDate: day(r.due_date), poNumber: r.po_number ?? null, grnDate: day(r.grn_date), dbk: r.dbk_bill_of_export ? `${r.dbk_bill_of_export} / ${r.dbk_claimed_by ?? '—'}` : null,
        liabilityAccount: r.liability_account ?? null, currency: r.invoice_currency_code ?? 'INR', amount: Number(r.invoice_amount ?? 0), gst: r.gst_amount != null ? Number(r.gst_amount) : null,
        tds: r.tds_amount != null ? Number(r.tds_amount) : null, paid: Number(r.amount_paid ?? 0), remaining: rem, onHold: r.hold_count != null ? Number(r.hold_count) > 0 : null,
        paymentMethod: r.payment_method_code ?? null, bankLast4: r.bank_account_num ? `XXXX${String(r.bank_account_num).slice(-4)}` : r.bank_last4 ?? null, days, ...b };
    }).filter(r => !q.msme || (q.msme === 'Y' ? /^(y|yes)$/i.test(String(r.msme)) : !/^(y|yes)$/i.test(String(r.msme))))
      .sort((a, b) => String(a.supplier).localeCompare(String(b.supplier)) || String(a.invoiceDate).localeCompare(String(b.invoiceDate)));
    const totals = Object.fromEntries([['remaining', 0] as [string, number], ...BUCKETS.map(([k]) => [k, 0] as [string, number])]);
    for (const r of out) { totals.remaining += r.remaining; for (const [k] of BUCKETS) totals[k] += (r as any)[k]; }
    return { asOf, source, rows: out, totals, buckets: BUCKETS.map(b => b[0]) };
  };
  app.get('/api/reports/ageing', { preHandler: requireUser(...STAFF) }, async (req) => ageing(req));
  app.get('/api/reports/ageing.xlsx', { preHandler: requireUser(...STAFF) }, async (req, reply) => {
    const r = await ageing(req);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Current ageing');
    const cols: [string, string][] = [['Unit', 'unit'], ['Supplier no.', 'supplierNumber'], ['Supplier', 'supplier'], ['Site', 'site'], ['MSME', 'msme'], ['MSME type', 'msmeType'], ['Udyam', 'udyam'],
      ['Pay group', 'payGroup'], ['Voucher', 'voucher'], ['Invoice no.', 'invoiceNum'], ['Invoice date', 'invoiceDate'], ['Type', 'type'], ['Status', 'status'], ['GL date', 'glDate'], ['Terms', 'terms'],
      ['Due date', 'dueDate'], ['PO', 'poNumber'], ['GRN date', 'grnDate'], ['DBK (Bill of Export / claimed by)', 'dbk'], ['Liability account', 'liabilityAccount'], ['Currency', 'currency'],
      ['Invoice amount', 'amount'], ['GST', 'gst'], ['TDS', 'tds'], ['Paid', 'paid'], ['Remaining', 'remaining'], ['On hold', 'onHold'], ['Payment method', 'paymentMethod'], ['Bank account', 'bankLast4'],
      ['Days (from invoice date)', 'days'], ...r.buckets.map(b => [b, b] as [string, string])];
    ws.addRow([`Current ageing as of ${r.asOf} – ${r.source}`]).font = { bold: true };
    ws.addRow(cols.map(c => c[0])).font = { bold: true };
    for (const x of r.rows) ws.addRow(cols.map(([, k]) => (x as any)[k] ?? null));
    ws.addRow(cols.map(([h, k]) => h === 'Unit' ? 'Total' : k === 'remaining' || r.buckets.includes(k) ? (r.totals as any)[k] : null)).font = { bold: true };
    ws.columns.forEach(c => { c.width = 16; });
    await audit(pool, { actorId: me(req), action: 'REPORT_AGEING_DOWNLOADED', entity: 'report', entityKey: 'ageing', newValue: { asOf: r.asOf, rows: r.rows.length, query: req.query }, ip: req.ip });
    return reply.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('content-disposition', `attachment; filename="Current_ageing_${r.asOf}.xlsx"`)
      .send(Buffer.from(await wb.xlsx.writeBuffer()));
  });
}
