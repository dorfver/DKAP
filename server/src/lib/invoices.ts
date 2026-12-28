// Release 3, option A: non-PO supplier invoices (Mitesh 21-Nov; prototype vupload / inbox / apq).
// Checks, the Oracle tax mapping and the posting to Oracle through APPS.XXDK_AP_PORTAL_PKG v2.5, as proven on
// EBS_TEST (TC-INV-01b / 03, Decision Log 2.88-2.89):
//   LOAD          load_invoice (checks + AP / JAI interface rows) and Payables Open Interface Import
//   WAIT_IMPORT   import finished -> PROCESSED: Invoice Validation; REJECTED: stop with Oracle's reject codes
//   WAIT_VALIDATE validation finished -> IN_ORACLE with Oracle's validation status and open holds
// A failure stops the invoice at that step (ORACLE_ERROR); AP corrects it and clicks Retry: a rejected group is
// corrected in place by the package (decision 17-Nov).
import { ouName, ouNames } from '../lib/ou.js';
import { pool, type Q } from '../db.js';
import { audit } from './audit.js';
import { sendMail } from './mail.js';
import { billTable } from './mailText.js';
import { oracle, oracleConfigured, type OracleSource } from './oracle.js';
import { GSTIN_RE, STATES, gstinCheckDigit, decrypt, type Check } from './kyc.js';
import { matchesLcm, refChecks } from './dkRefs.js';
import { inForceOn, lineChecks, versionIds } from './agreements.js';
import { normDocNum } from './gstr2b.js';
const gstinValid = (g: string) => GSTIN_RE.test(g) && gstinCheckDigit(g.slice(0, 14)) === g[14];

const PKG = 'apps.xxdk_ap_portal_pkg';
const fail = (message: string) => Object.assign(new Error(message), { oracle: true });
const r2 = (n: number) => Math.round(n * 100) / 100;

export const INV_STATUS: Record<string, string> = {
  PENDING_APPROVAL: 'Pending approval', QUERY: 'Query to supplier', SUPPLIER_CONFIRM: 'Waiting for supplier (late GST)', AP_REVIEW: 'AP review', POSTING: 'Sending to Oracle',
  ORACLE_ERROR: 'Oracle error', IN_ORACLE: 'In Oracle', REJECTED: 'Rejected', CANCELLED: 'Cancelled',
  // v46a PO bills: draft while a line has no GRN; released by AP (ERS invoice keyed and read back = Validated)
  DRAFT: 'Draft (waiting for the GRN)', RELEASED: 'Released',
  ROUTING_FIX: 'Routing to fix (not the right approver)',   // v46e point 4
};
export const DOC_TYPES = ['Tax Invoice', 'Debit Note', 'Credit Note', 'Bill of Supply'] as const;
export const GST_TYPES = ['IGST', 'CGST+SGST', 'NONE'] as const;

export type LineRefs = { salesDocNo?: string | null; salesDocType?: string | null; importRef?: string | null; importRefType?: string | null;
  containerNo?: string | null; consignmentNo?: string | null;
  lrNo?: string | null; vehicleNo?: string | null; ewayBill?: string | null; employeeCode?: string | null; travellerName?: string | null;
  period?: string | null; reimbursement?: boolean;
  // v46i (3.42 pt 8): lane of a transport line (Dorf Ketal only), compared with the agreement's rate card
  laneFrom?: string | null; laneTo?: string | null; vehicleType?: string | null; carrier?: string | null; hazardous?: boolean | null; trips?: number | null };
export type InvLine = { lineNo: number; description: string; hsnSac?: string | null; qty: number; uom?: string | null; rate: number;
  gstType: typeof GST_TYPES[number]; gstRate: number; taxable?: number; gstAmount?: number } & LineRefs;
/** R4 fields the supplier (or the Indexer) confirms against the image when they were read, not taken from the signed QR (R4 / R5). */
export const R4_FIELDS: Record<string, string> = { invoiceNum: 'Invoice number', invoiceDate: 'Invoice date', supplierGstin: 'Your GSTIN on the invoice',
  dkGstin: 'Dorf Ketal GSTIN (bill-to)', taxable: 'Taxable value', gst: 'GST amount', total: 'Invoice total payable (incl. GST)' };
export type InvDraft = { docType: string; invoiceNum: string; invoiceDate: string; supGstSiteId?: number | null; ouLocationId?: number | null;
  placeOfSupply?: string | null; reverseCharge?: boolean; irn?: string | null; origInvoiceNum?: string | null; origInvoiceDate?: string | null;
  description?: string | null; roundOff?: number; requesterId?: number | null; lines: InvLine[]; hasDoc?: boolean;
  docNames?: string[];                                  // supporting documents attached (checklist names, D35)
  docsOnInvoice?: string[];                             // v47e: required documents ticked as shown on the invoice itself
  poNumber?: string | null; dkInternalRef?: string | null; currency?: string | null; supplierCountry?: string | null;
  ackNo?: string | null; ackDate?: string | null; ewayBill?: string | null;
  readingId?: number | null; fieldSources?: Record<string, string>; confirmedFields?: string[]; readTotal?: number | null };                                // supporting documents attached (checklist names, D35)

/** Invoice number as compared for duplicates: case and punctuation ignored, Oracle suffixes -A/-B/-C/-DM/-RE dropped (17-Nov). */
export const DUP_SQL = (col: string) => `regexp_replace(regexp_replace(upper(${col}), '[-/ ](A|B|C|DM|RE)$', ''), '[^A-Z0-9]', '', 'g')`;
export const dupKey = (n: string) => n.toUpperCase().replace(/[-/ ](A|B|C|DM|RE)$/, '').replace(/[^A-Z0-9]/g, '');

/** Financial year label of a date, e.g. 2025-06-10 -> '2025-26'. */
export const fyOf = (date: string) => { const d = new Date(date + 'T00:00:00Z'); const y = d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; return `${y}-${String(y + 1).slice(2)}`; };
/** Late-GST cut-off (D12, Mitesh 17-Nov / 22-Nov): every GST document a supplier submits (invoice, debit note, credit note) for a
 *  financial year must REACH THE PORTAL by the cut-off; after it, it is processed without GST once the supplier accepts.
 *  Finance setting late_gst_cutoff per FY (FY 2025-26 = 30-Sep-2026); a year not in the setting: 30-Sep after the FY end
 *  (two months before the legal 30-Nov). FY = the document's own date; for a credit note the original invoice's date. */
export function gstTimeLimit(basisDate: string, cutoffs: Record<string, string> = {}) {
  const fy = fyOf(basisDate);
  return cutoffs[fy] ?? `${Number(fy.slice(0, 4)) + 1}-09-30`;
}
export const lateGstBasis = (d: { docType: string; invoiceDate?: string; origInvoiceDate?: string | null }) =>
  d.docType === 'Credit Note' ? (d.origInvoiceDate || d.invoiceDate || null) : (d.invoiceDate || null);

/** Facts about a draft the checks and the save both use: MSME (D22), late GST (D12), agreement (D31), required documents (D35). */
export async function invoiceFacts(db: Q, caseId: number, d: InvDraft, receivedOn?: string) {
  const k = (await db.query('SELECT supplier_number, data FROM supplier_case WHERE id=$1', [caseId])).rows[0] ?? {};
  const data = k.data ?? {};
  // D22: Micro / Small only ("Declaration Received" = not MSME), 45 days from the invoice date
  let msme = data.msme === 'Yes' && ['Micro', 'Small'].includes(data.enterprise);
  // v47g (3.71 / 3.72, Mitesh "yes"): a Udyam number on the invoice of a supplier the master does not show as MSME - the bill counts as MSME
  // for the 45-day clock while the MSME master update task is open (tax team review)
  let udyam: string | null = null;
  if (!msme && data.msme !== 'Yes' && d.readingId) {
    udyam = (await db.query(`SELECT result->>'seller_udyam' AS u FROM doc_reading WHERE id=$1`, [d.readingId])).rows[0]?.u ?? null;
    if (udyam && /UDYAM-?[A-Z]{2}-?\d{2}-?\d{7}/i.test(udyam.replace(/\s/g, ''))) msme = true; else udyam = null;
  }
  if (udyam) data.enterprise = `MSME (Udyam ${udyam} on the invoice; type to be confirmed)`;
  const msmeDue = msme && d.invoiceDate ? new Date(Date.parse(d.invoiceDate) + 45 * 86_400_000).toISOString().slice(0, 10) : null;
  // the date the document reached the portal (first submission; a correction keeps it), India time
  const reached = receivedOn ?? new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const cutoffs = (await db.query(`SELECT value FROM setting WHERE key='late_gst_cutoff'`)).rows[0]?.value ?? {};
  const basis = lateGstBasis(d);
  const gstLimit = basis ? gstTimeLimit(basis, cutoffs) : null;
  const lateGst = !!gstLimit && reached > gstLimit && (d.lines ?? []).some(l => l.gstType !== 'NONE');
  const loc = d.ouLocationId ? (await db.query('SELECT org_id FROM ou_location WHERE id=$1', [d.ouLocationId])).rows[0] : null;
  const agrs = loc && k.supplier_number ? (await db.query(`SELECT * FROM agreement WHERE status='ACTIVE' AND supplier_number=$1 AND org_id=$2 ORDER BY valid_to DESC NULLS FIRST`, [k.supplier_number, loc.org_id])).rows : [];
  const agreement = d.invoiceDate ? agrs.find(a => inForceOn(a, d.invoiceDate)) ?? null : null;
  const rates = agreement ? (await db.query(`SELECT * FROM agreement_rate WHERE agreement_id=$1 AND status='ACTIVE'`, [agreement.id])).rows : [];
  const charges = agreement ? (await db.query(`SELECT *, valid_from::text AS valid_from, valid_to::text AS valid_to FROM agreement_charge WHERE agreement_id=$1 ORDER BY seq, id`, [agreement.id])).rows : [];
  // v47i (3.78 / 3.79 point 5): agreements of this supplier that are not Active here, or Active in another unit - named on the Agreement row
  const otherAgrs = loc && k.supplier_number && !agrs.length ? (await db.query(`SELECT a.agreement_no, a.status, a.org_id, a.valid_to::text AS valid_to,
       (SELECT ou_name FROM ou_location o WHERE o.org_id = a.org_id LIMIT 1) AS ou_name
     FROM agreement a WHERE a.supplier_number=$1 AND a.status IN ('DRAFT','PENDING_APPROVAL','ACTIVE') ORDER BY (a.org_id=$2) DESC, a.status`, [k.supplier_number, loc.org_id])).rows : [];
  const ouName = loc ? (await db.query(`SELECT ou_name FROM ou_location WHERE org_id=$1 LIMIT 1`, [loc.org_id])).rows[0]?.ou_name ?? null : null;
  return { msme, msmeDue, udyam, lateGst, gstLimit, basisFy: basis ? fyOf(basis) : null, agreements: agrs, otherAgrs, ouName, agreement, rates, charges, supplierNumber: k.supplier_number as string | null, enterprise: data.enterprise as string | undefined };
}

