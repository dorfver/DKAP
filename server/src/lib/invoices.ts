// Release 3, option A: non-PO supplier invoices (Mitesh 21-Nov; prototype vupload / inbox / apq).
// Checks, the Oracle tax mapping and the posting to Oracle through APPS.XXDK_AP_PORTAL_PKG v2.5, as proven on
// EBS_TEST (TC-INV-01b / 03, Decision Log 2.88-2.89):
//   LOAD          load_invoice (checks + AP / JAI interface rows) and Payables Open Interface Import
//   WAIT_IMPORT   import finished -> PROCESSED: Invoice Validation; REJECTED: stop with Oracle's reject codes
//   WAIT_VALIDATE validation finished -> IN_ORACLE with Oracle's validation status and open holds
// A failure stops the invoice at that step (ORACLE_ERROR); AP corrects it and clicks Retry: a rejected group is
// corrected in place by the package (decision 17-Nov).
import { pool, type Q } from '../db.js';
import { audit } from './audit.js';
import { sendMail } from './mail.js';
import { oracle, oracleConfigured, type OracleSource } from './oracle.js';
import { GSTIN_RE, STATES, gstinCheckDigit, type Check } from './kyc.js';
import { inForceOn, lineChecks, versionIds } from './agreements.js';
const gstinValid = (g: string) => GSTIN_RE.test(g) && gstinCheckDigit(g.slice(0, 14)) === g[14];

const PKG = 'apps.xxdk_ap_portal_pkg';
const fail = (message: string) => Object.assign(new Error(message), { oracle: true });
const r2 = (n: number) => Math.round(n * 100) / 100;

export const INV_STATUS: Record<string, string> = {
  PENDING_APPROVAL: 'Pending approval', QUERY: 'Query to supplier', SUPPLIER_CONFIRM: 'Waiting for supplier (late GST)', AP_REVIEW: 'AP review', POSTING: 'Sending to Oracle',
  ORACLE_ERROR: 'Oracle error', IN_ORACLE: 'In Oracle', REJECTED: 'Rejected', CANCELLED: 'Cancelled',
};
export const DOC_TYPES = ['Tax Invoice', 'Debit Note', 'Credit Note', 'Bill of Supply'] as const;
export const GST_TYPES = ['IGST', 'CGST+SGST', 'NONE'] as const;

export type LineRefs = { salesDocNo?: string | null; salesDocType?: string | null; importRef?: string | null; importRefType?: string | null;
  lrNo?: string | null; vehicleNo?: string | null; ewayBill?: string | null; employeeCode?: string | null; travellerName?: string | null;
  period?: string | null; reimbursement?: boolean };
export type InvLine = { lineNo: number; description: string; hsnSac?: string | null; qty: number; uom?: string | null; rate: number;
  gstType: typeof GST_TYPES[number]; gstRate: number; taxable?: number; gstAmount?: number } & LineRefs;
/** R4 fields the supplier (or the Indexer) confirms against the image when they were read, not taken from the signed QR (R4 / R5). */
export const R4_FIELDS: Record<string, string> = { invoiceNum: 'Invoice number', invoiceDate: 'Invoice date', supplierGstin: 'Your GSTIN on the invoice',
  dkGstin: 'Dorf Ketal GSTIN (bill-to)', taxable: 'Taxable value', gst: 'GST amount', total: 'Invoice total payable (incl. GST)' };
