// Release 3, option A: non-PO supplier invoices (Mitesh 21-Nov), built to the prototype:
//   Supplier:  Invoices › Submit invoice (file + header + lines + checks) · My invoices (status, queries, Oracle)
//   Approver:  My approvals (the Dorf Ketal person the supplier named): approve, query to supplier, reject
//   AP Finance: AP review queue · Bills: Oracle site, GL date, GL account per line, Sec 17(5) flag, Oracle tax rates
//              (RCM self-assessed) -> Send to Oracle (lib/invoices.ts, package v2.5); Retry after an Oracle error
// Segregation of duties: the approver cannot do the AP review / send of the same invoice.
import { ouName, ouNames } from '../lib/ou.js';
import { oracle, oracleConfigured } from '../lib/oracle.js';
import { gstAccountIssues, periodIssues, rcmImportFlag, tdsApplied } from '../lib/oracleChecks.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { chargeAccount, lineChecks, versionIds } from '../lib/agreements.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { billBlock, blockText, splitByTds } from '../lib/v48f.js';
import { pool, settingNum, tx, type Q } from '../db.js';
import { customsForInvoice, customsSendGate } from '../lib/customs.js';
import { audit } from '../lib/audit.js';
import { sendMail } from '../lib/mail.js';
import { apContact, billTable } from '../lib/mailText.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { pendingWith } from '../lib/pending.js';
import { tdsHintOf, tdsReview } from '../lib/tdsReview.js';
import { STATES, type Check } from '../lib/kyc.js';
import { proposeAccounts } from '../lib/glsplit.js';
import { GL_DEFAULTS, nz, zeroSegmentErrors } from '../lib/gl.js';
import { indexerRoutes } from './indexer.js';
import { msmeFromInvoice, msmeCheck } from '../lib/work.js';
import { docMatches } from '../lib/invoices.js';
import { matrixRows } from '../lib/invoices.js';
import { lcmExpenseTypes, lcmFor, matchesLcm, splitNumbers } from '../lib/dkRefs.js';
import { previewPo, linkGrns, runChecks, syncErs, evaluate as poEvaluate, REVISION_MSG, poRevision } from '../lib/po.js';
import { wrPolicy, wrMail } from '../lib/wrongRequester.js';
import { batchCfg, nextBatchAt } from '../lib/invoices.js';
import { DOC_TYPES, GST_TYPES, INV_STATUS, advanceInvoice, chainOf, computeLines, defaultTaxRates, invoiceChecks, invoiceFacts, r4Verified, recheckRouting, requiredDocs, routeInvoice, totals, type ChainStep, type InvDraft } from '../lib/invoices.js';

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const me = (req: FastifyRequest) => req.user!.id;
/** Users whose approvals I may give today (out of office, D33). */
/** AP Finance of the bill's unit (role grant for that ORG_ID or all units). */
const allowedOrg = (req: FastifyRequest, orgId: number) => req.user!.roles.some(r => r.role === 'AP_FINANCE' && (r.orgId == null || Number(r.orgId) === orgId));
const DELEGATORS = `SELECT user_id FROM delegation WHERE delegate_id=$X AND status='ACTIVE' AND CURRENT_DATE BETWEEN from_date AND to_date`;
async function actsFor(userId: number, approverId: number | null) {
  if (!approverId) return false;
  if (approverId === userId) return true;
  return !!(await pool.query(DELEGATORS.replace('$X', '$1') + ' AND user_id=$2', [userId, approverId])).rowCount;
}
const SEG_SETS = ['gl_company', 'gl_account', 'gl_product', 'gl_client', 'gl_cost_centre', 'gl_location', 'gl_intercompany', 'gl_future1', 'gl_future2'];
const SEG_NAMES = ['Company', 'Account', 'Product', 'Client', 'Cost centre', 'Location', 'Intercompany', 'Future 1', 'Future 2'];

const lineBody = z.object({ description: z.string().trim().max(240), hsnSac: z.string().trim().max(10).nullish(), qty: z.coerce.number().min(0).max(1e9),
  uom: z.string().trim().max(20).nullish(), rate: z.coerce.number().min(0).max(1e12), gstType: z.enum(GST_TYPES), gstRate: z.coerce.number().min(0).max(100),
  // v42 line references (coverage matrix L1-L5)
  // several references on one line (two vehicles, three sales invoices) – Mitesh 25-Nov: totals showed 0 when one was too long
  salesDocNo: z.string().trim().max(200).nullish(), salesDocType: z.enum(['AR_INVOICE', 'GST_INVOICE', 'CUSTOM_INVOICE', 'COMMERCIAL_INVOICE', 'DELIVERY', 'ANY']).nullish(),
  importRef: z.string().trim().max(120).nullish(), importRefType: z.enum(['BL', 'AWB', 'BOE', 'SB', 'CONSIGNMENT', 'SHIPMENT', 'JOB', 'CONTAINER']).nullish(), consignmentNo: z.string().trim().max(60).nullish(),
  containerNo: z.string().trim().max(120).nullish(),
  lrNo: z.string().trim().max(120).nullish(), vehicleNo: z.string().trim().max(120).nullish(), ewayBill: z.string().trim().max(120).nullish(),
  employeeCode: z.string().trim().max(20).nullish(), travellerName: z.string().trim().max(80).nullish(), period: z.string().trim().max(7).nullish(),
  reimbursement: z.boolean().optional(),
  // v46i (3.42 pt 8): lane of a transport line - filled by the reading / Dorf Ketal, never shown to the supplier
  laneFrom: z.string().trim().max(80).nullish(), laneTo: z.string().trim().max(80).nullish(), vehicleType: z.string().trim().max(60).nullish(),
  carrier: z.string().trim().max(120).nullish(), hazardous: z.boolean().nullish(), trips: z.coerce.number().min(0).max(100000).nullish(),
  // v46a: PO invoice line (prototype Submit invoice: PO LINE and GRN columns)
  poLineLocationId: z.coerce.number().int().nullish(), grn: z.array(z.object({ shipmentLineId: z.coerce.number().int(), qty: z.coerce.number().positive().optional() })).max(10).optional() });
const draftBody = z.object({
  docType: z.enum(DOC_TYPES), invoiceNum: z.string().trim().max(30), invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal('')),
  supGstSiteId: z.coerce.number().int().nullish(), ouLocationId: z.coerce.number().int().nullish(), placeOfSupply: z.string().max(2).nullish(),
  reverseCharge: z.boolean().optional(), irn: z.string().trim().max(64).nullish(), origInvoiceNum: z.string().trim().max(30).nullish(),
  origInvoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish().or(z.literal('')), description: z.string().trim().max(200).nullish(),
  roundOff: z.coerce.number().min(-100).max(100).optional(), requesterId: z.coerce.number().int().nullish(), lines: z.array(lineBody).max(200),
  // v42 header fields (R4, R7, R8; PO number on every invoice, Mitesh 24-Nov)
  poNumber: z.string().trim().max(30).nullish(), dkInternalRef: z.string().trim().max(60).nullish(), currency: z.string().trim().max(3).nullish(),
  supplierCountry: z.string().trim().max(60).nullish(), ackNo: z.string().trim().max(30).nullish(), ackDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish().or(z.literal('')),
  ewayBill: z.string().trim().max(60).nullish(), readingId: z.coerce.number().int().nullish(),
  fieldSources: z.record(z.string(), z.string()).optional(), confirmedFields: z.array(z.string().max(30)).max(20).optional(), readTotal: z.coerce.number().nullish(),
  docsOnInvoice: z.array(z.string().trim().max(120)).max(20).optional(),   // v47e (3.68 point 4): required documents shown on the invoice itself
  kind: z.enum(['NONPO', 'PO']).optional(),          // v46a: a PO invoice goes through the same page (PO number of an open PO of the supplier)
});
const fileBody = z.object({ fileName: z.string().trim().min(1).max(200), mime: z.enum(['application/pdf', 'image/jpeg', 'image/png']), base64: z.string().min(10) });