/** Required supporting documents for a GL natural account (D35, v40): the account picks its expense group (single accounts
 *  or ranges, Masters › Expense groups); the group's documents are M (required) or W (warning). */
export async function requiredDocs(db: Q, account: string | null) {
  if (!account || !/^\d{6}$/.test(account)) return [] as { document: string; level: 'M' | 'W'; group: string }[];
  return (await db.query(`SELECT DISTINCT ON (d.document) d.document, d.level, g.name AS "group"
                            FROM doc_checklist d JOIN expense_group g ON g.id = d.expense_group_id AND g.active
                           WHERE d.active AND EXISTS (
                             SELECT 1 FROM regexp_split_to_table(g.accounts, '\\s*,\\s*') t
                              WHERE (t !~ '-' AND t = $1) OR (t ~ '-' AND $1 BETWEEN split_part(t, '-', 1) AND split_part(t, '-', 2)))
                           ORDER BY d.document, d.level`, [account])).rows;
}

/** Whether a document attached with the name the supplier typed ("LR copy", "POD") is the checklist document
 *  (Mitesh 25-Nov: LR copy attached, the portal said LR missing). Same name, or the same key words. */
const DOC_ALIASES: [RegExp, RegExp][] = [
  [/lorry|\blr\b|consignment|bilty|\bgr\b|goods receipt note.*transport/i, /\blr\b|lorry|consign|bilty|\bgr\b/i],
  [/proof of delivery|\bpod\b/i, /\bpod\b|proof of deliver|delivery (receipt|proof|ack)|acknowledg/i],
  [/e-?way/i, /e-?way|\bewb\b/i],
  [/attendance/i, /attendance/i], [/wage/i, /wage|salary register/i], [/challan|pf|esic/i, /challan|\bpf\b|esic/i],
  [/purchase order|\bpo\b/i, /\bpo\b|purchase order/i], [/agreement|contract/i, /agreement|contract/i],
  [/boarding pass|ticket/i, /boarding|ticket/i], [/hotel|stay/i, /hotel|folio/i],
];
export function docMatches(required: string, attached: string | null | undefined): boolean {
  if (!attached) return false;
  const a = attached.trim().toLowerCase(), r = required.trim().toLowerCase();
  if (a === r || a.includes(r) || r.includes(a)) return true;
  return DOC_ALIASES.some(([req, att]) => req.test(required) && att.test(attached));
}

/** Line amounts as the supplier's invoice shows them: taxable = qty x rate, GST = taxable x rate (2 decimals). */
export function computeLines(lines: InvLine[]) {
  return lines.map((l, i) => {
    const taxable = r2((Number(l.qty) || 0) * (Number(l.rate) || 0));
    const pct = l.gstType === 'NONE' ? 0 : Number(l.gstRate) || 0;
    // CGST and SGST are each rounded, as printed (Mitesh 25-Nov: 437.72 + 437.72 = 875.44, not 875.43 on 18%)
    const gstAmount = /CGST/.test(String(l.gstType)) ? r2(2 * r2(taxable * pct / 200)) : r2(taxable * pct / 100);
    return { ...l, lineNo: i + 1, gstRate: pct, taxable, gstAmount };
  });
}
export function totals(lines: ReturnType<typeof computeLines>, roundOff = 0) {
  const taxable = r2(lines.reduce((a, l) => a + l.taxable, 0));
  const gst = r2(lines.reduce((a, l) => a + l.gstAmount, 0));
  return { taxable, gst, total: r2(taxable + gst + (Number(roundOff) || 0)) };
}
const isSac = (code?: string | null) => !!code && /^99/.test(code);

/** v47e (Decision Log 3.68 point 3b, Mitesh 07-Dec 18:03 "if two source match then no need to confirm again"): the main (R4) fields
 *  that count as verified without a tick, with the reason. A field typed over is never verified.
 *   - invoice number / date: the PDF text and the AI read the same value (reading source TEXT+AI) and the form still has it;
 *   - your GSTIN: the GSTIN read is valid (check digit, the supplier's PAN), is the supplier's registration created in Oracle and is the one picked;
 *   - Dorf Ketal GSTIN: the GSTIN read is a Dorf Ketal GSTIN of the location master and the location picked has it;
 *   - taxable / GST / total: the bill's printed taxable + GST = printed total, and the lines give the same three amounts (within Rs 1). */
/** v47f (3.69 point 3): the lines as the invoice screen fills them from a reading (for the Indexer list, before anyone opens the item). */
export function readingTotals(res: any) {
  const ls: any[] = Array.isArray(res?.lines) ? res.lines : [];
  const hdrGst = ['cgst', 'sgst', 'igst'].reduce((a, k) => a + (Number(res?.[k]) || 0), 0); const hdrPct = Number(res?.taxable_amount) && hdrGst ? Math.round(hdrGst / Number(res.taxable_amount) * 1000) / 10 : 0;
  let taxable = 0, gst = 0;
  for (const l of ls) {
    const amt = Number(l.amount) || (ls.length === 1 && !Number(l.rate) ? Number(res.taxable_amount) || 0 : (Number(l.rate) || 0) * (Number(l.quantity) || 1));
    taxable += amt; if (!l.reimbursement) gst += amt * (Number(l.gst_rate_percent ?? hdrPct) || 0) / 100;
  }
  taxable = Math.round(taxable * 100) / 100; gst = Math.round(gst * 100) / 100;
  return { taxable, gst, total: Math.round((taxable + gst + (Number(res?.round_off) || 0)) * 100) / 100 };
}

export async function r4Verified(db: Q, caseId: number, d: InvDraft, opts: { readingLines?: boolean } = {}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!d.readingId) return out;
  const rd = (await db.query(`SELECT result, sources, ai_result FROM doc_reading WHERE id=$1`, [d.readingId])).rows[0];
  if (!rd) return out;
  const res = rd.result ?? {}; const rs = rd.sources ?? {}; const ai = rd.ai_result ?? {}; const typed = d.fieldSources ?? {};
  const free = (k: string) => typed[k] !== 'TYPED';
  const same = (a: unknown, b: unknown) => String(a ?? '').trim().toUpperCase() === String(b ?? '').trim().toUpperCase() && String(a ?? '').trim() !== '';
  // two sources: the PDF text and the AI read the same value (v47e), or the PDF text value equals the AI's own value kept with the reading (v47f)
  const two = (k: string) => rs[k] === 'TEXT+AI' || (rs[k] === 'TEXT' && same(ai[k], res[k]));
  if (free('invoiceNum') && two('invoice_number') && same(res.invoice_number, d.invoiceNum)) out.invoiceNum = 'PDF text and AI read the same number';
  if (free('invoiceDate') && two('invoice_date') && same(res.invoice_date, d.invoiceDate)) out.invoiceDate = 'PDF text and AI read the same date';
  const sg = String(res.seller_gstin ?? '').trim().toUpperCase();
  if (free('supplierGstin') && sg && GSTIN_RE.test(sg) && gstinCheckDigit(sg.slice(0, 14)) === sg[14] && d.supGstSiteId) {
    const pan = (await db.query('SELECT pan FROM supplier_case WHERE id=$1', [caseId])).rows[0]?.pan;
    const site = (await db.query(`SELECT upper(s.gstin) AS g, EXISTS (SELECT 1 FROM supplier_oracle_site o WHERE o.gst_site_id=s.id AND o.vendor_site_id IS NOT NULL AND o.oracle_status IS DISTINCT FROM 'ENDED_IN_ORACLE') AS live
                                    FROM supplier_site s WHERE s.id=$1 AND s.case_id=$2`, [d.supGstSiteId, caseId])).rows[0];
    if (pan && sg.slice(2, 12) === String(pan).toUpperCase() && site?.g === sg && site.live) out.supplierGstin = 'The GSTIN read is your registration with Dorf Ketal';
  }
  const bg = String(res.buyer_gstin ?? '').trim().toUpperCase();
  if (free('dkGstin') && bg && d.ouLocationId && (await db.query(`SELECT 1 FROM ou_location WHERE id=$1 AND upper(dk_gstin)=$2`, [d.ouLocationId, bg])).rowCount)
    out.dkGstin = 'The GSTIN read is the Dorf Ketal GSTIN of this location';
  const rt = Number(res.taxable_amount), rg = ['cgst', 'sgst', 'igst', 'cess'].reduce((a, k) => a + (Number(res[k]) || 0), 0), rT = Number(res.total_amount);
  const t = opts.readingLines ? readingTotals(res) : totals(computeLines(d.lines ?? []), d.roundOff);
  // v47f (3.69 point 5): GSTR-2B as the second source - the supplier filed the same number, date and taxable value for this Dorf Ketal GSTIN
  if ((!out.invoiceNum || !out.invoiceDate) && d.invoiceNum && d.invoiceDate && t.taxable > 0) {
    const dkg = d.ouLocationId ? (await db.query(`SELECT upper(dk_gstin) AS g FROM ou_location WHERE id=$1`, [d.ouLocationId])).rows[0]?.g : bg;
    const sup = d.supGstSiteId ? (await db.query(`SELECT upper(gstin) AS g FROM supplier_site WHERE id=$1`, [d.supGstSiteId])).rows[0]?.g : sg;
    if (dkg && sup && /^\d{4}-\d{2}-\d{2}$/.test(String(d.invoiceDate)) && (await db.query(`SELECT 1 FROM gstr2b_row WHERE upper(dk_gstin)=$1 AND upper(supplier_gstin)=$2 AND doc_num_norm=$3 AND doc_date=$4::date
                                         AND amended_by IS NULL AND abs(abs(COALESCE(taxable,0)) - $5::numeric) <= 1 LIMIT 1`, [dkg, sup, normDocNum(d.invoiceNum), d.invoiceDate, t.taxable])).rowCount) {
      out.invoiceNum ??= "In GSTR-2B (supplier's filing): same number, date and taxable value";
      out.invoiceDate ??= "In GSTR-2B (supplier's filing): same number, date and taxable value";
    }
  }
  if (Number.isFinite(rt) && Number.isFinite(rT) && rT > 0 && Math.abs(rt + rg + (Number(res.round_off) || 0) - rT) <= 1
      && Math.abs(t.taxable - rt) <= 1 && Math.abs(t.gst - rg) <= 1 && Math.abs(t.total - rT) <= 1)
    for (const k of ['taxable', 'gst', 'total']) out[k] = 'Printed taxable + GST = printed total, and the lines give the same amounts';
  return out;
}

