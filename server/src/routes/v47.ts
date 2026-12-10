// v47 routes (Decision Log 3.46 - 3.56, 3.58): advance application and closing, GSTR-2B upload / match / GST hold (A1),
// portal <-> Oracle reconciliation (ITGC A5), Flag to buyer.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pool, tx } from '../db.js';
import { audit } from '../lib/audit.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { sendMail } from '../lib/mail.js';
import { oracle, oracleConfigured } from '../lib/oracle.js';   // Flag to buyer: the PO buyer from Oracle
import { ouName } from '../lib/ou.js';
import { advanceView, ageing, decideClose, notNow, requestClose, todayIst } from '../lib/advances.js';
import { gstCfg, gstins2b, isdGstins, match2b, parse2b, parse6a, rowsWithoutBill, save2b } from '../lib/gstr2b.js';
import { reconDaily, reconExceptions, reconKey } from '../lib/recon.js';
import { teamEmail } from '../lib/po.js';

const me = (req: FastifyRequest) => req.user!.id;
const orgsOf = (req: FastifyRequest, roles: string[]) => req.user!.roles.filter(r => roles.includes(r.role)).map(r => r.orgId == null ? null : Number(r.orgId));
const inOrgs = (orgs: (number | null)[], o: number) => orgs.includes(null) || orgs.includes(o);
const bad = (reply: any, m: string, code = 400) => reply.code(code).send({ error: m });
const iso = (d: unknown) => d == null ? null : d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);

const AP_SEE = ['AP_FINANCE', 'AP_MANAGER', 'CFO'];
const GST_SEE = ['AP_FINANCE', 'AP_MANAGER', 'CFO', 'GST_TAX'];