/** A reading the user uploaded (v42). */
async function readingOf(userId: number, id: number) {
  return (await pool.query(`SELECT id, file_name, mime, sha256, content FROM doc_reading WHERE id=$1 AND owner_id=$2 AND purpose='INVOICE'`, [id, userId])).rows[0] ?? null;
}
async function supplierOf(req: FastifyRequest) {
  const c = (await pool.query('SELECT * FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
  if (!c || !c.vendor_id) throw err(400, 'Invoices can be submitted once your registration is active');
  return c;
}
/** OUs where the supplier has Oracle sites: the Dorf Ketal locations it can bill. */
async function billable(db: Q, caseId: number) {
  const orgs = (await db.query(`SELECT DISTINCT org_id FROM supplier_oracle_site WHERE case_id=$1 AND vendor_site_id IS NOT NULL`, [caseId])).rows.map(r => r.org_id);
  return (await db.query(`SELECT id, org_id, ou_name, location_code, dashboard_location, dk_gstin, state_code, sez FROM ou_location WHERE active AND org_id = ANY($1) ORDER BY org_id, id`, [orgs])).rows;
}
export async function readFile(body: unknown, maxKey = 'supplier_doc_max_mb') {
  const p = fileBody.safeParse(body);
  if (!p.success) throw err(400, 'Attach the invoice as a PDF, JPG or PNG file');
  const buf = Buffer.from(p.data.base64, 'base64');
  const max = await settingNum(pool, maxKey);
  // v46g point 3: agreements (agreement_doc_max_mb, 30) say what to do with a bigger file
  if (buf.length > max * 1024 * 1024) throw err(400, maxKey === 'agreement_doc_max_mb'
    ? `The file is larger than ${max} MB – split it or save it as a smaller PDF` : `The file is larger than ${max} MB`);
  const magic = buf.subarray(0, 4).toString('hex');
  const ok = p.data.mime === 'application/pdf' ? magic === '25504446' : p.data.mime === 'image/png' ? magic === '89504e47' : magic.startsWith('ffd8ff');
  if (!ok) throw err(400, 'The file content is not a real PDF / JPG / PNG');
  return { ...p.data, buf, sha: createHash('sha256').update(buf).digest('hex') };
}
const asDraft = (d: z.infer<typeof draftBody>, hasDoc: boolean): InvDraft => ({ ...d, invoiceDate: d.invoiceDate || '', origInvoiceDate: d.origInvoiceDate || null, ackDate: d.ackDate || null,
  lines: d.lines.map((l, i) => ({ ...l, lineNo: i + 1 })), hasDoc });

async function history(db: Q, id: number) {
  return (await db.query(`SELECT a.at, COALESCE(u.full_name,'system') AS who, a.action, a.new_value->>'note' AS note FROM audit_event a LEFT JOIN app_user u ON u.id=a.actor_id
                           WHERE a.entity='invoice' AND a.entity_key=$1 ORDER BY a.id`, [String(id)])).rows;
}
async function canSee(req: FastifyRequest, inv: any) {
  if (hasRole(req.user, 'AP_FINANCE', 'CFO')) return true;
  if (Number(inv.requester_id) === me(req) || Number(inv.created_by_dk) === me(req) || await actsFor(me(req), Number(inv.current_approver_id))) return true;
  if ((inv.approval_chain ?? []).some((c: ChainStep) => Number(c.userId) === me(req))) return true;
  if (hasRole(req.user, 'SUPPLIER')) return Number((await pool.query('SELECT app_user_id FROM supplier_case WHERE id=$1', [inv.case_id])).rows[0]?.app_user_id) === me(req);
  // v47g (3.70 point 3): the Tax team, AP Managers and AVP / VP Finance open a bill read-only (e.g. from GSTR-2B) in their units
  if ((req.user?.roles ?? []).some((r: any) => ['GST_TAX', 'AP_MANAGER', 'AVP_FINANCE'].includes(r.role) && (r.orgId == null || Number(r.orgId) === Number(inv.org_id)))) return true;
  return false;
}

/** One invoice as every page shows it. Supplier view leaves out the Oracle coding and internal notes. */
/** v47i (3.79 point 6): suppliers see nothing internal - no lane rates, no routing (approvers), no agreement note, no TDS review.
 *  PO match rows stay: the supplier sees its own PO / GRN match. */
export const supplierChecks = (cs: Check[]) => cs.filter(x => !/lane rate$/.test(String(x.check)) && x.area !== 'Routing'
  && x.check !== 'Agreement / rate card' && !(x.area === 'TDS' && x.owner === 'Finance') && x.area !== 'Customs');   // v48b: customs checks are internal

async function invoiceView(db: Q, id: number, forSupplier = false) {
  const i = (await db.query(`SELECT i.*, c.legal_name, c.supplier_number, c.vendor_id, c.pan AS sup_pan, to_char(i.invoice_date, 'YYYY-MM-DD') AS inv_date_s, r.full_name AS requester, s.gstin AS sup_gstin, s.state_code AS sup_state, s.reg_type,
                                    l.dk_gstin, l.location_code, COALESCE(l.ou_name, o.ou_name) AS ou_name, l.state_code AS dk_state, l.sez,
                                    COALESCE(l.company_segment, o.company_segment) AS company_segment, COALESCE(l.location_segment, o.location_segment) AS location_segment,
                                    COALESCE(l.inv_org_id, o.inv_org_id) AS inv_org_id, COALESCE(l.location_id, o.location_id) AS location_id,
                                    rb.full_name AS raised_by, sc.description AS schedule
                               FROM invoice i JOIN supplier_case c ON c.id=i.case_id LEFT JOIN app_user r ON r.id=COALESCE(i.current_approver_id, i.requester_id)
                               LEFT JOIN supplier_site s ON s.id=i.sup_gst_site_id LEFT JOIN ou_location l ON l.id=i.ou_location_id
                               LEFT JOIN LATERAL (SELECT * FROM ou_location x WHERE x.org_id=i.org_id AND x.active ORDER BY x.id LIMIT 1) o ON true
                               LEFT JOIN app_user rb ON rb.id=i.created_by_dk LEFT JOIN recurring_schedule sc ON sc.id=i.schedule_id WHERE i.id=$1`, [id])).rows[0];
  if (!i) return null;
  const lines = (await db.query('SELECT * FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no', [id])).rows;
  // supplier sees the invoice copy, its supporting documents and what it added later; Dorf Ketal sees everything
  const docs = (await db.query(`SELECT d.id, d.ref, d.kind, d.doc_name, d.note, d.file_name, d.mime, d.size_bytes, d.uploaded_at, u.full_name AS uploaded_by, u.user_type
                                  FROM invoice_doc d LEFT JOIN app_user u ON u.id=d.uploaded_by WHERE d.invoice_id=$1 ORDER BY d.id`, [id])).rows
    .filter(d => !forSupplier || d.kind !== 'LATER' || d.user_type === 'SUPPLIER');
  // payment from the Oracle read-back (V02 / V04): voucher, date, UTR once reconciled (points 20, 21)
  const pays = i.oracle_invoice_id ? (await db.query(`SELECT check_id, check_number, payment_voucher, check_date, amount_paid, payment_method, status, utr, bank_value_date
                                                        FROM ora_payment WHERE invoice_id=$1 AND void_date IS NULL ORDER BY check_date`, [i.oracle_invoice_id])).rows : [];
  const oinv = i.oracle_invoice_id ? (await db.query(`SELECT invoice_num, invoice_amount, amount_paid, amount_remaining, first_due_date, validation_status, payment_status_flag, doc_sequence_value,
                                                             gl_date::text AS gl_date FROM ora_invoice WHERE invoice_id=$1`, [i.oracle_invoice_id])).rows[0] ?? null : null;
  // voucher number and GL date (Mitesh 24-Nov): from the nightly read-back, else read once from Oracle (V01, by invoice id)
  let voucher: string | null = oinv?.doc_sequence_value ?? null; let oraGl: string | null = oinv?.gl_date ?? null;
  if (i.oracle_invoice_id && !voucher && !forSupplier && oracleConfigured()) {
    try {
      const r = await Promise.race([(await oracle()).select(`SELECT doc_sequence_value, TO_CHAR(gl_date,'YYYY-MM-DD') AS gl_date FROM apps.xxdk_ap_portal_inv_v WHERE invoice_id = :i`, { i: Number(i.oracle_invoice_id) }),
        new Promise<any[]>(res => setTimeout(() => res([]), 5000))]);
      if (r[0]) { voucher = r[0].doc_sequence_value != null ? String(r[0].doc_sequence_value) : null; oraGl = r[0].gl_date ?? oraGl;
        await db.query('UPDATE ora_invoice SET doc_sequence_value=$2 WHERE invoice_id=$1', [i.oracle_invoice_id, voucher]); }
    } catch { /* shown as not read yet */ }
  }
  const agr = i.agreement_id ? (await db.query('SELECT agreement_no, title, valid_to FROM agreement WHERE id=$1', [i.agreement_id])).rows[0] : null;
  const base = {
    id: Number(i.id), ref: i.portal_ref, status: i.status, statusLabel: INV_STATUS[i.status], docType: i.doc_type, invoiceNum: i.invoice_num,
    invoiceDate: i.invoice_date, caseId: Number(i.case_id), supplier: i.legal_name, supplierNumber: i.supplier_number, supGstin: i.sup_gstin, supState: i.sup_state, regType: i.reg_type,
    matrixAccounts: forSupplier ? [] : (await db.query(`SELECT DISTINCT m.natural_account FROM approval_matrix m JOIN supplier_case c ON c.supplier_number=m.supplier_number
                                                         WHERE m.status='ACTIVE' AND m.org_id=$1 AND c.id=$2`, [i.org_id, i.case_id])).rows.map(r => String(r.natural_account)),
    dkGstin: i.dk_gstin, location: i.location_code, sez: !!i.sez, ou: i.ou_name, orgId: i.org_id, reverseCharge: i.reverse_charge, irn: i.irn,
    origInvoiceNum: i.orig_invoice_num, origInvoiceDate: i.orig_invoice_date, description: i.description, roundOff: Number(i.round_off),
    taxable: Number(i.taxable_total), gst: Number(i.gst_total), total: Number(i.invoice_total), requester: i.requester, requesterId: i.requester_id ? Number(i.requester_id) : null,
    // v46e point 4: who returned the bill as "not mine", and what AP may do (Dorf Ketal side only)
    routingFix: forSupplier ? undefined : i.routing_fix ?? null,
    // v46e point 18: waiting for the next batch / in a batch
    oracleBatch: forSupplier || i.status !== 'POSTING' ? undefined : i.oracle_step === 'QUEUED' ? { queued: true, nextAt: await nextBatchAt(db) }
      : i.batch_id ? (await db.query(`SELECT group_id, status, import_req, validate_req, invoices FROM oracle_batch WHERE id=$1`, [i.batch_id])).rows[0] ?? null : null, wrongRequester: forSupplier || i.status !== 'ROUTING_FIX' ? undefined : await wrPolicy(db, id),
    agreementId: forSupplier ? undefined : i.agreement_id ?? null,   // v46i: lanes are checked against this agreement
    note: i.note, checks: forSupplier ? supplierChecks(i.checks as Check[] ?? []) : i.checks as Check[], docs, createdAt: i.created_at, oracleInvoiceId: i.oracle_invoice_id ? Number(i.oracle_invoice_id) : null,
    // v46g point 4: the supplier sees the voucher number only once Oracle has validated the invoice
    voucher: forSupplier && oinv?.validation_status !== 'APPROVED' && oinv?.payment_status_flag !== 'Y' ? null : voucher,
    directTax: i.dt_status && !forSupplier ? { status: i.dt_status, review: i.dt_review, at: i.dt_at, form15: i.form15 ?? null } : null, rcmSource: i.rcm_source ?? null,
    // v44 item 14: the supplier also sees the TDS Oracle deducted (shown with the payments)
    tdsApplied: i.oracle_invoice_id && ['IN_ORACLE', 'PAID', 'PART_PAID'].includes(i.status) ? await tdsApplied(Number(i.oracle_invoice_id)) : null, oracleGlDate: oraGl ?? i.gl_date ?? null,
    oracleStatus: i.oracle_status, oracleHolds: i.oracle_holds,
    otv: forSupplier ? undefined : i.otv ?? null, splitOf: i.split_of ? Number(i.split_of) : null, splitPart: i.split_part ?? null,   // v48f rows 9 / 33
    lines: lines.map(l => ({ lineNo: l.line_no, tdsSection: forSupplier ? undefined : l.tds_section ?? null, description: l.description, hsnSac: l.hsn_sac, qty: Number(l.qty), uom: l.uom, rate: Number(l.rate), taxable: Number(l.taxable),
      gstType: l.gst_type, gstRate: Number(l.gst_rate), gstAmount: Number(l.gst_amount),
      poLineLocationId: l.po_line_location_id ? Number(l.po_line_location_id) : null, poLineNum: l.po_line_num ?? null, poShipmentNum: l.po_shipment_num ?? null,
      salesDocNo: l.sales_doc_no, salesDocType: l.sales_doc_type, importRef: l.import_ref, importRefType: l.import_ref_type, containerNo: l.container_no, consignmentNo: l.consignment_no, lrNo: l.lr_no, vehicleNo: l.vehicle_no,
      ewayBill: l.eway_bill, employeeCode: l.employee_code, travellerName: l.traveller_name, period: l.period, reimbursement: l.reimbursement,
      ...(forSupplier ? {} : { laneFrom: l.lane_from, laneTo: l.lane_to, vehicleType: l.vehicle_type, carrier: l.carrier, hazardous: l.hazardous, trips: l.trips != null ? Number(l.trips) : null,
        glAccount: l.gl_account, acctStatus: l.acct_status, acctNote: l.acct_note, blocked: l.blocked, taxRates: l.tax_rate_ids }) })),
    dkInternalRef: i.dk_internal_ref, currency: i.currency, supplierCountry: i.supplier_country, isImport: i.is_import, ackNo: i.ack_no, ackDate: i.ack_date,
    ewayBill: i.eway_bill, readingId: i.reading_id ? Number(i.reading_id) : null, fieldSources: i.field_sources, confirmedFields: i.confirmed_fields, reimbursement: Number(i.reimbursement ?? 0),
    history: await history(db, id),
    supGstSiteId: i.sup_gst_site_id ? Number(i.sup_gst_site_id) : null, ouLocationId: i.ou_location_id,
    chain: forSupplier ? undefined : (i.approval_chain as ChainStep[]).map(c => ({ level: c.level, name: c.name, status: c.status, at: c.at ?? null, note: c.note ?? null, userId: c.userId })),
    currentApproverId: i.current_approver_id ? Number(i.current_approver_id) : null,
    createdById: i.created_by_dk ? Number(i.created_by_dk) : null, kind: i.kind, purpose: i.purpose, poNumber: i.po_number, poHeaderId: i.po_header_id ? Number(i.po_header_id) : null, poStage: i.po_stage ?? null, period: i.period, raisedBy: i.raised_by, schedule: i.schedule,
    msme: i.msme, msmeDue: i.msme_due, lateGst: i.late_gst, confirmDue: i.confirm_due,
    agreement: agr ? { no: agr.agreement_no, title: agr.title, validTo: agr.valid_to } : null,
    oracle: oinv ? { invoiceNum: oinv.invoice_num, amount: Number(oinv.invoice_amount ?? i.invoice_total), paid: Number(oinv.amount_paid ?? 0), remaining: Number(oinv.amount_remaining ?? 0), dueDate: oinv.first_due_date, paymentStatus: oinv.payment_status_flag } : null,
    payments: pays.map(p => ({ checkId: Number(p.check_id), voucher: p.payment_voucher ?? p.check_number, date: p.check_date, amount: Number(p.amount_paid), method: p.payment_method, utr: p.utr, valueDate: p.bank_value_date })),
  };
  // D5 (v43): the supplier sees the debit notes Dorf Ketal raised against this bill once a second AP Finance user approved them
  const deductions = (await db.query(`SELECT invoice_num, dn_reason, purpose, taxable_total, gst_total, invoice_total, status, invoice_date::text AS d FROM invoice
                                       WHERE kind='LD' AND status IN ('AP_REVIEW','POSTING','IN_ORACLE','ORACLE_ERROR')
                                         AND (against_invoice_id=$1 OR ($2::bigint IS NOT NULL AND against_oracle_invoice_id=$2)) ORDER BY id`, [id, i.oracle_invoice_id ?? null])).rows
    .map(r => ({ num: r.invoice_num, date: r.d, reason: ({ LD: 'Liquidated damages', PRICE: 'Price / rate difference', QTY: 'Quantity difference', QUALITY: 'Quality', OTHER: 'Other' } as Record<string, string>)[r.dn_reason ?? 'LD'],
      note: r.purpose, amount: Number(r.taxable_total), gst: Number(r.gst_total), total: Number(r.invoice_total), status: r.status === 'IN_ORACLE' ? 'Booked' : 'Approved' }));
  Object.assign(base, { deductions });
  if (forSupplier) return base;
  const pendingNow = (await pendingWith(db, [id])).get(id) ?? null;   // v47i (3.79 point 6): Dorf Ketal users only
  // LD debit memos (Mitesh 23-Nov): on a bill, the LDs raised against it; on an LD, the invoice it was raised against
  const ldMemos = (await db.query(`SELECT id, portal_ref, invoice_num, taxable_total, status, purpose FROM invoice
                                    WHERE kind='LD' AND (against_invoice_id=$1 OR ($2::bigint IS NOT NULL AND against_oracle_invoice_id=$2)) ORDER BY id`, [id, i.oracle_invoice_id ?? null])).rows
    .map(r => ({ id: Number(r.id), ref: r.portal_ref, num: r.invoice_num, amount: Number(r.taxable_total), status: r.status, reason: r.purpose }));
  const ldAgainst = i.kind === 'LD' ? { mode: i.ld_mode, invoiceId: i.against_invoice_id ? Number(i.against_invoice_id) : null, oracleInvoiceId: i.against_oracle_invoice_id ? Number(i.against_oracle_invoice_id) : null,
    invoiceNum: i.orig_invoice_num, invoiceDate: i.orig_invoice_date } : null;
  Object.assign(base, { ldMemos, ldAgainst, pendingWith: pendingNow });
  // v48b (Decision Log 4.12, checks A-E): the BOE / shipping bills this bill's references point to, Dorf Ketal users only
  if (i.kind === 'NONPO') {
    const cu = await customsForInvoice(db, id).catch((e: any) => ({ applies: true, docs: [], links: [], unmatched: [], stops: [],
      checks: [{ area: 'Customs', check: 'Customs master', result: 'WARN', owner: 'Finance', message: `Not checked now: ${String(e.message).slice(0, 120)}` } as Check] }));
    Object.assign(base, { customs: cu.applies ? cu : null });
    if (cu.checks.length) (base as any).checks = [...((base as any).checks ?? []), ...cu.checks];
  }
  const sites = (await db.query(`SELECT o.vendor_site_id, o.site_code, o.tds_section, o.tds_name FROM supplier_oracle_site o
                                  WHERE o.case_id=$1 AND o.org_id=$2 AND o.vendor_site_id IS NOT NULL ORDER BY (o.gst_site_id = $3) DESC, o.id`, [i.case_id, i.org_id, i.sup_gst_site_id])).rows;
  const emp = i.requester_id ? (await db.query(`SELECT e.* FROM app_user u JOIN employee e ON e.code=u.employee_code WHERE u.id=$1`, [i.requester_id])).rows[0] : null;
  // GL proposal (prototype: other bills take the level-1 approver's cost centre): company and location from the DK GSTIN's
  // location, the rest from the requester's employee master; the natural account is AP's choice
  const mx = i.matrix_id ? (await db.query('SELECT * FROM approval_matrix WHERE id=$1', [i.matrix_id])).rows[0] : null;
  const proposal = mx
    ? [i.company_segment, mx.natural_account, (mx.product === 'BY_PRODUCT' ? nz(emp?.seg_product) : nz(mx.product) ?? nz(emp?.seg_product)) ?? GL_DEFAULTS.product, nz(mx.client) ?? GL_DEFAULTS.client,
       nz(mx.cost_centre) ?? nz(emp?.seg_cost_centre) ?? '', nz(mx.location) ?? i.location_segment, GL_DEFAULTS.intercompany, GL_DEFAULTS.future1, GL_DEFAULTS.future2]
    : [i.company_segment, '', nz(emp?.seg_product) ?? GL_DEFAULTS.product, nz(emp?.seg_client) ?? GL_DEFAULTS.client, nz(emp?.seg_cost_centre) ?? '', i.location_segment,
       GL_DEFAULTS.intercompany, GL_DEFAULTS.future1, GL_DEFAULTS.future2];
  // v42: account per line - employee on the line (travel), product sold from the DK sales document (freight, split by value)
  const lineProposals = i.kind === 'NONPO' ? await proposeAccounts(db, i, lines, mx, emp) : [];
  const dists = (await db.query('SELECT d.line_id, l.line_no, d.dist_no, d.amount, d.gl_account, d.basis FROM invoice_line_dist d JOIN invoice_line l ON l.id=d.line_id WHERE d.invoice_id=$1 ORDER BY l.line_no, d.dist_no', [id])).rows;
  const options = (i.matrix_options ?? []).length ? (await db.query('SELECT id, expense_type, natural_account, approver1_name, approver2_name, approver3_name FROM approval_matrix WHERE id = ANY($1) ORDER BY id', [i.matrix_options])).rows : [];
  const inter = i.sup_state && i.dk_state ? i.sup_state !== i.dk_state || i.sez : false;
  const rates = (await db.query(`SELECT code, meaning, attrs FROM lov_value WHERE set_code='gst_rate' AND enabled AND parent=$1 ORDER BY meaning`, [String(i.org_id)])).rows
    .map(r => ({ id: Number(r.attrs.taxRateId), name: r.meaning, type: r.attrs.type, pct: Number(r.attrs.pct), rcm: !!r.attrs.rcm }));
  // TDS suggestion from the line descriptions (point 13): AP compares it with the TDS on the Oracle site; suggestion only
  const kw = (await db.query(`SELECT value FROM setting WHERE key='tds_keywords'`)).rows[0]?.value ?? {};
  const text = lines.map(l => String(l.description).toLowerCase()).join(' ');
  const tdsHint = Object.entries(kw as Record<string, string[]>).filter(([, words]) => words.some(w => text.includes(w.toLowerCase()))).map(([sec]) => sec);
  const queries = (await db.query(`SELECT q.id, q.ref, q.question, q.answer, q.created_at, q.answered_at, a.full_name AS asked_by, t.full_name AS asked_to, q.asked_to AS asked_to_id
                                     FROM invoice_query q JOIN app_user a ON a.id=q.asked_by JOIN app_user t ON t.id=q.asked_to WHERE q.invoice_id=$1 ORDER BY q.id`, [id])).rows;
  // required documents for the accounts on the lines (or the matrix row), each with whether it is attached (by name or key words)
  const accts = [...new Set([...lines.filter((l: any) => l.gl_account).map((l: any) => String(l.gl_account).split('.')[1]), ...(mx ? [mx.natural_account] : [])])];
  const haveNames = (await db.query(`SELECT doc_name, file_name FROM invoice_doc WHERE invoice_id=$1`, [id])).rows;
  const required = [] as { document: string; level: string; group: string; attached: boolean }[];
  for (const a of accts) for (const r of await requiredDocs(db, a as string))
    if (!required.some(x => x.document === r.document)) required.push({ ...r, attached: haveNames.some(h => docMatches(r.document, h.doc_name) || docMatches(r.document, h.file_name)) });
  // Sec 393 code per Oracle site (D23, P2 item 9): exact Oracle section; 194(C) by PAN 4th character (P / H = individual / HUF);
  // invoices before the effective date (01-Apr-2026) keep the old section
  const map393 = (await db.query(`SELECT oracle_section, payee_type, sec393_code, note, to_char(effective_from,'YYYY-MM-DD') AS eff FROM tds_section_map WHERE status='ACTIVE'`)).rows;
  const norm = (x: string | null) => String(x ?? '').toUpperCase().replace(/\s+/g, '');
  const payee = ['P', 'H'].includes(String(i.sup_pan ?? '').charAt(3).toUpperCase()) ? 'INDIVIDUAL/HUF' : 'OTHERS';
  const sec393 = sites.map(st => {
    const rows = map393.filter(m => norm(m.oracle_section) === norm(st.tds_section));
    const m = rows.find(r => r.payee_type === payee) ?? rows.find(r => r.payee_type === 'ANY');
    const early = m && i.inv_date_s < m.eff;
    return { vendorSiteId: Number(st.vendor_site_id), section: st.tds_section, code: m && !early ? m.sec393_code : null,
      note: !st.tds_section ? 'No TDS section on the site' : !m ? 'Section not in Masters › TDS Sec 393 codes' : early ? `Invoice before ${m.eff}: old section ${st.tds_section}` : m.sec393_code ? (m.payee_type !== 'ANY' ? `${payee === 'OTHERS' ? 'Others' : 'Individual / HUF'} (PAN)` : '') : m.note };
  });
  // v47i (3.78 / 3.79 point 9): the TDS the picked (else the first) Oracle site will deduct, and a check row when the section does not fit the service
  const pickSite = i.vendor_site_id ? Number(i.vendor_site_id) : sites[0] ? Number(sites[0].vendor_site_id) : null;
  const tds = i.kind === 'NONPO' || i.kind === 'ADVANCE' ? await tdsReview(db, { vendorSiteId: pickSite, siteSection: sites.find(st => Number(st.vendor_site_id) === pickSite)?.tds_section ?? null,
    descriptions: lines.map((l: any) => l.description), taxable: Number(i.taxable_total ?? 0), invoiceDate: i.inv_date_s }) : null;
  if (tds?.hint.length && tds.siteSection)
    (base as any).checks = [...((base as any).checks ?? []).filter((c: Check) => c.check !== 'TDS section of the Oracle site'), { area: 'TDS', check: 'TDS section of the Oracle site', owner: 'Finance',
      result: tds.mismatch ? 'WARN' : 'PASS', message: tds.mismatch
        ? `The service looks like ${tds.hint.join(' / ')}, but the Oracle site ${sites.find(st => Number(st.vendor_site_id) === pickSite)?.site_code ?? ''} carries ${tds.siteSection}: pick the site with the right section, or AP confirms it before sending (tax team review)`
        : `${tds.siteSection} on the Oracle site fits the service (${tds.hint.join(' / ')})` } as Check];
  if (tds?.expected?.lowerDeduction && tds.expected.certificateTo && i.inv_date_s > tds.expected.certificateTo)
    (base as any).checks = [...(base as any).checks, { area: 'TDS', check: 'Lower-deduction certificate', owner: 'Finance', result: 'WARN',
      message: `Certificate ${tds.expected.certificate ?? ''} ended ${tds.expected.certificateTo}; the invoice is dated ${i.inv_date_s}: Oracle may deduct the normal rate (tax team review)` } as Check];
  return { ...base, tdsHint, tds, queries: queries.map(q => ({ ...q, asked_to_id: Number(q.asked_to_id) })), requiredDocs: required, sec393,
    vendorSiteId: i.vendor_site_id ? Number(i.vendor_site_id) : null, glDate: i.gl_date, oracleStep: i.oracle_step, oracleLog: i.oracle_log,
    approvedBy: i.approved_by ? Number(i.approved_by) : null, reviewedBy: i.reviewed_by ? Number(i.reviewed_by) : null,
    oracleSites: sites.map(s => ({ vendorSiteId: Number(s.vendor_site_id), siteCode: s.site_code, tds: s.tds_name ?? s.tds_section ?? 'No TDS' })),
    glProposal: proposal, lineProposals, savedParts: dists.map(x => ({ lineNo: x.line_no, distNo: x.dist_no, amount: Number(x.amount), account: x.gl_account, basis: x.basis })), interState: inter, gstRates: rates, invOrg: i.inv_org_id, oracleLocation: i.location_id,
    matrix: mx ? { id: mx.id, expenseType: mx.expense_type, account: mx.natural_account, byProduct: mx.product === 'BY_PRODUCT', source: mx.source } : null,
    matrixOptions: options.map(o => ({ id: o.id, label: `${o.expense_type} · ${o.natural_account} · ${[o.approver1_name, o.approver2_name, o.approver3_name].filter(Boolean).join(' → ')}` })),
    lcm: forSupplier ? [] : await lcmView(i, lines) };
}

/** L1 (v43n, AP only): expected logistics cost in LCM for the bill's DK documents and this supplier, next to the billed taxable value. */
async function lcmView(i: any, lines: any[]) {
  if (!oracleConfigured() || !lines.some((l: any) => l.sales_doc_no)) return [];
  try {
    return await lcmFor(await oracle(), i.vendor_id ? Number(i.vendor_id) : null,
      lines.map((l: any) => ({ lineNo: Number(l.line_no), salesDocNo: l.sales_doc_no, taxable: Number(l.taxable) })));
  } catch (e: any) { return [{ lineNo: 0, docs: [], expected: [], expectedTotal: 0, billed: 0, diff: 0, otherVendors: 0, error: String(e.message).slice(0, 120) }]; }
}

/** A full account the provision and Oracle can use: 9 segments, natural account set, no 0 in product / client / cost centre / location. */
export function accountComplete(acct: string | null | undefined): boolean {
  const s = String(acct ?? '').split('.');
  return s.length === 9 && s.every(x => x.trim() !== '') && zeroSegmentErrors(String(acct)).length === 0;
}

/** At submission (and resubmission) the portal saves its proposed account on every line not yet finalised by AP
 *  (Mitesh 24-Nov 11:21: approvers never see accounting). PENDING when no complete account can be worked out. */
export async function proposeAndSave(db: Q, id: number) {
  const i = (await db.query(`SELECT i.*, COALESCE(l.company_segment, o.company_segment) AS company_segment, COALESCE(l.location_segment, o.location_segment) AS location_segment
                               FROM invoice i LEFT JOIN ou_location l ON l.id=i.ou_location_id
                               LEFT JOIN LATERAL (SELECT * FROM ou_location x WHERE x.org_id=i.org_id AND x.active ORDER BY x.id LIMIT 1) o ON true WHERE i.id=$1`, [id])).rows[0];
  if (!i || i.kind !== 'NONPO') return;
  const lines = (await db.query(`SELECT * FROM invoice_line WHERE invoice_id=$1 AND acct_status <> 'FINAL' ORDER BY line_no`, [id])).rows;
  if (!lines.length) return;
  const mx = i.matrix_id ? (await db.query('SELECT * FROM approval_matrix WHERE id=$1', [i.matrix_id])).rows[0] : null;
  const emp = i.requester_id ? (await db.query(`SELECT e.* FROM app_user u JOIN employee e ON e.code=u.employee_code WHERE u.id=$1`, [i.requester_id])).rows[0] : null;
  const props = await proposeAccounts(db, i, lines, mx, emp);
  // the agreement in force on the bill date: a line that matches an agreed charge takes that charge's account (Mitesh 24-Nov)
  const sup = i.case_id ? (await db.query('SELECT supplier_number FROM supplier_case WHERE id=$1', [i.case_id])).rows[0]?.supplier_number : null;
  const agr = sup && i.invoice_date ? (await db.query(`SELECT id FROM agreement WHERE status='ACTIVE' AND supplier_number=$1 AND org_id=$2 AND valid_from <= $3::date
                                                         AND (valid_to IS NULL OR valid_to >= $3::date) ORDER BY valid_from DESC LIMIT 1`, [sup, i.org_id, i.invoice_date])).rows[0] : null;
  const agrCharges = agr ? (await db.query('SELECT charge, gl_account FROM agreement_charge WHERE agreement_id=$1 AND gl_account IS NOT NULL', [agr.id])).rows : [];
  for (const l of lines) {
    const p = props.find(x => x.lineNo === l.line_no);
    const ca = agrCharges.length ? chargeAccount(agrCharges, l.description) : null;
    if (p && ca && ca.split('.')[0] === String(i.company_segment)) { p.parts = [{ account: ca, amount: Number(l.taxable), basis: 'agreement charge' } as any]; p.notes = [...(p.notes ?? []), 'Account of the agreed charge']; }
    const parts = p?.parts ?? [];
    const ok = parts.length > 0 && parts.every(x => accountComplete(x.account));
    const note = [...(p?.notes ?? []), ...(ok ? [] : [mx ? 'The portal could not build a complete account' : 'No approval matrix row for this supplier / expense: AP codes the account'])].join(' · ').slice(0, 500);
    await db.query('DELETE FROM invoice_line_dist WHERE line_id=$1', [l.id]);
    await db.query(`UPDATE invoice_line SET gl_account=$2, acct_status=$3, acct_note=$4 WHERE id=$1`, [l.id, ok ? parts[0].account : null, ok ? 'PROPOSED' : 'PENDING', note || null]);
    if (ok && parts.length > 1) for (const [k, x] of parts.entries())
      await db.query(`INSERT INTO invoice_line_dist(invoice_id, line_id, dist_no, amount, gl_account, basis) VALUES ($1,$2,$3,$4,$5,$6)`, [id, l.id, k + 1, x.amount, x.account, x.basis ?? null]);
  }
}

/** AP coding check: every segment a valid value, company of the OU, natural account chosen. */
export async function accountErrors(db: Q, acct: string, company: string): Promise<string[]> {
  const seg = String(acct ?? '').split('.');
  if (seg.length !== 9 || seg.some(s => !s)) return ['the account needs all 9 segments'];
  const out: string[] = [];
  if (seg[0] !== company) out.push(`company must be ${company} for this OU`);
  out.push(...zeroSegmentErrors(acct));
  for (let k = 0; k < 9; k++) {
    const ok = (await db.query('SELECT 1 FROM lov_value WHERE set_code=$1 AND code=$2 AND enabled', [SEG_SETS[k], seg[k]])).rowCount;
    const any = (await db.query('SELECT 1 FROM lov_value WHERE set_code=$1 LIMIT 1', [SEG_SETS[k]])).rowCount;
    if (any && !ok) out.push(`${SEG_NAMES[k]} ${seg[k]} is not a valid posting value`);
  }
  return out;
}

// ------------------------------------------------------------------ v46a: PO invoices on the one Submit invoice page (prototype vupload)
/** A PO invoice has no approver and no agreement: those checks are for non-PO bills only. */
const poOnly = (checks: Check[]) => checks.filter(x => !['Routing', 'Agreement'].includes(x.area) && !(x.area === 'Documents' && x.check !== 'Invoice copy'));
async function poPreview(c: any, d: InvDraft, selfId: number | null) {
  const lines = computeLines(d.lines);
  const t = totals(lines, d.roundOff);
  const loc = d.ouLocationId ? (await pool.query('SELECT org_id FROM ou_location WHERE id=$1', [d.ouLocationId])).rows[0] : null;
  const none = { po: null, candidates: {}, links: [] as any[] };
  if (!(d as any).poNumber?.trim()) return { ...none, checks: [{ area: 'PO match', check: 'PO number', result: 'FAIL', message: 'Enter the Dorf Ketal PO number of this invoice', owner: 'Supplier' }] as Check[] };
  if (!loc) return { ...none, checks: [] as Check[] };
  if (!c.vendor_id) return { ...none, checks: [{ area: 'PO match', check: 'PO', result: 'FAIL', message: 'PO invoices can be submitted once your registration is active', owner: 'Supplier' }] as Check[] };
  if (!oracleConfigured()) return { ...none, checks: [{ area: 'PO match', check: 'PO', result: 'FAIL', message: 'The portal cannot reach Oracle just now to check the PO; try again shortly', owner: 'Supplier' }] as Check[] };
  const r = await previewPo(pool, await oracle(), { caseId: Number(c.id), vendorId: Number(c.vendor_id), orgId: Number(loc.org_id), locOrg: Number(loc.org_id), poNumber: String((d as any).poNumber),
    invoiceNum: d.invoiceNum, invoiceDate: d.invoiceDate, billTotal: t.total, selfId,
    lines: d.lines.map((l: any, i: number) => ({ lineNo: i + 1, poLineLocationId: l.poLineLocationId ? Number(l.poLineLocationId) : null, qty: Number(l.qty) || 0, rate: Number(l.rate) || 0,
      taxable: lines[i].taxable, hsnSac: l.hsnSac ?? null, description: l.description, grn: l.grn ?? [] })) });
  return r as { po: any; checks: Check[]; candidates: any; links: any[] };
}

/** v47i: a promise that gives up after ms with a fallback value (the work itself may finish later). */
function withLimit<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: NodeJS.Timeout; p.catch(() => undefined);
  return Promise.race([p, new Promise<T>(res => { t = setTimeout(() => res(fallback), ms); })]).finally(() => clearTimeout(t));
}

export default async function invoiceRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------ Supplier
  app.get('/api/supplier/invoice-setup', { preHandler: requireUser('SUPPLIER') }, async (req) => {
    const c = await supplierOf(req);
    const locs = await billable(pool, Number(c.id));
    const gst = (await pool.query(`SELECT id, reg_type, gstin, state_code, city FROM supplier_site WHERE case_id=$1 ORDER BY id`, [c.id])).rows;
    // Dorf Ketal people the supplier can name: requesters / approvers of those OUs (name and unit only)
    const people = (await pool.query(`SELECT DISTINCT u.id, u.full_name, e.unit, g.org_id FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE'
                                        AND g.role_code IN ('REQUESTER','APPROVER') LEFT JOIN employee e ON e.code=u.employee_code
                                       WHERE u.status='ACTIVE' AND u.user_type <> 'SUPPLIER' ORDER BY u.full_name`)).rows;
    return {
      supplier: c.legal_name, supplierNumber: c.supplier_number,
      gstSites: gst.map(g => ({ id: Number(g.id), label: g.gstin ? `${g.gstin} · ${STATES[g.state_code] ?? g.state_code}${g.city ? ` · ${g.city}` : ''}` : `Unregistered · ${g.city ?? ''}`, regType: g.reg_type, state: g.state_code })),
      locations: locs.map(l => ({ id: l.id, orgId: l.org_id, label: `${l.dk_gstin} · ${l.location_code} (${l.ou_name})`, state: l.state_code, sez: l.sez })),
      // one entry per person (Mitesh 25-Nov: the same person five times, once per OU / role); orgIds = OUs they act for
      people: Object.values(people.reduce((m: Record<string, any>, p) => { const k = String(p.id);
        m[k] = m[k] ?? { id: Number(p.id), name: p.full_name, unit: p.unit, orgIds: [] as (number | null)[] }; m[k].orgIds.push(p.org_id == null ? null : Number(p.org_id)); return m; }, {})),
      docTypes: DOC_TYPES, gstTypes: GST_TYPES, states: STATES,
      // v46e point 4.2: the person on the supplier's last bill that went through cleanly, per Dorf Ketal location,
      // and the people on the supplier's approval-matrix rows per OU (another pick gets a warning)
      usual: Object.fromEntries((await pool.query(`SELECT DISTINCT ON (i.ou_location_id) i.ou_location_id, i.requester_id FROM invoice i
                                                     WHERE i.case_id=$1 AND i.kind='NONPO' AND i.requester_id IS NOT NULL
                                                       AND i.status IN ('AP_REVIEW','POSTING','IN_ORACLE','RELEASED')
                                                       AND NOT EXISTS (SELECT 1 FROM wrong_requester w WHERE w.invoice_id=i.id)
                                                     ORDER BY i.ou_location_id, i.created_at DESC`, [c.id])).rows.map(r => [String(r.ou_location_id), Number(r.requester_id)])),
      matrixPeople: c.supplier_number ? (await pool.query(`SELECT m.org_id, array_agg(DISTINCT u.id) AS ids FROM approval_matrix m
                                          JOIN app_user u ON lower(u.login_id) IN (lower(m.approver1_email), lower(m.approver2_email), lower(m.approver3_email), lower(m.approver4_email), lower(m.approver5_email))
                                         WHERE m.status='ACTIVE' AND m.supplier_number=$1 GROUP BY m.org_id`, [c.supplier_number])).rows
        .reduce((o: Record<string, number[]>, r) => ({ ...o, [String(r.org_id)]: (r.ids as any[]).map(Number) }), {}) : {},
    };
  });

  app.post('/api/supplier/invoices/preview', { preHandler: requireUser('SUPPLIER') }, async (req, reply) => {
    const c = await supplierOf(req);
    const p = draftBody.safeParse((req.body as any)?.draft);
    if (!p.success) return reply.code(400).send({ error: 'Some values are not valid' });
    const d = asDraft(p.data, !!(req.body as any)?.hasDoc || !!(p.data.readingId && await readingOf(Number(c.app_user_id), p.data.readingId)));
    const lines = computeLines(d.lines);
    const selfId = (req.body as any)?.id ? Number((req.body as any).id) : null;
    if (p.data.kind === 'PO') {
      const po = await poPreview(c, d, selfId);
      return { checks: supplierChecks([...poOnly(await invoiceChecks(pool, Number(c.id), d, selfId ?? undefined, { preview: true })), ...po.checks]), lines, totals: totals(lines, d.roundOff), verified: await r4Verified(pool, Number(c.id), d), po: po.po, candidates: po.candidates, links: po.links };
    }
    // v46i (3.42 pt 8): lane-rate checks are for Dorf Ketal only
    return { checks: supplierChecks(await invoiceChecks(pool, Number(c.id), d, (req.body as any)?.id, { preview: true })), lines, totals: totals(lines, d.roundOff), verified: await r4Verified(pool, Number(c.id), d) };
  });

  /** ctx (v42 Indexer): the bill is created for the supplier the indexer linked, from the item's reading. */
  async function saveInvoice(req: FastifyRequest, existing?: any, ctx?: { c: any; reading: any; itemId: number }) {
    const c = ctx ? ctx.c : await supplierOf(req);
    const body = req.body as any;
    const p = draftBody.safeParse(body?.draft);
    if (!p.success) throw err(400, 'Some values are not valid');
    let file = body?.file ? await readFile(body.file) : null;
    // v42: the file the supplier uploaded for reading is the invoice copy (no second upload)
    const reading = ctx ? ctx.reading : p.data.readingId ? await readingOf(me(req), p.data.readingId) : null;
    if (!ctx && p.data.readingId && !reading) throw err(400, 'That reading is not yours');
    if (!file && reading) file = { fileName: reading.file_name, mime: reading.mime, base64: '', buf: reading.content, sha: reading.sha256 } as any;
    // supporting documents (checklist, D35): [{fileName, mime, base64, docName}]
    const supporting: any[] = [];
    for (const x of (Array.isArray(body?.supporting) ? body.supporting : []).slice(0, 10)) supporting.push({ ...(await readFile(x)), docName: String(x.docName ?? 'Supporting document').slice(0, 120) });
    const hasDoc = !!file || (existing && (await pool.query(`SELECT 1 FROM invoice_doc WHERE invoice_id=$1 AND kind='INVOICE'`, [existing.id])).rowCount);
    const kept = existing ? (await pool.query(`SELECT doc_name FROM invoice_doc WHERE invoice_id=$1 AND kind='SUPPORTING'`, [existing.id])).rows.map(r => r.doc_name) : [];
    const d = { ...asDraft(p.data, !!hasDoc), docNames: [...kept, ...supporting.map(x => x.docName)] };
    const locs = await billable(pool, Number(c.id));
    const loc = locs.find(l => l.id === d.ouLocationId);
    if (d.ouLocationId && !loc) throw err(400, 'You have no Oracle site in that Dorf Ketal unit');
    if (p.data.kind === 'PO') return savePoInvoice(req, c, d, loc, file, reading, supporting, existing, body?.saveAs === 'DRAFT', ctx);
    // v47i (3.78 point 3): every slow step of Submit is limited and timed (log SUBMIT_TIMING); mails go after the save
    const t0 = Date.now(); const ms: Record<string, number> = {}; const lap = (k: string) => { ms[k] = Date.now() - t0; };
    const lateRefs: { p?: Promise<Check[]>; submit?: boolean } = { submit: true };
    const checks = await invoiceChecks(pool, Number(c.id), d, existing?.id, { lateRefs }); lap('checks');
    if (checks.some(x => x.result === 'FAIL')) throw Object.assign(err(400, 'Fix the failed checks to submit'), { checks: req.user && hasRole(req.user, 'SUPPLIER') ? supplierChecks(checks) : checks });
    const lines = computeLines(d.lines);
    const t = totals(lines, d.roundOff);
    const f = await invoiceFacts(pool, Number(c.id), d, existing ? (await pool.query(`SELECT to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d FROM invoice WHERE id=$1`, [existing.id])).rows[0].d : undefined);
    // approval & GL matrix (D33): who approves, level by level; notes go to Finance with the checks
    // L2 (v43n): the LCM expense type of this supplier for the bill's DK documents picks the matrix row when several fit
    let lcmTypes: string[] = [];
    try { lcmTypes = await withLimit(lcmExpenseTypes(c.vendor_id ? Number(c.vendor_id) : null, d.lines.flatMap(l => splitNumbers(l.salesDocNo))), 15000, []); } catch { /* Oracle down: the approver picks */ }
    lap('lcm');
    const route = await routeInvoice(pool, loc.org_id, c.supplier_number, t.taxable, d.requesterId ?? null, lcmTypes); lap('route');
    const later: (() => Promise<void>)[] = [];
    for (const n of route.notes) checks.push({ area: 'Routing', check: 'Approval matrix', result: n.result, message: n.message, owner: 'Finance' });
    return tx(async db => {
      let id: number;
      const vals = [d.docType, d.invoiceNum.trim(), d.invoiceDate, d.supGstSiteId, d.ouLocationId, loc.org_id, d.placeOfSupply ?? null, !!d.reverseCharge, d.irn ?? null,
        d.origInvoiceNum ?? null, d.origInvoiceDate ?? null, d.description ?? null, d.roundOff ?? 0, t.taxable, t.gst, t.total, d.requesterId, JSON.stringify(checks)];
      if (existing) {
        id = Number(existing.id);
        await db.query(`UPDATE invoice SET doc_type=$2, invoice_num=$3, invoice_date=$4, sup_gst_site_id=$5, ou_location_id=$6, org_id=$7, place_of_supply=$8, reverse_charge=$9,
                          irn=$10, orig_invoice_num=$11, orig_invoice_date=$12, description=$13, round_off=$14, taxable_total=$15, gst_total=$16, invoice_total=$17,
                          requester_id=$18, checks=$19, status='PENDING_APPROVAL', note=NULL, updated_at=now() WHERE id=$1`, [id, ...vals]);
        // v46i (3.42 pt 8): the lane Dorf Ketal confirmed stays on a line the supplier sends again (the supplier never sees it)
        const lanes = new Map((await db.query(`SELECT line_no, lane_from, lane_to, vehicle_type, carrier, hazardous, trips FROM invoice_line WHERE invoice_id=$1`, [id])).rows.map(r => [Number(r.line_no), r]));
        for (const l of lines as any[]) { const o = lanes.get(Number(l.lineNo)); if (o && !l.laneFrom && !l.laneTo) Object.assign(l, { laneFrom: o.lane_from, laneTo: o.lane_to, vehicleType: o.vehicle_type, carrier: o.carrier, hazardous: o.hazardous, trips: o.trips }); }
        await db.query('DELETE FROM invoice_line WHERE invoice_id=$1', [id]);
      } else {
        id = Number((await db.query(`INSERT INTO invoice(portal_ref, case_id, submitted_by, doc_type, invoice_num, invoice_date, sup_gst_site_id, ou_location_id, org_id, place_of_supply,
                          reverse_charge, irn, orig_invoice_num, orig_invoice_date, description, round_off, taxable_total, gst_total, invoice_total, requester_id, checks)
                          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING id`,
          [String((await db.query(`SELECT next_ref('IN') AS r`)).rows[0].r), c.id, me(req), ...vals])).rows[0].id);
      }
      // v42 header fields
      const reimb = lines.filter(l => l.reimbursement).reduce((a, l) => a + l.taxable, 0);
      await db.query(`UPDATE invoice SET po_number=$2, dk_internal_ref=$3, currency=COALESCE($4,'INR'), supplier_country=$5, ack_no=$6, ack_date=$7, eway_bill=$8,
                        reading_id=$9, field_sources=$10, confirmed_fields=$11, reimbursement=$12,
                        -- import only for a foreign supplier: no Indian GSTIN on the bill and a foreign currency or country
                        -- (Mitesh 25-Nov: a domestic Wowtruck bill went to Direct Tax because the reading gave a non-India "country")
                        is_import = (NOT EXISTS (SELECT 1 FROM supplier_site s WHERE s.id = invoice.sup_gst_site_id AND s.gstin IS NOT NULL)
                                     AND (COALESCE($4,'INR') <> 'INR' OR COALESCE(upper($5),'INDIA') NOT IN ('INDIA','IN','BHARAT')))
                                    OR EXISTS (SELECT 1 FROM supplier_case k WHERE k.id = invoice.case_id AND k.data->>'domestic' = 'Import') WHERE id=$1`,
        [id, d.poNumber ?? null, d.dkInternalRef ?? null, d.currency || null, d.supplierCountry ?? null, d.ackNo ?? null, d.ackDate || null, d.ewayBill ?? null,
         reading ? reading.id : null, JSON.stringify(d.fieldSources ?? {}), JSON.stringify(d.confirmedFields ?? []), reimb]);
      if (ctx) {
        await db.query(`UPDATE invoice SET source='EMAIL', index_item_id=$2 WHERE id=$1`, [id, ctx.itemId]);
        await db.query(`UPDATE index_item SET status='SENT', invoice_id=$2, case_id=$3, indexed_by=$4, indexed_at=now() WHERE id=$1`, [ctx.itemId, id, c.id, me(req)]);
        await audit(db, { actorId: me(req), action: 'INDEX_ITEM_SENT', entity: 'index_item', entityKey: String(ctx.itemId), newValue: { invoiceId: id } });
      }
      for (const l of lines)
        await db.query(`INSERT INTO invoice_line(invoice_id, line_no, description, hsn_sac, qty, uom, rate, taxable, gst_type, gst_rate, gst_amount,
                          sales_doc_no, sales_doc_type, import_ref, import_ref_type, lr_no, vehicle_no, eway_bill, employee_code, traveller_name, period, reimbursement, container_no, consignment_no,
                          lane_from, lane_to, vehicle_type, carrier, hazardous, trips)
                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)`,
          [id, l.lineNo, l.description, l.hsnSac ?? null, l.qty, l.uom ?? null, l.rate, l.taxable, l.gstType, l.gstRate, l.gstAmount,
           l.salesDocNo || null, l.salesDocType || null, l.importRef || null, l.importRefType || null, l.lrNo || null, l.vehicleNo || null, l.ewayBill || null,
           l.employeeCode ? l.employeeCode.toUpperCase() : null, l.travellerName || null, l.period || null, !!l.reimbursement, (l as any).containerNo || null, (l as any).consignmentNo || null,
           l.laneFrom || null, l.laneTo || null, l.vehicleType || null, l.carrier || null, l.hazardous ?? null, l.trips ?? null]);
      if (file) {
        if (existing) await db.query('DELETE FROM invoice_doc WHERE invoice_id=$1', [id]);
        await db.query(`INSERT INTO invoice_doc(invoice_id, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [id, file.fileName, file.mime, file.buf.length, file.sha, file.buf, me(req)]);
      }
      for (const x of supporting)
        await db.query(`INSERT INTO invoice_doc(invoice_id, kind, doc_name, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,'SUPPORTING',$2,$3,$4,$5,$6,$7,$8)`,
          [id, x.docName, x.fileName, x.mime, x.buf.length, x.sha, x.buf, me(req)]);
      // v47e (3.68 point 4): a required document ticked "shown on the invoice itself" is recorded as part of the invoice file, with who ticked it
      { const f = (await db.query(`SELECT file_name, mime, size_bytes, sha256, content FROM invoice_doc WHERE invoice_id=$1 AND kind='INVOICE' ORDER BY id LIMIT 1`, [id])).rows[0];
        const have = (await db.query(`SELECT doc_name FROM invoice_doc WHERE invoice_id=$1 AND kind <> 'INVOICE'`, [id])).rows.map(r => r.doc_name);
        const who = (await db.query(`SELECT full_name FROM app_user WHERE id=$1`, [me(req)])).rows[0]?.full_name ?? 'the sender';
        if (f) for (const dn of [...new Set(((d as any).docsOnInvoice ?? []) as string[])].filter(x => x && !have.includes(x)))
          await db.query(`INSERT INTO invoice_doc(invoice_id, kind, doc_name, note, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,'SUPPORTING',$2,$3,$4,$5,$6,$7,$8,$9)`,
            [id, dn, `Shown on the invoice itself (ticked by ${who})`, f.file_name, f.mime, f.size_bytes, f.sha256, f.content, me(req)]); }
      // D12: a late-GST document first waits for the supplier to accept it without GST
      const days = Number((await db.query(`SELECT value FROM setting WHERE key='late_gst_reply_days'`)).rows[0]?.value ?? 2);
      await db.query(`UPDATE invoice SET matrix_id=$2, matrix_options=$3, approval_chain=$4, approval_level=1, current_approver_id=$5,
                        msme=$6, msme_due=$7, late_gst=$8, agreement_id=$9, status=$10, confirm_due=$11, confirm_reminded=false WHERE id=$1`,
        [id, route.matrixId, route.options, JSON.stringify(route.chain), route.current, f.msme, f.msmeDue, f.lateGst, f.agreement?.id ?? null,
         f.lateGst ? 'SUPPLIER_CONFIRM' : 'PENDING_APPROVAL', f.lateGst ? new Date(Date.now() + days * 86_400_000).toISOString() : null]);
      await proposeAndSave(db, id);
      // v44 item 8: Micro / Small in the portal but not in Oracle's MSME field -> a master update task for Amar Varma; the bill carries on (45-day clock)
      if (f.msme && !f.udyam) await msmeCheck(db, Number(c.id), id).catch(e => req.log.warn(e, 'MSME check against Oracle failed'));
      if (f.udyam) await msmeFromInvoice(db, Number(c.id), id, f.udyam).catch(e => req.log.warn(e, 'MSME task from the Udyam number failed'));
      // foreign supplier: Direct Tax reviews the TDS as soon as the invoice is submitted (decision 10o, for Direct Tax review)
      // foreign supplier of SERVICES only (Mitesh 25-Nov, confirmed with the DT team): a line with a SAC (99…) or no HSN at all;
      // a bill whose every line carries a goods HSN does not go to Direct Tax
      const imp = (await db.query(`SELECT i.is_import AND EXISTS (SELECT 1 FROM invoice_line l WHERE l.invoice_id=i.id AND NOT l.reimbursement
                                        AND (COALESCE(l.hsn_sac,'') = '' OR l.hsn_sac LIKE '99%')) AS imp FROM invoice i WHERE i.id=$1`, [id])).rows[0]?.imp;
      if (imp) {
        await db.query(`UPDATE invoice SET dt_status='PENDING', dt_review=NULL, dt_by=NULL, dt_at=NULL WHERE id=$1`, [id]);
        for (const u of (await db.query(`SELECT DISTINCT u.login_id FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code='DIRECT_TAX' WHERE u.status='ACTIVE'`)).rows)
          later.push(async () => sendMail(pool, u.login_id, `Direct Tax review: ${c.legal_name} ${d.invoiceNum}`, `A foreign-supplier invoice waits for your TDS review (section, rate, treaty / TRC / Form 10F):\n\n${await billTable(pool, [id], true)}\n\nPlease review it in the AP Portal › Invoices › Direct Tax review.`));   // v48d (4.19 E40: bill table with currency)
      }
      if (f.lateGst) {
        await audit(db, { actorId: null, action: 'INVOICE_LATE_GST_HELD', entity: 'invoice', entityKey: String(id), newValue: { due: days } });
        return id;
      }
      await audit(db, { actorId: me(req), action: existing ? 'INVOICE_RESUBMITTED' : 'INVOICE_SUBMITTED', entity: 'invoice', entityKey: String(id),
        newValue: { invoiceNum: d.invoiceNum, total: t.total, warnings: checks.filter(x => x.result === 'WARN').length }, ip: req.ip });
      const r = (await db.query('SELECT login_id, full_name FROM app_user WHERE id=$1', [route.current])).rows[0];
      // v48d (4.19 E28: the bill table – Sr. No., portal reference number, invoice number, date, amount, supplier)
      if (r) later.push(async () => sendMail(pool, r.login_id, `Invoice to approve: ${c.legal_name} ${d.invoiceNum}`,
        `${c.legal_name} has submitted the invoice below. You are its approver (approval matrix).\n\n${await billTable(pool, [id])}\n\nPlease approve it in the AP Portal › Approvals › My approvals.`));
      return id;
    }).then(id => {
      lap('saved');
      req.log[ms.saved > 15000 ? 'warn' : 'info']({ invoiceId: id, ms }, 'SUBMIT_TIMING');
      void Promise.allSettled(later.map(f => f()));        // the approver mail after the save: a slow relay no longer holds Submit
      if (lateRefs.p) addLateRefs(id, lateRefs.p, req.log);
      return id;
    });
  }
  /** v47i (3.78 point 3): DK reference results that came after Submit replace the "still being checked" row on the bill. */
  function addLateRefs(id: number, p: Promise<Check[]>, log: any) {
    p.then(async rs => {
      await pool.query(`UPDATE invoice SET checks = COALESCE((SELECT jsonb_agg(c) FROM jsonb_array_elements(checks) c WHERE c->>'area' <> 'DK references'), '[]'::jsonb) || $2::jsonb
                         WHERE id=$1`, [id, JSON.stringify(rs)]);
      await audit(pool, { actorId: null, action: 'INVOICE_REFS_CHECKED_LATE', entity: 'invoice', entityKey: String(id), newValue: { checks: rs.length, warnings: rs.filter(x => x.result === 'WARN').length } });
    }).catch(e => log.warn({ invoiceId: id, err: String(e) }, 'late DK reference check failed'));
  }
  /** v46a: a PO invoice. No approver (prototype "PO invoice: AP Finance release"); straight to AP review, or a draft while a line has no GRN (3.24 Q1). */
  async function savePoInvoice(req: FastifyRequest, c: any, d: InvDraft, loc: any, file: any, reading: any, supporting: any[], existing: any, asDraft: boolean,
                               ctx?: { c: any; reading: any; itemId: number }) {
    const pv = await poPreview(c, d, existing?.id ? Number(existing.id) : null);
    const checks: Check[] = [...poOnly(await invoiceChecks(pool, Number(c.id), d, existing?.id)), ...pv.checks];
    if (!pv.po) throw Object.assign(err(400, 'Enter the number of an open PO of yours in this Dorf Ketal unit'), { checks });
    const grnFail = (x: Check) => x.area === 'PO match' && x.check === 'GRN created and linked';
    const fails = checks.filter(x => x.result === 'FAIL');
    if (asDraft) {
      const hard = fails.filter(x => x.area === 'Duplicates' || (x.area === 'Header' && /Invoice (number|date)/.test(x.check)) || x.check === 'Dorf Ketal GSTIN on the invoice' || x.area === 'Reading');
      if (hard.length) throw Object.assign(err(400, 'Fix the failed checks to save the draft'), { checks });
    } else if (fails.length) {
      // v46g point 10b / 12: a PO under revision - only Save
      if (fails.some(x => (x as any).saveOnly)) throw Object.assign(err(400, REVISION_MSG), { checks });
      throw Object.assign(err(400, fails.some(grnFail) && fails.every(x => grnFail(x) || x.area === 'Documents')
        ? 'A line has no GRN yet: save the invoice as a draft; you can submit once Dorf Ketal has created the GRN' : 'Fix the failed checks to submit'), { checks });
    }
    const lines = computeLines(d.lines);
    const t = totals(lines, d.roundOff);
    const f = await invoiceFacts(pool, Number(c.id), d);
    const ora = await oracle();
    const id = await tx(async db => {
      let id: number;
      const vals = [d.docType, d.invoiceNum.trim(), d.invoiceDate, d.supGstSiteId, d.ouLocationId, loc.org_id, d.placeOfSupply ?? null, !!d.reverseCharge, d.irn ?? null,
        d.description ?? null, d.roundOff ?? 0, t.taxable, t.gst, t.total, JSON.stringify(checks), asDraft ? 'DRAFT' : 'AP_REVIEW', pv.po.poHeaderId, pv.po.poNumber];
      if (existing) {
        id = Number(existing.id);
        await db.query(`UPDATE invoice SET doc_type=$2, invoice_num=$3, invoice_date=$4, sup_gst_site_id=$5, ou_location_id=$6, org_id=$7, place_of_supply=$8, reverse_charge=$9,
                          irn=$10, description=$11, round_off=$12, taxable_total=$13, gst_total=$14, invoice_total=$15, checks=$16, status=$17, po_header_id=$18, po_number=$19,
                          kind='PO', note=NULL, po_stage=NULL, updated_at=now() WHERE id=$1`, [id, ...vals]);
        await db.query('DELETE FROM invoice_line WHERE invoice_id=$1', [id]);
      } else {
        id = Number((await db.query(`INSERT INTO invoice(portal_ref, case_id, submitted_by, kind, doc_type, invoice_num, invoice_date, sup_gst_site_id, ou_location_id, org_id, place_of_supply,
                          reverse_charge, irn, description, round_off, taxable_total, gst_total, invoice_total, checks, status, po_header_id, po_number)
                          VALUES ($1,$2,$3,'PO',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING id`,
          [String((await db.query(`SELECT next_ref('IN') AS r`)).rows[0].r), c.id, me(req), ...vals])).rows[0].id);
      }
      await db.query(`UPDATE invoice SET currency=COALESCE($2,'INR'), supplier_country=$3, ack_no=$4, ack_date=$5, eway_bill=$6, reading_id=$7, field_sources=$8, confirmed_fields=$9,
                        msme=$10, msme_due=$11, vendor_site_id=(SELECT MAX(o.vendor_site_id) FROM supplier_oracle_site o WHERE o.case_id=invoice.case_id AND o.org_id=invoice.org_id AND o.gst_site_id=invoice.sup_gst_site_id),
                        is_import = (NOT EXISTS (SELECT 1 FROM supplier_site s WHERE s.id = invoice.sup_gst_site_id AND s.gstin IS NOT NULL) AND COALESCE($2,'INR') <> 'INR')
                                    OR EXISTS (SELECT 1 FROM supplier_case k WHERE k.id = invoice.case_id AND k.data->>'domestic' = 'Import') WHERE id=$1`,
        [id, (d as any).currency || null, (d as any).supplierCountry ?? null, (d as any).ackNo ?? null, (d as any).ackDate || null, (d as any).ewayBill ?? null,
         reading ? reading.id : null, JSON.stringify((d as any).fieldSources ?? {}), JSON.stringify((d as any).confirmedFields ?? []), f.msme, f.msmeDue]);
      // v46g point 10b: saved while the PO is under revision - the supplier is e-mailed when the PO is approved again
      await db.query(`UPDATE invoice SET po_rev_wait=$2 WHERE id=$1`, [id, !!(asDraft && pv.po?.underRevision)]);
      if (ctx) {
        await db.query(`UPDATE invoice SET source='EMAIL', index_item_id=$2 WHERE id=$1`, [id, ctx.itemId]);
        await db.query(`UPDATE index_item SET status='SENT', invoice_id=$2, case_id=$3, indexed_by=$4, indexed_at=now() WHERE id=$1`, [ctx.itemId, id, c.id, me(req)]);
      }
      for (const l of lines) {
        const pl = pv.po.lines.find((x: any) => x.poLineLocationId === Number((l as any).poLineLocationId));
        await db.query(`INSERT INTO invoice_line(invoice_id, line_no, description, hsn_sac, qty, uom, rate, taxable, gst_type, gst_rate, gst_amount, po_line_location_id, po_line_num, po_shipment_num)
                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [id, l.lineNo, l.description, l.hsnSac ?? null, l.qty, l.uom ?? null, l.rate, l.taxable, l.gstType, l.gstRate, l.gstAmount,
           pl ? pl.poLineLocationId : null, pl ? pl.lineNum : null, pl ? pl.shipmentNum : null]);
      }
      if (file) {
        if (existing) await db.query(`UPDATE invoice_doc SET kind='SUPPORTING', doc_name='Earlier copy' WHERE invoice_id=$1 AND kind='INVOICE'`, [id]);
        await db.query(`INSERT INTO invoice_doc(invoice_id, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [id, file.fileName, file.mime, file.buf.length, file.sha, file.buf, me(req)]);
      }
      for (const x of supporting)
        await db.query(`INSERT INTO invoice_doc(invoice_id, kind, doc_name, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,'SUPPORTING',$2,$3,$4,$5,$6,$7,$8)`,
          [id, x.docName, x.fileName, x.mime, x.buf.length, x.sha, x.buf, me(req)]);
      // v47e (3.68 point 4): a required document ticked "shown on the invoice itself" is recorded as part of the invoice file, with who ticked it
      { const f = (await db.query(`SELECT file_name, mime, size_bytes, sha256, content FROM invoice_doc WHERE invoice_id=$1 AND kind='INVOICE' ORDER BY id LIMIT 1`, [id])).rows[0];
        const have = (await db.query(`SELECT doc_name FROM invoice_doc WHERE invoice_id=$1 AND kind <> 'INVOICE'`, [id])).rows.map(r => r.doc_name);
        const who = (await db.query(`SELECT full_name FROM app_user WHERE id=$1`, [me(req)])).rows[0]?.full_name ?? 'the sender';
        if (f) for (const dn of [...new Set(((d as any).docsOnInvoice ?? []) as string[])].filter(x => x && !have.includes(x)))
          await db.query(`INSERT INTO invoice_doc(invoice_id, kind, doc_name, note, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,'SUPPORTING',$2,$3,$4,$5,$6,$7,$8,$9)`,
            [id, dn, `Shown on the invoice itself (ticked by ${who})`, f.file_name, f.mime, f.size_bytes, f.sha256, f.content, me(req)]); }
      const inv = (await db.query('SELECT * FROM invoice WHERE id=$1', [id])).rows[0];
      const picks: Record<number, any[]> = {};
      d.lines.forEach((l: any, i: number) => { if (l.grn?.length) picks[i + 1] = l.grn; });
      const missing = await linkGrns(db, ora, inv, picks, me(req));
      if (!asDraft && missing.length) throw err(400, `No GRN yet for line ${missing.join(', ')}: save the invoice as a draft`);
      await audit(db, { actorId: me(req), action: asDraft ? 'PO_BILL_DRAFT' : existing ? 'INVOICE_RESUBMITTED' : 'INVOICE_SUBMITTED', entity: 'invoice', entityKey: String(id),
        newValue: { po: pv.po.poNumber, invoiceNum: d.invoiceNum, total: t.total, missing, warnings: checks.filter(x => x.result === 'WARN').length }, ip: req.ip });
      return id;
    });
    if (!asDraft) { await syncErs(pool, ora, id); await runChecks(pool, ora, id, me(req)); await poEvaluate(pool, id, me(req)); }
    return id;
  }
  indexerRoutes(app, { saveInvoice, billable, invoiceView: (id: number) => invoiceView(pool, id, true),
    preview: async (caseId: number, body: any) => {
      const p = draftBody.safeParse(body?.draft);
      if (!p.success) throw Object.assign(new Error('Some values are not valid'), { statusCode: 400 });
      const d = asDraft(p.data, true);
      const lines = computeLines(d.lines);
      return { checks: await invoiceChecks(pool, caseId, d, undefined, { preview: true }), lines, totals: totals(lines, d.roundOff), verified: await r4Verified(pool, caseId, d) };
    } });
  app.post('/api/supplier/invoices', { preHandler: requireUser('SUPPLIER'), bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    try { const id = await saveInvoice(req); return invoiceView(pool, id, true); }
    catch (e: any) { if (e.checks) return reply.code(400).send({ error: e.message, checks: e.checks }); throw e; }
  });
  app.put('/api/supplier/invoices/:id', { preHandler: requireUser('SUPPLIER'), bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const c = await supplierOf(req);
    const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1 AND case_id=$2', [Number((req.params as any).id), c.id])).rows[0];
    if (!inv) return reply.code(404).send({ error: 'Not found' });
    if (inv.status !== 'QUERY' && !(inv.status === 'DRAFT' && inv.kind === 'PO')) return reply.code(400).send({ error: 'Only an invoice with a query (or a PO invoice draft) can be changed' });
    try { await saveInvoice(req, inv); return invoiceView(pool, Number(inv.id), true); }
    catch (e: any) { if (e.checks) return reply.code(400).send({ error: e.message, checks: e.checks }); throw e; }
  });
  app.post('/api/supplier/invoices/:id/withdraw', { preHandler: requireUser('SUPPLIER') }, async (req, reply) => {
    const c = await supplierOf(req);
    const r = await pool.query(`UPDATE invoice SET status='CANCELLED', updated_at=now() WHERE id=$1 AND case_id=$2 AND status IN ('PENDING_APPROVAL','QUERY','DRAFT') RETURNING id`, [Number((req.params as any).id), c.id]);
    if (!r.rowCount) return reply.code(400).send({ error: 'Only an invoice not yet approved can be withdrawn' });
    await audit(pool, { actorId: me(req), action: 'INVOICE_WITHDRAWN', entity: 'invoice', entityKey: String(r.rows[0].id), ip: req.ip });
    return invoiceView(pool, Number(r.rows[0].id), true);
  });
  app.get('/api/supplier/invoices', { preHandler: requireUser('SUPPLIER') }, async (req) => {
    const c = (await pool.query('SELECT id FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
    if (!c) return [];
    return (await pool.query(`SELECT i.id, i.portal_ref, i.doc_type, i.invoice_num, i.invoice_date, i.invoice_total, i.status, i.note, i.oracle_invoice_id, i.created_at, l.location_code, i.confirm_due, i.msme_due,
                                       i.kind, i.po_number, i.po_stage
                                FROM invoice i LEFT JOIN ou_location l ON l.id=i.ou_location_id WHERE i.case_id=$1 AND i.kind IN ('NONPO','PO') ORDER BY i.id DESC`, [c.id])).rows
      .map(r => ({ ...r, id: Number(r.id), total: Number(r.invoice_total),
        statusLabel: r.status === 'IN_ORACLE' ? 'Accepted by Dorf Ketal' : r.status === 'DRAFT' ? 'Draft (waiting for the GRN)' : r.kind === 'PO' && r.status === 'AP_REVIEW' ? 'With Dorf Ketal AP (PO match)' : INV_STATUS[r.status] }));
  });
  app.get('/api/supplier/invoices/:id', { preHandler: requireUser('SUPPLIER') }, async (req, reply) => {
    const c = await supplierOf(req).catch(() => null);
    const inv = c && (await pool.query(`SELECT id FROM invoice WHERE id=$1 AND case_id=$2 AND kind IN ('NONPO','PO')`, [Number((req.params as any).id), c.id])).rows[0];
    if (!inv) return reply.code(404).send({ error: 'Not found' });
    return invoiceView(pool, Number(inv.id), true);
  });

  // invoice copy: supplier (own), the named approver, AP Finance / CFO
  app.get('/api/invoices/docs/:docId', { preHandler: requireUser() }, async (req, reply) => {
    const d = (await pool.query('SELECT d.*, i.case_id, i.requester_id, i.org_id, i.created_by_dk, i.current_approver_id, i.approval_chain FROM invoice_doc d JOIN invoice i ON i.id=d.invoice_id WHERE d.id=$1', [Number((req.params as any).docId)])).rows[0];
    if (!d || !(await canSee(req, d))) return reply.code(404).send({ error: 'Not found' });
    return reply.header('X-Frame-Options', 'SAMEORIGIN').header('Content-Type', d.mime).header('Content-Disposition', `inline; filename="${String(d.file_name).replace(/[^\w.\- ]/g, '_')}"`).send(d.content);
  });

  // ------------------------------------------------------------ Dorf Ketal
  app.get('/api/invoices', { preHandler: requireUser('AP_FINANCE', 'CFO', 'APPROVER', 'REQUESTER', 'AP_MANAGER', 'AVP_FINANCE') }, async (req) => {
    const q = req.query as { scope?: string; status?: string; q?: string; from?: string; to?: string; kind?: string; msme?: string;
      ref?: string; vendor?: string; location?: string; org?: string; expense?: string; matching?: string; approver?: string; due?: string };
    const fin = hasRole(req.user, 'AP_FINANCE', 'CFO');
    const where: string[] = []; const args: unknown[] = [];
    const arg = (v: unknown) => { args.push(v); return `$${args.length}`; };
    if (q.scope === 'approvals') { const m = arg(me(req)); where.push(`(i.current_approver_id=${m} OR i.current_approver_id IN (${DELEGATORS.replace('$X', m)})) AND i.status='PENDING_APPROVAL'`); }
    else if (q.scope === 'approved') where.push(`i.approval_chain @> ${arg(JSON.stringify([{ by: me(req), status: 'APPROVED' }]))}::jsonb`);
    else if (!fin) where.push(`(i.requester_id=${arg(me(req))} OR i.current_approver_id=$${args.length} OR i.approval_chain @> ${arg(JSON.stringify([{ userId: me(req) }]))}::jsonb)`);
    // v46a: a released PO bill comes back to AP when the ERS invoice is to be keyed
    else if (q.scope === 'ap') where.push(`(i.status IN ('AP_REVIEW','ORACLE_ERROR','ROUTING_FIX') OR (i.kind='PO' AND i.status='RELEASED' AND i.po_stage='AP_TO_KEY') OR (i.kind='LD' AND i.status='PENDING_APPROVAL' AND i.created_by_dk <> ${arg(me(req))}))`);
    if (q.kind) where.push(`i.kind=${arg(q.kind)}`);
    // MSME 45-day (D22): MSME bills not yet fully paid in Oracle
    if (q.msme === 'due') where.push(`i.msme AND i.status NOT IN ('REJECTED','CANCELLED') AND NOT EXISTS (SELECT 1 FROM ora_invoice o WHERE o.invoice_id=i.oracle_invoice_id AND o.payment_status_flag='Y')`);
    if (fin && q.scope !== 'approvals' && q.scope !== 'approved') {
      const orgs = req.user!.roles.filter(r => ['AP_FINANCE', 'CFO'].includes(r.role)).map(r => r.orgId);
      if (!orgs.includes(null)) where.push(`i.org_id = ANY(${arg(orgs)})`);
    }
    if (q.status) where.push(`i.status=${arg(q.status)}`);
    if (q.from) where.push(`i.invoice_date >= ${arg(q.from)}`);
    if (q.to) where.push(`i.invoice_date <= ${arg(q.to)}`);
    if (q.q) where.push(`(i.invoice_num ILIKE ${arg('%' + q.q + '%')} OR c.legal_name ILIKE $${args.length} OR i.portal_ref ILIKE $${args.length} OR i.former_ref ILIKE $${args.length} OR c.supplier_number = ${arg(q.q.trim())})`);
    // prototype Bills filters (v41)
    if (q.ref) where.push(`(i.portal_ref ILIKE ${arg('%' + q.ref + '%')} OR i.former_ref ILIKE $${args.length} OR i.invoice_num ILIKE $${args.length})`);
    if (q.vendor) where.push(`(c.legal_name ILIKE ${arg('%' + q.vendor + '%')} OR c.supplier_number = ${arg(q.vendor.trim())})`);
    if (q.location) where.push(`l.dashboard_location = ${arg(q.location)}`);
    if (q.org) where.push(`i.org_id = ${arg(Number(q.org))}`);
    if (q.expense) where.push(`m.expense_type = ${arg(q.expense)}`);
    if (q.approver) where.push(`(i.current_approver_id = ${arg(Number(q.approver))} OR i.approval_chain @> ${arg(JSON.stringify([{ userId: Number(q.approver) }]))}::jsonb)`);
    if (q.matching === 'REVIEW_REQUIRED') where.push(`i.kind='PO' AND i.status='AP_REVIEW' AND COALESCE(i.po_stage,'CHECKS') <> 'READY'`);
    else if (q.matching === 'PO_MATCHED') where.push(`i.kind='PO' AND (i.po_stage='READY' OR i.status IN ('RELEASED','IN_ORACLE'))`);
    else if (q.matching === 'NO_PO') where.push(`i.kind <> 'PO' AND i.po_number IS NULL AND i.agreement_id IS NULL`);
    else if (q.matching === 'AGREEMENT') where.push('i.agreement_id IS NOT NULL'); else if (q.matching === 'NONE') where.push('i.agreement_id IS NULL AND i.po_number IS NULL');
    else if (q.matching === 'EXCEPTION') where.push(`EXISTS (SELECT 1 FROM jsonb_array_elements(i.checks) x WHERE x->>'result' IN ('FAIL','WARN') AND x->>'area' ILIKE 'agreement%' AND x->>'check' <> 'Agreement / rate card')`);
    if (q.due === 'overdue') where.push(`COALESCE(o.first_due_date, i.msme_due) < CURRENT_DATE AND COALESCE(o.payment_status_flag,'N') <> 'Y' AND i.status NOT IN ('REJECTED','CANCELLED')`);
    else if (q.due === 'week') where.push(`COALESCE(o.first_due_date, i.msme_due) BETWEEN CURRENT_DATE AND CURRENT_DATE + 7 AND COALESCE(o.payment_status_flag,'N') <> 'Y'`);
    else if (q.due === 'msme') where.push(`i.msme AND COALESCE(o.payment_status_flag,'N') <> 'Y' AND i.status NOT IN ('REJECTED','CANCELLED')`);
    const list = (await pool.query(`SELECT i.id, i.portal_ref, i.doc_type, i.invoice_num, i.invoice_date, i.invoice_total, i.status, i.org_id, i.created_at, i.oracle_invoice_id,
                                     c.legal_name AS supplier, c.supplier_number, l.location_code, l.dashboard_location, COALESCE(ca.full_name, r.full_name) AS requester, i.kind, i.msme, i.msme_due,
                                     i.po_number, i.po_stage, g.agreement_no, m.expense_type,
                                     (SELECT count(*) FROM po_check pc WHERE pc.invoice_id=i.id AND pc.active AND pc.result IN ('WARN','FAIL') AND pc.decision IS NULL) AS po_issues, ca.full_name AS current_approver, i.approval_chain,
                                     COALESCE(l.ou_name, (SELECT x.ou_name FROM ou_location x WHERE x.org_id=i.org_id ORDER BY x.id LIMIT 1), i.org_id::text) AS ou_name,
                                     COALESCE(o.first_due_date, i.msme_due) AS due_date, o.payment_status_flag,
                                     (SELECT count(*) FROM jsonb_array_elements(i.checks) x WHERE x->>'result'='WARN') AS warnings,
                                     (SELECT count(*) FROM jsonb_array_elements(i.checks) x WHERE x->>'result' IN ('FAIL','WARN') AND x->>'area' ILIKE 'agreement%' AND x->>'check' <> 'Agreement / rate card') AS agr_issues
                                FROM invoice i JOIN supplier_case c ON c.id=i.case_id LEFT JOIN ou_location l ON l.id=i.ou_location_id LEFT JOIN app_user r ON r.id=i.requester_id LEFT JOIN app_user ca ON ca.id=i.current_approver_id
                                LEFT JOIN agreement g ON g.id=i.agreement_id LEFT JOIN approval_matrix m ON m.id=i.matrix_id LEFT JOIN ora_invoice o ON o.invoice_id=i.oracle_invoice_id
                               ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${q.msme === 'due' ? 'i.msme_due NULLS LAST,' : q.scope === 'ap' ? 'i.msme DESC, COALESCE(o.first_due_date, i.msme_due) NULLS LAST,' : ''} i.id DESC LIMIT 2000`, args)).rows
      .map(r => {
        const chain = (r.approval_chain ?? []) as { status: string }[];
        const approval = r.status === 'REJECTED' ? 'REJECTED' : !chain.length ? null : chain.every(x => x.status === 'APPROVED') ? 'APPROVED' : 'IN_PROGRESS';
        // v46a (prototype AP review queue): REVIEW_REQUIRED / MATCHED for PO bills, NO PO otherwise
        const matching = r.kind === 'PO' ? (r.po_stage === 'READY' || ['RELEASED', 'IN_ORACLE'].includes(r.status) ? 'MATCHED' : 'REVIEW_REQUIRED')
          : r.po_number && r.kind !== 'ADVANCE' ? 'PO' : r.agreement_no ? (Number(r.agr_issues) ? 'EXCEPTION' : 'MATCHED') : 'NO_PO';
        const approvers = [...new Set((chain as any[]).map(x => x.name).filter(Boolean))];   // Bills › Approver filter: anyone on the chain (Mitesh 25-Nov)
        return { ...r, approval_chain: undefined, approvers, id: Number(r.id), total: Number(r.invoice_total), warnings: Number(r.warnings), statusLabel: INV_STATUS[r.status], approval, matching,
          poIssues: Number(r.po_issues ?? 0) };
      });
    // v47i (3.78 / 3.79 point 6): who each bill waits for (Dorf Ketal lists only)
    const pw = await pendingWith(pool, list.map(r => r.id));
    return list.map(r => ({ ...r, pendingWith: pw.get(r.id) ?? null }));
  });

  app.get('/api/invoices/:id', { preHandler: requireUser('AP_FINANCE', 'CFO', 'APPROVER', 'REQUESTER', 'AP_MANAGER', 'AVP_FINANCE', 'GST_TAX') }, async (req, reply) => {
    const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1', [Number((req.params as any).id)])).rows[0];
    if (!inv || !(await canSee(req, inv))) return reply.code(404).send({ error: 'Not found' });
    // canAct: this user may approve now (own level or as delegate, D33)
    const canAct = inv.status === 'PENDING_APPROVAL' && inv.kind !== 'LD' && !!inv.current_approver_id && await actsFor(me(req), Number(inv.current_approver_id));
    // v46d point B: AP opening a non-PO bill re-runs the routing check (the matrix may have been fixed since submission)
    if (inv.kind === 'NONPO' && hasRole(req.user, 'AP_FINANCE') && !req.user!.readOnly) { try { await recheckRouting(pool, Number(inv.id), me(req)); } catch (e) { req.log.warn(e, 'routing re-check failed'); } }
    // v48f (tracker row 8): a blocked supplier shows a red pop-up on the bill while it waits for approval, AP review or Oracle
    const blocked = ['PENDING_APPROVAL', 'AP_REVIEW', 'ORACLE_ERROR', 'ROUTING_FIX'].includes(inv.status) ? await billBlock(pool, Number(inv.id)) : null;
    return { ...(await invoiceView(pool, Number(inv.id))), canAct, blocked: blocked?.blocked ? blocked : null, reviewTeam: inv.review_team, dbk: inv.dbk ?? null };
  });

  // approvers (approval & GL matrix, level by level): approve / query to supplier / reject. AP Finance may query or reject in AP review.
  const decideBody = z.object({ note: z.string().trim().max(1000).optional(), matrixId: z.coerce.number().int().optional() });
  for (const path of ['approve', 'query', 'reject'] as const) {
    app.post(`/api/invoices/:id/${path}`, { preHandler: requireUser('APPROVER', 'REQUESTER', 'AP_FINANCE', 'AP_MANAGER', 'AVP_FINANCE') }, async (req, reply) => {
      const id = Number((req.params as any).id);
      const inv = (await pool.query('SELECT i.*, c.contact_email, c.legal_name FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1', [id])).rows[0];
      if (!inv) return reply.code(404).send({ error: 'Not found' });
      if (inv.kind === 'PO' && path === 'approve') {
        // v46a: AP Finance releases a PO bill (prototype "PO invoice: AP Finance release"). Oracle already has the ERS invoice from the receipt
        // (D07 / 3.24), so nothing is loaded: the bill shows what AP keys on the ERS invoice, and the read-back marks it Validated.
        if (inv.status !== 'AP_REVIEW' || !hasRole(req.user, 'AP_FINANCE') || !allowedOrg(req, Number(inv.org_id))) return reply.code(403).send({ error: 'This bill is not waiting for you' });
        const note = String((req.body as any)?.note ?? '').trim().slice(0, 1000);
        // v46g point 3: no release while the PO is under revision (Decision Log 3.36)
        if (inv.po_header_id && oracleConfigured()) {
          const rv = await poRevision(await oracle(), Number(inv.org_id), Number(inv.po_header_id));
          if (rv.underRevision) return reply.code(409).send({ error: `PO ${inv.po_number} revision waiting for approval (${String(rv.status).toLowerCase()}): the bill can be released once Oracle shows the PO approved again` });
        }
        const open = Number((await pool.query(`SELECT count(*) n FROM po_check WHERE invoice_id=$1 AND active AND result IN ('WARN','FAIL') AND decision IS NULL`, [id])).rows[0].n);
        const conf = Number((await pool.query(`SELECT count(*) n FROM po_grn_link WHERE invoice_id=$1 AND active AND method='SUPPLIER' AND COALESCE(score,0) < 80`, [id])).rows[0].n);
        if ((open || conf) && note.length < 3) return reply.code(400).send({ error: `${open + (conf ? 1 : 0)} match issue(s) still open: accept each one with a comment (3-way match tab) or approve anyway with your comment` });
        await pool.query(`UPDATE invoice SET status='RELEASED', po_release_note=$2, approved_by=$3, approved_at=now(), updated_at=now() WHERE id=$1`, [id, note || null, me(req)]);
        await audit(pool, { actorId: me(req), action: 'INVOICE_APPROVE', entity: 'invoice', entityKey: String(id), newValue: { released: true, openIssues: open, note: note || null }, ip: req.ip });
        await poEvaluate(pool, id, me(req));
        return invoiceView(pool, id);
      }
      const ap = ['AP_REVIEW', 'ORACLE_ERROR'].includes(inv.status) && hasRole(req.user, 'AP_FINANCE') && path !== 'approve';
      // LD debit memo: maker-checker within AP Finance (point 9)
      const ldChecker = inv.kind === 'LD' && inv.status === 'PENDING_APPROVAL' && hasRole(req.user, 'AP_FINANCE') && Number(inv.created_by_dk) !== me(req);
      if (inv.kind === 'LD' && inv.status === 'PENDING_APPROVAL' && !ldChecker) return reply.code(403).send({ error: 'A second AP Finance user (not the one who raised it) approves an LD debit memo' });
      if (!ap && !ldChecker && (inv.status !== 'PENDING_APPROVAL' || !(await actsFor(me(req), Number(inv.current_approver_id))))) return reply.code(403).send({ error: 'This invoice is not waiting for you' });
      const onBehalf = !ap && !ldChecker && Number(inv.current_approver_id) !== me(req) ? Number(inv.current_approver_id) : null;   // delegate acting (D33)
      const p = decideBody.safeParse(req.body ?? {});
      if (!p.success) return reply.code(400).send({ error: 'Some values are not valid' });
      if (path !== 'approve' && !p.data.note) return reply.code(400).send({ error: 'Write what the supplier should know' });
      const at = new Date().toISOString();
      if (path === 'approve') {
        { const blk = await billBlock(pool, id); if (blk.blocked) return reply.code(400).send({ error: blockText(blk), blocked: blk }); }   // v48f row 8
        let chain: ChainStep[] = inv.approval_chain ?? [];
        let matrixId = inv.matrix_id;
        if (!matrixId && inv.matrix_options?.length) {                       // the first approver picks the type of expense
          if (!p.data.matrixId || !inv.matrix_options.includes(p.data.matrixId)) return reply.code(400).send({ error: 'Pick the type of expense (approval matrix row) first' });
          matrixId = p.data.matrixId;
          const row = (await pool.query('SELECT * FROM approval_matrix WHERE id=$1', [matrixId])).rows[0];
          const next = await chainOf(pool, row);
          const meEmail = String((await pool.query('SELECT login_id FROM app_user WHERE id=$1', [me(req)])).rows[0]?.login_id).toLowerCase();
          // the chooser's own level(s) in the row count as approved now; if the chooser is not in the row, record it as level 0
          chain = next.some(c => String(c.email ?? '').toLowerCase() === meEmail) ? next
            : [{ ...chain[0], level: 0, status: 'PENDING' }, ...next];
        }
        let done = false;
        const actor = onBehalf ?? me(req);
        chain = chain.map(c => { if (!done && c.status === 'PENDING' && (Number(c.userId) === actor || c.level === 0 || ldChecker)) { done = true;
          return { ...c, status: 'APPROVED', by: me(req), at, note: onBehalf ? `On behalf of ${c.name}${p.data.note ? ': ' + p.data.note : ''}` : p.data.note ?? null }; } return c; });
        // further levels held by the same person are approved too
        chain = chain.map(c => c.status === 'PENDING' && Number(c.userId) === actor ? { ...c, status: 'APPROVED', by: me(req), at } : c);
        const nxt = chain.find(c => c.status === 'PENDING');
        await pool.query(`UPDATE invoice SET approval_chain=$2, matrix_id=$3, current_approver_id=$4, approval_level=$5, status=$6, note=$7,
                            approved_by=CASE WHEN $6='AP_REVIEW' THEN $8::bigint ELSE approved_by END, approved_at=CASE WHEN $6='AP_REVIEW' THEN now() ELSE approved_at END, updated_at=now() WHERE id=$1`,
          [id, JSON.stringify(chain), matrixId, nxt?.userId ?? null, nxt?.level ?? chain.length, nxt ? 'PENDING_APPROVAL' : 'AP_REVIEW', p.data.note ?? null, me(req)]);
        await audit(pool, { actorId: me(req), action: 'INVOICE_APPROVE', entity: 'invoice', entityKey: String(id), newValue: { note: p.data.note ?? null, level: chain.find(c => c.by === me(req))?.level, next: nxt?.name ?? 'AP review' }, ip: req.ip });
        if (nxt?.userId) {
          const u = (await pool.query('SELECT login_id FROM app_user WHERE id=$1', [nxt.userId])).rows[0];
          if (u) await sendMail(pool, u.login_id, `Invoice to approve: ${inv.legal_name} ${inv.invoice_num}`, `The invoice below waits for your approval (level ${nxt.level}).

${await billTable(pool, [id])}

Please approve it in the AP Portal › Approvals › My approvals.`);   // v48d (4.19 E29)
        }
        return invoiceView(pool, id);
      }
      // bills raised inside Dorf Ketal (LD memo, advance request): no supplier query; a rejection goes back to the person who raised it
      if (inv.created_by_dk && path === 'query') return reply.code(400).send({ error: 'This bill was raised by Dorf Ketal: reject it with the reason instead of a supplier query' });
      await pool.query(`UPDATE invoice SET status=$2, note=$3, updated_at=now() WHERE id=$1`, [id, path === 'query' ? 'QUERY' : 'REJECTED', p.data.note]);
      if (inv.created_by_dk) {
        await audit(pool, { actorId: me(req), action: 'INVOICE_REJECT', entity: 'invoice', entityKey: String(id), newValue: { note: p.data.note }, ip: req.ip });
        const u = (await pool.query('SELECT login_id FROM app_user WHERE id=$1', [inv.created_by_dk])).rows[0];
        if (u) await sendMail(pool, u.login_id, `Rejected: ${inv.doc_type} ${inv.invoice_num}`, `${inv.doc_type} ${inv.invoice_num} for ${inv.legal_name} was rejected:\n\n${p.data.note}`);
        return invoiceView(pool, id);
      }
      await audit(pool, { actorId: me(req), action: `INVOICE_${path.toUpperCase()}`, entity: 'invoice', entityKey: String(id), newValue: { note: p.data.note }, ip: req.ip });
      await sendMail(pool, inv.contact_email, `Dorf Ketal: invoice ${inv.invoice_num} ${path === 'query' ? 'has a query' : 'was rejected'}`,
        `${path === 'query' ? 'Dorf Ketal has a query on' : 'Dorf Ketal has rejected'} your invoice ${inv.invoice_num} (${inv.portal_ref}):\n\n${p.data.note}\n\n${path === 'query' ? 'Open it under Invoices › My invoices, correct it and submit again.' : `For any question on this, please contact ${await apContact(pool, [inv.org_id])} with the portal reference ${inv.portal_ref}.`}`)   /* v48d (4.19 E34: AP contact for queries) */;
      return invoiceView(pool, id);
    });
  }

  // ---------------------------------------------------------- v46e point 4: wrong requester / approver chosen by the supplier (Decision Log 3.33)
  // 4.1 the waiting approver says "not mine": the bill goes to AP Finance ("Routing to fix"), the supplier is told, the case is counted
  app.post('/api/invoices/:id/not-mine', { preHandler: requireUser('APPROVER', 'REQUESTER') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ reason: z.string().trim().min(3).max(500), suggestedUserId: z.coerce.number().int().nullish() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Say why the bill is not yours' });
    const inv = (await pool.query('SELECT i.*, c.contact_email, c.legal_name FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1', [id])).rows[0];
    if (!inv || inv.kind !== 'NONPO' || inv.created_by_dk || inv.status !== 'PENDING_APPROVAL' || !(await actsFor(me(req), Number(inv.current_approver_id))))
      return reply.code(403).send({ error: 'This bill is not waiting for you' });
    const sug = b.data.suggestedUserId ? (await pool.query(`SELECT id, full_name FROM app_user WHERE id=$1 AND status='ACTIVE' AND user_type <> 'SUPPLIER'`, [b.data.suggestedUserId])).rows[0] : null;
    if (b.data.suggestedUserId && !sug) return reply.code(400).send({ error: 'The person suggested is not an active Dorf Ketal user' });
    if (sug && Number(sug.id) === Number(inv.current_approver_id)) return reply.code(400).send({ error: 'Suggest someone else, or leave it empty' });
    const byName = (await pool.query('SELECT full_name FROM app_user WHERE id=$1', [me(req)])).rows[0]?.full_name ?? '';
    const named = (await pool.query('SELECT full_name FROM app_user WHERE id=$1', [inv.current_approver_id])).rows[0]?.full_name ?? byName;
    const chain = (inv.approval_chain ?? []) as ChainStep[];
    const step = chain.find(c => c.status === 'PENDING');
    const at = new Date().toISOString();
    const fix = { by: me(req), byName, named, namedId: Number(inv.current_approver_id), reason: b.data.reason, suggestedId: sug ? Number(sug.id) : null, suggestedName: sug?.full_name ?? null, at, level: step?.level ?? 1 };
    const pol = await tx(async db => {
      await db.query(`UPDATE invoice SET status='ROUTING_FIX', routing_fix=$2, current_approver_id=NULL, approval_chain=$3, updated_at=now() WHERE id=$1`,
        [id, JSON.stringify(fix), JSON.stringify(chain.map(c => c === step ? { ...c, note: `Not mine – returned to AP: ${b.data.reason}` } : c))]);
      await db.query(`INSERT INTO wrong_requester(case_id, invoice_id, named_user_id, returned_by, reason, suggested_user_id) VALUES ($1,$2,$3,$4,$5,$6)`,
        [inv.case_id, id, inv.current_approver_id, me(req), b.data.reason, fix.suggestedId]);
      await audit(db, { actorId: me(req), action: 'INVOICE_NOT_MINE', entity: 'invoice', entityKey: String(id), newValue: { reason: b.data.reason, suggested: fix.suggestedName, named }, ip: req.ip });
      return wrPolicy(db, id);
    });
    if (pol) await sendMail(pool, inv.contact_email, `Dorf Ketal: bill ${inv.invoice_num} named the wrong person`,
      wrMail({ invoiceNum: inv.invoice_num, ref: inv.portal_ref, named, suggested: fix.suggestedName, count: pol.count, cfg: pol, neverReturned: pol.msme && !pol.flagged }));
    return { ok: true, status: 'ROUTING_FIX', count: pol?.count ?? 1 };
  });

  // 4.1 AP Finance sends the bill to the right person: level 1 = a fresh route from the matrix with that person as requester;
  // a later level = that level only is handed over (earlier approvals stay)
  app.post('/api/invoices/:id/fix-routing', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ userId: z.coerce.number().int(), note: z.string().trim().max(500).optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the right person' });
    const inv = (await pool.query(`SELECT i.*, c.supplier_number FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1`, [id])).rows[0];
    if (!inv || inv.status !== 'ROUTING_FIX' || !allowedOrg(req, Number(inv.org_id))) return reply.code(400).send({ error: 'This bill is not waiting for its routing to be fixed' });
    const u = (await pool.query(`SELECT u.id, u.full_name, u.login_id FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code IN ('APPROVER','REQUESTER')
                                   WHERE u.id=$1 AND u.status='ACTIVE' AND (g.org_id IS NULL OR g.org_id=$2) LIMIT 1`, [b.data.userId, inv.org_id])).rows[0];
    if (!u) return reply.code(400).send({ error: 'That person is not a requester / approver for this OU' });
    if (Number(u.id) === me(req)) return reply.code(400).send({ error: 'You cannot send it to yourself' });
    const fix = inv.routing_fix ?? {};
    if (Number(u.id) === Number(fix.namedId)) return reply.code(400).send({ error: `${u.full_name} returned this bill as not theirs: pick someone else` });
    const at = new Date().toISOString();
    await tx(async db => {
      if (Number(fix.level ?? 1) <= 1) {
        const route = await routeInvoice(db, Number(inv.org_id), inv.supplier_number, Number(inv.taxable_total), Number(u.id));
        const checks = ((inv.checks ?? []) as any[]).filter(c => c.area !== 'Routing')
          .concat(route.notes.map(n => ({ area: 'Routing', check: 'Approval matrix', result: n.result, message: n.message, owner: 'Finance', recheckedAt: at, recheckedBy: null })));
        await db.query(`UPDATE invoice SET requester_id=$2, matrix_id=$3, matrix_options=$4, approval_chain=$5, approval_level=1, current_approver_id=$6, checks=$7,
                          status='PENDING_APPROVAL', routing_fix=routing_fix || $8::jsonb, updated_at=now() WHERE id=$1`,
          [id, u.id, route.matrixId, route.options, JSON.stringify(route.chain), route.current, JSON.stringify(checks), JSON.stringify({ fixedBy: me(req), fixedTo: u.full_name, fixedAt: at })]);
        if (route.matrixId) await proposeAndSave(db, id);
      } else {
        let done = false;
        const chain = (inv.approval_chain as ChainStep[]).map(c => { if (!done && c.status === 'PENDING') { done = true; return { ...c, userId: Number(u.id), name: u.full_name, email: u.login_id, note: `Routing fixed by AP: ${b.data.note ?? fix.reason ?? ''}` }; } return c; });
        await db.query(`UPDATE invoice SET approval_chain=$2, current_approver_id=$3, status='PENDING_APPROVAL', routing_fix=routing_fix || $4::jsonb, updated_at=now() WHERE id=$1`,
          [id, JSON.stringify(chain), u.id, JSON.stringify({ fixedBy: me(req), fixedTo: u.full_name, fixedAt: at })]);
      }
      await db.query(`UPDATE wrong_requester SET outcome='FIXED', outcome_by=$2, outcome_at=now() WHERE invoice_id=$1 AND outcome IS NULL`, [id, me(req)]);
      await audit(db, { actorId: me(req), action: 'INVOICE_ROUTING_FIXED', entity: 'invoice', entityKey: String(id), newValue: { to: u.full_name, note: b.data.note ?? null }, ip: req.ip });
    });
    const cur = (await pool.query(`SELECT u.login_id FROM invoice i JOIN app_user u ON u.id=i.current_approver_id WHERE i.id=$1`, [id])).rows[0];
    if (cur) await sendMail(pool, cur.login_id, `Invoice to approve: ${inv.invoice_num}`, `AP Finance has sent the invoice below to you for approval: the supplier had named another person.\n\n${await billTable(pool, [id])}\n\nPlease approve it in the AP Portal › Approvals › My approvals.`   /* v48d (4.19 E30) */);
    return invoiceView(pool, id);
  });

  // 4.3 AP Finance returns the bill to the supplier to pick the right person (only when the policy allows it)
  app.post('/api/invoices/:id/return-wrong-requester', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ note: z.string().trim().max(1000).optional() }).safeParse(req.body ?? {});
    const inv = (await pool.query('SELECT i.*, c.contact_email, c.legal_name FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1', [id])).rows[0];
    if (!inv || inv.status !== 'ROUTING_FIX' || !allowedOrg(req, Number(inv.org_id))) return reply.code(400).send({ error: 'This bill is not waiting for its routing to be fixed' });
    const pol = await wrPolicy(pool, id);
    if (!pol?.mayReturn) return reply.code(400).send({ error: pol?.msme && !pol.flagged ? 'MSME supplier: the bill is not returned; send it to the right person'
      : `Returned to the supplier only from the ${pol?.returnAt ?? 3}rd wrong selection in ${pol?.days ?? 90} days (now ${pol?.count ?? 0})` });
    const fix = inv.routing_fix ?? {};
    const note = `The Dorf Ketal person named on this bill (${fix.named ?? 'the requester'}) is not the right one. Pick the right Dorf Ketal person and submit the same bill again.${b.success && b.data?.note ? `\n${b.data.note}` : ''}`;
    await tx(async db => {
      await db.query(`UPDATE invoice SET status='QUERY', note=$2, routing_fix=routing_fix || $3::jsonb, updated_at=now() WHERE id=$1`,
        [id, note, JSON.stringify({ returnedBy: me(req), returnedAt: new Date().toISOString() })]);
      await db.query(`UPDATE wrong_requester SET outcome='RETURNED', outcome_by=$2, outcome_at=now() WHERE invoice_id=$1 AND outcome IS NULL`, [id, me(req)]);
      await audit(db, { actorId: me(req), action: 'INVOICE_RETURNED_WRONG_REQUESTER', entity: 'invoice', entityKey: String(id), newValue: { count: pol.count, msme: pol.msme, flagged: pol.flagged, daysLeft: pol.daysLeft }, ip: req.ip });
    });
    await sendMail(pool, inv.contact_email, `Dorf Ketal: bill ${inv.invoice_num} returned – pick the right person`,
      `${note}\n\nThis is the ${pol.count}${pol.count === 3 ? 'rd' : 'th'} bill in ${pol.days} days that named the wrong Dorf Ketal person.\nOpen it under Invoices › My invoices, pick the right person and submit it again (same invoice number and file).`);
    return invoiceView(pool, id);
  });

  // AP Finance: hand the current level to another approver (absence, approver without a portal login); a reason is required
  app.post('/api/invoices/:id/reassign', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ userId: z.coerce.number().int(), note: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the approver and give the reason' });
    const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1', [id])).rows[0];
    if (!inv || inv.status !== 'PENDING_APPROVAL') return reply.code(400).send({ error: 'Only an invoice waiting for approval can be reassigned' });
    const u = (await pool.query(`SELECT u.id, u.full_name, u.login_id FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code IN ('APPROVER','REQUESTER')
                                   WHERE u.id=$1 AND u.status='ACTIVE' AND (g.org_id IS NULL OR g.org_id=$2)`, [b.data.userId, inv.org_id])).rows[0];
    if (!u) return reply.code(400).send({ error: 'That user is not an approver for this OU' });
    if (u.id == me(req)) return reply.code(400).send({ error: 'You cannot assign it to yourself' });
    let done = false;
    const chain = (inv.approval_chain as ChainStep[]).map(c => { if (!done && c.status === 'PENDING') { done = true; return { ...c, userId: Number(u.id), name: u.full_name, email: u.login_id, note: `Reassigned: ${b.data.note}` }; } return c; });
    await pool.query('UPDATE invoice SET approval_chain=$2, current_approver_id=$3, updated_at=now() WHERE id=$1', [id, JSON.stringify(chain), u.id]);
    await audit(pool, { actorId: me(req), action: 'INVOICE_REASSIGNED', entity: 'invoice', entityKey: String(id), newValue: { to: u.full_name, note: b.data.note }, ip: req.ip });
    await sendMail(pool, u.login_id, `Invoice to approve: ${inv.invoice_num}`, `AP Finance has passed the invoice below to you for approval.\nReason: ${b.data.note}\n\n${await billTable(pool, [id])}\n\nPlease approve it in the AP Portal › Approvals › My approvals.`   /* v48d (4.19 E31: reason and table) */);
    return invoiceView(pool, id);
  });

  // AP review: Oracle coding
  const codingBody = z.object({
    vendorSiteId: z.coerce.number().int().nullish(), glDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
    lines: z.array(z.object({ lineNo: z.number().int(), glAccount: z.string().trim().max(120).nullish(), blocked: z.boolean().optional(),
      taxRates: z.array(z.object({ id: z.number().int(), rate: z.number(), amount: z.number() })).optional(),
      // v42: split of the line by product sold (or any AP split): parts must add up to the line's taxable value
      parts: z.array(z.object({ amount: z.number(), account: z.string().trim().max(120), basis: z.string().max(200).nullish() })).max(20).optional(),
      // AP may correct the references that drive the account
      // several references on one line (two vehicles, three sales invoices) – Mitesh 25-Nov: totals showed 0 when one was too long
  salesDocNo: z.string().trim().max(200).nullish(), employeeCode: z.string().trim().max(20).nullish() })),
  });
  // AP: bills whose accounting is not finalised yet (any stage after submission), oldest first
  app.get('/api/accounting-pending', { preHandler: requireUser('AP_FINANCE') }, async () => {
    const rows = (await pool.query(`SELECT i.id, i.portal_ref, i.invoice_num, i.invoice_date, i.status, i.taxable_total, i.created_at, i.org_id, c.legal_name,
                                           count(*) FILTER (WHERE l.acct_status='PENDING')::int AS pending, count(*) FILTER (WHERE l.acct_status='PROPOSED')::int AS proposed, count(*)::int AS lines
                                      FROM invoice i JOIN supplier_case c ON c.id=i.case_id JOIN invoice_line l ON l.invoice_id=i.id
                                     WHERE i.kind='NONPO' AND i.status NOT IN ('IN_ORACLE','REJECTED','CANCELLED','POSTING')
                                     GROUP BY i.id, c.legal_name HAVING count(*) FILTER (WHERE l.acct_status <> 'FINAL') > 0
                                     ORDER BY (count(*) FILTER (WHERE l.acct_status='PENDING') > 0) DESC, i.created_at`)).rows;
    return rows.map(r => ({ id: Number(r.id), ref: r.portal_ref, invoiceNum: r.invoice_num, invoiceDate: r.invoice_date, status: r.status, statusLabel: INV_STATUS[r.status],
      taxable: Number(r.taxable_total), submittedAt: r.created_at, orgId: r.org_id, supplier: r.legal_name, pending: r.pending, proposed: r.proposed, lines: r.lines }));
  });

  // v46i (Decision Log 3.42 pt 8): AP fills / corrects the lane of transport lines; the lane-rate checks of the bill are worked out again
  app.put('/api/invoices/:id/lanes', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const p = z.object({ lines: z.array(z.object({ lineNo: z.coerce.number().int().min(1), laneFrom: z.string().trim().max(80).nullish(), laneTo: z.string().trim().max(80).nullish(),
      vehicleType: z.string().trim().max(60).nullish(), carrier: z.string().trim().max(120).nullish(), hazardous: z.boolean().nullish(), trips: z.coerce.number().min(0).max(100000).nullish() })).max(500) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Some values are not valid' });
    const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1', [id])).rows[0];
    if (!inv) return reply.code(404).send({ error: 'Not found' });
    if (['IN_ORACLE', 'PAID', 'PART_PAID', 'REJECTED', 'CANCELLED'].includes(inv.status)) return reply.code(409).send({ error: 'The bill is closed for changes' });
    await tx(async db => {
      const before = (await db.query(`SELECT line_no, lane_from, lane_to, vehicle_type, carrier, hazardous, trips FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no`, [id])).rows;
      for (const l of p.data.lines)
        await db.query(`UPDATE invoice_line SET lane_from=$3, lane_to=$4, vehicle_type=$5, carrier=$6, hazardous=$7, trips=$8 WHERE invoice_id=$1 AND line_no=$2`,
          [id, l.lineNo, l.laneFrom || null, l.laneTo || null, l.vehicleType || null, l.carrier || null, l.hazardous ?? null, l.trips ?? null]);
      // lane-rate checks again (the other checks of the bill stay as they are)
      let fresh: Check[] = [];
      if (inv.agreement_id) {
        const a = (await db.query(`SELECT *, valid_from::text AS valid_from, valid_to::text AS valid_to FROM agreement WHERE id=$1`, [inv.agreement_id])).rows[0];
        if (a) {
          const ids = await versionIds(db, Number(a.id));
          const rates = (await db.query(`SELECT * FROM agreement_rate WHERE agreement_id = ANY($1::int[]) AND status='ACTIVE'`, [ids])).rows;
          const lines = (await db.query(`SELECT * FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no`, [id])).rows.filter(l => l.lane_from && l.lane_to)
            .map(l => ({ lineNo: Number(l.line_no), description: l.description, qty: Number(l.qty), rate: Number(l.rate), taxable: Number(l.taxable), uom: l.uom,
              laneFrom: l.lane_from, laneTo: l.lane_to, vehicleType: l.vehicle_type, carrier: l.carrier, hazardous: l.hazardous, trips: l.trips != null ? Number(l.trips) : null }));
          const tolPct = Number((await db.query(`SELECT value FROM setting WHERE key='agreement_rate_tolerance_pct'`)).rows[0]?.value ?? 0.1);
          const variance = ((await db.query(`SELECT value FROM setting WHERE key='agreement_variance'`)).rows[0]?.value ?? { mode: 'WARN', blockAbovePct: 5 }) as any;
          fresh = lineChecks(a, [], rates, lines, { invoiceDate: String(inv.invoice_date).slice(0, 10), currency: inv.currency, tolerancePct: tolPct, variance })
            .filter(c => /lane rate$/.test(c.check)).map(c => ({ area: c.area, check: c.check, result: c.result === 'INFO' ? 'WARN' : c.result, message: c.message, owner: 'Finance' } as Check));
        }
      }
      const laneLines = new Set(fresh.map(c => c.check.replace(/ lane rate$/, '')));
      const kept = ((inv.checks ?? []) as Check[]).filter(c => !/lane rate$/.test(String(c.check)) && !(c.area === 'Agreement' && laneLines.has(String(c.check).replace(/ rate$/, ''))));
      await db.query(`UPDATE invoice SET checks=$2, updated_at=now() WHERE id=$1`, [id, JSON.stringify([...kept, ...fresh])]);
      await audit(db, { actorId: me(req), action: 'INVOICE_LANES_SET', entity: 'invoice', entityKey: String(id), oldValue: before, newValue: p.data.lines, ip: req.ip });
    });
    return { ok: true };
  });

  app.put('/api/invoices/:id/coding', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1', [id])).rows[0];
    if (!inv) return reply.code(404).send({ error: 'Not found' });
    // AP finalises the accounting at any stage after submission, in parallel with the approvals (Mitesh 24-Nov 11:21)
    if (['POSTING', 'IN_ORACLE', 'REJECTED', 'CANCELLED'].includes(inv.status)) return reply.code(400).send({ error: 'The accounting of this invoice can no longer be changed' });
    const p = codingBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Some values are not valid' });
    if (p.data.vendorSiteId && !(await pool.query('SELECT 1 FROM supplier_oracle_site WHERE case_id=$1 AND org_id=$2 AND vendor_site_id=$3', [inv.case_id, inv.org_id, p.data.vendorSiteId])).rowCount)
      return reply.code(400).send({ error: 'That Oracle site is not this supplier\'s site in this OU' });
    // a GL date in a closed AP or GL period is refused at once (Mitesh 25-Nov), not only at Send
    if (p.data.glDate) { const pi = await periodIssues(p.data.glDate); if (pi.issues.length) return reply.code(400).send({ error: pi.issues.join('; ') }); }
    // natural account only from this supplier's matrix rows in the OU (Mitesh 25-Nov: accounting from the matrix only)
    if (inv.kind === 'NONPO') {
      const sn = (await pool.query('SELECT supplier_number FROM supplier_case WHERE id=$1', [inv.case_id])).rows[0]?.supplier_number ?? '';
      const ok = (await pool.query(`SELECT DISTINCT natural_account FROM approval_matrix WHERE status='ACTIVE' AND org_id=$1 AND supplier_number=$2`, [inv.org_id, sn])).rows.map(r => String(r.natural_account));
      // v46g point 1: the message names the line (and split part) that carries the account
      const used = p.data.lines.flatMap(l => (l.parts?.length ? l.parts.map((x, k) => ({ line: l.lineNo, part: l.parts!.length > 1 ? k + 1 : 0, account: x.account }))
                                                               : [{ line: l.lineNo, part: 0, account: l.glAccount ?? '' }])
        .filter(u => u.account).map(u => ({ ...u, nat: String(u.account).split('.')[1] })));
      if (!ok.length && used.length) return reply.code(400).send({ error: `No approval matrix row for supplier ${sn} in this OU: add it in Masters › Approval & GL matrix first` });
      const bad = used.filter(u => u.nat && !ok.includes(u.nat));
      if (bad.length) return reply.code(400).send({ error: bad.map(u => `Line ${u.line}${u.part ? ` (split ${u.part})` : ''}: account ${u.nat}`).join('; ')
        + ` - not in this supplier's approval matrix (allowed: ${ok.join(', ')})` });
    }
    await tx(async db => {
      await db.query('UPDATE invoice SET vendor_site_id=$2, gl_date=$3, updated_at=now() WHERE id=$1', [id, p.data.vendorSiteId ?? null, p.data.glDate ?? null]);
      for (const l of p.data.lines) {
        const row = (await db.query('SELECT id, taxable FROM invoice_line WHERE invoice_id=$1 AND line_no=$2', [id, l.lineNo])).rows[0];
        if (!row) continue;
        const parts = (l.parts ?? []).filter(x => x.amount !== 0);
        if (parts.length > 1 && Math.abs(parts.reduce((a, x) => a + x.amount, 0) - Number(row.taxable)) > 0.005)
          throw err(400, `Line ${l.lineNo}: the split adds up to ₹${parts.reduce((a, x) => a + x.amount, 0).toFixed(2)}, the line is ₹${Number(row.taxable).toFixed(2)}`);
        const acct = parts.length ? parts[0].account : l.glAccount?.trim() || null;
        const final = parts.length > 1 ? parts.every(x => accountComplete(x.account)) : accountComplete(acct);
        await db.query(`UPDATE invoice_line SET acct_status=$2, acct_note=NULL WHERE id=$1`, [row.id, final ? 'FINAL' : 'PENDING']);
        await db.query(`UPDATE invoice_line SET gl_account=$2, blocked=$3, tax_rate_ids=COALESCE($4::jsonb, tax_rate_ids),
                          sales_doc_no=CASE WHEN $5::boolean THEN $6::text ELSE sales_doc_no END, employee_code=CASE WHEN $7::boolean THEN upper($8::text) ELSE employee_code END
                         WHERE id=$1`,
          [row.id, acct, !!l.blocked, l.taxRates ? JSON.stringify(l.taxRates) : null,
           l.salesDocNo !== undefined, l.salesDocNo || null, l.employeeCode !== undefined, l.employeeCode || null]);
        await db.query('DELETE FROM invoice_line_dist WHERE line_id=$1', [row.id]);
        if (parts.length > 1) for (const [k, x] of parts.entries())
          await db.query(`INSERT INTO invoice_line_dist(invoice_id, line_id, dist_no, amount, gl_account, basis) VALUES ($1,$2,$3,$4,$5,$6)`, [id, row.id, k + 1, x.amount, x.account, x.basis ?? null]);
      }
      await audit(db, { actorId: me(req), action: 'INVOICE_CODED', entity: 'invoice', entityKey: String(id), newValue: p.data, ip: req.ip });
    });
    return invoiceView(pool, id);
  });

  /** Everything the Oracle load needs, as AP sees it before sending. */
  async function readiness(db: Q, inv: any) {
    const loc = (await db.query('SELECT * FROM ou_location WHERE id=$1', [inv.ou_location_id])).rows[0]
      ?? (await db.query('SELECT * FROM ou_location WHERE org_id=$1 AND active ORDER BY id LIMIT 1', [inv.org_id])).rows[0];
    const site = (await db.query('SELECT state_code FROM supplier_site WHERE id=$1', [inv.sup_gst_site_id])).rows[0];
    const inter = site?.state_code ? site.state_code !== loc.state_code || loc.sez : false;
    const issues: string[] = [];
    if (!inv.vendor_site_id) issues.push('Pick the Oracle supplier site');
    if ((inv.approval_chain ?? []).some((c: ChainStep) => c.status === 'APPROVED' && Number(c.by) === Number(inv.reviewed_by ?? 0))) issues.push('An approver of this invoice cannot also send it to Oracle');
    // Decision 12: a supplier is coded only to the accounts in its matrix rows (when it has rows in this OU)
    const sup = (await db.query('SELECT supplier_number FROM supplier_case WHERE id=$1', [inv.case_id])).rows[0];
    const allowed = (await db.query(`SELECT DISTINCT natural_account FROM approval_matrix WHERE status='ACTIVE' AND org_id=$1 AND supplier_number=$2`, [inv.org_id, sup?.supplier_number ?? ''])).rows.map(r => r.natural_account);
    // the accounting comes from the matrix (account, product from the sales invoice, cost centre from the approver): no row → matrix first
    // (Mitesh 25-Nov); then "Propose again from the matrix" on the Accounting tab
    // strict (Mitesh 25-Nov 14:56): accounts come from the matrix only – no row, no sending, even when AP coded the lines by hand
    if (inv.kind === 'NONPO' && !allowed.length)
      issues.push(`No approval matrix row for supplier ${sup?.supplier_number ?? '?'} in ${ouName(inv.org_id)}: add it in Masters › Approval & GL matrix (account, approvers and GL rules), then press "Propose again from the matrix"`);
    // SEZ unit (Mundra, Dahej SEZ): supplies under LUT carry no GST on the bill, but Oracle needs IGST at 0% on each line
    // (Mitesh 25-Nov) – for Tax team confirmation
    if (loc?.sez && !inv.reverse_charge && inv.kind !== 'ADVANCE')
      await db.query(`UPDATE invoice_line SET gst_type='IGST', gst_rate=0, gst_amount=0 WHERE invoice_id=$1 AND gst_type='NONE' AND NOT COALESCE(reimbursement,false)`, [inv.id]);
    const lines = (await db.query('SELECT * FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no', [inv.id])).rows;
    for (const l of lines) {
      if (!l.gl_account) { issues.push(`Line ${l.line_no}: GL account`); continue; }
      for (const e of await accountErrors(db, l.gl_account, loc.company_segment)) issues.push(`Line ${l.line_no}: ${e}`);
      for (const dd of (await db.query('SELECT dist_no, gl_account FROM invoice_line_dist WHERE line_id=$1 ORDER BY dist_no', [l.id])).rows)
        for (const e of await accountErrors(db, dd.gl_account, loc.company_segment)) issues.push(`Line ${l.line_no} part ${dd.dist_no}: ${e}`);
      if (inv.kind === 'NONPO' && allowed.length && !allowed.includes(String(l.gl_account).split('.')[1])) issues.push(`Line ${l.line_no}: account ${String(l.gl_account).split('.')[1]} is not in this supplier's approval matrix rows (${allowed.join(', ')})`);
      // tax rates: AP's choice, else the default from the supplier's GST type and rate (RCM: self-assessed rates)
      let taxes = l.tax_rate_ids ?? [];
      // a 0% GST line (debit note on an original with P IGST 0%) also gets its Oracle rate (Mitesh 24-Nov)
      if (!taxes.length && (inv.reverse_charge || Number(l.gst_amount) || (l.gst_type !== 'NONE' && Number(l.gst_rate) === 0))) {
        const pct = Number(l.gst_rate) || (inv.reverse_charge ? 18 : 0);
        const d = await defaultTaxRates(db, inv.org_id, l.gst_type, pct, inv.reverse_charge, Number(l.taxable), inter);
        if (d.missing) issues.push(`Line ${l.line_no}: ${d.missing}`);
        taxes = d.taxes;
        await db.query('UPDATE invoice_line SET tax_rate_ids=$3 WHERE invoice_id=$1 AND line_no=$2', [inv.id, l.line_no, JSON.stringify(taxes)]);
      }
      const paid = taxes.reduce((a: number, t: any) => a + Number(t.amount), 0);
      if (!inv.reverse_charge && Math.abs(paid - Number(l.gst_amount)) > 0.01) issues.push(`Line ${l.line_no}: Oracle tax ₹${paid.toFixed(2)} differs from the invoice GST ₹${Number(l.gst_amount).toFixed(2)}`);
    }
    // supporting documents (D35) for the final account: a missing mandatory document blocks; AP can add it under Documents
    if (inv.kind === 'NONPO') {
      const have = (await db.query(`SELECT doc_name, file_name FROM invoice_doc WHERE invoice_id=$1 AND kind <> 'INVOICE'`, [inv.id])).rows.flatMap(r => [r.doc_name, r.file_name]).filter(Boolean);
      for (const acct of [...new Set(lines.filter((l: any) => l.gl_account).map((l: any) => String(l.gl_account).split('.')[1]))])
        for (const r of await requiredDocs(db, acct as string)) if (r.level === 'M' && !have.some((h: string) => docMatches(r.document, h)))
          issues.push(`${r.document} (required for ${r.group}) is missing: the supplier or AP attaches it, or AP marks it "in the invoice file" under Documents`);
    }
    // foreign supplier: Direct Tax must have confirmed the TDS (decision 10o)
    if (inv.dt_status && inv.dt_status !== 'CONFIRMED') issues.push(`Direct Tax review ${inv.dt_status === 'QUERY' ? 'raised a query' : 'is pending'} (foreign supplier: section, rate and treaty)`);
    // Oracle set-up (V19 open AP and GL period for the GL date; V17 GST accounts of the location when the bill has GST)
    const gl = inv.gl_date ? new Date(inv.gl_date).toISOString().slice(0, 10) : new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    issues.push(...(await periodIssues(gl)).issues);
    if (loc && (inv.reverse_charge || lines.some((l: any) => l.gst_type !== 'NONE')))
      issues.push(...(await gstAccountIssues(inv.org_id, loc.inv_org_id, loc.location_id, !!inv.reverse_charge)).issues);
    return issues;
  }

  // v48f (tracker row 33): AP marks each line with its TDS section when one invoice carries two sections (a few cases)
  app.put('/api/invoices/:id/line-tds', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ lines: z.array(z.object({ lineNo: z.coerce.number().int(), section: z.string().trim().max(60).nullable() })).max(500) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Give the TDS section of each line' });
    const inv = (await pool.query('SELECT status, case_id, org_id FROM invoice WHERE id=$1', [id])).rows[0];
    if (!inv || inv.status !== 'AP_REVIEW') return reply.code(400).send({ error: 'TDS per line can be set in AP review only' });
    const known = new Set((await pool.query(`SELECT DISTINCT tds_section FROM supplier_oracle_site WHERE case_id=$1 AND org_id=$2 AND tds_section IS NOT NULL AND vendor_site_id IS NOT NULL`, [inv.case_id, inv.org_id])).rows.map(r => r.tds_section));
    const bad = b.data.lines.filter(l => l.section && !known.has(l.section));
    if (bad.length) return reply.code(400).send({ error: `No Oracle site of the supplier in this unit carries ${[...new Set(bad.map(l => l.section))].join(', ')}: Master Data adds the site first` });
    for (const l of b.data.lines) await pool.query(`UPDATE invoice_line SET tds_section=$3 WHERE invoice_id=$1 AND line_no=$2`, [id, l.lineNo, l.section || null]);
    await audit(pool, { actorId: me(req), action: 'INVOICE_LINE_TDS', entity: 'invoice', entityKey: String(id), newValue: b.data.lines, ip: req.ip });
    return invoiceView(pool, id);
  });

  app.post('/api/invoices/:id/send', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1', [id])).rows[0];
    if (!inv) return reply.code(404).send({ error: 'Not found' });
    // v46e point 18: "Send now" (urgent) for a bill that waits for the next batch
    const now = !!(req.body as any)?.now;
    if (now && inv.status === 'POSTING' && inv.oracle_step === 'QUEUED') {
      if (!(await pool.query(`UPDATE invoice SET oracle_step='LOAD', updated_at=now() WHERE id=$1 AND status='POSTING' AND oracle_step='QUEUED' RETURNING id`, [id])).rowCount) return invoiceView(pool, id);   // v48f row 32
      await audit(pool, { actorId: me(req), action: 'INVOICE_SENT_NOW', entity: 'invoice', entityKey: String(id), ip: req.ip });
      await advanceInvoice(id).catch(() => null);
      return invoiceView(pool, id);
    }
    if (inv.status !== 'AP_REVIEW') return reply.code(400).send({ error: 'Only an invoice in AP review can be sent' });
    { const blk = await billBlock(pool, id); if (blk.blocked) return reply.code(400).send({ error: blockText(blk), blocked: blk }); }   // v48f row 8
    if ((inv.approval_chain ?? []).some((c: ChainStep) => c.status === 'APPROVED' && Number(c.by) === me(req))) return reply.code(403).send({ error: 'You approved this invoice; another AP Finance user sends it to Oracle' });
    // import of services: RCM IGST when the supplier's Oracle site is flagged for it (decision 10n, V30; for Tax team review)
    if (inv.is_import && !inv.reverse_charge && inv.vendor_site_id) {
      const f = await rcmImportFlag(Number(inv.vendor_site_id));
      if (f?.rcm) {
        await pool.query(`UPDATE invoice SET reverse_charge=true, rcm_source='ORACLE_SITE' WHERE id=$1`, [id]); inv.reverse_charge = true;
        await audit(pool, { actorId: me(req), action: 'INVOICE_RCM_FROM_SITE', entity: 'invoice', entityKey: String(id), newValue: { taxCategory: f.category }, ip: req.ip });
      }
    }
    // v47i (3.78 / 3.79 point 9): a TDS section that does not fit the service needs AP's confirmation (logged) before the bill goes
    if (inv.kind === 'NONPO' && inv.vendor_site_id) {
      const site = (await pool.query(`SELECT tds_section FROM supplier_oracle_site WHERE vendor_site_id=$1 LIMIT 1`, [inv.vendor_site_id])).rows[0];
      const ds = (await pool.query(`SELECT description FROM invoice_line WHERE invoice_id=$1`, [id])).rows.map(r => r.description);
      const hint = await tdsHintOf(pool, ds);
      const norm = (x: unknown) => String(x ?? '').toUpperCase().replace(/[\s.()]/g, '');
      if (hint.length && site?.tds_section && !hint.some(h => norm(site.tds_section).includes(norm(h)))) {
        const note = String((req.body as any)?.tdsConfirm ?? '').trim();
        if (note.length < 5) return reply.code(400).send({ error: `TDS: the service looks like ${hint.join(' / ')}, the Oracle site carries ${site.tds_section}. Pick the right site, or confirm the site's section with a reason (Accounting & tax › TDS)`, tdsConfirmNeeded: true });
        await audit(pool, { actorId: me(req), action: 'INVOICE_TDS_CONFIRMED', entity: 'invoice', entityKey: String(id), newValue: { siteSection: site.tds_section, looksLike: hint, reason: note }, ip: req.ip });
      }
    }
    // v48b (Decision Log 4.12): a customs Stop (B other company's document, D possible duplicate) needs AP's reason (logged)
    if (inv.kind === 'NONPO') {
      const stop = await customsSendGate(pool, id, (req.body as any)?.customsConfirm, me(req), req.ip);
      if (stop) return reply.code(400).send({ error: stop, customsConfirmNeeded: true });
    }
    const issues = await readiness(pool, { ...inv, reviewed_by: me(req) });
    if (issues.length) return reply.code(400).send({ error: `Not ready for Oracle: ${issues.join('; ')}` });
    // v48f (tracker row 33): lines with two TDS sections -> one Oracle invoice per section (-A / -B) on the site carrying it
    const split = await tx(db => splitByTds(db, id, me(req)));
    if (split.error) return reply.code(400).send({ error: split.error });
    // v46e point 18: bills wait for the next batch of their OU; "Send now", advances and batches switched off go at once
    const queue = !now && inv.kind !== 'ADVANCE' && (await batchCfg(pool)).enabled;
    for (const sid of split.ids) {
      await pool.query(`UPDATE invoice SET status='POSTING', oracle_step=$3, oracle_req=NULL, batch_id=NULL, queued_at=CASE WHEN $3='QUEUED' THEN now() END,
                          reviewed_by=$2, reviewed_at=now(), gl_date=COALESCE(gl_date, CURRENT_DATE), updated_at=now() WHERE id=$1`, [sid, me(req), queue ? 'QUEUED' : 'LOAD']);
      await audit(pool, { actorId: me(req), action: 'INVOICE_SENT_TO_ORACLE', entity: 'invoice', entityKey: String(sid), newValue: { batch: queue, splitOf: split.ids.length > 1 ? id : undefined }, ip: req.ip });
      if (!queue) await advanceInvoice(sid).catch(() => null);       // first step now; the clock does the rest
    }
    return invoiceView(pool, id);
  });

  app.post('/api/invoices/:id/retry', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1', [id])).rows[0];
    if (!inv) return reply.code(404).send({ error: 'Not found' });
    if (inv.status !== 'ORACLE_ERROR') return reply.code(400).send({ error: 'Only an invoice with an Oracle error can be retried' });
    // created in Oracle already: run validation again; otherwise load again (a rejected group is corrected in place)
    const step = inv.oracle_invoice_id ? 'VALIDATE' : 'LOAD';
    if (step === 'LOAD') {
      const issues = await readiness(pool, { ...inv, reviewed_by: me(req) });
      if (issues.length) return reply.code(400).send({ error: `Not ready for Oracle: ${issues.join('; ')}` });
    }
    await pool.query(`UPDATE invoice SET status='POSTING', oracle_step=$2, oracle_req=NULL, batch_id=NULL, updated_at=now() WHERE id=$1`, [id, step]);   // a retry goes on its own
    await audit(pool, { actorId: me(req), action: 'INVOICE_ORACLE_RETRY', entity: 'invoice', entityKey: String(id), newValue: { step }, ip: req.ip });
    await advanceInvoice(id).catch(() => null);
    return invoiceView(pool, id);
  });

  // ------------------------------------------------------------ late-GST credit note (D12): supplier accepts without GST or rejects
  app.post('/api/supplier/invoices/:id/late-gst', { preHandler: requireUser('SUPPLIER') }, async (req, reply) => {
    const c = await supplierOf(req);
    const id = Number((req.params as any).id);
    const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1 AND case_id=$2', [id, c.id])).rows[0];
    if (!inv) return reply.code(404).send({ error: 'Not found' });
    if (inv.status !== 'SUPPLIER_CONFIRM') return reply.code(400).send({ error: 'Nothing to confirm on this document' });
    const accept = !!(req.body as any)?.accept;
    if (!accept) {
      await pool.query(`UPDATE invoice SET status='REJECTED', note='Supplier did not accept processing without GST; please issue a new document', updated_at=now() WHERE id=$1`, [id]);
      await audit(pool, { actorId: me(req), action: 'INVOICE_LATE_GST_DECLINED', entity: 'invoice', entityKey: String(id), ip: req.ip });
      return invoiceView(pool, id, true);
    }
    // accepted: GST removed from every line, credit = taxable value only (Mitesh 13-Nov)
    await tx(async db => {
      await db.query(`UPDATE invoice_line SET gst_type='NONE', gst_rate=0, gst_amount=0, tax_rate_ids='[]' WHERE invoice_id=$1`, [id]);
      await db.query(`UPDATE invoice SET gst_total=0, invoice_total=taxable_total + round_off, status='PENDING_APPROVAL', confirm_due=NULL, updated_at=now() WHERE id=$1`, [id]);
      await audit(db, { actorId: me(req), action: 'INVOICE_LATE_GST_ACCEPTED', entity: 'invoice', entityKey: String(id), newValue: { note: 'Processed without GST, taxable value only' }, ip: req.ip });
      const r = (await db.query('SELECT login_id FROM app_user WHERE id=$1', [inv.current_approver_id])).rows[0];
      if (r) await sendMail(db, r.login_id, `${inv.doc_type} to approve: ${c.legal_name} ${inv.invoice_num}`, `The ${inv.doc_type} below (processed without GST, late for its financial year) waits for your approval.\n\n${await billTable(db, [id])}\n\nPlease approve it in the AP Portal › Approvals › My approvals.`   /* v48d (4.19 E32) */);
    });
    return invoiceView(pool, id, true);
  });

  // ------------------------------------------------------------ documents added later (point 17): every role that can see the bill
  const addDoc = async (req: FastifyRequest, id: number) => {
    const b = req.body as any;
    const f = await readFile(b);
    await pool.query(`INSERT INTO invoice_doc(invoice_id, kind, doc_name, note, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,'LATER',$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, b.docName ? String(b.docName).slice(0, 120) : null, b.note ? String(b.note).slice(0, 500) : null, f.fileName, f.mime, f.buf.length, f.sha, f.buf, me(req)]);
    await audit(pool, { actorId: me(req), action: 'INVOICE_DOC_ADDED', entity: 'invoice', entityKey: String(id), newValue: { file: f.fileName, docName: b.docName ?? null, note: b.note ?? null }, ip: req.ip });
  };
  // GL date check while AP types it (V19)
  app.get('/api/oracle/period-check', { preHandler: requireUser('AP_FINANCE') }, async (req) => {
    const d = String((req.query as any)?.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return { ok: false, issues: ['Date as YYYY-MM-DD'] };
    const r = await periodIssues(d); return { ok: !r.issues.length, issues: r.issues, note: r.note };
  });

  // AP: after a matrix row was added or changed, build the accounting again (lines not finalised by AP)
  app.post('/api/invoices/:id/repropose', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const inv = (await pool.query(`SELECT i.*, c.supplier_number, c.vendor_id FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1`, [id])).rows[0];
    if (!inv || inv.kind !== 'NONPO') return reply.code(404).send({ error: 'Not found' });
    if (['POSTING', 'IN_ORACLE', 'REJECTED', 'CANCELLED', 'PAID', 'PART_PAID'].includes(inv.status)) return reply.code(400).send({ error: 'The accounting can no longer be changed' });
    const rows = await matrixRows(pool, inv.org_id, inv.supplier_number, Number(inv.taxable_total));
    const named = inv.requester_id ? (await pool.query('SELECT login_id FROM app_user WHERE id=$1', [inv.requester_id])).rows[0]?.login_id : null;
    // L2 (v43n): the LCM expense type of the bill's DK documents first, then the approver named on the bill
    let lcmT: string[] = [];
    try { lcmT = await lcmExpenseTypes(inv.vendor_id ? Number(inv.vendor_id) : null, (await pool.query('SELECT sales_doc_no FROM invoice_line WHERE invoice_id=$1', [id])).rows.flatMap(r => splitNumbers(r.sales_doc_no))); } catch { /* Oracle down */ }
    const lmap = ((await pool.query(`SELECT value FROM setting WHERE key='lcm_matrix_map'`)).rows[0]?.value ?? {}) as Record<string, string[] | string>;
    const byLcm = lcmT.length ? rows.filter(r => matchesLcm(String(r.expense_type ?? ''), lcmT, lmap)) : [];
    const pick = (byLcm.length === 1 ? byLcm[0] : null)
      ?? rows.find(r => [1, 2, 3, 4, 5].some(k => named && String(r[`approver${k}_email`] ?? '').toLowerCase() === String(named).toLowerCase())) ?? (rows.length === 1 ? rows[0] : null);
    if (!rows.length) return reply.code(400).send({ error: `Still no approval matrix row for supplier ${inv.supplier_number} in ${ouName(inv.org_id)}` });
    if (!pick) return reply.code(400).send({ error: `${rows.length} matrix rows fit: the approver named on the bill decides which; check the matrix rows' approvers` });
    await tx(async db => {
      await db.query('UPDATE invoice SET matrix_id=$2, updated_at=now() WHERE id=$1', [id, pick.id]);
      await proposeAndSave(db, id);
      await recheckRouting(db, id, me(req));
      await audit(db, { actorId: me(req), action: 'INVOICE_REPROPOSED', entity: 'invoice', entityKey: String(id), newValue: { matrixId: pick.id }, ip: req.ip });
    });
    return invoiceView(pool, id, false);
  });

  // a required document that is part of the invoice PDF (merged file with LR / POD pages): AP confirms it, no second file
  app.post('/api/invoices/:id/docs/in-file', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id); const docName = String((req.body as any)?.docName ?? '').trim().slice(0, 120);
    if (!docName) return reply.code(400).send({ error: 'Which document?' });
    const f = (await pool.query(`SELECT file_name, mime, size_bytes, sha256, content FROM invoice_doc WHERE invoice_id=$1 AND kind='INVOICE' ORDER BY id LIMIT 1`, [id])).rows[0];
    if (!f) return reply.code(400).send({ error: 'The bill has no invoice file' });
    await pool.query(`INSERT INTO invoice_doc(invoice_id, kind, doc_name, note, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,'LATER',$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, docName, 'Part of the invoice file (confirmed by AP)', f.file_name, f.mime, f.size_bytes, f.sha256, f.content, me(req)]);
    await audit(pool, { actorId: me(req), action: 'INVOICE_DOC_IN_FILE', entity: 'invoice', entityKey: String(id), newValue: { docName }, ip: req.ip });
    return invoiceView(pool, id, false);
  });

  app.post('/api/supplier/invoices/:id/docs', { preHandler: requireUser('SUPPLIER'), bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const c = await supplierOf(req);
    const inv = (await pool.query('SELECT id FROM invoice WHERE id=$1 AND case_id=$2', [Number((req.params as any).id), c.id])).rows[0];
    if (!inv) return reply.code(404).send({ error: 'Not found' });
    await addDoc(req, Number(inv.id));
    return invoiceView(pool, Number(inv.id), true);
  });
  app.post('/api/invoices/:id/docs', { preHandler: requireUser('AP_FINANCE', 'CFO', 'APPROVER', 'REQUESTER'), bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1', [Number((req.params as any).id)])).rows[0];
    if (!inv || !(await canSee(req, inv))) return reply.code(404).send({ error: 'Not found' });
    await addDoc(req, Number(inv.id));
    return invoiceView(pool, Number(inv.id));
  });

  // ------------------------------------------------------------ internal queries to Dorf Ketal colleagues (point 18): never shown to the supplier
  app.get('/api/dk-people', { preHandler: requireUser('AP_FINANCE', 'CFO', 'APPROVER', 'REQUESTER', 'MASTER_DATA', 'ADMIN') }, async () =>
    (await pool.query(`SELECT u.id, u.full_name, e.department, e.unit FROM app_user u LEFT JOIN employee e ON e.code=u.employee_code
                        WHERE u.status='ACTIVE' AND u.user_type <> 'SUPPLIER' ORDER BY u.full_name`)).rows.map(r => ({ id: Number(r.id), name: r.full_name, department: r.department, unit: r.unit })));
  app.post('/api/invoices/:id/queries', { preHandler: requireUser('AP_FINANCE', 'CFO', 'APPROVER', 'REQUESTER') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ toUserId: z.coerce.number().int(), question: z.string().trim().min(3).max(1000) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the colleague and write the question' });
    const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1', [id])).rows[0];
    if (!inv || !(await canSee(req, inv))) return reply.code(404).send({ error: 'Not found' });
    const to = (await pool.query(`SELECT id, login_id FROM app_user WHERE id=$1 AND status='ACTIVE' AND user_type <> 'SUPPLIER'`, [b.data.toUserId])).rows[0];
    if (!to || Number(to.id) === me(req)) return reply.code(400).send({ error: 'Pick another Dorf Ketal user' });
    await pool.query('INSERT INTO invoice_query(invoice_id, asked_by, asked_to, question) VALUES ($1,$2,$3,$4)', [id, me(req), to.id, b.data.question]);
    await audit(pool, { actorId: me(req), action: 'INVOICE_INTERNAL_QUERY', entity: 'invoice', entityKey: String(id), newValue: { to: Number(to.id), note: b.data.question }, ip: req.ip });
    await sendMail(pool, to.login_id, `Question on invoice ${inv.invoice_num} (${inv.portal_ref})`, `${req.user!.fullName ?? 'A colleague'} asks about the invoice below:\n${b.data.question}\n\n${await billTable(pool, [id])}\n\nPlease answer in the AP Portal › Approvals › Questions to me.`   /* v48d (4.19 E41) */);
    return invoiceView(pool, id);
  });
  app.get('/api/invoice-queries', { preHandler: requireUser() }, async (req) =>
    (await pool.query(`SELECT q.id, q.invoice_id, q.question, q.answer, q.created_at, q.answered_at, a.full_name AS asked_by, i.portal_ref, i.invoice_num, c.legal_name AS supplier
                         FROM invoice_query q JOIN app_user a ON a.id=q.asked_by JOIN invoice i ON i.id=q.invoice_id JOIN supplier_case c ON c.id=i.case_id
                        WHERE q.asked_to=$1 ORDER BY (q.answer IS NULL) DESC, q.id DESC LIMIT 200`, [me(req)])).rows.map(r => ({ ...r, invoice_id: Number(r.invoice_id) })));
  app.post('/api/invoice-queries/:qid/answer', { preHandler: requireUser() }, async (req, reply) => {
    const b = z.object({ answer: z.string().trim().min(1).max(2000) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Write the answer' });
    const q = (await pool.query('SELECT * FROM invoice_query WHERE id=$1 AND asked_to=$2', [Number((req.params as any).qid), me(req)])).rows[0];
    if (!q) return reply.code(404).send({ error: 'Not found' });
    await pool.query('UPDATE invoice_query SET answer=$2, answered_at=now() WHERE id=$1', [q.id, b.data.answer]);
    await audit(pool, { actorId: me(req), action: 'INVOICE_QUERY_ANSWERED', entity: 'invoice', entityKey: String(q.invoice_id), newValue: { note: b.data.answer }, ip: req.ip });
    const a = (await pool.query('SELECT login_id FROM app_user WHERE id=$1', [q.asked_by])).rows[0];
    if (a) { const qi = (await pool.query('SELECT portal_ref, invoice_num FROM invoice WHERE id=$1', [q.invoice_id])).rows[0];
      await sendMail(pool, a.login_id, `Your question on invoice ${qi?.invoice_num ?? ''} (${qi?.portal_ref ?? ''}) was answered`,
        `Your question:\n${q.question}\n\nAnswer:\n${b.data.answer}\n\n${await billTable(pool, [Number(q.invoice_id)])}`); }   // v48d (4.19 E42: which bill)
    return { ok: true };
  });

  // ------------------------------------------------------------ out of office & delegation (D33): approvals recorded "on behalf of"
  app.get('/api/delegations', { preHandler: requireUser('APPROVER', 'REQUESTER', 'AP_FINANCE') }, async (req) =>
    (await pool.query(`SELECT d.*, u.full_name AS delegate, o.full_name AS owner FROM delegation d JOIN app_user u ON u.id=d.delegate_id JOIN app_user o ON o.id=d.user_id
                        WHERE (d.user_id=$1 OR d.delegate_id=$1 OR $2) ORDER BY d.id DESC LIMIT 200`, [me(req), hasRole(req.user, 'AP_FINANCE')])).rows
      .map(r => ({ id: Number(r.id), owner: r.owner, ownerId: Number(r.user_id), delegate: r.delegate, delegateId: Number(r.delegate_id), from: r.from_date, to: r.to_date, reason: r.reason, status: r.status })));
  app.post('/api/delegations', { preHandler: requireUser('APPROVER', 'REQUESTER') }, async (req, reply) => {
    const b = z.object({ delegateId: z.coerce.number().int(), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reason: z.string().trim().max(300).optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the delegate and the dates' });
    if (b.data.to < b.data.from) return reply.code(400).send({ error: 'The end date is before the start date' });
    if (b.data.delegateId === me(req)) return reply.code(400).send({ error: 'Pick someone else' });
    // the delegate must be an approver; never a supplier user (D33)
    const ok = (await pool.query(`SELECT 1 FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code='APPROVER'
                                   WHERE u.id=$1 AND u.status='ACTIVE' AND u.user_type <> 'SUPPLIER'`, [b.data.delegateId])).rowCount;
    if (!ok) return reply.code(400).send({ error: 'The delegate must hold the Approver role' });
    const r = await pool.query(`INSERT INTO delegation(user_id, delegate_id, from_date, to_date, reason) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [me(req), b.data.delegateId, b.data.from, b.data.to, b.data.reason ?? null]);
    await audit(pool, { actorId: me(req), action: 'DELEGATION_SET', entity: 'delegation', entityKey: String(r.rows[0].id), newValue: b.data, ip: req.ip });
    return { id: Number(r.rows[0].id) };
  });
  app.post('/api/delegations/:id/end', { preHandler: requireUser('APPROVER', 'REQUESTER', 'AP_FINANCE') }, async (req, reply) => {
    const r = await pool.query(`UPDATE delegation SET status='ENDED' WHERE id=$1 AND (user_id=$2 OR $3) AND status='ACTIVE' RETURNING id`, [Number((req.params as any).id), me(req), hasRole(req.user, 'AP_FINANCE')]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Not found' });
    await audit(pool, { actorId: me(req), action: 'DELEGATION_ENDED', entity: 'delegation', entityKey: String(r.rows[0].id), ip: req.ip });
    return { ok: true };
  });
}