/** Supplier-side checks (prototype "Checks before submit"): FAIL blocks submit, WARN goes with the invoice to Finance. */
export async function invoiceChecks(db: Q, caseId: number, d: InvDraft, selfId?: number, opts: { preview?: boolean; lateRefs?: { p?: Promise<Check[]>; submit?: boolean } } = {}): Promise<Check[]> {
  const out: Check[] = [];
  const add = (area: string, check: string, result: Check['result'], detail: string) => out.push({ area, check, result, message: detail, owner: 'Supplier' });
  const lines = computeLines(d.lines ?? []);
  const t = totals(lines, d.roundOff);
  const loc = d.ouLocationId ? (await db.query('SELECT * FROM ou_location WHERE id=$1 AND active', [d.ouLocationId])).rows[0] : null;
  const site = d.supGstSiteId ? (await db.query('SELECT * FROM supplier_site WHERE id=$1 AND case_id=$2', [d.supGstSiteId, caseId])).rows[0] : null;
  const today = new Date().toISOString().slice(0, 10);
  const maxAge = Number((await db.query(`SELECT value FROM setting WHERE key='invoice_max_age_days'`)).rows[0]?.value ?? 180);

  add('Header', 'Invoice number', d.invoiceNum?.trim() ? (d.invoiceNum.trim().length <= 16 ? 'PASS' : 'FAIL') : 'FAIL',
    !d.invoiceNum?.trim() ? 'Enter the invoice number as printed' : d.invoiceNum.trim().length > 16 ? 'A GST invoice number has at most 16 characters' : d.invoiceNum.trim());
  if (!d.invoiceDate) add('Header', 'Invoice date', 'FAIL', 'Enter the invoice date');
  else if (d.invoiceDate > today) add('Header', 'Invoice date', 'FAIL', 'The invoice date is in the future');
  else {
    const age = Math.round((Date.parse(today) - Date.parse(d.invoiceDate)) / 86_400_000);
    add('Header', 'Invoice date', age > maxAge ? 'WARN' : 'PASS', age > maxAge ? `${age} days old (more than ${maxAge}); Finance checks the GST time limit` : `${age} day(s) old`);
  }
  if (d.invoiceNum?.trim()) {
    const dup = (await db.query(`SELECT portal_ref FROM invoice WHERE case_id=$1 AND ${DUP_SQL('invoice_num')}=$2 AND doc_type=$3 AND status NOT IN ('REJECTED','CANCELLED') AND id IS DISTINCT FROM $4`,
      [caseId, dupKey(d.invoiceNum.trim()), d.docType, selfId ?? null])).rows[0];
    const k = (await db.query('SELECT vendor_id FROM supplier_case WHERE id=$1', [caseId])).rows[0];
    // Oracle: same number with or without the suffixes AP adds (-A/-B, -DM, -RE: 23 cases found 13-Nov)
    const ora = k?.vendor_id ? (await db.query(`SELECT invoice_num FROM ora_invoice WHERE vendor_id=$1 AND ${DUP_SQL('invoice_num')} = $2 AND cancelled_date IS NULL
                                                 AND (($3 = 'Credit Note') = (invoice_type = 'CREDIT')) LIMIT 1`,
      [k.vendor_id, dupKey(d.invoiceNum.trim()), d.docType])).rows[0] : null;
    add('Duplicates', 'Not submitted before', dup || ora ? 'FAIL' : 'PASS',
      dup ? `Already submitted on the portal as ${dup.portal_ref}` : ora ? `Already booked in Oracle as ${ora.invoice_num}` : 'No earlier invoice with this number');
  }
  if (['Credit Note', 'Debit Note'].includes(d.docType))
    // not mandatory (Mitesh 25-Nov): a warning when the supplier does not give the original invoice
    add('Header', 'Original invoice', d.origInvoiceNum?.trim() && d.origInvoiceDate ? 'PASS' : 'WARN', d.origInvoiceNum?.trim() && d.origInvoiceDate ? `${d.origInvoiceNum} of ${d.origInvoiceDate}`
      : `Original invoice number${d.origInvoiceNum?.trim() ? ' date' : ''} not given: AP links the ${d.docType.toLowerCase()} to the original invoice in review`);

  add('GST', 'Your GSTIN on the invoice', site ? (site.reg_type === 'Registered' && site.gstin ? 'PASS' : 'WARN') : 'FAIL',
    !site ? 'Pick the GST registration the invoice is issued from' : site.gstin ? `${site.gstin} (${STATES[site.state_code] ?? site.state_code})` : 'Unregistered (URD): no GST can be charged');
  add('GST', 'Dorf Ketal GSTIN on the invoice', loc ? 'PASS' : 'FAIL', loc ? `${loc.dk_gstin} · ${loc.location_code}` : 'Pick the Dorf Ketal GSTIN / location the invoice is addressed to');
  if (loc && !gstinValid(loc.dk_gstin)) add('GST', 'Dorf Ketal GSTIN format', 'FAIL', 'Not a valid GSTIN');

  if (!lines.length) add('Lines', 'At least one line', 'FAIL', 'Add the invoice lines');
  const inter = site?.state_code && loc ? site.state_code !== loc.state_code || loc.sez : null;
  lines.forEach(l => {
    const n = `Line ${l.lineNo}`;
    if (!l.description?.trim() || !(l.taxable > 0)) add('Lines', `${n} amount`, 'FAIL', 'Enter description, quantity and rate (taxable value above zero)');
    if (!l.hsnSac?.trim()) add('Lines', `${n} HSN / SAC`, 'FAIL', 'Enter the HSN or SAC code printed on the invoice');
    if (d.reverseCharge || site?.reg_type === 'Unregistered' || d.docType === 'Bill of Supply') {
      if (l.gstType !== 'NONE') add('GST', `${n} GST`, 'FAIL', d.reverseCharge ? 'Reverse charge: Dorf Ketal pays the GST, so the invoice carries none' : 'No GST on an unregistered supplier\'s bill or a bill of supply');
    } else if (inter !== null && l.gstType !== 'NONE') {
      const want = inter ? 'IGST' : 'CGST+SGST';
      add('GST', `${n} GST type`, l.gstType === want ? 'PASS' : 'FAIL', l.gstType === want ? want : `${inter ? 'Different states or an SEZ unit' : 'Same state'}: ${want} expected, not ${l.gstType}`);
    }
    if (l.gstType !== 'NONE' && ![0.25, 3, 5, 12, 18, 28, 40].includes(l.gstRate)) add('GST', `${n} GST rate`, 'WARN', `${l.gstRate}% is not a usual GST rate`);
  });
  for (const code of [...new Set(lines.map(l => l.hsnSac?.trim()).filter(Boolean))] as string[]) {
    const known = (await db.query(`SELECT 1 FROM lov_value WHERE set_code IN ('hsn','sac') AND code=$1`, [code])).rowCount;
    const blocked = (await db.query(`SELECT 1 FROM ineligible_hsn WHERE $1 LIKE code || '%' LIMIT 1`, [code])).rowCount;
    if (!known) add('Lines', `HSN / SAC ${code}`, 'WARN', 'Not in the government HSN / SAC list');
    if (blocked) add('GST', `HSN / SAC ${code}`, 'WARN', 'On the Sec 17(5) list: Finance decides on the input tax credit');
  }
  const ro = Number(d.roundOff) || 0;
  if (Math.abs(ro) > 1) add('Totals', 'Round off', 'FAIL', 'Round off can be at most ₹1');
  add('Totals', 'Invoice total', t.total > 0 ? 'PASS' : 'FAIL', `Taxable ₹${t.taxable.toFixed(2)} + GST ₹${t.gst.toFixed(2)}${ro ? ` + round off ₹${ro.toFixed(2)}` : ''} = ₹${t.total.toFixed(2)}`);
  if (d.requesterId) {
    const ok = (await db.query(`SELECT 1 FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code IN ('REQUESTER','APPROVER')
                                 WHERE u.id=$1 AND u.status='ACTIVE' AND (g.org_id IS NULL OR g.org_id=$2)`, [d.requesterId, loc?.org_id ?? -1])).rowCount;
    add('Routing', 'Dorf Ketal contact', ok ? 'PASS' : 'FAIL', ok ? 'The invoice goes to this person for approval' : 'Pick a Dorf Ketal person for this location');
  } else add('Routing', 'Dorf Ketal contact', 'FAIL', 'Pick the Dorf Ketal person who used the service');
  add('Documents', 'Invoice copy', d.hasDoc ? 'PASS' : 'FAIL', d.hasDoc ? 'Attached' : 'Attach the invoice PDF or image');

  // v42 R4 / R5: fields read from the file are confirmed against the image; fields from the signed e-invoice QR are not asked
  if (d.readingId) {
    const rd = (await db.query(`SELECT result->>'document_type' AS dt, upper(trim(result->>'seller_gstin')) AS sg, sources->>'seller_gstin' AS src
                                  FROM doc_reading WHERE id=$1`, [d.readingId])).rows[0];
    // v44 (item 6): a file that is no invoice / debit note / credit note cannot be submitted
    if (String(rd?.dt ?? '').toLowerCase() === 'not a supplier document')
      add('Reading', 'Document type', 'FAIL', 'This file does not look like an invoice, debit note or credit note. Discard it, or attach it to a bill as a supporting document.');
    // v44 (item 9): the bill's GSTIN (QR or read, with the supplier's PAN and a valid check digit) must be one of the supplier's
    // registrations created in Oracle; one still waiting for approval blocks too. A misread GSTIN fails the PAN / check digit and is not used.
    const pan = (await db.query('SELECT pan FROM supplier_case WHERE id=$1', [caseId])).rows[0]?.pan;
    if (rd?.sg && GSTIN_RE.test(rd.sg) && gstinCheckDigit(rd.sg.slice(0, 14)) === rd.sg[14] && pan && rd.sg.slice(2, 12) === String(pan).toUpperCase()) {
      const reg = (await db.query(`SELECT s.id, EXISTS (SELECT 1 FROM supplier_oracle_site o WHERE o.gst_site_id=s.id AND o.vendor_site_id IS NOT NULL) AS live
                                     FROM supplier_site s WHERE s.case_id=$1 AND upper(s.gstin)=$2`, [caseId, rd.sg])).rows;
      const st = STATES[rd.sg.slice(0, 2)] ?? rd.sg.slice(0, 2);
      if (!reg.length) add('Registration', 'GSTIN of the bill', 'FAIL', `The bill is issued from GSTIN ${rd.sg} (${st}), which is not registered with Dorf Ketal. Add it under Registration › Add a GST registration; this bill stays in your drafts and can be submitted once it is approved.`);
      else if (!reg.some(r => r.live)) add('Registration', 'GSTIN of the bill', 'FAIL', `GSTIN ${rd.sg} (${st}) is still waiting for Dorf Ketal's approval: this bill can be submitted once it is approved (it stays in your drafts).`);
      else if (d.supGstSiteId && !reg.some(r => Number(r.id) === Number(d.supGstSiteId)))
        add('Registration', 'GSTIN of the bill', 'FAIL', `The bill is issued from GSTIN ${rd.sg} (${st}): pick that registration`);
    }
    const src = d.fieldSources ?? {}; const ok = new Set(d.confirmedFields ?? []);
    const ver = await r4Verified(db, caseId, d);       // v47e (3.68 point 3b): two sources agree -> no tick needed
    const open = Object.entries(R4_FIELDS).filter(([k]) => src[k] !== 'QR' && !ok.has(k) && !ver[k]).map(([, label]) => label);
    add('Reading', 'Fields confirmed against the image', open.length ? 'FAIL' : 'PASS', open.length ? `Tick to confirm: ${open.join(', ')}`
      : `All main fields confirmed, verified by two sources or by the e-invoice QR${Object.keys(ver).length ? ` (verified: ${Object.keys(ver).map(k => R4_FIELDS[k]).join(', ')})` : ''}`);
    if (d.readTotal != null && Math.abs(Number(d.readTotal) - t.total) > 1)
      add('Reading', 'Total as read from the file', 'WARN', `The file shows ₹${Number(d.readTotal).toFixed(2)}; the lines give ₹${t.total.toFixed(2)}`);
  }
  // v42 duplicates B5 levels 4-6 (17-Nov): Finance decides, so warnings
  if (d.invoiceDate && t.total > 0) {
    const near = (await db.query(`SELECT portal_ref, invoice_num FROM invoice WHERE case_id=$1 AND abs(invoice_total - $2) < 1 AND abs(invoice_date - $3::date) <= 7
                                    AND ${DUP_SQL('invoice_num')} <> $4 AND status NOT IN ('REJECTED','CANCELLED') AND id IS DISTINCT FROM $5 LIMIT 1`,
      [caseId, t.total, d.invoiceDate, dupKey(d.invoiceNum ?? ''), selfId ?? null])).rows[0];
    if (near) add('Duplicates', 'Same amount within 7 days', 'WARN', `${near.portal_ref} (${near.invoice_num}) has the same amount within 7 days of this date`);
  }
  for (const l of lines) {
    if (l.salesDocNo?.trim()) {
      const x = (await db.query(`SELECT i.portal_ref, i.invoice_num FROM invoice_line il JOIN invoice i ON i.id=il.invoice_id
                                  WHERE upper(il.sales_doc_no)=upper($1) AND i.status NOT IN ('REJECTED','CANCELLED') AND i.id IS DISTINCT FROM $2 LIMIT 1`, [l.salesDocNo.trim(), selfId ?? null])).rows[0];
      if (x) add('Duplicates', `Line ${l.lineNo} DK sales document`, 'WARN', `${l.salesDocNo} is already billed on ${x.portal_ref} (${x.invoice_num})`);
    }
    if (l.lrNo?.trim()) {
      const x = (await db.query(`SELECT i.portal_ref, i.invoice_num FROM invoice_line il JOIN invoice i ON i.id=il.invoice_id
                                  WHERE upper(il.lr_no)=upper($1) AND i.status NOT IN ('REJECTED','CANCELLED') AND i.id IS DISTINCT FROM $2 LIMIT 1`, [l.lrNo.trim(), selfId ?? null])).rows[0];
      if (x) add('Duplicates', `Line ${l.lineNo} LR number`, 'WARN', `LR ${l.lrNo} is already on ${x.portal_ref} (${x.invoice_num})`);
    }
    // v48f (tracker row 34, Mitesh 22-Dec 19:43 "add - container number warning"): a container already on another bill
    for (const cn of String((l as any).containerNo ?? '').toUpperCase().match(/[A-Z]{4}\d{7}/g) ?? []) {
      const x = (await db.query(`SELECT i.portal_ref, i.invoice_num, c.legal_name FROM invoice_line il JOIN invoice i ON i.id=il.invoice_id JOIN supplier_case c ON c.id=i.case_id
                                  WHERE upper(il.container_no) LIKE '%' || $1 || '%' AND i.status NOT IN ('REJECTED','CANCELLED') AND i.id IS DISTINCT FROM $2 LIMIT 1`, [cn, selfId ?? null])).rows[0];
      if (x) add('Duplicates', `Line ${l.lineNo} container ${cn}`, 'WARN', `Container ${cn} is already on ${x.portal_ref} (${x.invoice_num}, ${x.legal_name}): billed twice?`);
    }
    if (l.period && !/^\d{4}-\d{2}$/.test(l.period)) add('Lines', `Line ${l.lineNo} period`, 'FAIL', 'Period as YYYY-MM');
  }
  // a correction keeps the date the document first reached the portal (D12)
  const first = selfId ? (await db.query(`SELECT to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d FROM invoice WHERE id=$1`, [selfId])).rows[0]?.d : undefined;
  const f = await invoiceFacts(db, caseId, d, first);
  // MSME (D22): information for the supplier and Finance; TAX TEAM to review the 45-day basis
  if (f.msme) add('MSME', 'Payment due (Sec 43B(h))', 'PASS', `${f.enterprise} enterprise: due by ${f.msmeDue} (45 days from the invoice date)`);
  // late GST (D12): any supplier GST document reaching the portal after the FY cut-off; the supplier is asked to accept it without GST
  if (f.gstLimit && lines.some(l => l.gstType !== 'NONE'))
    add('GST', 'GST time limit', f.lateGst ? 'WARN' : 'PASS', f.lateGst
      ? `Documents of FY ${f.basisFy}${d.docType === 'Credit Note' ? ' (the original invoice\'s year)' : ''} had to reach Dorf Ketal by ${f.gstLimit}: after you submit, you will be asked to accept it without GST (taxable value only)`
      : `FY ${f.basisFy}: within the cut-off ${f.gstLimit}`);
  // agreements & rate contracts (D31): expired agreement = rejected (17-Nov); rate above the rate card = warning
  if (!f.agreements.length && f.supplierNumber) {
    const STATUS: Record<string, string> = { DRAFT: 'draft, not yet Active', PENDING_APPROVAL: 'waiting for approval, not yet Active', ACTIVE: 'Active' };
    const here = (f.otherAgrs ?? []).filter((a: any) => a.ou_name === f.ouName && a.status !== 'ACTIVE');
    const elsewhere = (f.otherAgrs ?? []).filter((a: any) => a.ou_name !== f.ouName && a.status === 'ACTIVE');
    out.push({ area: 'Agreement', check: 'Agreement / rate card', result: 'WARN', owner: 'Finance', message: `No Active agreement or rate card for this supplier in ${f.ouName ?? 'this unit'}: the rate is not checked – the approver confirms it`
      + (here.length ? `. Agreement ${here.map((a: any) => `${a.agreement_no} is ${STATUS[a.status] ?? a.status}`).join('; ')}` : '')
      + (elsewhere.length ? `. Active in another unit: ${elsewhere.map((a: any) => `${a.agreement_no} (${a.ou_name})`).join(', ')}` : '') });
  }
  if (f.agreements.length && d.invoiceDate) {
    if (!f.agreement) add('Agreement', 'Agreement valid on the invoice date', 'FAIL', `Your agreement with Dorf Ketal (${f.agreements.map(a => `${a.agreement_no} to ${a.valid_to ?? 'open-ended'}`).join(', ')}) does not cover ${d.invoiceDate}; ask your Dorf Ketal contact to renew it`);
    else {
      add('Agreement', 'Agreement valid on the invoice date', 'PASS', `${f.agreement.agreement_no} · ${f.agreement.title}`);
      // C3 (v43): every line against the agreed charges / rate card; lines not in the agreement are flagged (decision 10d)
      const ids = await versionIds(db, Number(f.agreement.id));
      const billed = new Map<string, string[]>();
      for (const r of (await db.query(`SELECT DISTINCT i.invoice_num, COALESCE(l.period, to_char(i.invoice_date,'YYYY-MM')) AS period
                                         FROM invoice i JOIN invoice_line l ON l.invoice_id = i.id
                                        WHERE i.agreement_id = ANY($1::int[]) AND i.status NOT IN ('REJECTED','CANCELLED') AND i.doc_type <> 'Credit Note'
                                          AND ($2::bigint IS NULL OR i.id <> $2)`, [ids, selfId ?? null])).rows)
        billed.set(r.period, [...(billed.get(r.period) ?? []), r.invoice_num]);
      const tolPct = Number((await db.query(`SELECT value FROM setting WHERE key='agreement_rate_tolerance_pct'`)).rows[0]?.value ?? 0.1);
      const variance = ((await db.query(`SELECT value FROM setting WHERE key='agreement_variance'`)).rows[0]?.value ?? { mode: 'WARN', blockAbovePct: 5 }) as any;
      if (d.docType !== 'Credit Note')
        for (const c of lineChecks(f.agreement, f.charges, f.rates, lines, { invoiceDate: d.invoiceDate, currency: d.currency, tolerancePct: tolPct, billedPeriods: billed, variance }))
          add(c.area, c.check, c.result === 'INFO' ? 'WARN' : c.result, c.message);
    }
  }
  // v43n: Dorf Ketal references looked up in Oracle; "not found" warnings only on freight / C&F / import type bills (N3) -
  // the supplier's matrix rows decide; with no row yet every bill carrying a reference counts
  let related = true;
  // supporting documents (D35) once the account is known from the approval matrix (one row)
  if (loc && f.supplierNumber) {
    const rows = await matrixRows(db, loc.org_id, f.supplierNumber, t.taxable);
    const accts = [...new Set(rows.map(r => r.natural_account))];
    if (rows.length) {
      const rf = ((await db.query(`SELECT value FROM setting WHERE key='expense_line_refs'`)).rows[0]?.value ?? {}) as Record<string, string[]>;
      related = rows.some(r => r.product === 'BY_PRODUCT' || ['SALES_DOC', 'IMPORT_REF', 'LR'].some(k => (rf[k] ?? []).includes(r.natural_account)));
    }
    if (accts.length === 1) {
      const refs = ((await db.query(`SELECT value FROM setting WHERE key='expense_line_refs'`)).rows[0]?.value ?? {}) as Record<string, string[]>;
      const need = (k: string) => (refs[k] ?? []).includes(accts[0]) || (k === 'SALES_DOC' && rows.some(r => r.product === 'BY_PRODUCT'));
      for (const l of lines) {
        if (need('SALES_DOC') && !l.salesDocNo?.trim()) add('Lines', `Line ${l.lineNo} DK sales document`, 'WARN', 'Freight: add the Dorf Ketal sales / GST / custom / commercial invoice or delivery number it is for');
        if (need('IMPORT_REF') && !l.importRef?.trim()) add('Lines', `Line ${l.lineNo} import reference`, 'WARN', 'Import charges: add the BL / AWB, Bill of Entry or import consignment / job number');
        if (need('LR') && !l.lrNo?.trim()) add('Lines', `Line ${l.lineNo} LR number`, 'WARN', 'Freight: add the lorry receipt / consignment note number');
        if (need('EMPLOYEE') && !l.employeeCode?.trim() && !l.travellerName?.trim()) add('Lines', `Line ${l.lineNo} traveller`, 'WARN', 'Travel: add the Dorf Ketal employee code or the traveller / guest name');
      }
    }
    // v48f (tracker row 28): LR / POD pages inside the invoice file itself (the AI reading lists the other documents of the file)
    const inFile: { type: string; page: number | null }[] = d.readingId
      ? ((await db.query(`SELECT result->'other_documents' AS o FROM doc_reading WHERE id=$1`, [d.readingId])).rows[0]?.o ?? []).filter((x: any) => x?.type) : [];
    if (accts.length === 1) for (const r of await requiredDocs(db, accts[0])) {
      const has = (d.docNames ?? []).includes(r.document); const onInv = (d.docsOnInvoice ?? []).includes(r.document);
      const found = !has && !onInv ? inFile.find(x => docMatches(r.document, ({ LR: 'LR lorry receipt', POD: 'POD proof of delivery', EWAY: 'e-way bill', DC: 'delivery challan', PO: 'purchase order' } as Record<string, string>)[String(x.type).toUpperCase()] ?? String(x.type))) : null;
      add('Documents', r.document, has || onInv || found ? 'PASS' : r.level === 'M' ? 'FAIL' : 'WARN', has ? 'Attached' : onInv ? 'Shown on the invoice itself (ticked)'
        : found ? `Found${found.page ? ` on page ${found.page}` : ''} of the invoice file`
        : `${r.level === 'M' ? 'Required' : 'Expected'} for ${r.group}: attach it as a supporting document, or – when it is in the same PDF as the invoice – tick "Shown on the invoice itself"`);
    }
  }
  // v47e: 5 s on the live checks; v47i (3.78 point 3): 20 s at Submit, the rest finishes in the background (opts.lateRefs)
  out.push(...await refChecks(db, lines, related, undefined, opts.preview ? 5000 : 20000, opts.preview ? undefined : (opts.lateRefs ?? { submit: true })));
  return out;
}