export type InvDraft = { docType: string; invoiceNum: string; invoiceDate: string; supGstSiteId?: number | null; ouLocationId?: number | null;
  placeOfSupply?: string | null; reverseCharge?: boolean; irn?: string | null; origInvoiceNum?: string | null; origInvoiceDate?: string | null;
  description?: string | null; roundOff?: number; requesterId?: number | null; lines: InvLine[]; hasDoc?: boolean;
  docNames?: string[];                                  // supporting documents attached (checklist names, D35)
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
  const msme = data.msme === 'Yes' && ['Micro', 'Small'].includes(data.enterprise);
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
  return { msme, msmeDue, lateGst, gstLimit, basisFy: basis ? fyOf(basis) : null, agreements: agrs, agreement, rates, charges, supplierNumber: k.supplier_number as string | null, enterprise: data.enterprise as string | undefined };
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

/** Line amounts as the supplier's invoice shows them: taxable = qty x rate, GST = taxable x rate (2 decimals). */
export function computeLines(lines: InvLine[]) {
  return lines.map((l, i) => {
    const taxable = r2((Number(l.qty) || 0) * (Number(l.rate) || 0));
    const pct = l.gstType === 'NONE' ? 0 : Number(l.gstRate) || 0;
    return { ...l, lineNo: i + 1, gstRate: pct, taxable, gstAmount: r2(taxable * pct / 100) };
  });
}
export function totals(lines: ReturnType<typeof computeLines>, roundOff = 0) {
  const taxable = r2(lines.reduce((a, l) => a + l.taxable, 0));
  const gst = r2(lines.reduce((a, l) => a + l.gstAmount, 0));
  return { taxable, gst, total: r2(taxable + gst + (Number(roundOff) || 0)) };
}
const isSac = (code?: string | null) => !!code && /^99/.test(code);

/** Supplier-side checks (prototype "Checks before submit"): FAIL blocks submit, WARN goes with the invoice to Finance. */
export async function invoiceChecks(db: Q, caseId: number, d: InvDraft, selfId?: number): Promise<Check[]> {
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
    add('Header', 'Original invoice', d.origInvoiceNum?.trim() && d.origInvoiceDate ? 'PASS' : 'FAIL', d.origInvoiceNum?.trim() && d.origInvoiceDate ? `${d.origInvoiceNum} of ${d.origInvoiceDate}` : `A ${d.docType.toLowerCase()} needs the original invoice number and date`);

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
    const src = d.fieldSources ?? {}; const ok = new Set(d.confirmedFields ?? []);
    const open = Object.entries(R4_FIELDS).filter(([k]) => src[k] !== 'QR' && !ok.has(k)).map(([, label]) => label);
    add('Reading', 'Fields confirmed against the image', open.length ? 'FAIL' : 'PASS', open.length ? `Tick to confirm: ${open.join(', ')}` : 'All main fields confirmed or verified by the e-invoice QR');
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
      if (d.docType !== 'Credit Note')
        for (const c of lineChecks(f.agreement, f.charges, f.rates, lines, { invoiceDate: d.invoiceDate, currency: d.currency, tolerancePct: tolPct, billedPeriods: billed }))
          add(c.area, c.check, c.result === 'INFO' ? 'WARN' : c.result, c.message);
    }
  }
  // supporting documents (D35) once the account is known from the approval matrix (one row)
  if (loc && f.supplierNumber) {
    const rows = await matrixRows(db, loc.org_id, f.supplierNumber, t.taxable);
    const accts = [...new Set(rows.map(r => r.natural_account))];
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
    if (accts.length === 1) for (const r of await requiredDocs(db, accts[0])) {
      const has = (d.docNames ?? []).includes(r.document);
      add('Documents', r.document, has ? 'PASS' : r.level === 'M' ? 'FAIL' : 'WARN', has ? 'Attached' : `${r.level === 'M' ? 'Required' : 'Expected'} for ${r.group}: attach it as a supporting document`);
    }
  }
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
  if (!rcm && taxes.length === 2) taxes[1].amount = r2(r2(taxable * pct / 100) - taxes[0].amount);
  return { taxes, missing: missing.length ? `No Oracle rate for ${missing.join(', ')} in OU ${orgId}` : null };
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
  if (ro && !roAcct) throw fail(`Round off ₹${ro}: set the round-off account for OU ${inv.org_id} (Masters › Settings › invoice_round_off_account)`);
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
    lines: out,
  };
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
  if (!['C', 'G'].includes(r.status)) throw fail(`Request ${req} ended with status ${r.status}: ${r.completion_text ?? ''}`);
  return true;
}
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
    if (step === 'LOAD') {
      const p = await invoicePayload(pool, inv);
      const r = await call(ora, 'load_invoice', { portal_ref: inv.portal_ref, payload: JSON.stringify(p) }, ['request_id', 'status', 'message']);
      await log(pool, id, step, 'OK', r.message, Number(r.request_id));
      await go('WAIT_IMPORT', Number(r.request_id));
    } else if (step === 'VALIDATE') {                     // Retry after the invoice exists in Oracle
      const v = await call(ora, 'submit_invoice_validation', { portal_ref: inv.portal_ref }, ['request_id', 'status', 'message']);
      await log(pool, id, step, 'OK', v.message, Number(v.request_id));
      await go('WAIT_VALIDATE', Number(v.request_id));
    } else if (step === 'WAIT_IMPORT' || step === 'WAIT_VALIDATE') {
      if (!(await finished(ora, Number(inv.oracle_req)))) return 'POSTING';
      const res = await invoiceResult(ora, inv.portal_ref);
      if (step === 'WAIT_IMPORT') {
        if (res.interfaceStatus !== 'PROCESSED' || !res.invoiceId) {
          const why = (res.rejections ?? []).map(x => `${x.level === 'LINE' ? `line ${x.line}: ` : ''}${x.code}`).join(', ');
          throw fail(`Payables import: ${res.interfaceStatus ?? 'no row'}${why ? ` (${why})` : ''}`);
        }
        await pool.query('UPDATE invoice SET oracle_invoice_id=$2 WHERE id=$1', [id, res.invoiceId]);
        await log(pool, id, step, 'OK', `Invoice ${res.invoiceNum} created in Oracle (id ${res.invoiceId})`, Number(inv.oracle_req));
        const v = await call(ora, 'submit_invoice_validation', { portal_ref: inv.portal_ref }, ['request_id', 'status', 'message']);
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
    const msg = (e as Error).message;
    await log(pool, id, step, 'ERROR', msg, inv.oracle_req);
    await pool.query(`UPDATE invoice SET status='ORACLE_ERROR', updated_at=now() WHERE id=$1`, [id]);
    await audit(pool, { actorId: null, action: 'INVOICE_ORACLE_ERROR', entity: 'invoice', entityKey: String(id), newValue: { step, message: msg.slice(0, 500) } });
    const by = (await pool.query('SELECT login_id FROM app_user WHERE id=$1', [inv.reviewed_by])).rows[0];
    if (by) await sendMail(pool, by.login_id, `Invoice ${inv.portal_ref}: Oracle posting stopped`, `${inv.portal_ref} (${inv.invoice_num}) stopped at step ${step}:\n${msg}\n\nCorrect it on the bill and click Retry.`);
    return 'ORACLE_ERROR';
  }
}