export default async function v47Routes(app: FastifyInstance) {
  const bill = async (id: number) => (await pool.query(`SELECT i.*, c.legal_name, c.vendor_id FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1`, [id])).rows[0];

  // ------------------------------------------------------------ advances on a bill (3.52)
  app.get('/api/invoices/:id/advances', { preHandler: requireUser(...AP_SEE) }, async (req, reply) => {
    const id = Number((req.params as any).id); const b = await bill(id);
    if (!b || !inOrgs(orgsOf(req, AP_SEE), Number(b.org_id))) return bad(reply, 'Not found', 404);
    return (await advanceView(pool, id)) ?? { ready: false, why: 'Advances are not applied on this kind of bill', targets: [], advances: [], suggestion: [], applied: [], decision: null };
  });
  app.post('/api/invoices/:id/advances/not-now', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id); const b = await bill(id);
    if (!b || !inOrgs(orgsOf(req, ['AP_FINANCE']), Number(b.org_id))) return bad(reply, 'Not found', 404);
    const note = String((req.body as any)?.note ?? '').trim();
    if (note.length < 3) return bad(reply, 'Say why the open advances need not be applied on this bill');
    await notNow(id, note.slice(0, 500), me(req), req.ip);
    return advanceView(pool, id);
  });
  // ------------------------------------------------------------ ageing, closing (3.53)
  app.get('/api/advances/ageing', { preHandler: requireUser(...AP_SEE) }, async (req) => {
    const orgs = orgsOf(req, AP_SEE);
    const ag = await ageing(pool, orgs);
    const names = new Map((await pool.query(`SELECT DISTINCT ON (vendor_id) vendor_id, legal_name FROM supplier_case WHERE vendor_id IS NOT NULL ORDER BY vendor_id, id DESC`)).rows.map(r => [Number(r.vendor_id), r.legal_name]));
    const oraNames = new Map((await pool.query(`SELECT (attrs->>'vendorId')::bigint AS v, meaning FROM lov_value WHERE set_code='oracle_supplier'`)).rows.map(r => [Number(r.v), r.meaning]));
    const closes = (await pool.query(`SELECT x.*, o.invoice_num, ru.full_name AS requested_name, du.full_name AS decided_name FROM advance_close x LEFT JOIN ora_open_prepay o ON o.invoice_id=x.prepay_invoice_id
        JOIN app_user ru ON ru.id=x.requested_by LEFT JOIN app_user du ON du.id=x.decided_by ORDER BY x.id DESC LIMIT 300`)).rows.filter(x => inOrgs(orgs, Number(x.org_id)));
    return { buckets: ag.buckets, advances: ag.advances.map(a => ({ ...a, unit: ouName(a.orgId), supplier: names.get(a.vendorId) ?? oraNames.get(a.vendorId) ?? `Oracle supplier ${a.vendorId}` })),
      closes: closes.map(x => ({ id: Number(x.id), ref: x.ref, prepayment: x.invoice_num, unit: ouName(x.org_id), how: x.how, amount: Number(x.amount), docRef: x.doc_ref, note: x.note,
        status: x.status, requestedBy: x.requested_name, requestedAt: x.requested_at, decidedBy: x.decided_name, decidedAt: x.decided_at, decisionNote: x.decision_note,
        canDecide: x.status === 'PENDING' && hasRole(req.user, 'AP_MANAGER') && Number(x.requested_by) !== me(req) && !req.user!.readOnly })) };
  });
  const closeBody = z.object({ prepayInvoiceId: z.coerce.number().int(), how: z.enum(['REFUND', 'WRITE_OFF', 'DEBIT_NOTE']), amount: z.coerce.number().positive(),
    docRef: z.string().trim().max(60).optional().nullable(), note: z.string().trim().min(3).max(500) });
  app.post('/api/advances/close', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const p = closeBody.safeParse(req.body);
    if (!p.success) return bad(reply, 'How, amount and the reason are required');
    if (p.data.how === 'REFUND' && !p.data.docRef) return bad(reply, 'Give the refund reference (UTR / receipt)');
    if (p.data.how === 'DEBIT_NOTE' && !p.data.docRef) return bad(reply, 'Give the debit note number');
    try { const r = await requestClose(p.data, me(req), req.ip); return { id: Number(r.id), ref: r.ref }; } catch (e: any) { return bad(reply, e.message); }
  });
  for (const v of ['approve', 'reject'] as const)
    app.post(`/api/advance-close/:id/${v}`, { preHandler: requireUser('AP_MANAGER') }, async (req, reply) => {
      try { return await decideClose(Number((req.params as any).id), v === 'approve', String((req.body as any)?.note ?? '').trim() || null, me(req), req.ip); }
      catch (e: any) { return bad(reply, e.message); }
    });

  // ------------------------------------------------------------ GSTR-2B (D19)
  app.get('/api/gstr2b/setup', { preHandler: requireUser(...GST_SEE) }, async () => ({
    gstins: await gstins2b(pool),     // v47e: without the ISD GSTIN (GSTR-6A, v48)
    // v48a point 1 (Decision Log 3.96 / 3.97): the ISD GSTIN is its own choice in the list, for its consolidated GSTR-6A (.csv)
    isd: await Promise.all((await isdGstins(pool)).map(async g => ({ gstin: g,
      locations: (await pool.query(`SELECT string_agg(DISTINCT dashboard_location, ', ') AS l FROM ou_location WHERE upper(dk_gstin)=$1`, [g])).rows[0]?.l ?? null }))),
    cfg: await gstCfg(pool), canUpload: true,
  }));
  // v47e: dkGstin 'ALL' = the consolidated report (every GSTIN and month on its rows); a GSTIN + month = the GST portal's own file
  const upBody = z.object({ dkGstin: z.string().trim().toUpperCase().regex(/^(ALL|\d{2}[A-Z0-9]{13})$/), period: z.string().regex(/^\d{4}-\d{2}$/).optional().or(z.literal('')),
    file: z.object({ fileName: z.string().max(200), mime: z.string().max(120).optional(), base64: z.string().max(30_000_000) }) });
  app.post('/api/gstr2b/upload', { preHandler: requireUser('GST_TAX'), bodyLimit: 32 * 1024 * 1024 }, async (req, reply) => {
    const p = upBody.safeParse(req.body);
    if (!p.success) return bad(reply, 'Pick the Dorf Ketal GSTIN (or All), the month and the GSTR-2B Excel file');
    const d = p.data; const all = d.dkGstin === 'ALL';
    const buf = Buffer.from(d.file.base64, 'base64');
    // v47g (Mitesh 08-Dec "also include GSTR-6A"): the ISD GSTIN's consolidated GSTR-6A (.csv)
    // v48a point 1: picked under the ISD GSTIN only; "All" takes only the GSTR-2B report
    const isd = (await isdGstins(pool)).includes(d.dkGstin);
    if (isd && !/\.csv$/i.test(d.file.fileName)) return bad(reply, `${d.dkGstin} is the ISD GSTIN: upload its consolidated GSTR-6A (.csv)`);
    if (!isd && /\.csv$/i.test(d.file.fileName)) return bad(reply, all ? '"All Dorf Ketal GSTINs" takes only the GSTR-2B report (.xlsx): pick the ISD GSTIN to upload the GSTR-6A (.csv)'
      : 'A .csv is the GSTR-6A of the ISD GSTIN: pick the ISD GSTIN in the list');
    if (/\.csv$/i.test(d.file.fileName)) {
      const sha6 = createHash('sha256').update(buf).digest('hex');
      if ((await pool.query(`SELECT 1 FROM gstr2b_upload WHERE sha256=$1`, [sha6])).rowCount) return bad(reply, 'This file was uploaded already');
      const six = parse6a(buf);
      if (!six) return bad(reply, 'This CSV is not a consolidated GSTR-6A (Recipient GSTIN, Supplier GSTIN, Document Number, Invoice Key columns)');
      if (!six.rows.length) return bad(reply, 'No GSTR-6A document rows found in the CSV');
      const up6 = await tx(db => save2b(db, { layout: 'GSTR6A', dkGstin: null, period: null, fileName: d.file.fileName, sha256: sha6, rows: six.rows }, me(req)));
      const counts6 = await match2b(pool);
      return { upload: { ref: up6.ref, layout: 'GSTR6A', rows: six.rows.length, new: up6.rows_new, duplicates: up6.rows_dup, updated: up6.rows_updated, amended: up6.rows_amended,
        skipped: up6.rows_skipped, skipNote: up6.skip_note, gstins: up6.gstins, periods: up6.periods, sheets: six.sheets }, match: counts6 };
    }
    if (!/\.xlsx$/i.test(d.file.fileName)) return bad(reply, 'Upload the GSTR-2B Excel (.xlsx) as downloaded, or the GSTR-6A of the ISD GSTIN (.csv)');
    if (!all && !(await gstins2b(pool)).some(g => g.gstin === d.dkGstin))
      return bad(reply, (await isdGstins(pool)).includes(d.dkGstin) ? `${d.dkGstin} is the ISD GSTIN: upload its GSTR-6A (.csv)` : `${d.dkGstin} is not a Dorf Ketal GSTIN in the OU / location master`);
    if (buf.subarray(0, 2).toString('hex') !== '504b') return bad(reply, 'The file is not an Excel (.xlsx) file');
    const sha = createHash('sha256').update(buf).digest('hex');
    if ((await pool.query(`SELECT 1 FROM gstr2b_upload WHERE sha256=$1`, [sha])).rowCount) return bad(reply, 'This file was uploaded already');
    let parsed: Awaited<ReturnType<typeof parse2b>>;
    try { parsed = await parse2b(buf); } catch (e) { return bad(reply, `The Excel could not be read: ${(e as Error).message}`); }
    let rows = parsed.rows;
    if (parsed.layout === 'GST_PORTAL') {
      if (all) return bad(reply, 'This is the GST portal\'s GSTR-2B of one GSTIN: pick that GSTIN and the month (All is for the consolidated report)');
      if (!d.period) return bad(reply, 'Pick the month (return period) of this GSTR-2B');
      if (parsed.gstin && parsed.gstin !== d.dkGstin) return bad(reply, `The file is the GSTR-2B of ${parsed.gstin}, not ${d.dkGstin}`);
      if (parsed.period && parsed.period !== d.period) return bad(reply, `The file is for ${parsed.period}, not ${d.period}`);
    } else if (!all) {
      rows = rows.filter(r => r.dkGstin === d.dkGstin);
      if (!rows.length) return bad(reply, `The consolidated report has no rows for ${d.dkGstin}`);
    }
    if (!rows.length) return bad(reply, `No B2B invoice or credit / debit note rows found (sheets read: ${parsed.sheets.join(', ') || 'none'}). Upload the GSTR-2B Excel as downloaded.`);
    const up = await tx(db => save2b(db, { layout: parsed.layout, dkGstin: all ? null : d.dkGstin, period: parsed.layout === 'GST_PORTAL' ? d.period! : null,
      fileName: d.file.fileName, sha256: sha, rows }, me(req)));
    const counts = await match2b(pool);
    return { upload: { ref: up.ref, layout: parsed.layout, rows: rows.length, new: up.rows_new, duplicates: up.rows_dup, updated: up.rows_updated, amended: up.rows_amended,
      skipped: up.rows_skipped, skipNote: up.skip_note, gstins: up.gstins, periods: up.periods, sheets: parsed.sheets }, match: counts };
  });
  app.get('/api/gstr2b/uploads', { preHandler: requireUser(...GST_SEE) }, async () => (await pool.query(
    `SELECT u.*, a.full_name AS uploaded_name FROM gstr2b_upload u JOIN app_user a ON a.id=u.uploaded_by ORDER BY u.id DESC LIMIT 500`)).rows);
  app.post('/api/gstr2b/rematch', { preHandler: requireUser('GST_TAX', 'AP_FINANCE') }, async (req) => {
    const c = await match2b(pool); await audit(pool, { actorId: me(req), action: 'GSTR2B_REMATCH', entity: 'gstr2b_upload', entityKey: '-', newValue: c, ip: req.ip }); return c;
  });
  app.get('/api/gstr2b/match', { preHandler: requireUser(...GST_SEE) }, async (req) => {
    const orgs = orgsOf(req, GST_SEE);
    const rows = (await pool.query(`SELECT m.*, i.portal_ref, i.invoice_num, i.invoice_date, i.doc_type, i.kind, i.taxable_total, i.gst_total, i.invoice_total, i.org_id, i.msme, i.status AS bill_status,
          c.legal_name, s.gstin AS sup_gstin, l.dk_gstin, l.dashboard_location, r.doc_num AS row_doc_num, r.doc_date AS row_doc_date, r.taxable AS row_taxable,
          r.doc_type AS row_doc_type, r.supply_type AS row_supply_type, r.table_type AS row_table_type, r.period AS row_period, lu.full_name AS linked_name,
          (COALESCE(r.igst,0)+COALESCE(r.cgst,0)+COALESCE(r.sgst,0)) AS row_tax, oi.first_due_date, oi.payment_status_flag, oi.amount_paid, oi.doc_sequence_value, oi.gl_date AS ora_gl_date, ru.full_name AS ap_name
        FROM gst_match m JOIN invoice i ON i.id=m.invoice_id JOIN supplier_case c ON c.id=i.case_id LEFT JOIN supplier_site s ON s.id=i.sup_gst_site_id
        LEFT JOIN ou_location l ON l.id=i.ou_location_id LEFT JOIN gstr2b_row r ON r.id=m.row_id LEFT JOIN ora_invoice oi ON oi.invoice_id=i.oracle_invoice_id
        LEFT JOIN app_user ru ON ru.id=i.reviewed_by LEFT JOIN app_user lu ON lu.id=m.linked_by ORDER BY i.invoice_date DESC, i.id DESC LIMIT 5000`)).rows.filter(r => inOrgs(orgs, Number(r.org_id)));
    return rows.map(r => ({ invoiceId: Number(r.invoice_id), ref: r.portal_ref, invoiceNum: r.invoice_num, invoiceDate: iso(r.invoice_date), docType: r.doc_type, kind: r.kind,
      supplier: r.legal_name, supplierGstin: r.sup_gstin, dkGstin: r.dk_gstin, location: r.dashboard_location, unit: ouName(r.org_id), msme: r.msme,
      taxable: Number(r.taxable_total), gst: Number(r.gst_total), total: Number(r.invoice_total), status: r.status, note: r.diff_note, period: r.period,
      in2b: r.row_doc_num ? { docNum: r.row_doc_num, date: iso(r.row_doc_date), taxable: r.row_taxable == null ? null : Number(r.row_taxable), tax: Number(r.row_tax),
        docType: r.row_doc_type, supplyType: r.row_supply_type, tableType: r.row_table_type, period: r.row_period } : null,
      manual: !!r.manual_row, linkedBy: r.linked_name ?? null, linkedAt: r.linked_at ?? null, linkNote: r.link_note ?? null,
      holdState: r.hold_state, holdNote: r.hold_note, heldSeen: !!r.held_seen_at, releaseSeen: !!r.release_seen_at, paidAlertAt: r.paid_alert_at, overdueAt: r.overdue_at,
      // v47g (3.70 points 4a / 5): Oracle voucher number and GL date; the difference 2B minus portal (sizes, so credit notes compare too); 0 when matched
      voucher: r.doc_sequence_value ?? null, glDate: iso(r.ora_gl_date),
      gstDiff: r.row_doc_num ? Math.round((Math.abs(Number(r.row_tax)) - Math.abs(Number(r.gst_total))) * 100) / 100 : null,
      taxableDiff: r.row_doc_num && r.row_taxable != null ? Math.round((Math.abs(Number(r.row_taxable)) - Math.abs(Number(r.taxable_total))) * 100) / 100 : null,
      dueDate: iso(r.first_due_date), paid: r.payment_status_flag === 'Y', amountPaid: r.amount_paid == null ? null : Number(r.amount_paid), apUser: r.ap_name, billStatus: r.bill_status }));
  });
  app.get('/api/gstr2b/no-bill', { preHandler: requireUser(...GST_SEE) }, async () => (await rowsWithoutBill(pool)).map(r => ({
    id: Number(r.id), upload: r.upload_ref, dkGstin: r.dk_gstin, period: r.period, supplierGstin: r.supplier_gstin, supplier: r.supplier_name, docType: r.doc_type,
    docNum: r.doc_num, docDate: iso(r.doc_date), value: r.doc_value == null ? null : Number(r.doc_value), taxable: r.taxable == null ? null : Number(r.taxable),
    tax: Number(r.igst) + Number(r.cgst) + Number(r.sgst), itcAvailable: r.itc_available, rcm: r.rcm, supplyType: r.supply_type, tableType: r.table_type, key: r.doc_key })));

  // ------------------------------------------------------------ v47f (3.69, Mitesh 07-Dec 19:50 "Tax Team"): link by hand
  const rowOut = (r: any) => ({ id: Number(r.id), dkGstin: r.dk_gstin, supplierGstin: r.supplier_gstin, supplier: r.supplier_name, docType: r.doc_type, docNum: r.doc_num,
    docDate: iso(r.doc_date), taxable: r.taxable == null ? null : Number(r.taxable), tax: Number(r.igst) + Number(r.cgst) + Number(r.sgst), period: r.period,
    supplyType: r.supply_type, tableType: r.table_type, itcAvailable: r.itc_available, key: r.doc_key ?? null });
  /** 2B rows a bill could be linked to: same DK GSTIN and supplier GSTIN, not amended since, not linked to another bill; closest amount / date first. */
  app.get('/api/gstr2b/link-rows/:invoiceId', { preHandler: requireUser('GST_TAX') }, async (req, reply) => {
    const id = Number((req.params as any).invoiceId);
    const b = (await pool.query(`SELECT i.invoice_num, i.invoice_date, i.taxable_total, l.dk_gstin, s.gstin AS sup_gstin FROM invoice i JOIN ou_location l ON l.id=i.ou_location_id
                                   JOIN supplier_site s ON s.id=i.sup_gst_site_id WHERE i.id=$1`, [id])).rows[0];
    if (!b) return reply.code(404).send({ error: 'Not found' });
    const rows = (await pool.query(`SELECT r.* FROM gstr2b_row r WHERE upper(r.dk_gstin)=upper($1) AND upper(r.supplier_gstin)=upper($2) AND r.amended_by IS NULL
         AND NOT EXISTS (SELECT 1 FROM gst_match m WHERE m.row_id=r.id AND m.invoice_id<>$3 AND m.status IN ('MATCHED','AMOUNT_DIFFERS','ITC_NOT_AVAILABLE'))
       ORDER BY abs(abs(COALESCE(r.taxable,0)) - $4::numeric), abs(r.doc_date - $5::date) NULLS LAST, r.id DESC LIMIT 200`,
      [b.dk_gstin, b.sup_gstin, id, Number(b.taxable_total), iso(b.invoice_date)])).rows;
    return { bill: { invoiceNum: b.invoice_num, invoiceDate: iso(b.invoice_date), taxable: Number(b.taxable_total), dkGstin: b.dk_gstin, supplierGstin: b.sup_gstin }, rows: rows.map(rowOut) };
  });
  /** Portal bills a 2B row could be linked to (from "In 2B, no portal bill"): same DK GSTIN and supplier GSTIN, not yet in 2B or amounts differ. */
  app.get('/api/gstr2b/link-bills/:rowId', { preHandler: requireUser('GST_TAX') }, async (req, reply) => {
    const r = (await pool.query(`SELECT * FROM gstr2b_row WHERE id=$1`, [Number((req.params as any).rowId)])).rows[0];
    if (!r) return reply.code(404).send({ error: 'Not found' });
    const bills = (await pool.query(`SELECT i.id, i.portal_ref, i.invoice_num, i.invoice_date, i.doc_type, i.taxable_total, i.gst_total, m.status, c.legal_name,
           oi.doc_sequence_value, oi.gl_date AS ora_gl_date, ru.full_name AS ap_name
        FROM invoice i JOIN ou_location l ON l.id=i.ou_location_id JOIN supplier_site s ON s.id=i.sup_gst_site_id LEFT JOIN gst_match m ON m.invoice_id=i.id
        JOIN supplier_case c ON c.id=i.case_id LEFT JOIN ora_invoice oi ON oi.invoice_id=i.oracle_invoice_id LEFT JOIN app_user ru ON ru.id=i.reviewed_by
       WHERE upper(l.dk_gstin)=upper($1) AND upper(s.gstin)=upper($2) AND i.status NOT IN ('REJECTED','CANCELLED') AND COALESCE(m.status,'NOT_IN_2B') IN ('NOT_IN_2B','AMOUNT_DIFFERS')
       ORDER BY abs(i.taxable_total - abs(COALESCE($3::numeric,0))), abs(i.invoice_date - $4::date) NULLS LAST LIMIT 200`, [r.dk_gstin, r.supplier_gstin, r.taxable, iso(r.doc_date)])).rows;
    return { row: rowOut(r), bills: bills.map(x => ({ invoiceId: Number(x.id), ref: x.portal_ref, invoiceNum: x.invoice_num, invoiceDate: iso(x.invoice_date), docType: x.doc_type,
      taxable: Number(x.taxable_total), gst: Number(x.gst_total), status: x.status ?? 'NOT_IN_2B', supplier: x.legal_name,
      voucher: x.doc_sequence_value ?? null, glDate: iso(x.ora_gl_date), apUser: x.ap_name ?? null })) };
  });
  const linkBody = z.object({ invoiceId: z.coerce.number().int(), rowId: z.coerce.number().int(), reason: z.string().trim().min(5, 'Give the reason (at least a few words)').max(300) });
  app.post('/api/gstr2b/link', { preHandler: requireUser('GST_TAX') }, async (req, reply) => {
    const p = linkBody.safeParse(req.body); if (!p.success) return bad(reply, p.error.issues[0]?.message ?? 'Pick the bill, the 2B row and give the reason');
    const { invoiceId, rowId, reason } = p.data;
    const ok = (await pool.query(`SELECT 1 FROM invoice i JOIN ou_location l ON l.id=i.ou_location_id JOIN supplier_site s ON s.id=i.sup_gst_site_id, gstr2b_row r
                                   WHERE i.id=$1 AND r.id=$2 AND upper(r.dk_gstin)=upper(l.dk_gstin) AND upper(r.supplier_gstin)=upper(s.gstin) AND r.amended_by IS NULL`, [invoiceId, rowId])).rowCount;
    if (!ok) return bad(reply, 'That 2B row is not for this bill\'s Dorf Ketal GSTIN and supplier GSTIN (or it was amended since)');
    const other = (await pool.query(`SELECT i.portal_ref FROM gst_match m JOIN invoice i ON i.id=m.invoice_id WHERE m.row_id=$1 AND m.invoice_id<>$2 AND m.status IN ('MATCHED','AMOUNT_DIFFERS','ITC_NOT_AVAILABLE')`, [rowId, invoiceId])).rows[0];
    if (other) return bad(reply, `That 2B row is already the match of ${other.portal_ref}: unlink it there first`);
    const was = (await pool.query(`SELECT status, row_id FROM gst_match WHERE invoice_id=$1`, [invoiceId])).rows[0];
    await pool.query(`INSERT INTO gst_match(invoice_id, status, row_id, manual_row, linked_by, linked_at, link_note) VALUES ($1,'NOT_IN_2B',$2,true,$3,now(),$4)
      ON CONFLICT (invoice_id) DO UPDATE SET row_id=$2, manual_row=true, linked_by=$3, linked_at=now(), link_note=$4`, [invoiceId, rowId, me(req), reason]);
    await audit(pool, { actorId: me(req), action: 'GSTR2B_LINKED_BY_HAND', entity: 'invoice', entityKey: String(invoiceId), oldValue: was ?? null, newValue: { rowId, reason }, ip: req.ip });
    await match2b(pool);
    return (await pool.query(`SELECT status, diff_note FROM gst_match WHERE invoice_id=$1`, [invoiceId])).rows[0];
  });
  app.post('/api/gstr2b/unlink', { preHandler: requireUser('GST_TAX') }, async (req, reply) => {
    const invoiceId = Number((req.body as any)?.invoiceId); const reason = String((req.body as any)?.reason ?? '').trim().slice(0, 300);
    const was = (await pool.query(`SELECT * FROM gst_match WHERE invoice_id=$1 AND manual_row`, [invoiceId])).rows[0];
    if (!was) return bad(reply, 'This bill is not linked by hand');
    if (reason.length < 5) return bad(reply, 'Give the reason for unlinking');
    await pool.query(`UPDATE gst_match SET manual_row=false, row_id=NULL, linked_by=NULL, linked_at=NULL, link_note=NULL WHERE invoice_id=$1`, [invoiceId]);
    await audit(pool, { actorId: me(req), action: 'GSTR2B_UNLINKED', entity: 'invoice', entityKey: String(invoiceId), oldValue: { rowId: was.row_id, note: was.link_note }, newValue: { reason }, ip: req.ip });
    await match2b(pool);
    return (await pool.query(`SELECT status, diff_note FROM gst_match WHERE invoice_id=$1`, [invoiceId])).rows[0];
  });

  // the bill's GST card: 2B result and the A1 actions
  const gstOf = async (id: number) => {
    const m = (await pool.query(`SELECT m.*, r.doc_num AS row_doc_num, r.doc_date AS row_doc_date, r.taxable AS row_taxable, (COALESCE(r.igst,0)+COALESCE(r.cgst,0)+COALESCE(r.sgst,0)) AS row_tax,
        hb.full_name AS hold_name, rb.full_name AS release_name, ab.full_name AS ack_name, ob.full_name AS overdue_name
      FROM gst_match m LEFT JOIN gstr2b_row r ON r.id=m.row_id LEFT JOIN app_user hb ON hb.id=m.hold_by LEFT JOIN app_user rb ON rb.id=m.release_by
      LEFT JOIN app_user ab ON ab.id=m.paid_alert_ack_by LEFT JOIN app_user ob ON ob.id=m.overdue_done_by WHERE m.invoice_id=$1`, [id])).rows[0];
    if (!m) return null;
    const inv = await bill(id);
    const ids = inv.kind === 'PO' ? (await pool.query(`SELECT ers_invoice_id FROM po_ers_link WHERE invoice_id=$1 AND active`, [id])).rows.map(r => Number(r.ers_invoice_id)) : inv.oracle_invoice_id ? [Number(inv.oracle_invoice_id)] : [];
    const sched = ids.length ? (await pool.query(`SELECT * FROM ora_pay_sched WHERE invoice_id = ANY($1) ORDER BY invoice_id, payment_num`, [ids])).rows : [];
    return { status: m.status, note: m.diff_note, period: m.period, checkedAt: m.checked_at,
      in2b: m.row_doc_num ? { docNum: m.row_doc_num, date: iso(m.row_doc_date), taxable: m.row_taxable == null ? null : Number(m.row_taxable), tax: Number(m.row_tax) } : null,
      holdState: m.hold_state, holdNote: m.hold_note, holdBy: m.hold_name, holdAt: m.hold_at, heldSeenAt: m.held_seen_at, releaseBy: m.release_name, releaseAt: m.release_at, releaseSeenAt: m.release_seen_at,
      paidAlertAt: m.paid_alert_at, paidAlertAck: m.paid_alert_ack_at ? { by: m.ack_name, at: m.paid_alert_ack_at, note: m.paid_alert_note } : null,
      overdueAt: m.overdue_at, overdueDone: m.overdue_done_at ? { by: m.overdue_name, at: m.overdue_done_at, note: m.overdue_note } : null,
      gst: Number(inv.gst_total), schedules: sched.map(s => ({ invoiceId: Number(s.invoice_id), paymentNum: Number(s.payment_num), gross: Number(s.gross_amount ?? 0), remaining: Number(s.amount_remaining ?? 0), hold: s.hold_flag === 'Y', due: iso(s.due_date), status: s.payment_status_flag })) };
  };
  app.get('/api/invoices/:id/gst', { preHandler: requireUser(...GST_SEE) }, async (req, reply) => {
    const id = Number((req.params as any).id); const b = await bill(id);
    if (!b || !inOrgs(orgsOf(req, GST_SEE), Number(b.org_id))) return bad(reply, 'Not found', 404);
    return { gst: await gstOf(id) };
  });
  const gstAct = (path: string, roles: string[], fn: (m: any, b: any, body: any, req: FastifyRequest) => Promise<string | null>) =>
    app.post(`/api/invoices/:id/gst/${path}`, { preHandler: requireUser(...roles) }, async (req, reply) => {
      const id = Number((req.params as any).id); const b = await bill(id);
      if (!b || !inOrgs(orgsOf(req, roles), Number(b.org_id))) return bad(reply, 'Not found', 404);
      const m = (await pool.query(`SELECT * FROM gst_match WHERE invoice_id=$1`, [id])).rows[0];
      if (!m) return bad(reply, 'This bill has no GSTR-2B result yet');
      const problem = await fn(m, b, (req.body ?? {}) as any, req);
      if (problem) return bad(reply, problem);
      return { gst: await gstOf(id) };
    });
  // A1: AP split the GST into a held instalment in the Invoice Workbench - or decided not to, with the reason
  gstAct('hold', ['AP_FINANCE'], async (m, b, body, req) => {
    const decision = String(body.decision ?? ''); const note = String(body.note ?? '').trim();
    if (!['TO_DECIDE', 'HELD', 'NOT_HELD'].includes(m.hold_state) || m.status === 'MATCHED') return 'Nothing to decide on this bill now';
    if (!['HELD', 'NOT_HELD'].includes(decision)) return 'Say whether the GST was held in Oracle';
    if (decision === 'NOT_HELD' && note.length < 3) return 'Give the reason for not holding the GST';
    await pool.query(`UPDATE gst_match SET hold_state=$2, hold_note=$3, hold_by=$4, hold_at=now(), held_seen_at=NULL WHERE invoice_id=$1`, [b.id, decision, note || null, me(req)]);
    await audit(pool, { actorId: me(req), action: decision === 'HELD' ? 'GST_HELD_BY_AP' : 'GST_NOT_HELD_BY_AP', entity: 'invoice', entityKey: String(b.id), newValue: { note: note || null, gst: Number(b.gst_total) }, ip: req.ip });
    return null;
  });
  gstAct('release', ['AP_FINANCE'], async (m, b, body, req) => {
    if (m.hold_state !== 'TO_RELEASE') return 'Nothing to release on this bill';
    const note = String(body.note ?? '').trim();
    await pool.query(`UPDATE gst_match SET release_by=$2, release_at=now() WHERE invoice_id=$1`, [b.id, me(req)]);
    await audit(pool, { actorId: me(req), action: 'GST_RELEASED_BY_AP', entity: 'invoice', entityKey: String(b.id), newValue: { note: note || null }, ip: req.ip });
    return null;
  });
  gstAct('paid-ack', ['AP_FINANCE', 'AP_MANAGER'], async (m, b, body, req) => {
    const note = String(body.note ?? '').trim();
    if (!m.paid_alert_at || m.paid_alert_ack_at) return 'No open alert on this bill';
    if (note.length < 3) return 'Write what was done (e.g. supplier asked to file GSTR-1 / recovery planned)';
    await pool.query(`UPDATE gst_match SET paid_alert_ack_by=$2, paid_alert_ack_at=now(), paid_alert_note=$3 WHERE invoice_id=$1`, [b.id, me(req), note.slice(0, 500)]);
    await audit(pool, { actorId: me(req), action: 'GST_PAID_NOT_IN_2B_FOLLOWED_UP', entity: 'invoice', entityKey: String(b.id), newValue: { note }, ip: req.ip });
    return null;
  });
  gstAct('overdue-done', ['AP_FINANCE', 'GST_TAX'], async (m, b, body, req) => {
    const note = String(body.note ?? '').trim();
    if (!m.overdue_at || m.overdue_done_at) return 'No open follow-up on this bill';
    if (note.length < 3) return 'Write what was decided (e.g. reverse the ITC, recover the GST, supplier filed late)';
    await pool.query(`UPDATE gst_match SET overdue_done_by=$2, overdue_done_at=now(), overdue_note=$3 WHERE invoice_id=$1`, [b.id, me(req), note.slice(0, 500)]);
    await audit(pool, { actorId: me(req), action: 'GST_2B_OVERDUE_DECIDED', entity: 'invoice', entityKey: String(b.id), newValue: { note }, ip: req.ip });
    return null;
  });

  // ------------------------------------------------------------ portal <-> Oracle reconciliation (ITGC A5)
  const RECON = ['AP_FINANCE', 'AP_MANAGER', 'CFO', 'ADMIN'];
  app.get('/api/recon/daily', { preHandler: requireUser(...RECON) }, async (req) => {
    const q = req.query as { from?: string; to?: string };
    const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to ?? '') ? q.to! : todayIst();
    const fromD = new Date(to + 'T00:00:00Z'); fromD.setUTCDate(fromD.getUTCDate() - 30);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from ?? '') ? q.from! : fromD.toISOString().slice(0, 10);
    const orgs = hasRole(req.user, 'ADMIN') ? [null] : orgsOf(req, RECON);
    const status = (await pool.query(`SELECT max(finished_at) FILTER (WHERE status='OK') AS last_ok FROM ora_sync_run WHERE job='STATUS'`)).rows[0];
    return { from, to, days: await reconDaily(pool, from, to, orgs), exceptions: await reconExceptions(pool, orgs), lastReadBack: status?.last_ok ?? null };
  });

  // v47g (3.70 point 9b): the AP Manager marks a known exception as explained, with the reason (logged); Admin can see and undo
  app.post('/api/recon/explain', { preHandler: requireUser('AP_MANAGER', 'ADMIN') }, async (req, reply) => {
    const b = z.object({ kind: z.string().max(40), invoiceId: z.coerce.number().int().nullable().optional(), oracleInvoiceId: z.coerce.number().int().nullable().optional(),
      orgId: z.coerce.number().int().nullable().optional(), reason: z.string().trim().min(5, 'Give the reason').max(300) }).safeParse(req.body);
    if (!b.success) return bad(reply, b.error.issues[0]?.message ?? 'Not valid');
    const e = { kind: b.data.kind, invoiceId: b.data.invoiceId ?? null, oracleInvoiceId: b.data.oracleInvoiceId ?? null };
    if (!hasRole(req.user, 'ADMIN') && b.data.orgId != null && !inOrgs(orgsOf(req, ['AP_MANAGER']), b.data.orgId)) return reply.code(403).send({ error: 'Not your unit' });
    await pool.query(`INSERT INTO recon_explained(key, kind, org_id, invoice_id, oracle_invoice_id, reason, explained_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (key) DO UPDATE SET reason=$6, explained_by=$7, explained_at=now()`, [reconKey(e), e.kind, b.data.orgId ?? null, e.invoiceId, e.oracleInvoiceId, b.data.reason, me(req)]);
    await audit(pool, { actorId: me(req), action: 'RECON_EXPLAINED', entity: 'recon', entityKey: reconKey(e), newValue: { reason: b.data.reason }, ip: req.ip });
    return { ok: true };
  });
  app.get('/api/recon/explained', { preHandler: requireUser(...RECON) }, async () =>
    (await pool.query(`SELECT r.*, u.full_name FROM recon_explained r JOIN app_user u ON u.id=r.explained_by ORDER BY r.explained_at DESC LIMIT 500`)).rows
      .map(r => ({ key: r.key, kind: r.kind, orgId: r.org_id == null ? null : Number(r.org_id), invoiceId: r.invoice_id == null ? null : Number(r.invoice_id),
        oracleInvoiceId: r.oracle_invoice_id == null ? null : Number(r.oracle_invoice_id), reason: r.reason, by: r.full_name, at: r.explained_at })));
  app.delete('/api/recon/explained/:key', { preHandler: requireUser('ADMIN', 'AP_MANAGER') }, async (req) => {
    const key = decodeURIComponent((req.params as any).key);
    const was = (await pool.query(`DELETE FROM recon_explained WHERE key=$1 RETURNING reason`, [key])).rows[0];
    if (was) await audit(pool, { actorId: me(req), action: 'RECON_EXPLAINED_UNDONE', entity: 'recon', entityKey: key, oldValue: was, ip: req.ip });
    return { ok: !!was };
  });

  // ------------------------------------------------------------ Flag to buyer (3.49)
  app.get('/api/invoices/:id/buyer-flags', { preHandler: requireUser(...AP_SEE) }, async (req, reply) => {
    const id = Number((req.params as any).id); const b = await bill(id);
    if (!b || !inOrgs(orgsOf(req, AP_SEE), Number(b.org_id))) return bad(reply, 'Not found', 404);
    return (await pool.query(`SELECT f.*, s.full_name AS sent_name, c.full_name AS closed_name FROM buyer_flag f JOIN app_user s ON s.id=f.sent_by LEFT JOIN app_user c ON c.id=f.closed_by WHERE f.invoice_id=$1 ORDER BY f.id DESC`, [id])).rows;
  });
  const flagBody = z.object({ issue: z.enum(['GST_RATE', 'HSN', 'PRICE', 'OTHER']), note: z.string().trim().min(5).max(1000) });
  app.post('/api/invoices/:id/buyer-flags', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id); const b = await bill(id);
    if (!b || !inOrgs(orgsOf(req, ['AP_FINANCE']), Number(b.org_id))) return bad(reply, 'Not found', 404);
    const p = flagBody.safeParse(req.body);
    if (!p.success) return bad(reply, 'Pick the issue and write what the buyer should check');
    if (!b.po_header_id && !b.po_number) return bad(reply, 'Flag to buyer is for bills against a PO');
    let email: string | null = null;
    try { email = b.po_header_id ? await teamEmail(pool, oracleConfigured() ? await oracle() : null, 'BUYER', Number(b.org_id), Number(b.po_header_id)) : null; } catch { email = null; }
    if (!email) return bad(reply, 'The PO buyer\'s e-mail is not known (Oracle buyer, or setting po_contacts.buyerFallback)');
    const ISSUE: Record<string, string> = { GST_RATE: 'GST rate', HSN: 'HSN / SAC code', PRICE: 'price', OTHER: 'PO details' };
    const f = (await pool.query(`INSERT INTO buyer_flag(invoice_id, po_number, issue, note, buyer_email, sent_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [id, b.po_number, p.data.issue, p.data.note, email, me(req)])).rows[0];
    await sendMail(pool, email, `Please check the ${ISSUE[p.data.issue]} on PO ${b.po_number ?? ''} – bill ${b.invoice_num} of ${b.legal_name}`,
      `Dorf Ketal AP portal (${f.ref})\n\nAP checked bill ${b.invoice_num} of ${b.legal_name} (portal ${b.portal_ref}) against PO ${b.po_number ?? ''} and found a point on the ${ISSUE[p.data.issue]}:\n\n  ${p.data.note}\n\nPlease correct the PO in Oracle (revise and approve it again) or reply to AP with what is right. AP keeps this open until it is settled.\n`);
    await audit(pool, { actorId: me(req), action: 'FLAGGED_TO_BUYER', entity: 'invoice', entityKey: String(id), newValue: { flag: f.ref, issue: p.data.issue, note: p.data.note, buyer: email }, ip: req.ip });
    return f;
  });
  app.post('/api/buyer-flags/:id/close', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id); const note = String((req.body as any)?.note ?? '').trim();
    if (note.length < 3) return bad(reply, 'Write what the buyer did or answered');
    const f = (await pool.query(`UPDATE buyer_flag SET status='CLOSED', closed_by=$2, closed_at=now(), close_note=$3 WHERE id=$1 AND status='OPEN' RETURNING *`, [id, me(req), note.slice(0, 500)])).rows[0];
    if (!f) return bad(reply, 'Nothing open with this id');
    await audit(pool, { actorId: me(req), action: 'BUYER_FLAG_CLOSED', entity: 'invoice', entityKey: String(f.invoice_id), newValue: { flag: f.ref, note }, ip: req.ip });
    return f;
  });

  // supplier: plain GST state per bill on the Payments page
  app.get('/api/supplier/gst-status', { preHandler: requireUser('SUPPLIER') }, async (req) => {
    const c = (await pool.query('SELECT id FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
    if (!c) return [];
    const { supplierGstText } = await import('../lib/gstr2b.js');
    return (await pool.query(`SELECT i.portal_ref, i.invoice_num, m.status, m.hold_state FROM gst_match m JOIN invoice i ON i.id=m.invoice_id WHERE i.case_id=$1`, [c.id])).rows
      .map(r => ({ portalRef: r.portal_ref, invoiceNum: r.invoice_num, text: supplierGstText(r) })).filter(r => r.text);
  });
}