/** Oracle tax rates for a line (AP review default): CGST+SGST -> two rates of half the %, IGST -> one; RCM -> self-assessed. */
export async function defaultTaxRates(db: Q, orgId: number, gstType: string, pct: number, rcm: boolean, taxable: number, interState: boolean) {
  const rates = (await db.query(`SELECT attrs FROM lov_value WHERE set_code='gst_rate' AND enabled AND parent=$1`, [String(orgId)])).rows.map(r => r.attrs);
  const type = rcm ? (interState ? 'IGST' : 'CGST+SGST') : gstType;
  // 0% is a real rate (e.g. P IGST 0% on the original invoice): the debit note carries it at 0% (Mitesh 24-Nov)
  if (type === 'NONE' || !(pct >= 0)) return { taxes: [] as { id: number; name?: string; rate: number; amount: number }[], missing: null as string | null };
  const want = type === 'IGST' ? [['IGST', pct]] : [['CGST', pct / 2], [orgId === 102 ? 'UTGST' : 'SGST', pct / 2]];
  const taxes: { id: number; rate: number; amount: number }[] = []; const missing: string[] = [];
  for (const [t, p] of want as [string, number][]) {
    const hit = rates.find(r => r.type === t && Number(r.pct) === p && !!r.rcm === rcm);
    if (!hit) missing.push(`${rcm ? 'RCM ' : ''}${t} ${p}%`);
    else taxes.push({ id: Number(hit.taxRateId), rate: p, amount: r2(taxable * p / 100) });
  }
  // keep the supplier's GST exactly: put the rounding difference on the last rate
  // (CGST and SGST each rounded, as the line GST is computed – computeLines)
  return { taxes, missing: missing.length ? `No Oracle rate for ${missing.join(', ')} in ${ouName(orgId)}` : null };
}