/** Scheduler: moves every invoice in POSTING on, steps back to back until it waits for a concurrent request. */
export async function invoiceTick(): Promise<number> {
  if (!oracleConfigured()) return 0;
  const ids = (await pool.query(`SELECT id FROM invoice WHERE status='POSTING' ORDER BY updated_at LIMIT 20`)).rows.map(r => Number(r.id));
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
export async function routeInvoice(db: Q, orgId: number, supplierNumber: string | null, taxable: number, namedId: number | null) {
  const named = namedId ? (await db.query('SELECT id, full_name, login_id FROM app_user WHERE id=$1', [namedId])).rows[0] : null;
  let rows = await matrixRows(db, orgId, supplierNumber, taxable);
  const notes: { result: 'PASS' | 'WARN'; message: string }[] = [];
  if (named) {
    const mine = rows.filter(r => [1, 2, 3, 4, 5].some(k => String(r[`approver${k}_email`] ?? '').toLowerCase() === String(named.login_id).toLowerCase()));
    if (mine.length) rows = mine;
  }
  let chain: ChainStep[]; let matrixId: number | null = null; let options: number[] = [];
  if (!rows.length) {
    chain = named ? [{ level: 1, name: named.full_name, email: named.login_id, userId: Number(named.id), status: 'PENDING' }] : [];
    notes.push({ result: 'WARN', message: `No approval matrix row for supplier ${supplierNumber ?? '?'} in OU ${orgId}: routed to the person the supplier named; add a row in Masters › Approval & GL matrix` });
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