/** load_invoice payload (package v2.5 body header). Amounts signed: a credit note is negative. */
export async function invoicePayload(db: Q, inv: any) {
  const loc = (await db.query('SELECT * FROM ou_location WHERE id=$1', [inv.ou_location_id])).rows[0]
    ?? (await db.query('SELECT * FROM ou_location WHERE org_id=$1 AND active ORDER BY id LIMIT 1', [inv.org_id])).rows[0];
  const k = (await db.query('SELECT vendor_id FROM supplier_case WHERE id=$1', [inv.case_id])).rows[0];
  const lines = (await db.query('SELECT * FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no', [inv.id])).rows;
  // Oracle type: supplier credit note -> CREDIT; Dorf Ketal debit memo (LD) -> DEBIT; advance -> PREPAYMENT; else STANDARD
  const type = inv.kind === 'ADVANCE' ? 'PREPAYMENT' : inv.doc_type === 'Credit Note' ? 'CREDIT' : inv.doc_type === 'Debit Memo' ? 'DEBIT' : 'STANDARD';
  const sign = ['CREDIT', 'DEBIT'].includes(type) ? -1 : 1;
  const ro = Number(inv.round_off) || 0;
  const roAcct = ro ? ((await db.query(`SELECT value FROM setting WHERE key='invoice_round_off_account'`)).rows[0]?.value ?? {})[String(inv.org_id)] : null;
  if (ro && !roAcct) throw fail(`Round off ₹${ro}: set the round-off account for ${ouName(inv.org_id)} (Masters › Settings › invoice_round_off_account)`);
  const pm = (await db.query(`SELECT value FROM setting WHERE key='invoice_payment_method'`)).rows[0]?.value ?? null;
  // v42: a line split by product sold goes to Oracle as one line per part; each part carries its share of every tax
  // (rounding on the last part, so the GST of the invoice does not change). Needs EBS_TEST test TC-INV-06 before UAT.
  const dists = (await db.query('SELECT line_id, dist_no, amount, gl_account FROM invoice_line_dist WHERE invoice_id=$1 ORDER BY line_id, dist_no', [inv.id])).rows;
  const out: any[] = [];
  for (const l of lines as any[]) {
    if (!l.gl_account) throw fail(`Line ${l.line_no}: GL account missing`);
    const parts = dists.filter(x => Number(x.line_id) === Number(l.id));
    const taxes = (l.tax_rate_ids ?? []) as any[];
    const common = { description: String(l.description).slice(0, 240), organizationId: loc.inv_org_id, locationId: loc.location_id,
      hsn: isSac(l.hsn_sac) ? null : l.hsn_sac, sac: isSac(l.hsn_sac) ? l.hsn_sac : null, blocked: l.blocked ? 'Y' : 'N' };
    if (parts.length < 2) {
      out.push({ no: out.length + 1, amount: sign * Number(l.taxable), account: l.gl_account, ...common,
        taxes: taxes.map((t: any) => ({ taxRateId: t.id, rate: t.rate, amount: sign * Number(t.amount) })) });
      continue;
    }
    const taxable = Number(l.taxable); const given = taxes.map(() => 0);
    parts.forEach((pt, k) => {
      const last = k === parts.length - 1; const share = taxable ? Number(pt.amount) / taxable : 0;
      const tx = taxes.map((t: any, j: number) => { const a = last ? Math.round((Number(t.amount) - given[j]) * 100) / 100 : Math.round(Number(t.amount) * share * 100) / 100; given[j] += a; return { taxRateId: t.id, rate: t.rate, amount: sign * a }; });
      out.push({ no: out.length + 1, amount: sign * Number(pt.amount), account: pt.gl_account, ...common, description: `${common.description}`.slice(0, 230) + ` (${k + 1}/${parts.length})`, taxes: tx });
    });
  }
  if (ro) out.push({ no: out.length + 1, amount: sign * ro, account: roAcct, description: 'Round off', organizationId: loc.inv_org_id, locationId: loc.location_id, hsn: null, sac: null, blocked: 'N', taxes: [] });
  const d = (x: any) => x ? new Date(x).toISOString().slice(0, 10) : null;
  return {
    orgId: inv.org_id, type, invoiceNum: inv.invoice_num, invoiceDate: d(inv.invoice_date),
    glDate: d(inv.gl_date) ?? new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10), vendorId: Number(k.vendor_id), vendorSiteId: Number(inv.vendor_site_id),
    currency: 'INR', amount: sign * Number(inv.invoice_total), description: `${inv.portal_ref} ${inv.description ?? ''}`.trim().slice(0, 240),
    paymentMethod: pm, origInvoiceNum: sign < 0 ? inv.orig_invoice_num ?? null : null, origInvoiceDate: sign < 0 ? d(inv.orig_invoice_date) : null,
    lines: out, ...await peopleRefs(db, inv),
    // v48f (tracker row 9): one-time vendor - header DFF "One Time Supplier" ATTRIBUTE10 account, 11 payee, 13 IFSC (package v4.0)
    ...(inv.otv ? { paymentMethod: inv.otv.method ?? pm, dff: { context: 'One Time Supplier', attribute10: inv.otv_acct_enc ? decrypt(String(inv.otv_acct_enc)) : null,
      attribute11: String(inv.otv.payeeName ?? '').slice(0, 150), attribute13: inv.otv.ifsc ?? null } } : {}),
  };
}

/** v45 ITGC A3: EXTERNAL_DOC_REF = "Portal IN...; submitted by ...; approved by ...; sent by ..." (AP_INVOICES_INTERFACE,
 *  DK_EBS_Interface_Columns_Full.xlsx). v46b: REFERENCE_1 / 2 left empty. */
export async function peopleRefs(db: Q, inv: any) {
  const who = async (id: unknown) => id ? (await db.query(`SELECT u.full_name, u.login_id, u.employee_code FROM app_user u WHERE u.id=$1`, [id])).rows[0] ?? null : null;
  const chain: any[] = Array.isArray(inv.approval_chain) ? inv.approval_chain : [];
  const last = [...chain].reverse().find(c => c.status === 'APPROVED');
  const sub = await who(inv.created_by_dk ?? inv.submitted_by ?? inv.requester_id);
  const appr = await who(last?.by ?? last?.userId ?? inv.approved_by);
  const sent = await who(inv.reviewed_by);
  const name = (u: any) => u ? `${u.full_name}${u.employee_code ? ` (${u.employee_code})` : ''}` : null;
  const text = [`Portal ${inv.portal_ref}`, sub && `submitted by ${name(sub)}`, appr && `approved by ${name(appr)}`, sent && `sent by ${name(sent)}`].filter(Boolean).join('; ');
  // v46b (package v3.2, Decision Log 3.29): REFERENCE_1 / REFERENCE_2 are no longer sent - DK code reads them (RECON_R4R5 R4);
  // the trail is EXTERNAL_DOC_REF only. With package v3.1 still in Oracle the two columns then stay empty as well.
  return { externalDocRef: text.slice(0, 240) };
}

async function log(db: Q, id: number, step: string, status: string, message: string, requestId?: number | null) {
  await db.query(`UPDATE invoice SET oracle_log = oracle_log || $2::jsonb, updated_at=now() WHERE id=$1`,
    [id, JSON.stringify([{ at: new Date().toISOString(), step, status, message: String(message).slice(0, 1500), requestId: requestId ?? null }])]);
}
async function call(ora: OracleSource, proc: string, binds: Record<string, unknown>, outs: string[]) {
  if (!ora.call) throw fail('Oracle connection cannot run the package');
  const args = [...Object.keys(binds), ...outs].map(k => `p_${k} => :${k}`).join(', ');
  const r = await ora.call(`BEGIN ${PKG}.${proc}(${args}); END;`, binds, outs);
  if (outs.includes('message') && r.status !== 'S') throw fail(`${proc}: ${r.message ?? 'failed'}`);
  return r;
}
async function finished(ora: OracleSource, req: number): Promise<boolean> {
  const r = await call(ora, 'request_status', { request_id: req }, ['phase', 'status', 'completion_text']);
  if (r.phase !== 'C') return false;
  if (!['C', 'G'].includes(r.status)) throw fail(`The Oracle request ended with status ${r.status}: ${r.completion_text ?? ''}`);
  return true;
}
/** v45: the key Oracle knows a record by - its reference before the v45 renumbering if it had one (already in Oracle), else the current one. */
export const oraKey = (r: { former_ref?: string | null; portal_ref?: string | null; ref?: string | null }) => String(r.former_ref || r.portal_ref || r.ref);

export async function invoiceResult(ora: OracleSource, ref: string) {
  if (!ora.call) throw fail('Oracle connection cannot run the package');
  const r = await ora.call(`BEGIN :res_clob := ${PKG}.invoice_result(p_portal_ref => :portal_ref); END;`, { portal_ref: ref }, ['res_clob']);
  return JSON.parse(r.res_clob || '{}') as { interfaceStatus?: string; importRequestId?: number; rejections?: { level: string; line?: number; code: string }[];
    invoiceId?: number; invoiceNum?: string; amount?: number; validationStatus?: string; openHolds?: { hold: string; reason?: string }[] };
}

/** Advances one invoice by one step. Returns the new status. */
export async function advanceInvoice(id: number): Promise<string> {
  const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1', [id])).rows[0];
  if (!inv || inv.status !== 'POSTING') return inv?.status;
  const ora = await oracle();
  const step = (inv.oracle_step ?? 'LOAD') as string;
  const go = (next: string, req: number | null = null) => pool.query('UPDATE invoice SET oracle_step=$2, oracle_req=$3, updated_at=now() WHERE id=$1', [id, next, req]);
  try {
    // v46e point 18: a bill waiting for the next batch, or imported in a batch and waiting for the batch validation
    if (step === 'QUEUED' || step === 'IN_BATCH' || step === 'BATCH_VALIDATE') return 'POSTING';
    if (step === 'LOAD') {
      // v48f (tracker row 32): one load per bill - claim the step first, so "Send now" and the scheduler never both load it
      if (!(await pool.query(`UPDATE invoice SET oracle_step='LOADING', updated_at=now() WHERE id=$1 AND status='POSTING' AND COALESCE(oracle_step,'LOAD')='LOAD' RETURNING id`, [id])).rowCount) return 'POSTING';
      const p = await invoicePayload(pool, inv);
      const r = await call(ora, 'load_invoice', { portal_ref: oraKey(inv), payload: JSON.stringify(p) }, ['request_id', 'status', 'message']);
      await log(pool, id, step, 'OK', r.message, Number(r.request_id));
      await go('WAIT_IMPORT', Number(r.request_id));
    } else if (step === 'VALIDATE') {                     // Retry after the invoice exists in Oracle
      const v = await call(ora, 'submit_invoice_validation', { portal_ref: oraKey(inv) }, ['request_id', 'status', 'message']);
      await log(pool, id, step, 'OK', v.message, Number(v.request_id));
      await go('WAIT_VALIDATE', Number(v.request_id));
    } else if (step === 'WAIT_IMPORT' || step === 'WAIT_VALIDATE') {
      if (!(await finished(ora, Number(inv.oracle_req)))) return 'POSTING';
      const res = await invoiceResult(ora, oraKey(inv));
      if (step === 'WAIT_IMPORT') {
        if (res.interfaceStatus !== 'PROCESSED' || !res.invoiceId) {
          const why = (res.rejections ?? []).map(x => `${x.level === 'LINE' ? `line ${x.line}: ` : ''}${x.code}`).join(', ');
          // v48f (tracker row 32): a DUPLICATE rejection beside a PROCESSED row of the same bill means the bill was created by its
          // first interface row: link it and go on to validation instead of stopping
          const dupOf = /DUPLICATE INVOICE NUMBER/i.test(why) ? await createdTwin(ora, inv) : null;
          if (!dupOf) throw fail(`Payables import: ${res.interfaceStatus ?? 'no row'}${why ? ` (${why})` : ''}`);
          res.invoiceId = dupOf.invoiceId; res.invoiceNum = dupOf.invoiceNum;
          await log(pool, id, step, 'WARN', `Second interface row rejected as a duplicate; the bill's first row had created invoice ${dupOf.invoiceNum} (id ${dupOf.invoiceId}) – linked`, Number(inv.oracle_req));
        }
        await pool.query('UPDATE invoice SET oracle_invoice_id=$2 WHERE id=$1', [id, res.invoiceId]);
        await log(pool, id, step, 'OK', `Invoice ${res.invoiceNum} created in Oracle`, Number(inv.oracle_req));
        if (inv.batch_id) { await go('BATCH_VALIDATE'); return 'POSTING'; }   // v46e: one validation for the whole batch
        const v = await call(ora, 'submit_invoice_validation', { portal_ref: oraKey(inv) }, ['request_id', 'status', 'message']);
        await log(pool, id, step, 'OK', v.message, Number(v.request_id));
        await go('WAIT_VALIDATE', Number(v.request_id));
      } else {
        const holds = res.openHolds ?? [];
        await pool.query(`UPDATE invoice SET status='IN_ORACLE', oracle_step='DONE', oracle_req=NULL, oracle_status=$2, oracle_holds=$3, updated_at=now() WHERE id=$1`,
          [id, res.validationStatus ?? null, JSON.stringify(holds)]);
        await log(pool, id, step, holds.length ? 'WARN' : 'OK', `Validated: ${res.validationStatus === 'UNPAID' ? 'UNPAID (prepayment validated, not yet paid)' : res.validationStatus ?? '?'}${holds.length ? `; holds ${holds.map(h => h.hold).join(', ')}` : ''}`, Number(inv.oracle_req));
        await audit(pool, { actorId: null, action: 'INVOICE_IN_ORACLE', entity: 'invoice', entityKey: String(id),
          newValue: { invoiceId: res.invoiceId, validation: res.validationStatus, holds: holds.map(h => h.hold) } });
        return 'IN_ORACLE';
      }
    }
    return 'POSTING';
  } catch (e) {
    return oracleFail(inv, step, (e as Error).message);
  }
}

/** v48f (tracker row 32): the Oracle invoice the bill's own earlier interface row created (same OU, supplier site and invoice
 *  number, created from the portal's interface source, not cancelled), or null. */
export async function createdTwin(ora: OracleSource, inv: any): Promise<{ invoiceId: number; invoiceNum: string } | null> {
  try {
    const rows = await ora.select(`SELECT invoice_id, invoice_num, source FROM apps.xxdk_ap_portal_inv_v
                                    WHERE org_id = :o AND vendor_site_id = :s AND UPPER(invoice_num) = UPPER(:n) AND cancelled_date IS NULL`,
      { o: Number(inv.org_id), s: Number(inv.vendor_site_id), n: String(inv.oracle_invoice_num ?? inv.invoice_num) });
    const mine = rows.filter(r => /PORTAL|DK_AP|XXDK/i.test(String(r.source ?? '')));
    return mine.length === 1 ? { invoiceId: Number(mine[0].invoice_id), invoiceNum: String(mine[0].invoice_num) } : null;
  } catch { return null; }
}

/** v48f (tracker row 32), once after install and then hourly: bills stopped by a DUPLICATE rejection whose first interface row
 *  created the Oracle invoice are linked to it and go on to validation (e.g. WT112650606, voucher 1027076205). */
export async function relinkDuplicates(): Promise<number> {
  if (!oracleConfigured()) return 0;
  const ora = await oracle(); let n = 0;
  for (const inv of (await pool.query(`SELECT i.* FROM invoice i WHERE i.status='ORACLE_ERROR' AND i.oracle_invoice_id IS NULL
                                        AND i.oracle_log::text ~* 'DUPLICATE INVOICE NUMBER'`)).rows) {
    const t = await createdTwin(ora, inv);
    if (!t) continue;
    await pool.query(`UPDATE invoice SET oracle_invoice_id=$2, status='POSTING', oracle_step='VALIDATE', oracle_req=NULL, updated_at=now() WHERE id=$1`, [inv.id, t.invoiceId]);
    await log(pool, Number(inv.id), 'WAIT_IMPORT', 'WARN', `Linked to invoice ${t.invoiceNum} (id ${t.invoiceId}) that the bill's first interface row created; the second row was the duplicate (v48f)`);
    await audit(pool, { actorId: null, action: 'INVOICE_DUPLICATE_LINKED', entity: 'invoice', entityKey: String(inv.id), newValue: t });
    n++;
  }
  return n;
}

async function oracleFail(inv: any, step: string, msg: string) {
  const id = Number(inv.id);
  await log(pool, id, step, 'ERROR', msg, inv.oracle_req);
  await pool.query(`UPDATE invoice SET status='ORACLE_ERROR', updated_at=now() WHERE id=$1`, [id]);
  await audit(pool, { actorId: null, action: 'INVOICE_ORACLE_ERROR', entity: 'invoice', entityKey: String(id), newValue: { step, message: msg.slice(0, 500) } });
  const by = (await pool.query('SELECT login_id FROM app_user WHERE id=$1', [inv.reviewed_by])).rows[0];
  if (by) await sendMail(pool, by.login_id, `Invoice ${inv.portal_ref}: Oracle posting stopped`, `The invoice below stopped at step ${step} while being sent to Oracle:\n${msg}\n\n${await billTable(pool, [Number(inv.id)])}\n\nCorrect it on the bill and click Retry.`   /* v48d (4.19 E43: invoice details) */);
  return 'ORACLE_ERROR';
}

// ---------------------------------------------------------------- v46e point 18: batch send to Oracle (package v3.4)
export async function batchCfg(db: Q) {
  const v = ((await db.query(`SELECT value FROM setting WHERE key='oracle_batch'`)).rows[0]?.value ?? {}) as { enabled?: boolean; minutes?: number };
  return { enabled: v.enabled !== false, minutes: Math.max(1, Number(v.minutes ?? 15)) };
}
/** When the next batch runs (the batch clock starts from the last batch, persisted in oracle_batch). */
export async function nextBatchAt(db: Q) {
  const cfg = await batchCfg(db);
  const last = (await db.query(`SELECT max(created_at) AS t FROM oracle_batch`)).rows[0]?.t as Date | null;
  return new Date(Math.max(Date.now(), (last ? new Date(last).getTime() : 0) + cfg.minutes * 60_000));
}
let v34: boolean | null = null; let v34At = 0;
async function hasBatchPkg(ora: OracleSource) {
  if (v34 !== null && Date.now() - v34At < 600_000) return v34;
  try { v34 = (await ora.select(`SELECT procedure_name FROM all_procedures WHERE owner = 'APPS' AND object_name = 'XXDK_AP_PORTAL_PKG' AND procedure_name = 'SUBMIT_BATCH_IMPORT'`, {})).length > 0; }
  catch { v34 = false; }
  v34At = Date.now(); return v34;
}

/** Every minute: batches waiting for their import or validation move on; every `minutes` the queued bills of each OU
 *  go in one interface group with one import. Without package v3.4 the queued bills are sent one by one. */
export async function batchTick(force = false): Promise<{ batches: number; bills: number }> {
  if (!oracleConfigured()) return { batches: 0, bills: 0 };
  const ora = await oracle();
  // 1. imported batches: one validation once every bill has its import result
  for (const b of (await pool.query(`SELECT * FROM oracle_batch WHERE status='IMPORTING'`)).rows) {
    const waiting = Number((await pool.query(`SELECT count(*) n FROM invoice WHERE batch_id=$1 AND status='POSTING' AND oracle_step IN ('IN_BATCH','WAIT_IMPORT')`, [b.id])).rows[0].n);
    if (waiting) continue;
    const ids = (await pool.query(`SELECT id FROM invoice WHERE batch_id=$1 AND status='POSTING' AND oracle_step='BATCH_VALIDATE'`, [b.id])).rows.map(r => Number(r.id));
    if (!ids.length) { await pool.query(`UPDATE oracle_batch SET status='DONE', updated_at=now() WHERE id=$1`, [b.id]); continue; }
    try {
      const v = await call(ora, 'submit_batch_validation', { org_id: Number(b.org_id) }, ['request_id', 'status', 'message']);
      for (const id of ids) await log(pool, id, 'BATCH_VALIDATE', 'OK', `${v.message} – batch ${b.group_id}`, Number(v.request_id));
      await pool.query(`UPDATE invoice SET oracle_step='WAIT_VALIDATE', oracle_req=$2, updated_at=now() WHERE id = ANY($1)`, [ids, Number(v.request_id)]);
      await pool.query(`UPDATE oracle_batch SET status='VALIDATING', validate_req=$2, updated_at=now() WHERE id=$1`, [b.id, Number(v.request_id)]);
    } catch (e) {
      // the batch validation could not be submitted: each bill is validated on its own (v3.3 path)
      await pool.query(`UPDATE invoice SET oracle_step='VALIDATE', oracle_req=NULL, updated_at=now() WHERE id = ANY($1)`, [ids]);
      await pool.query(`UPDATE oracle_batch SET status='VALIDATING', message=$2, updated_at=now() WHERE id=$1`, [b.id, `Batch validation not submitted, one by one: ${(e as Error).message}`.slice(0, 1000)]);
    }
  }
  await pool.query(`UPDATE oracle_batch b SET status='DONE', updated_at=now() WHERE status='VALIDATING'
                      AND NOT EXISTS (SELECT 1 FROM invoice i WHERE i.batch_id=b.id AND i.status='POSTING')`);
  // 2. a new batch per OU, every `minutes`
  const cfg = await batchCfg(pool);
  const queued = (await pool.query(`SELECT org_id, array_agg(id ORDER BY queued_at, id) AS ids FROM invoice WHERE status='POSTING' AND oracle_step='QUEUED' GROUP BY org_id`)).rows;
  if (!queued.length) return { batches: 0, bills: 0 };
  if (!force && cfg.enabled && (await nextBatchAt(pool)).getTime() > Date.now() + 1000) return { batches: 0, bills: 0 };
  const batchOk = cfg.enabled && await hasBatchPkg(ora);
  let batches = 0, bills = 0;
  for (const q of queued) {
    const ids = (q.ids as any[]).map(Number);
    if (!batchOk) {     // package v3.4 not there (or batches switched off): one by one, as before
      await pool.query(`UPDATE invoice SET oracle_step='LOAD', updated_at=now() WHERE id = ANY($1)`, [ids]);
      for (const id of ids) { await log(pool, id, 'QUEUED', 'WARN', cfg.enabled ? 'Package v3.4 not in Oracle yet: sent on its own' : 'Batches switched off: sent on its own'); await advanceInvoice(id).catch(() => null); }
      bills += ids.length; continue;
    }
    // interface GROUP_ID 'DKAPB-<batch id>-<OU>' (unique; v3.4 finds a bill's header in it by its lines' REFERENCE_KEY1)
    const bid = Number((await pool.query(`SELECT nextval(pg_get_serial_sequence('oracle_batch','id')) AS id`)).rows[0].id);
    const b = (await pool.query(`INSERT INTO oracle_batch(id, org_id, group_id, invoices) VALUES ($1::int, $2::int, 'DKAPB-' || $1::text || '-' || $2::text, $3) RETURNING *`,
      [bid, q.org_id, ids.length])).rows[0];
    batches++;
    let loaded = 0, failed = 0;
    for (const id of ids) {
      const inv = (await pool.query('SELECT * FROM invoice WHERE id=$1', [id])).rows[0];
      if (!inv || inv.status !== 'POSTING' || inv.oracle_step !== 'QUEUED') continue;
      // v48f (tracker row 32): claim the bill for this batch, so a "Send now" at the same moment cannot load it a second time
      if (!(await pool.query(`UPDATE invoice SET oracle_step='LOADING', updated_at=now() WHERE id=$1 AND status='POSTING' AND oracle_step='QUEUED' RETURNING id`, [id])).rowCount) continue;
      try {
        const p = await invoicePayload(pool, inv);
        const r = await call(ora, 'load_invoice', { portal_ref: oraKey(inv), payload: JSON.stringify(p), batch_group: b.group_id, submit_import: 'N' }, ['request_id', 'status', 'message']);
        await log(pool, id, 'LOAD', 'OK', `${r.message} (batch of ${ids.length})`);
        await pool.query(`UPDATE invoice SET batch_id=$2, oracle_step='IN_BATCH', updated_at=now() WHERE id=$1`, [id, b.id]);
        loaded++;
      } catch (e) { failed++; await oracleFail(inv, 'LOAD', (e as Error).message); }
    }
    bills += loaded;
    if (!loaded) { await pool.query(`UPDATE oracle_batch SET status='ERROR', failed=$2, message='No bill could be loaded', updated_at=now() WHERE id=$1`, [b.id, failed]); continue; }
    try {
      const r = await call(ora, 'submit_batch_import', { org_id: Number(q.org_id), batch_group: b.group_id }, ['request_id', 'status', 'message']);
      const inB = (await pool.query(`SELECT id FROM invoice WHERE batch_id=$1 AND oracle_step='IN_BATCH'`, [b.id])).rows.map(x => Number(x.id));
      for (const id of inB) await log(pool, id, 'IMPORT', 'OK', r.message, Number(r.request_id));
      await pool.query(`UPDATE invoice SET oracle_step='WAIT_IMPORT', oracle_req=$2, updated_at=now() WHERE id = ANY($1)`, [inB, Number(r.request_id)]);
      await pool.query(`UPDATE oracle_batch SET status='IMPORTING', loaded=$2, failed=$3, import_req=$4, updated_at=now() WHERE id=$1`, [b.id, loaded, failed, Number(r.request_id)]);
    } catch (e) {
      const msg = (e as Error).message;
      for (const x of (await pool.query(`SELECT * FROM invoice WHERE batch_id=$1 AND oracle_step='IN_BATCH'`, [b.id])).rows) await oracleFail(x, 'IMPORT', `Batch import not submitted: ${msg}`);
      await pool.query(`UPDATE oracle_batch SET status='ERROR', loaded=$2, failed=$3, message=$4, updated_at=now() WHERE id=$1`, [b.id, loaded, failed, msg.slice(0, 1000)]);
    }
  }
  return { batches, bills };
}

/** Scheduler: moves every invoice in POSTING on, steps back to back until it waits for a concurrent request. */
export async function invoiceTick(): Promise<number> {
  if (!oracleConfigured()) return 0;
  const ids = (await pool.query(`SELECT id FROM invoice WHERE status='POSTING' AND COALESCE(oracle_step,'') NOT IN ('QUEUED','IN_BATCH','BATCH_VALIDATE') ORDER BY updated_at LIMIT 20`)).rows.map(r => Number(r.id));
  for (const id of ids) {
    for (let i = 0; i < 6; i++) {
      const before = (await pool.query('SELECT oracle_step FROM invoice WHERE id=$1', [id])).rows[0]?.oracle_step;
      if ((await advanceInvoice(id)) !== 'POSTING') break;
      const after = (await pool.query('SELECT oracle_step FROM invoice WHERE id=$1', [id])).rows[0]?.oracle_step;
      if (after === before) break;
    }
  }
  return ids.length;
}

// ---------------------------------------------------------------- approval & GL matrix (D33)
export type ChainStep = { level: number; name: string; email?: string | null; userId: number | null; status: 'PENDING' | 'APPROVED'; by?: number; at?: string; note?: string | null };
const userByEmail = async (db: Q, email?: string | null) => !email || !email.includes('@') ? null
  : (await db.query(`SELECT id, full_name FROM app_user WHERE lower(login_id)=lower($1) AND status='ACTIVE' AND user_type <> 'SUPPLIER'`, [email.trim()])).rows[0] ?? null;

/** Matrix rows for a supplier in an OU at a taxable value: bands keep the lowest band that covers the value. */
export async function matrixRows(db: Q, orgId: number, supplierNumber: string | null, taxable: number) {
  if (!supplierNumber) return [];
  const rows = (await db.query(`SELECT * FROM approval_matrix WHERE status='ACTIVE' AND org_id=$1 AND supplier_number=$2
                                   AND (value_from IS NULL OR $3 > value_from) AND (value_to IS NULL OR $3 <= value_to) ORDER BY id`, [orgId, supplierNumber, taxable])).rows;
  const minTo = new Map<string, number>();
  for (const r of rows) if (r.value_to != null) minTo.set(r.expense_type, Math.min(minTo.get(r.expense_type) ?? Infinity, Number(r.value_to)));
  return rows.filter(r => r.value_to == null || Number(r.value_to) === minTo.get(r.expense_type));
}
export async function chainOf(db: Q, row: any): Promise<ChainStep[]> {
  const out: ChainStep[] = [];
  for (let k = 1; k <= 5; k++) {
    const email = row[`approver${k}_email`]; if (!email) continue;
    const u = await userByEmail(db, email);
    out.push({ level: out.length + 1, name: u?.full_name ?? row[`approver${k}_name`] ?? email, email, userId: u ? Number(u.id) : null, status: 'PENDING' });
  }
  return out;
}
/** Routing at submission. One matrix row: its approvers level by level. Several (types of expense, alternative 2nd approvers):
 *  the first approver they share - or the person the supplier named - picks the row when approving. None: the named person. */
export async function routeInvoice(db: Q, orgId: number, supplierNumber: string | null, taxable: number, namedId: number | null, lcmTypes: string[] = []) {
  const named = namedId ? (await db.query('SELECT id, full_name, login_id FROM app_user WHERE id=$1', [namedId])).rows[0] : null;
  let rows = await matrixRows(db, orgId, supplierNumber, taxable);
  const notes: { result: 'PASS' | 'WARN'; message: string }[] = [];
  if (named) {
    const mine = rows.filter(r => [1, 2, 3, 4, 5].some(k => String(r[`approver${k}_email`] ?? '').toLowerCase() === String(named.login_id).toLowerCase()));
    if (mine.length) rows = mine;
  }
  // L2 (v43n): several rows fit -> the LCM expense type of the bill's DK documents picks (setting lcm_matrix_map, else the names)
  if (rows.length > 1 && lcmTypes.length) {
    const map = ((await db.query(`SELECT value FROM setting WHERE key='lcm_matrix_map'`)).rows[0]?.value ?? {}) as Record<string, string[] | string>;
    const hit = rows.filter(r => matchesLcm(String(r.expense_type ?? ''), lcmTypes, map));
    if (hit.length && hit.length < rows.length) { rows = hit; notes.push({ result: 'PASS', message: `Matrix row(s) chosen from the LCM expense type: ${lcmTypes.join(', ')}` }); }
  }
  let chain: ChainStep[]; let matrixId: number | null = null; let options: number[] = [];
  if (!rows.length) {
    chain = named ? [{ level: 1, name: named.full_name, email: named.login_id, userId: Number(named.id), status: 'PENDING' }] : [];
    notes.push({ result: 'WARN', message: `No approval matrix row for supplier ${supplierNumber ?? '?'} in ${ouName(orgId)}: routed to the person the supplier named; add a row in Masters › Approval & GL matrix` });
  } else if (rows.length === 1) {
    matrixId = rows[0].id; chain = await chainOf(db, rows[0]);
    notes.push({ result: 'PASS', message: `Matrix row: ${rows[0].expense_type} · ${rows[0].natural_account} · ${chain.map(c => c.name).join(' → ')}` });
  } else {
    options = rows.map(r => r.id);
    const first = new Set(rows.map(r => String(r.approver1_email).toLowerCase()));
    const u = first.size === 1 ? await userByEmail(db, rows[0].approver1_email) : null;
    chain = u ? [{ level: 1, name: u.full_name, email: rows[0].approver1_email, userId: Number(u.id), status: 'PENDING' }]
      : named ? [{ level: 1, name: named.full_name, email: named.login_id, userId: Number(named.id), status: 'PENDING' }]
      : [{ level: 1, name: rows[0].approver1_name ?? rows[0].approver1_email, email: rows[0].approver1_email, userId: null, status: 'PENDING' }];
    notes.push({ result: 'PASS', message: `${rows.length} matrix rows (${[...new Set(rows.map(r => r.expense_type))].join(', ')}): ${chain[0].name} picks the type of expense when approving` });
  }
  for (const c of chain) if (!c.userId) notes.push({ result: 'WARN', message: `Approver ${c.name} has no portal login: the Admin creates it, or AP Finance reassigns the level` });
  return { chain, matrixId, options, notes, current: chain.find(c => c.status === 'PENDING')?.userId ?? null };
}

/** v46d (Mitesh 30-Nov point B): the routing check is run again when AP opens a non-PO bill and on "Propose again from the matrix".
 *  It replaces the Routing rows of the checks, says when and by whom it was re-checked, and which part of the matrix key did not match
 *  (supplier, OU, value band, ended row, the approver named on the bill). The approval chain itself is not changed here. */
export async function recheckRouting(db: Q, invoiceId: number, actorId: number | null) {
  const inv = (await db.query(`SELECT i.id, i.kind, i.status, i.org_id, i.taxable_total, i.requester_id, i.matrix_id, i.checks, c.supplier_number
                                 FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1`, [invoiceId])).rows[0];
  if (!inv || inv.kind !== 'NONPO' || ['POSTING', 'IN_ORACLE', 'REJECTED', 'CANCELLED', 'PAID', 'PART_PAID'].includes(inv.status)) return false;
  const taxable = Number(inv.taxable_total); const sup = inv.supplier_number as string | null; const org = Number(inv.org_id);
  const notes: { result: 'PASS' | 'WARN'; message: string }[] = [];
  const rows = await matrixRows(db, org, sup, taxable);
  const named = inv.requester_id ? (await db.query('SELECT full_name, login_id FROM app_user WHERE id=$1', [inv.requester_id])).rows[0] : null;
  const inr = (n: unknown) => `₹${Number(n).toLocaleString('en-IN')}`;
  if (!rows.length) {
    const all = sup ? (await db.query(`SELECT org_id, status, value_from, value_to, expense_type FROM approval_matrix WHERE supplier_number=$1`, [sup])).rows : [];
    const act = all.filter(r => r.status === 'ACTIVE');
    const here = act.filter(r => Number(r.org_id) === org);
    const why = !sup ? 'the bill has no Oracle supplier number'
      : !all.length ? `supplier ${sup} has no matrix row in any OU`
      : !act.length ? `supplier ${sup} has matrix rows, but all are ended`
      : !here.length ? `supplier ${sup} has rows only in ${ouNames(act.map(r => r.org_id))}, not in ${ouName(org)}`
      : `${ouName(org)} has ${here.length} row(s) for supplier ${sup}, but no value band covers the taxable value ${inr(taxable)} (bands: ${here.map(r => `${r.value_from != null ? `above ${inr(r.value_from)}` : 'from 0'}${r.value_to != null ? ` up to ${inr(r.value_to)}` : ''}`).join('; ')})`;
    notes.push({ result: 'WARN', message: `No approval matrix row fits: ${why}. Fix the row in Masters › Approval & GL matrix, then "Propose again from the matrix".` });
  } else {
    const mine = named ? rows.filter(r => [1, 2, 3, 4, 5].some(k => String(r[`approver${k}_email`] ?? '').toLowerCase() === String(named.login_id).toLowerCase())) : rows;
    if (named && !mine.length) notes.push({ result: 'WARN', message: `${rows.length} matrix row(s) fit supplier ${sup} in ${ouName(org)}, but ${named.full_name} (named on the bill) is not an approver on any of them` });
    const use = mine.length ? mine : rows;
    if (inv.matrix_id && !use.some(r => Number(r.id) === Number(inv.matrix_id)))
      notes.push({ result: 'WARN', message: `The bill uses matrix row ${inv.matrix_id}, which no longer fits (ended or changed): use "Propose again from the matrix"` });
    else notes.push({ result: 'PASS', message: use.length === 1 ? `Matrix row: ${use[0].expense_type} · ${use[0].natural_account}` : `${use.length} matrix rows fit (${[...new Set(use.map(r => r.expense_type))].join(', ')})` });
    for (const r of use.slice(0, 3)) for (const c of await chainOf(db, r)) if (!c.userId) notes.push({ result: 'WARN', message: `Approver ${c.name} (row ${r.id}) has no portal login: the Admin creates it, or AP Finance reassigns the level` });
  }
  const by = actorId ? (await db.query('SELECT full_name FROM app_user WHERE id=$1', [actorId])).rows[0]?.full_name ?? null : null;
  const at = new Date().toISOString();
  const keep = ((inv.checks ?? []) as any[]).filter(c => c.area !== 'Routing');
  const fresh = notes.map(n => ({ area: 'Routing', check: 'Approval matrix', result: n.result, message: n.message, owner: 'Finance', recheckedAt: at, recheckedBy: by }));
  await db.query('UPDATE invoice SET checks=$2 WHERE id=$1', [invoiceId, JSON.stringify([...keep, ...fresh])]);
  return true;
}

/** Late-GST documents (D12): reminder after 1 day, rejected when the supplier has not answered by the due date. */
export async function lateGstTick(): Promise<number> {
  const due = (await pool.query(`SELECT i.id, i.invoice_num, i.portal_ref, i.confirm_due, i.confirm_reminded, c.contact_email FROM invoice i JOIN supplier_case c ON c.id=i.case_id
                                  WHERE i.status='SUPPLIER_CONFIRM'`)).rows;
  let n = 0;
  for (const r of due) {
    const left = new Date(r.confirm_due).getTime() - Date.now();
    if (left <= 0) {
      await pool.query(`UPDATE invoice SET status='REJECTED', note='No reply by the due date: not accepted without GST; please issue a new document', updated_at=now() WHERE id=$1`, [r.id]);
      await audit(pool, { actorId: null, action: 'INVOICE_LATE_GST_EXPIRED', entity: 'invoice', entityKey: String(r.id) });
      await sendMail(pool, r.contact_email, `Dorf Ketal: ${r.invoice_num} rejected`, `Your document ${r.invoice_num} (${r.portal_ref}) was not confirmed in time and has been rejected. Please issue a new document.`);
      n++;
    } else if (!r.confirm_reminded && left < 86_400_000) {
      await pool.query('UPDATE invoice SET confirm_reminded=true WHERE id=$1', [r.id]);
      await sendMail(pool, r.contact_email, `Reminder: ${r.invoice_num} needs your answer`, `Your document ${r.invoice_num} reached Dorf Ketal after the GST cut-off for its financial year. Accept it without GST (taxable value only) or reject it on the AP portal before ${new Date(r.confirm_due).toLocaleString('en-IN')}.`);
      n++;
    }
  }
  return n;
}
