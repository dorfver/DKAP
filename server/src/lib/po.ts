// v46 PO / GRN / invoices (Mitesh 27-Nov "Finalized"; Decision Log D07, D13, D25, D26, 3.24, 3.25;
// claude/DK_AP_v46_PO_GRN_Invoice_Readiness.md).
// PO bills are created in Oracle by Pay on Receipt (ERS invoices). The portal never loads a PO bill: it links the
// supplier's bill to the GRN(s), checks it against the PO, GRN and ERS invoice, tells AP what to key on the ERS invoice
// (invoice number, received date, description starting with the portal reference) and reads Oracle back.
// Oracle is read only through the XXDK_AP_PORTAL_* views (v1.31) and XXDK_AP_PORTAL_PKG (v3.1, PO print).
import type { Q } from '../db.js';
import { oracle, oracleConfigured, type OracleSource, type Row } from './oracle.js';
import { sendMail } from './mail.js';
import { beforeVisible, poMonths, supplierVisibleFrom, tooOld } from './poAge.js';
import { pool } from '../db.js';
import { audit } from './audit.js';

export type PoMatch = { autoScore: number; lead: number; shortQtyPct: number; gstTolerance: number; dateWindowDays: number; unclaimedDays: number;
  deliveryAlertDays: number; fixReminderDays: number; receiptTermsWords: string[]; qcWaitStatuses: string[] };
export type PoContacts = { stores: Record<string, string>; tax?: string; buyerFallback: string; qc: Record<string, string> };   // v48e: tax removed (4.29 point 4)
export type PoCopyCfg = { enabled: boolean; intervalMinutes: number; maxAttempts: number; emailSupplier: boolean; attachPdf: boolean };

const DEF_MATCH: PoMatch = { autoScore: 80, lead: 20, shortQtyPct: 0.5, gstTolerance: 1, dateWindowDays: 60, unclaimedDays: 15, deliveryAlertDays: 5,
  fixReminderDays: 2, receiptTermsWords: ['RECEIPT', 'GRN'], qcWaitStatuses: ['Awaiting_QC_approval'] };
async function setting<T>(db: Q, key: string, def: T): Promise<T> {
  const v = (await db.query('SELECT value FROM setting WHERE key=$1', [key])).rows[0]?.value;
  return { ...def, ...(v && typeof v === 'object' ? v : {}) } as T;
}
export const poMatch = (db: Q) => setting<PoMatch>(db, 'po_match', DEF_MATCH);
export const poContacts = (db: Q) => setting<PoContacts>(db, 'po_contacts', { stores: {}, tax: '', buyerFallback: '', qc: {} });
export const poCopyCfg = (db: Q) => setting<PoCopyCfg>(db, 'po_copy', { enabled: true, intervalMinutes: 15, maxAttempts: 3, emailSupplier: true, attachPdf: true });
export async function goLive(db: Q): Promise<string | null> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='portal_go_live'`)).rows[0]?.value;
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

const r2 = (n: number) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = (x: any) => (x === null || x === undefined || x === '' ? 0 : Number(x));
const day = (d: any): string | null => (d ? (d instanceof Date ? new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10) : String(d).slice(0, 10)) : null);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
/** Invoice numbers compared without spaces, dashes, slashes, case or leading zeros. */
export const normNo = (s: any) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+/, '');

// ------------------------------------------------------------------ Oracle reads (all filtered by ORG_ID)
const PO_COLS = `po_header_id, po_number, org_id, vendor_id, vendor_site_id, agent_id, terms_id, terms_name, authorization_status, po_closed_code, po_cancel_flag,
  currency_code, approved_date, revision_num, po_note_to_vendor, line_note_to_vendor, po_line_id, line_num, item_description, unit_meas_lookup_code, unit_price,
  price_override, line_location_id, shipment_num, quantity, quantity_received, quantity_billed, quantity_cancelled, need_by_date, promised_date,
  ship_to_organization_id, shipment_closed_code, hsn_code, sac_code`;
/** v1.32 columns of V09 (prototype PO page: Header & terms, Lines & delivery schedule). */
const PO_COLS_132 = `po_date, freight_terms, fob, carrier, supplier_quotation, vendor_order_num, note_to_receiver, shipment_amount, shipment_qty_accepted,
  shipment_qty_rejected, ship_to_location_code, po_ship_to_location_code, item_code, gst_rate_code, gst_pct, gst_amount`;
let v132 = true;   // views v1.32 created? (falls back to the v1.31 columns until they are)
async function withV132<T>(fn: (extra: boolean) => Promise<T>): Promise<T> {
  if (v132) { try { return await fn(true); } catch (e) { if (!/ORA-00904|invalid identifier/i.test(String((e as Error).message))) throw e; v132 = false; } }
  return fn(false);
}
export async function poShipments(ora: OracleSource, orgId: number, poHeaderId: number): Promise<Row[]> {
  return withV132(x => ora.select(`SELECT ${PO_COLS}${x ? ', ' + PO_COLS_132 : ''} FROM apps.xxdk_ap_portal_po_v WHERE org_id = :o AND po_header_id = :p ORDER BY line_num, shipment_num`,
    { o: orgId, p: poHeaderId }));
}
// ------------------------------------------------------------------ v46g (Decision Log 3.36): PO revisions
// Suppliers see only the last APPROVED revision of a PO (V52, Oracle PO archive); a PO never approved is not shown to them.
// DK users see the current values with the list of changes against the approved revision.
export const UNDER_REVISION = ['REQUIRES REAPPROVAL', 'IN PROCESS', 'PRE-APPROVED'];
export const underRevision = (status: unknown) => UNDER_REVISION.includes(String(status ?? ''));
/** Approved rows (V52) of some POs of one OU, by po_header_id. Empty map until views v1.35 are run. */
export async function approvedRows(ora: OracleSource, orgId: number, poIds: number[]): Promise<Map<number, Row[]>> {
  const out = new Map<number, Row[]>();
  const ids = [...new Set(poIds)];
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    try {
      const rows = await ora.select(`SELECT * FROM apps.xxdk_ap_portal_po_appr_v WHERE org_id = :o AND po_header_id IN (${part.map((_, k) => ':p' + k).join(', ')})`,
        { o: orgId, ...Object.fromEntries(part.map((x, k) => ['p' + k, x])) });
      for (const r of rows) { const k = Number(r.po_header_id); if (!out.has(k)) out.set(k, []); out.get(k)!.push(r); }
    } catch { return out; }
  }
  return out;
}
/** The current V09 rows of a PO under revision, as the supplier sees them: approved values only; shipments added in the revision left out.
 *  GST: approved value x the line's current rate, null when the revision changed the GST line (gst_changed = 'Y'; FOR TAX TEAM REVIEW). */
export function asApproved(ship: Row[], appr: Row[]): Row[] {
  const a = new Map(appr.map(r => [Number(r.line_location_id), r]));
  const h = appr[0];
  return ship.filter(s => a.has(Number(s.line_location_id))).map(s => {
    const x = a.get(Number(s.line_location_id))!;
    const price = x.price_override ?? x.unit_price; const amount = num(price) * num(x.quantity);
    return { ...s, authorization_status: 'APPROVED', revision_num: h.approved_revision, approved_date: h.approved_date, terms_id: h.terms_id, terms_name: h.terms_name,
      freight_terms: h.freight_terms, fob: h.fob, carrier: h.carrier, supplier_quotation: h.supplier_quotation, vendor_order_num: h.vendor_order_num,
      po_note_to_vendor: h.po_note_to_vendor, item_description: x.item_description, unit_meas_lookup_code: x.unit_meas_lookup_code, unit_price: x.unit_price,
      price_override: x.price_override, quantity: x.quantity, quantity_cancelled: x.quantity_cancelled, need_by_date: x.need_by_date, promised_date: x.promised_date,
      line_note_to_vendor: x.line_note_to_vendor, shipment_amount: amount,
      gst_amount: x.gst_changed === 'Y' || s.gst_pct == null ? null : Math.round(amount * num(s.gst_pct)) / 100, gst_pct: x.gst_changed === 'Y' ? null : s.gst_pct,
      gst_changed: x.gst_changed === 'Y' };
  });
}
/** DK users: what the revision in progress changes against the approved revision. */
export function revisionChanges(ship: Row[], appr: Row[]) {
  const a = new Map(appr.map(r => [Number(r.line_location_id), r]));
  const d = (x: unknown) => x ? new Date(x as string).toISOString().slice(0, 10) : null;
  const out: { line: number; shipment: number; what: string; approved: string | null; now: string | null }[] = [];
  for (const s of ship) {
    const x = a.get(Number(s.line_location_id)); const ln = num(s.line_num), sh = num(s.shipment_num);
    if (!x) { out.push({ line: ln, shipment: sh, what: 'New shipment', approved: null, now: `${num(s.quantity)} ${s.unit_meas_lookup_code ?? ''} at ${num(s.price_override ?? s.unit_price)}` }); continue; }
    const cmp = (what: string, av: unknown, nv: unknown) => { if (String(av ?? '') !== String(nv ?? '')) out.push({ line: ln, shipment: sh, what, approved: av == null ? null : String(av), now: nv == null ? null : String(nv) }); };
    cmp('Price', num(x.price_override ?? x.unit_price), num(s.price_override ?? s.unit_price));
    cmp('Quantity', num(x.quantity), num(s.quantity));
    cmp('Quantity cancelled', num(x.quantity_cancelled), num(s.quantity_cancelled));
    cmp('Need-by date', d(x.need_by_date), d(s.need_by_date));
    cmp('Promised date', d(x.promised_date), d(s.promised_date));
    cmp('Item', x.item_description, s.item_description);
    if (x.gst_changed === 'Y') out.push({ line: ln, shipment: sh, what: 'GST line', approved: 'as approved', now: `changed (${s.gst_rate_code ?? '—'})` });
  }
  const h = appr[0], c = ship[0];
  if (h && c) {
    const cmp = (what: string, av: unknown, nv: unknown) => { if (String(av ?? '') !== String(nv ?? '')) out.push({ line: 0, shipment: 0, what, approved: av == null ? null : String(av), now: nv == null ? null : String(nv) }); };
    cmp('Payment terms', h.terms_name, c.terms_name); cmp('Freight', h.freight_terms, c.freight_terms); cmp('FOB', h.fob, c.fob); cmp('Note to supplier', h.po_note_to_vendor, c.po_note_to_vendor);
  }
  return out;
}
/** Open POs of a supplier with their shipments (My POs & GRNs cards): approved POs, and POs under revision as last approved. */
export async function supplierPoShipments(ora: OracleSource, orgId: number, vendorId: number): Promise<Row[]> {
  const months = await poMonths(pool);                // v46h: only POs of the last po_months (PO date)
  const from = await supplierVisibleFrom(pool);       // v48d (4.21 point 5b, Mitesh "PO from 01-Apr-2026")
  const rows = (await withV132(x => ora.select(`SELECT ${PO_COLS}${x ? ', ' + PO_COLS_132 : ''} FROM apps.xxdk_ap_portal_po_v
                                    WHERE org_id = :o AND vendor_id = :v AND authorization_status IN ('APPROVED', 'REQUIRES REAPPROVAL', 'IN PROCESS', 'PRE-APPROVED')
                                      AND NVL(po_cancel_flag, 'N') = 'N' AND NVL(po_closed_code, 'OPEN') NOT IN ('CLOSED', 'FINALLY CLOSED')
                                    ORDER BY po_number DESC, line_num, shipment_num`, { o: orgId, v: vendorId })))
    .filter(r => !tooOld(r.po_date ?? r.approved_date, months) && !beforeVisible(r.po_date ?? r.approved_date, from));
  return supplierView(ora, orgId, rows);
}
/** V09 rows → what the supplier may see: approved POs as they are, POs under revision as last approved, never-approved POs left out. */
export async function supplierView(ora: OracleSource, orgId: number, rows: Row[]): Promise<Row[]> {
  const rev = [...new Set(rows.filter(r => underRevision(r.authorization_status)).map(r => Number(r.po_header_id)))];
  const appr = rev.length ? await approvedRows(ora, orgId, rev) : new Map<number, Row[]>();
  const out: Row[] = [];
  const by = new Map<number, Row[]>(); for (const r of rows) { const k = Number(r.po_header_id); if (!by.has(k)) by.set(k, []); by.get(k)!.push(r); }
  for (const [k, sh] of by) {
    if (sh[0].authorization_status === 'APPROVED') out.push(...sh);
    else if (underRevision(sh[0].authorization_status) && appr.get(k)?.length) out.push(...asApproved(sh, appr.get(k)!).map(r => ({ ...r, under_revision: true })));
  }
  return out;
}
export async function supplierPoList(ora: OracleSource, orgId: number, vendorId: number): Promise<Row[]> {
  const rows = await supplierPoShipments(ora, orgId, vendorId);
  const by = new Map<number, Row[]>(); for (const r of rows) { const k = Number(r.po_header_id); if (!by.has(k)) by.set(k, []); by.get(k)!.push(r); }
  return [...by.values()].map(sh => ({ po_header_id: sh[0].po_header_id, po_number: sh[0].po_number, revision_num: sh[0].revision_num, currency: sh[0].currency_code,
    approved_date: sh[0].approved_date, terms_name: sh[0].terms_name, value: sh.reduce((a, s) => a + num(s.quantity) * num(s.price_override ?? s.unit_price), 0),
    received_value: sh.reduce((a, s) => a + num(s.quantity_received) * num(s.price_override ?? s.unit_price), 0),
    billed_value: sh.reduce((a, s) => a + num(s.quantity_billed) * num(s.price_override ?? s.unit_price), 0) }))
    .sort((a, b) => String(b.po_number).localeCompare(String(a.po_number)));
}
/** Is the PO being revised now? (bills: Submit only as saved, Release / Send to Oracle blocked until it is approved again) */
export async function poRevision(ora: OracleSource, orgId: number, poHeaderId: number) {
  const h = (await ora.select(`SELECT authorization_status, revision_num, approved_date FROM apps.xxdk_ap_portal_po_hdr_v WHERE org_id = :o AND po_header_id = :p`,
    { o: orgId, p: poHeaderId }).catch(() => [] as Row[]))[0];
  return { underRevision: !!h && underRevision(h.authorization_status), status: h?.authorization_status ?? null, revision: h ? num(h.revision_num) : null };
}
export const REVISION_MSG = 'PO is currently under revision and approval. Save your invoice now; you can submit it once the updated PO is confirmed (we will e-mail you).';
/** The PO of a supplier by number in one unit (Submit invoice: PO number on the bill). */
export async function findSupplierPo(ora: OracleSource, orgId: number, vendorId: number, poNumber: string): Promise<Row[]> {
  return withV132(x => ora.select(`SELECT ${PO_COLS}${x ? ', ' + PO_COLS_132 : ''} FROM apps.xxdk_ap_portal_po_v
                                    WHERE org_id = :o AND vendor_id = :v AND po_number = :n ORDER BY line_num, shipment_num`,
    { o: orgId, v: vendorId, n: String(poNumber).trim() }));
}
const GRN_COLS = `org_id, shipment_header_id, receipt_num, vendor_id, packing_slip, grn_supplier_invoice_num, grn_supplier_invoice_date, shipment_line_id,
  receipt_line_num, item_description, quantity_received, po_header_id, po_line_location_id, receipt_date, delivered_qty, returned_qty, last_deliver_date, po_unit_price`;
const GRN_COLS_132 = `accepted_qty, rejected_qty, receipt_dff_context, gate_entry_no, dff_invoice_amount, dff_invoice_date`;
export async function grnLines(ora: OracleSource, orgId: number, poHeaderId: number): Promise<Row[]> {
  return withV132(x => ora.select(`SELECT ${GRN_COLS}${x ? ', ' + GRN_COLS_132 : ''} FROM apps.xxdk_ap_portal_grn_v WHERE org_id = :o AND po_header_id = :p
                                    ORDER BY receipt_date, receipt_num, receipt_line_num`, { o: orgId, p: poHeaderId }));
}
/** v46b: lots on the GRN lines of a PO with the receiving organisation's OPM flag and the lot status today (V46, views v1.33). */
export async function grnLots(ora: OracleSource, orgId: number, poHeaderId: number): Promise<Row[]> {
  try {
    return await ora.select(`SELECT shipment_line_id, to_organization_id, organization_code, opm_flag, lot_num, lot_status FROM apps.xxdk_ap_portal_grn_lot_v
                               WHERE org_id = :o AND po_header_id = :p`, { o: orgId, p: poHeaderId });
  } catch { return []; }   // V46 not created yet
}
/** v46b QC (Mitesh 29-Nov): an OPM organisation receives and delivers at the GRN, then QC accepts the lot. A bill line waits for quality
 *  while a lot of a linked GRN line received in an OPM organisation has a status in qcWaitStatuses (default Awaiting_QC_approval). */
export function qcChecks(lines: { lineNo: number; description?: string | null }[], links: { lineNo: number; shipmentLineId: number; receiptNum: string }[],
  lots: Row[], cfg: PoMatch): Chk[] {
  const wait = new Set((cfg.qcWaitStatuses ?? []).map(x => String(x).toUpperCase()));
  const out: Chk[] = [];
  for (const l of lines) {
    const mine = links.filter(k => k.lineNo === l.lineNo);
    const opm = lots.filter(x => mine.some(k => k.shipmentLineId === Number(x.shipment_line_id)) && x.opm_flag === 'Y' && x.lot_num);
    if (!opm.length) continue;
    const waiting = opm.filter(x => wait.has(String(x.lot_status ?? '').toUpperCase()));
    const grnOf = (x: Row) => mine.find(k => k.shipmentLineId === Number(x.shipment_line_id))?.receiptNum ?? '';
    out.push(waiting.length
      ? { code: 'QC', lineNo: l.lineNo, lineDesc: l.description ?? null, result: 'INFO', expected: 'Accepted', actual: 'WAIT', grn: [...new Set(waiting.map(grnOf))].join(', '),
          message: `Waiting for quality: ${waiting.map(x => `lot ${x.lot_num} (GRN ${grnOf(x)}, org ${x.organization_code}) ${x.lot_status}`).join('; ')}` }
      : { code: 'QC', lineNo: l.lineNo, lineDesc: l.description ?? null, result: 'INFO', expected: 'Accepted', actual: 'OK',
          message: `Quality accepted: ${opm.map(x => `lot ${x.lot_num} ${x.lot_status ?? ''}`.trim()).join('; ')}` });
  }
  return out;
}
/** Gate entries of a PO (V40, v1.32); none until the view exists. */
export async function gateEntries(ora: OracleSource, orgId: number, poHeaderId: number): Promise<Row[]> {
  if (!v132) return [];
  try {
    return await ora.select(`SELECT hdr_id, gate_entry_no, gate_entry_date, vehicle_in_time, supplier_inv_no, supplier_inv_date, vehicle_no, lr_no, po_line_location_id, quantity
                               FROM apps.xxdk_ap_portal_gate_v WHERE org_id = :o AND po_header_id = :p`, { o: orgId, p: poHeaderId });
  } catch { return []; }
}
/** The gate entry of a GRN line: the receipt's Gate Entry No. (India Receipt DFF ATTRIBUTE6), else PO line + supplier invoice number. */
export function gateOf(g: Row, gates: Row[]): Row | null {
  if (g.gate_entry_no) { const x = gates.find(e => e.gate_entry_no === g.gate_entry_no); if (x) return x; }
  const keys = [g.packing_slip, g.grn_supplier_invoice_num].map(normNo).filter(Boolean);
  return gates.find(e => Number(e.po_line_location_id) === Number(g.po_line_location_id) && keys.includes(normNo(e.supplier_inv_no))) ?? null;
}
async function taxInvNums(ora: OracleSource, orgId: number, receipts: string[]): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  for (const rn of [...new Set(receipts)].slice(0, 50)) {
    const rows = await ora.select(`SELECT receipt_num, tax_invoice_num FROM apps.xxdk_ap_portal_grn_taxinv_v WHERE org_id = :o AND receipt_num = :r`, { o: orgId, r: rn });
    if (rows[0]?.tax_invoice_num) m.set(rn, String(rows[0].tax_invoice_num));
  }
  return m;
}
async function siteTolerance(ora: OracleSource, orgId: number, vendorSiteId: number | null): Promise<Row | null> {
  if (!vendorSiteId) return null;
  return (await ora.select(`SELECT price_tolerance, quantity_tolerance, terms_date_basis, pay_on_code FROM apps.xxdk_ap_portal_site_tol_v
                             WHERE org_id = :o AND vendor_site_id = :s`, { o: orgId, s: vendorSiteId }))[0] ?? null;
}
/** India Receipt DFF ATTRIBUTE14 (canonical 'YYYY/MM/DD HH24:MI:SS') as YYYY-MM-DD. */
const dffDate = (s: any) => { const m = String(s ?? '').match(/^(\d{4})[/-](\d{2})[/-](\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : null; };

// ------------------------------------------------------------------ LD clause in Special Conditions (PO Note to Vendor, 3.24 Q3)
export type Ld = { ratePct: number; per: 'WEEK' | 'DAY'; graceDays: number; maxPct: number | null };
export function parseLd(note: string | null | undefined): Ld | null {
  const s = String(note ?? '').replace(/\s+/g, ' ');
  if (!/(\bLD\b|liquidated|penalty|late delivery|delay)/i.test(s)) return null;
  let m = s.match(/(\d+(?:\.\d+)?)\s*%\s*(?:of [^.%]{0,40}?)?(?:per|every|for each|each|a|\/)\s*(week|day)/i);
  // "LD will applicable after 14 week @1%" (Mundra 21153931): the rate is per week of the stated period
  if (!m) { const w = s.match(/after\s+(\d+)\s*(week|day)s?\s*@\s*(\d+(?:\.\d+)?)\s*%/i); if (w) m = [w[0], w[3], w[2]] as any; }
  if (!m) return null;
  const g = s.match(/(?:after|beyond|grace(?: period)? of)\s*(\d+)\s*(week|day)s?/i);
  const x = s.match(/(?:max(?:imum)?|subject to (?:a )?(?:max(?:imum)? (?:of )?)?|ceiling of|up ?to|not exceeding)\s*(?:of\s*)?(\d+(?:\.\d+)?)\s*%/i);
  const grace = g ? Number(g[1]) * (/week/i.test(g[2]) ? 7 : 1) : 0;
  return { ratePct: Number(m[1]), per: /week/i.test(m[2]) ? 'WEEK' : 'DAY', graceDays: grace, maxPct: x ? Number(x[1]) : null };
}
/** v46b: the PO mentions LD without a rate (e.g. "LD Applicable") - AP decides the amount (Mitesh 29-Nov point 5). */
export const ldMentioned = (note: string | null | undefined) => /(\bLD\b|liquidated|penalty)/i.test(String(note ?? ''));
/** LD on a line: periods late after the grace, at the rate, capped at the maximum. */
export function ldAmount(ld: Ld, taxable: number, dueDate: string, receiptDate: string): { daysLate: number; periods: number; amount: number } {
  const late = daysBetween(dueDate, receiptDate) - ld.graceDays;
  if (late <= 0) return { daysLate: Math.max(0, daysBetween(dueDate, receiptDate)), periods: 0, amount: 0 };
  const periods = ld.per === 'WEEK' ? Math.ceil(late / 7) : late;
  let pct = ld.ratePct * periods;
  if (ld.maxPct !== null) pct = Math.min(pct, ld.maxPct);
  return { daysLate: daysBetween(dueDate, receiptDate), periods, amount: r2(taxable * pct / 100) };
}

// ------------------------------------------------------------------ GRN matching (D07; v46a keys: gate entry, India Receipt DFF amount / date)
export type BillLine = { lineNo: number; poLineLocationId: number; qty: number; rate: number; taxable: number };
export type Candidate = { shipmentHeaderId: number; shipmentLineId: number; receiptNum: string; receiptDate: string | null; available: number;
  score: number; numberMatched: boolean; why: string[] };
export type MatchCtx = { invoiceNum: string; invoiceDate: string; billTotal?: number; taxInv: Map<string, string>; gates: Row[]; linkedElsewhere: Map<number, number> };
/** Scores each GRN line of the PO shipment for a bill line: invoice number 40 (packing slip, GRN supplier invoice, tax invoice, gate entry),
 *  quantity 20, date 10 (or the DFF invoice date), amount 15 (or the DFF invoice amount), not yet linked 15. */
export function scoreCandidates(line: BillLine, grns: Row[], m: MatchCtx, cfg: PoMatch): Candidate[] {
  const key = normNo(m.invoiceNum);
  return grns.filter(g => Number(g.po_line_location_id) === line.poLineLocationId).map(g => {
    const why: string[] = []; let score = 0;
    const gate = gateOf(g, m.gates);
    const onGrn = [g.packing_slip, g.grn_supplier_invoice_num, m.taxInv.get(String(g.receipt_num))].map(normNo).filter(Boolean);
    const nums = [...onGrn, normNo(gate?.supplier_inv_no)].filter(Boolean);
    const exact = !!key && nums.includes(key);
    const part = !exact && key.length >= 3 && nums.some(n => n.length >= 3 && (n.endsWith(key) || key.endsWith(n)));
    if (exact) { score += 40; why.push(onGrn.includes(key) ? 'invoice number on the GRN' : 'invoice number on the gate entry'); }
    else if (part) { score += 25; why.push('invoice number partly on the GRN'); }
    const used = m.linkedElsewhere.get(Number(g.shipment_line_id)) ?? 0;
    const available = Math.max(0, num(g.quantity_received) - used);
    if (Math.abs(available - line.qty) < 0.0001) { score += 20; why.push('same quantity'); } else if (available >= line.qty) { score += 10; why.push('enough quantity'); }
    const rd = day(g.receipt_date); const dd = dffDate(g.dff_invoice_date);
    if (dd && m.invoiceDate && dd === m.invoiceDate) { score += 10; why.push('invoice date on the receipt'); }
    else if (rd && m.invoiceDate && Math.abs(daysBetween(m.invoiceDate, rd)) <= cfg.dateWindowDays) { score += 10; why.push('date within window'); }
    const value = Math.min(available, line.qty) * num(g.po_unit_price || line.rate);
    const dffAmt = num(g.dff_invoice_amount);
    if (dffAmt && m.billTotal && Math.abs(dffAmt - m.billTotal) <= 1) { score += 15; why.push('invoice amount on the receipt'); }
    else if (line.taxable > 0 && Math.abs(value - line.taxable) <= line.taxable * 0.01) { score += 15; why.push('amount'); }
    if (used === 0) { score += 15; why.push('not linked to another bill'); }
    return { shipmentHeaderId: Number(g.shipment_header_id), shipmentLineId: Number(g.shipment_line_id), receiptNum: String(g.receipt_num), receiptDate: rd,
      available, score, numberMatched: exact, why };
  }).sort((a, b) => b.score - a.score || a.shipmentLineId - b.shipmentLineId);
}
/** Auto-link only when one GRN clearly wins: score ≥ autoScore, lead ≥ lead over the next, number matched, enough quantity. */
export function autoPick(c: Candidate[], qty: number, cfg: PoMatch): Candidate | null {
  const [a, b] = c;
  if (!a || a.score < cfg.autoScore || !a.numberMatched || a.available + 0.0001 < qty) return null;
  if (b && a.score - b.score < cfg.lead) return null;
  return a;
}
/** Case B (one line delivered in parts): the GRNs carrying the invoice number together cover exactly the billed quantity. */
export function autoSplit(c: Candidate[], qty: number): Candidate[] | null {
  const m = c.filter(x => x.numberMatched && x.available > 0);
  if (m.length < 2) return null;
  const sum = m.reduce((a, x) => a + x.available, 0);
  return Math.abs(sum - qty) < 0.0001 ? m : null;
}
export type Pick = { shipmentLineId: number; qty?: number };
export type PlannedLink = { lineNo: number; cand: Candidate; qty: number; method: 'AUTO' | 'SUPPLIER' };
/** GRN links of one bill line: the supplier's picks, else one clear winner, else the GRNs with the invoice number covering the quantity. */
export function planLinks(line: BillLine, cands: Candidate[], picks: Pick[], cfg: PoMatch): PlannedLink[] {
  const out: PlannedLink[] = [];
  let left = line.qty;
  const chosen = picks.filter(p => p?.shipmentLineId);
  if (chosen.length) {
    for (const p of chosen) {
      const c = cands.find(x => x.shipmentLineId === Number(p.shipmentLineId));
      if (!c) throw Object.assign(new Error(`Line ${line.lineNo}: that GRN is not on this PO line`), { statusCode: 400 });
      const q = Math.min(left, p.qty ? Number(p.qty) : c.available, c.available);
      if (q > 0) { out.push({ lineNo: line.lineNo, cand: c, qty: q, method: 'SUPPLIER' }); left -= q; }
    }
    return out;
  }
  const a = autoPick(cands, line.qty, cfg);
  if (a) return [{ lineNo: line.lineNo, cand: a, qty: line.qty, method: 'AUTO' }];
  const split = autoSplit(cands, line.qty);
  return split ? split.map(x => ({ lineNo: line.lineNo, cand: x, qty: x.available, method: 'AUTO' as const })) : [];
}
/** Quantity of each GRN line already taken by other portal bills (active links). */
export async function linkedQty(db: Q, exceptInvoiceId: number | null): Promise<Map<number, number>> {
  const rows = (await db.query(`SELECT l.shipment_line_id, SUM(l.qty) AS q FROM po_grn_link l JOIN invoice i ON i.id = l.invoice_id
                                 WHERE l.active AND i.status NOT IN ('CANCELLED','REJECTED') AND ($1::bigint IS NULL OR l.invoice_id <> $1)
                                 GROUP BY l.shipment_line_id`, [exceptInvoiceId])).rows;
  return new Map(rows.map(r => [Number(r.shipment_line_id), Number(r.q)]));
}
async function matchCtx(db: Q, ora: OracleSource, orgId: number, poHeaderId: number, invoiceNum: string, invoiceDate: string, billTotal: number, selfId: number | null) {
  const grns = await grnLines(ora, orgId, poHeaderId);
  return { grns, m: { invoiceNum, invoiceDate, billTotal, taxInv: await taxInvNums(ora, orgId, grns.map(g => String(g.receipt_num))),
    gates: await gateEntries(ora, orgId, poHeaderId), linkedElsewhere: await linkedQty(db, selfId) } as MatchCtx };
}

/** Saves the bill's GRN links from the supplier's picks or automatically. Returns the lines without a GRN. */
export async function linkGrns(db: Q, ora: OracleSource, inv: Row, picks: Record<number, Pick[]>, actorId: number): Promise<number[]> {
  const cfg = await poMatch(db);
  const lines = (await db.query(`SELECT line_no, po_line_location_id, qty, rate, taxable FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no`, [inv.id])).rows
    .map(l => ({ lineNo: Number(l.line_no), poLineLocationId: Number(l.po_line_location_id), qty: Number(l.qty), rate: Number(l.rate), taxable: Number(l.taxable) }));
  const { grns, m } = await matchCtx(db, ora, Number(inv.org_id), Number(inv.po_header_id), inv.invoice_num, day(inv.invoice_date) ?? '', Number(inv.invoice_total), Number(inv.id));
  await db.query(`UPDATE po_grn_link SET active=false, unlinked_by=$2, unlinked_at=now(), unlink_reason='Bill saved again' WHERE invoice_id=$1 AND active`, [inv.id, actorId]);
  const missing: number[] = [];
  for (const l of lines) {
    const cands = scoreCandidates(l, grns, m, cfg);
    const plan = planLinks(l, cands, picks[l.lineNo] ?? [], cfg);
    for (const p of plan) {
      await db.query(`INSERT INTO po_grn_link(invoice_id, line_no, org_id, shipment_header_id, shipment_line_id, receipt_num, qty, method, score, candidates, linked_by)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [inv.id, l.lineNo, inv.org_id, p.cand.shipmentHeaderId, p.cand.shipmentLineId, p.cand.receiptNum, p.qty, p.method, p.cand.score, JSON.stringify(cands.slice(0, 3)), actorId]);
      m.linkedElsewhere.set(p.cand.shipmentLineId, (m.linkedElsewhere.get(p.cand.shipmentLineId) ?? 0) + p.qty);
    }
    if (!plan.length) missing.push(l.lineNo);
  }
  return missing;
}
/** GRN candidates for each line of a bill (shown to the supplier and AP). */
export async function candidatesFor(db: Q, ora: OracleSource, inv: { id?: number | null; org_id: number; po_header_id: number; invoice_num: string; invoice_date: string; invoice_total?: number },
                                    lines: BillLine[]): Promise<Record<number, Candidate[]>> {
  const cfg = await poMatch(db);
  const { grns, m } = await matchCtx(db, ora, Number(inv.org_id), Number(inv.po_header_id), inv.invoice_num, inv.invoice_date, Number(inv.invoice_total ?? 0), inv.id ?? null);
  const out: Record<number, Candidate[]> = {};
  for (const l of lines) out[l.lineNo] = scoreCandidates(l, grns, m, cfg);
  return out;
}

// ------------------------------------------------------------------ checks (3.24) – one computation for the supplier's preview and the saved bill
export type Chk = { code: string; lineNo: number; result: 'PASS' | 'WARN' | 'FAIL' | 'INFO'; expected?: string | null; actual?: string | null; message: string;
  amount?: number | null; severity?: 'HIGH' | 'MEDIUM' | 'LOW' | null; lineDesc?: string | null; grn?: string | null };
const fmt = (n: number) => r2(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
type CheckLine = { lineNo: number; poLineLocationId: number | null; qty: number; rate: number; taxable: number; hsnSac: string | null; description?: string | null };
type CheckLink = { lineNo: number; shipmentLineId: number; qty: number; receiptNum: string };
export type CheckInput = { invoiceNum: string; locOrg: number | null; poOrg: number; lines: CheckLine[]; links: CheckLink[]; ship: Row[]; grns: Row[];
  priceTol: number; cfg: PoMatch; taxInv: Map<string, string>; gates: Row[]; preview?: boolean };

/** PO checks of a bill (price, quantity, HSN, unit, invoice number on the GRN, delivery, LD). In the preview a line with no GRN is
 *  "GRN created and linked: FAIL" (the supplier saves a draft); on a submitted bill every line has a GRN. */
export function computePoChecks(x: CheckInput): Chk[] {
  const out: Chk[] = [];
  out.push(x.locOrg === null || x.locOrg === x.poOrg
    ? { code: 'GSTIN', lineNo: 0, result: 'PASS', expected: `ORG_ID ${x.poOrg}`, actual: `ORG_ID ${x.locOrg ?? x.poOrg}`, message: 'Billed to the Dorf Ketal unit of the PO' }
    : { code: 'GSTIN', lineNo: 0, result: 'FAIL', expected: `ORG_ID ${x.poOrg}`, actual: `ORG_ID ${x.locOrg}`, severity: 'HIGH', message: 'The bill is addressed to a Dorf Ketal unit other than the PO' });
  const missing = x.lines.filter(l => !x.links.some(k => k.lineNo === l.lineNo));
  if (x.preview) out.push(missing.length
    ? { code: 'GRN', lineNo: 0, result: 'FAIL', message: `${missing.length} line(s) have no GRN yet. Save the invoice as a draft; you can submit once Dorf Ketal has created the GRN.` }
    : { code: 'GRN', lineNo: 0, result: 'PASS', message: 'Every line is linked to a GRN' });
  const recNums = new Set<string>();
  for (const k of x.links) {
    const g = x.grns.find(y => Number(y.shipment_line_id) === Number(k.shipmentLineId));
    if (!g) continue;
    [g.packing_slip, g.grn_supplier_invoice_num, x.taxInv.get(String(g.receipt_num)), gateOf(g, x.gates)?.supplier_inv_no].forEach(n => n && recNums.add(normNo(n)));
  }
  if (x.links.length) out.push(recNums.has(normNo(x.invoiceNum))
    ? { code: 'INV_REF', lineNo: 0, result: 'PASS', expected: x.invoiceNum, actual: x.invoiceNum, message: 'Invoice number is on the GRN / gate entry' }
    : { code: 'INV_REF', lineNo: 0, result: 'WARN', severity: 'LOW', expected: [...recNums].join(', ') || '—', actual: x.invoiceNum,
        message: 'Invoice number is not on the linked GRN(s) (packing slip / supplier invoice / tax invoice / gate entry)' });
  for (const l of x.lines) {
    const s = x.ship.find(y => Number(y.line_location_id) === Number(l.poLineLocationId));
    const ln = l.lineNo; const desc = s?.item_description ?? l.description ?? null;
    if (!s) { out.push({ code: 'PRICE', lineNo: ln, result: 'FAIL', severity: 'HIGH', lineDesc: desc, message: l.poLineLocationId ? 'The PO line is no longer on the PO' : 'Pick the PO line' }); continue; }
    const po = num(s.price_override ?? s.unit_price);
    const diff = l.rate - po;
    if (Math.abs(diff) < 0.005) out.push({ code: 'PRICE', lineNo: ln, result: 'PASS', lineDesc: desc, expected: String(po), actual: String(l.rate), message: `Rate ${l.rate} = PO` });
    else if (diff < 0) out.push({ code: 'PRICE', lineNo: ln, result: 'INFO', lineDesc: desc, expected: String(po), actual: String(l.rate), message: `Rate ${l.rate} is lower than the PO price ${po}`, amount: r2(diff * l.qty) });
    else {
      const pct = po ? diff / po * 100 : 100;
      // never blocks the supplier: AP decides (debit note 611201, or the buyer revises the PO) – 3.24 / D26
      out.push({ code: 'PRICE', lineNo: ln, result: 'WARN', severity: pct <= x.priceTol ? 'MEDIUM' : 'HIGH', lineDesc: desc, expected: String(po), actual: String(l.rate), amount: r2(diff * l.qty),
        message: `Rate ${l.rate} is ${pct.toFixed(2)}% above the PO price ${po} (site tolerance ${x.priceTol}%): ₹${fmt(diff * l.qty)} more` });
    }
    const mine = x.links.filter(k => k.lineNo === ln);
    const linked = mine.reduce((a, k) => a + Number(k.qty), 0);
    const mg = x.grns.filter(g => mine.some(k => Number(k.shipmentLineId) === Number(g.shipment_line_id)));
    const grnLabel = [...new Set(mine.map(k => k.receiptNum))].join(', ');
    if (mine.length) {
      if (l.qty > linked + 0.0001) {
        const short = (l.qty - linked) / l.qty * 100;
        out.push({ code: 'QTY', lineNo: ln, grn: grnLabel, lineDesc: desc, result: short <= x.cfg.shortQtyPct ? 'WARN' : 'FAIL', severity: short <= x.cfg.shortQtyPct ? 'MEDIUM' : 'HIGH',
          expected: String(linked), actual: String(l.qty), amount: r2((l.qty - linked) * l.rate),
          message: `Invoiced ${l.qty} ${s.unit_meas_lookup_code ?? ''} > received not yet invoiced ${linked}${short <= x.cfg.shortQtyPct ? ` (within ${x.cfg.shortQtyPct}%)` : ''}` });
      } else out.push({ code: 'QTY', lineNo: ln, grn: grnLabel, lineDesc: desc, result: 'PASS', expected: String(linked), actual: String(l.qty),
        message: `Invoiced ${l.qty} ${s.unit_meas_lookup_code ?? ''} ≤ received not yet invoiced ${linked}` });
    }
    const want = String(s.hsn_code ?? s.sac_code ?? '').replace(/\D/g, '');
    const got = String(l.hsnSac ?? '').replace(/\D/g, '');
    if (!want) out.push({ code: 'HSN', lineNo: ln, lineDesc: desc, result: 'INFO', expected: '—', actual: got, message: 'No HSN / SAC on the PO' });
    else if (got === want || (got.length >= 6 && want.startsWith(got)) || (want.length >= 6 && got.startsWith(want)))
      out.push({ code: 'HSN', lineNo: ln, lineDesc: desc, result: 'PASS', expected: want, actual: got, message: `HSN ${got} matches PO` });
    else out.push({ code: 'HSN', lineNo: ln, lineDesc: desc, result: 'WARN', severity: 'MEDIUM', expected: want, actual: got || '—',
      message: `Bill has HSN ${got || '—'}, PO item has ${want}. PO terms: invoices with a mismatched HSN will not be processed.` });
    if (!mine.length) continue;
    const delivered = mg.reduce((a, g) => a + Math.min(num(g.delivered_qty), num(g.quantity_received)), 0);
    out.push({ code: 'DELIVERY', lineNo: ln, lineDesc: desc, result: 'INFO', expected: String(l.qty), actual: String(Math.min(delivered, l.qty)),
      message: delivered + 0.0001 >= l.qty ? 'Delivered to stores' : `Received but not yet delivered to stores (${delivered} of ${l.qty})` });
    const ld = parseLd(s.line_note_to_vendor) ?? parseLd(s.po_note_to_vendor);
    const due = day(s.promised_date ?? s.need_by_date);
    const rec = mg.map(g => day(g.receipt_date)).filter(Boolean).sort().pop() ?? null;
    if (due && rec && rec > due) {
      const a = ld ? ldAmount(ld, l.taxable, due, rec) : null;
      out.push({ code: 'LD', lineNo: ln, lineDesc: desc, result: 'WARN', severity: 'LOW', expected: due, actual: rec, amount: a?.amount ?? null,
        message: `Received ${fmtD(rec)}, ${daysBetween(due, rec)} day${daysBetween(due, rec) === 1 ? "" : "s"} after the PO due date ${fmtD(due)}.${a && a.amount > 0 ? ` LD clause: proposed ₹${fmt(a.amount)} (LD panel).` : ld ? ' Within the LD grace.' : ldMentioned(s.line_note_to_vendor) || ldMentioned(s.po_note_to_vendor) ? ' The PO mentions LD but gives no rate: AP to decide the amount (LD panel).' : ' No LD clause found in the PO: AP can still enter an LD (LD panel).'}` });
    }
  }
  return out;
}
const fmtD = (s: string) => { const [y, m, d] = s.split('-'); return `${d}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]}-${y}`; };
export const CHECK_NAME: Record<string, string> = { PRICE: 'price', QTY: 'quantity', HSN: 'HSN', GSTIN: 'PO unit', INV_REF: 'Invoice number on GRN', GRN: 'GRN created and linked',
  DELIVERY: 'delivered to stores', LD: 'Delivery date', GST_RATE: 'GST rate vs Oracle', GST_AMT: 'GST amount vs Oracle', TOTAL: 'Bill total vs ERS', QC: 'quality (lot QC)' };
/** As a row of the usual check table (prototype: "PO 12118688 line 1: price", "GRN 414000674 line 1: quantity"). */
export function asInvoiceCheck(c: Chk, poNumber: string) {
  const check = c.code === 'QTY' && c.grn ? `GRN ${c.grn} line ${c.lineNo}: quantity`
    : c.lineNo && ['PRICE', 'HSN'].includes(c.code) ? `PO ${poNumber} line ${c.lineNo}: ${CHECK_NAME[c.code]}`
    : c.lineNo ? `Line ${c.lineNo}: ${CHECK_NAME[c.code] ?? c.code}` : CHECK_NAME[c.code] ?? c.code;
  return { area: 'PO match', check, result: c.result === 'INFO' ? 'PASS' : c.result, message: c.message, owner: c.code === 'GRN' ? 'Supplier' : 'Finance' };
}

/** Preview of a PO bill being typed (Submit invoice in PO mode): the PO, candidates per line and the PO checks. */
export async function previewPo(db: Q, ora: OracleSource, x: { caseId: number; vendorId: number; orgId: number; locOrg: number | null; poNumber: string; invoiceNum: string; invoiceDate: string;
  billTotal: number; selfId: number | null; lines: (CheckLine & { grn?: Pick[] })[] }) {
  const cfg = await poMatch(db);
  let ship = await findSupplierPo(ora, x.orgId, x.vendorId, x.poNumber);
  // v46h: a PO older than po_months is not billable - unless this bill was already on it (point 6)
  if (ship.length && tooOld(ship[0].po_date ?? ship[0].approved_date, await poMonths(db))
      && !(x.selfId && (await db.query(`SELECT 1 FROM invoice WHERE id=$1 AND po_header_id=$2`, [x.selfId, Number(ship[0].po_header_id)])).rowCount)) ship = [];
  if (!ship.length) return { po: null, checks: [{ area: 'PO match', check: `PO ${x.poNumber}`, result: 'FAIL' as const, message: 'Not an open PO of yours in this Dorf Ketal unit', owner: 'Supplier' }], candidates: {} };
  const h = ship[0];
  const pre: any[] = [];
  // v46g: a PO under revision - the supplier only saves the bill (Decision Log 3.36 points 10b, 12); a PO never approved is not theirs to bill
  const apr = underRevision(h.authorization_status) ? (await approvedRows(ora, x.orgId, [Number(h.po_header_id)])).get(Number(h.po_header_id)) ?? [] : [];
  const revising = apr.length > 0;
  if (revising) ship = asApproved(ship, apr);         // the supplier works with the approved revision
  if (revising) pre.push({ area: 'PO match', check: `PO ${x.poNumber}`, result: 'FAIL', message: REVISION_MSG, owner: 'Supplier', saveOnly: true });
  else if (h.authorization_status !== 'APPROVED') return { po: null, checks: [{ area: 'PO match', check: `PO ${x.poNumber}`, result: 'FAIL' as const, message: 'Not an open PO of yours in this Dorf Ketal unit', owner: 'Supplier' }], candidates: {} };
  const { grns, m } = await matchCtx(db, ora, x.orgId, Number(h.po_header_id), x.invoiceNum, x.invoiceDate, x.billTotal, x.selfId);
  const site = await siteTolerance(ora, x.orgId, h.vendor_site_id ? Number(h.vendor_site_id) : null);
  const candidates: Record<number, Candidate[]> = {}; const links: CheckLink[] = [];
  for (const l of x.lines) {
    if (!l.poLineLocationId) continue;
    const bl = { lineNo: l.lineNo, poLineLocationId: Number(l.poLineLocationId), qty: l.qty, rate: l.rate, taxable: l.taxable };
    const c = scoreCandidates(bl, grns, m, cfg);
    candidates[l.lineNo] = c.slice(0, 6);
    for (const p of planLinks(bl, c, l.grn ?? [], cfg)) links.push({ lineNo: l.lineNo, shipmentLineId: p.cand.shipmentLineId, qty: p.qty, receiptNum: p.cand.receiptNum });
  }
  const checks = computePoChecks({ invoiceNum: x.invoiceNum, locOrg: x.locOrg, poOrg: Number(h.org_id), lines: x.lines, links, ship, grns, priceTol: num(site?.price_tolerance),
    cfg, taxInv: m.taxInv, gates: m.gates, preview: true }).map(c => asInvoiceCheck(c, String(h.po_number)));
  const lineOpts = ship.map(s => ({ poLineLocationId: Number(s.line_location_id), lineNum: Number(s.line_num), shipmentNum: Number(s.shipment_num), item: s.item_description,
    uom: s.unit_meas_lookup_code, price: num(s.price_override ?? s.unit_price), hsnSac: s.hsn_code ?? s.sac_code ?? null, gstPct: s.gst_pct ?? null }));
  return { po: { poHeaderId: Number(h.po_header_id), poNumber: String(h.po_number), orgId: Number(h.org_id), lines: lineOpts, underRevision: !!revising }, checks: [...pre, ...checks], candidates,
    links: links.map(k => ({ lineNo: k.lineNo, shipmentLineId: k.shipmentLineId, qty: k.qty, receiptNum: k.receiptNum })) };
}

/** Checks of a saved bill, with Oracle's ERS invoices once they exist; saved with AP's decisions carried over. */
export async function runChecks(db: Q, ora: OracleSource, invoiceId: number, actorId: number | null): Promise<Chk[]> {
  const cfg = await poMatch(db);
  const inv = (await db.query(`SELECT i.*, l.org_id AS loc_org FROM invoice i JOIN ou_location l ON l.id = i.ou_location_id WHERE i.id=$1`, [invoiceId])).rows[0];
  const lines = (await db.query(`SELECT * FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no`, [invoiceId])).rows;
  const links = (await db.query(`SELECT * FROM po_grn_link WHERE invoice_id=$1 AND active`, [invoiceId])).rows;
  const ship = await poShipments(ora, Number(inv.org_id), Number(inv.po_header_id));
  const grns = await grnLines(ora, Number(inv.org_id), Number(inv.po_header_id));
  const site = await siteTolerance(ora, Number(inv.org_id), ship[0]?.vendor_site_id ? Number(ship[0].vendor_site_id) : null);
  const out = computePoChecks({ invoiceNum: inv.invoice_num, locOrg: Number(inv.loc_org), poOrg: Number(ship[0]?.org_id ?? inv.org_id),
    lines: lines.map(l => ({ lineNo: Number(l.line_no), poLineLocationId: l.po_line_location_id ? Number(l.po_line_location_id) : null, qty: Number(l.qty), rate: Number(l.rate),
      taxable: Number(l.taxable), hsnSac: l.hsn_sac, description: l.description })),
    links: links.map(k => ({ lineNo: Number(k.line_no), shipmentLineId: Number(k.shipment_line_id), qty: Number(k.qty), receiptNum: String(k.receipt_num) })),
    ship, grns, priceTol: num(site?.price_tolerance), cfg, taxInv: await taxInvNums(ora, Number(inv.org_id), links.map(k => String(k.receipt_num))),
    gates: await gateEntries(ora, Number(inv.org_id), Number(inv.po_header_id)) });
  // v46b: OPM organisations - the lot waits for QC after the GRN
  out.push(...qcChecks(lines.map(l => ({ lineNo: Number(l.line_no), description: l.description })),
    links.map(k => ({ lineNo: Number(k.line_no), shipmentLineId: Number(k.shipment_line_id), receiptNum: String(k.receipt_num) })),
    await grnLots(ora, Number(inv.org_id), Number(inv.po_header_id)), cfg));
  // ERS invoices (after Oracle created them)
  const ers = (await db.query(`SELECT * FROM po_ers_link WHERE invoice_id=$1 AND active ORDER BY suffix NULLS FIRST, id`, [invoiceId])).rows;
  // GST and total compare the whole bill with Oracle only once every linked GRN has its ERS invoice
  const waitingFor = [...new Set(links.map(k => String(k.receipt_num)).filter(rn => !ers.some(e => String(e.receipt_num) === rn)))];
  if (ers.length && waitingFor.length) out.push({ code: 'TOTAL', lineNo: 0, result: 'INFO', message: `GST and total are checked once Oracle has the ERS invoice of GRN ${waitingFor.join(', ')}` });
  if (ers.length && !waitingFor.length) {
    let ersGst = 0; const rates = new Set<number>();
    for (const e of ers) {
      const g = await ora.select(`SELECT tax_rate_code, tax_rate_percentage, recoverable_flag, gst_amount FROM apps.xxdk_ap_portal_inv_gst_v WHERE org_id = :o AND invoice_id = :i`,
        { o: Number(inv.org_id), i: Number(e.ers_invoice_id) });
      ersGst += g.reduce((a, x) => a + num(x.gst_amount), 0);
      const byType = g.filter(x => /IGST/i.test(String(x.tax_rate_code))).reduce((a, x) => a + num(x.tax_rate_percentage), 0)
        || g.filter(x => /CGST|SGST|UTGST/i.test(String(x.tax_rate_code))).reduce((a, x) => a + num(x.tax_rate_percentage), 0);
      if (byType) rates.add(r2(byType));
    }
    const billGst = Number(inv.gst_total);
    out.push(Math.abs(billGst - ersGst) <= cfg.gstTolerance
      ? { code: 'GST_AMT', lineNo: 0, result: 'PASS', expected: fmt(ersGst), actual: fmt(billGst), message: 'GST = GST on the ERS invoice(s)' }
      : { code: 'GST_AMT', lineNo: 0, result: 'FAIL', severity: 'HIGH', expected: fmt(ersGst), actual: fmt(billGst), amount: r2(billGst - ersGst), message: `GST differs from Oracle by ₹${fmt(billGst - ersGst)}` });
    const billRates = new Set(lines.filter(l => l.gst_type !== 'NONE').map(l => r2(Number(l.gst_rate))));
    const off = [...billRates].filter(r => !rates.has(r));
    if (rates.size) out.push(off.length
      ? { code: 'GST_RATE', lineNo: 0, result: 'FAIL', severity: 'HIGH', expected: [...rates].join(', ') + '%', actual: [...billRates].join(', ') + '%', message: 'GST rate differs from the receipt tax in Oracle' }
      : { code: 'GST_RATE', lineNo: 0, result: 'PASS', expected: [...rates].join(', ') + '%', actual: [...billRates].join(', ') + '%', message: 'GST rate as in Oracle' });
    // bill = ERS (what Oracle pays from the receipt) + adjustments AP accepted + debit notes for what the supplier over-billed.
    // An LD debit note is a deduction from the payment, not a difference between the bill and the ERS invoice.
    const old = (await db.query(`SELECT decision, amount FROM po_check WHERE invoice_id=$1 AND active AND decision IN ('DEBIT_NOTE','ADJUSTMENT') AND code NOT IN ('TOTAL','LD')`, [invoiceId])).rows;
    const adj = old.filter(o => o.decision === 'ADJUSTMENT').reduce((a, o) => a + num(o.amount), 0);
    const dn = old.filter(o => o.decision === 'DEBIT_NOTE').reduce((a, o) => a + Math.abs(num(o.amount)), 0);
    const ersTotal = ers.reduce((a, e) => a + num(e.current?.amount ?? e.amount), 0);
    const expectTotal = r2(ersTotal + adj + dn);
    out.push(Math.abs(Number(inv.invoice_total) - expectTotal) <= cfg.gstTolerance
      ? { code: 'TOTAL', lineNo: 0, result: 'PASS', expected: fmt(expectTotal), actual: fmt(Number(inv.invoice_total)), message: 'Bill total = ERS invoice(s) + adjustments + debit notes' }
      : { code: 'TOTAL', lineNo: 0, result: 'WARN', severity: 'MEDIUM', expected: fmt(expectTotal), actual: fmt(Number(inv.invoice_total)), amount: r2(Number(inv.invoice_total) - expectTotal),
          message: `Bill total differs from ERS ₹${fmt(ersTotal)} + adjustments ₹${fmt(adj)} + debit notes ₹${fmt(dn)}` });
  }
  await saveChecks(db, invoiceId, out, actorId);
  return out;
}

/** Replaces the active checks; a decision stays when the same check finds the same values again; an Oracle fix closes when its check now passes. */
async function saveChecks(db: Q, invoiceId: number, checks: Chk[], actorId: number | null) {
  const old = (await db.query(`SELECT * FROM po_check WHERE invoice_id=$1 AND active`, [invoiceId])).rows;
  await db.query(`UPDATE po_check SET active=false WHERE invoice_id=$1 AND active`, [invoiceId]);
  for (const c of checks) {
    const o = old.find(x => x.code === c.code && Number(x.line_no) === c.lineNo);
    const keep = o?.decision && c.result !== 'PASS' && (o.expected ?? '') === (c.expected ?? '') && (o.actual ?? '') === (c.actual ?? '');
    await db.query(`INSERT INTO po_check(invoice_id, code, line_no, result, expected, actual, message, amount, decision, team, decision_note, decided_by, decided_at, severity, line_desc)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [invoiceId, c.code, c.lineNo, c.result, c.expected ?? null, c.actual ?? null, c.message, keep ? o.amount : c.amount ?? null,
       keep ? o.decision : null, keep ? o.team : null, keep ? o.decision_note : null, keep ? o.decided_by : null, keep ? o.decided_at : null,
       c.severity ?? null, c.lineDesc ?? null]);
    if (c.result === 'PASS' || c.result === 'INFO') {
      const closed = await db.query(`UPDATE po_fix_task SET status='CLOSED', closed_at=now(), closed_note='Re-check passed' WHERE invoice_id=$1 AND check_code=$2 AND line_no=$3 AND status='OPEN' RETURNING id`,
        [invoiceId, c.code, c.lineNo]);
      if (closed.rowCount) await audit(db, { actorId, action: 'PO_FIX_CLOSED', entity: 'invoice', entityKey: String(invoiceId), newValue: { code: c.code, lineNo: c.lineNo } });
    }
  }
}

// ------------------------------------------------------------------ ERS invoices and what AP keys (3.24 Q2 / Q5)
export function termsBasis(termsName: string | null | undefined, cfg: PoMatch): 'INVOICE' | 'RECEIPT' {
  const t = String(termsName ?? '').toUpperCase();
  return cfg.receiptTermsWords.some(w => w && t.includes(String(w).toUpperCase())) ? 'RECEIPT' : 'INVOICE';
}
const VALIDATED = ['APPROVED', 'AVAILABLE', 'FULL', 'UNPAID'];
/** Finds the ERS invoices of the linked GRNs, reads them back and says what still differs from what AP must key. */
export async function syncErs(db: Q, ora: OracleSource, invoiceId: number): Promise<{ linked: number; diffs: number }> {
  const cfg = await poMatch(db);
  const inv = (await db.query(`SELECT * FROM invoice WHERE id=$1`, [invoiceId])).rows[0];
  const links = (await db.query(`SELECT shipment_header_id, receipt_num FROM po_grn_link WHERE invoice_id=$1 AND active GROUP BY shipment_header_id, receipt_num`, [invoiceId])).rows;
  const ship = await poShipments(ora, Number(inv.org_id), Number(inv.po_header_id));
  const basis = termsBasis(ship[0]?.terms_name, cfg);
  const grns = await grnLines(ora, Number(inv.org_id), Number(inv.po_header_id));
  const live = await goLive(db);
  for (const k of links) {
    const ers = await ora.select(`SELECT invoice_id, invoice_num, invoice_date, invoice_amount, shipment_header_id, receipt_num FROM apps.xxdk_ap_portal_ers_v
                                   WHERE org_id = :o AND shipment_header_id = :h`, { o: Number(inv.org_id), h: Number(k.shipment_header_id) });
    for (const e of ers) {
      if (live && day(e.invoice_date)! < live) continue;
      const taken = (await db.query(`SELECT invoice_id FROM po_ers_link WHERE ers_invoice_id=$1 AND active`, [e.invoice_id])).rows[0];
      if (taken) continue;
      await db.query(`INSERT INTO po_ers_link(invoice_id, org_id, ers_invoice_id, ers_num_original, shipment_header_id, receipt_num, amount)
                      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [invoiceId, inv.org_id, e.invoice_id, e.invoice_num, e.shipment_header_id, e.receipt_num, e.invoice_amount]);
    }
  }
  const ers = (await db.query(`SELECT * FROM po_ers_link WHERE invoice_id=$1 AND active ORDER BY ers_invoice_id`, [invoiceId])).rows;
  const several = ers.length > 1;
  const expected: any = { basis, termsName: ship[0]?.terms_name ?? null, ers: [] as any[] };
  let diffCount = 0;
  for (let n = 0; n < ers.length; n++) {
    const e = ers[n];
    const suffix = several ? String.fromCharCode(65 + n) : null;
    const rec = grns.filter(g => Number(g.shipment_header_id) === Number(e.shipment_header_id)).map(g => day(g.receipt_date)).filter(Boolean).sort()[0] ?? null;
    const want = { invoiceNum: `${inv.invoice_num}${suffix ? `-${suffix}` : ''}`, receivedDate: basis === 'RECEIPT' ? rec : day(inv.invoice_date),
      descriptionStarts: inv.portal_ref, description: `${inv.portal_ref} ${inv.invoice_num} dt ${day(inv.invoice_date)}` };
    const cur = (await ora.select(`SELECT invoice_id, invoice_num, invoice_received_date, description, validation_status, invoice_amount, amount_remaining, cancelled_date
                                    FROM apps.xxdk_ap_portal_inv_v WHERE org_id = :o AND invoice_id = :i`, { o: Number(inv.org_id), i: Number(e.ers_invoice_id) }))[0];
    const diffs: string[] = [];
    if (!cur) diffs.push('ERS invoice not found in Oracle');
    else {
      if (cur.cancelled_date) diffs.push('ERS invoice is cancelled');
      if (normNo(cur.invoice_num) !== normNo(want.invoiceNum)) diffs.push(`Invoice Num: key ${want.invoiceNum} (now ${cur.invoice_num})`);
      const rd = day(cur.invoice_received_date);
      if (want.receivedDate && (!rd || Math.abs(daysBetween(want.receivedDate, rd)) > 1)) diffs.push(`Invoice Received Date: key ${want.receivedDate} (now ${rd ?? 'blank'})`);
      if (!String(cur.description ?? '').trim().toUpperCase().startsWith(String(inv.portal_ref).toUpperCase())) diffs.push(`Description: start with ${inv.portal_ref}`);
      if (!VALIDATED.includes(String(cur.validation_status ?? '').toUpperCase())) diffs.push(`Validate the invoice (now ${cur.validation_status ?? '—'})`);
    }
    diffCount += diffs.length;
    await db.query(`UPDATE po_ers_link SET suffix=$2, current=$3, diffs=$4, synced_at=now() WHERE id=$1`,
      [e.id, suffix, JSON.stringify(cur ? { invoiceNum: cur.invoice_num, receivedDate: day(cur.invoice_received_date), description: cur.description,
        status: cur.validation_status, amount: num(cur.invoice_amount), remaining: cur.amount_remaining === null ? null : num(cur.amount_remaining) } : {}), JSON.stringify(diffs)]);
    expected.ers.push({ ersInvoiceId: Number(e.ers_invoice_id), ersNum: e.ers_num_original, receiptNum: e.receipt_num, ...want });
  }
  const rtv: any[] = [];
  for (const k of links) {
    const dm = await ora.select(`SELECT invoice_id, invoice_num, invoice_date, invoice_amount, receipt_num FROM apps.xxdk_ap_portal_rtv_dm_v
                                  WHERE org_id = :o AND shipment_header_id = :h AND cancelled_date IS NULL`, { o: Number(inv.org_id), h: Number(k.shipment_header_id) });
    rtv.push(...dm.map(d => ({ invoiceId: Number(d.invoice_id), invoiceNum: d.invoice_num, date: day(d.invoice_date), amount: num(d.invoice_amount), receiptNum: d.receipt_num })));
  }
  expected.rtvDebitMemos = rtv;
  await db.query(`UPDATE invoice SET po_terms_basis=$2, po_expected=$3, po_synced_at=now() WHERE id=$1`, [invoiceId, basis, JSON.stringify(expected)]);
  return { linked: ers.length, diffs: diffCount };
}

// ------------------------------------------------------------------ stage (what the bill waits for)
export async function evaluate(db: Q, invoiceId: number, actorId: number | null = null): Promise<string | null> {
  const inv = (await db.query(`SELECT id, status, po_stage, is_import FROM invoice WHERE id=$1 AND kind='PO'`, [invoiceId])).rows[0];
  if (!inv || !['AP_REVIEW', 'RELEASED', 'IN_ORACLE'].includes(inv.status)) return null;
  const cfg = await poMatch(db);
  const q = async (sql: string) => Number((await db.query(sql, [invoiceId])).rows[0].n);
  let stage: string;
  const fixes = () => q(`SELECT count(*) n FROM po_fix_task WHERE invoice_id=$1 AND status='OPEN'`);
  if (inv.status === 'AP_REVIEW') {
    // AP review (prototype): confirm the GRN, decide the issues, wait for an Oracle fix asked for, then Approve (= release)
    if (await q(`SELECT count(*) n FROM po_grn_link WHERE invoice_id=$1 AND active AND method='SUPPLIER' AND COALESCE(score,0) < ${Number(cfg.autoScore)}`)
        || (inv.is_import && await q(`SELECT count(*) n FROM po_grn_link WHERE invoice_id=$1 AND active AND method <> 'AP'`))) stage = 'GRN_CONFIRM';
    else if (await q(`SELECT count(*) n FROM po_check WHERE invoice_id=$1 AND active AND result IN ('WARN','FAIL') AND decision IS NULL`)) stage = 'CHECKS';
    else if (await fixes()) stage = 'ORACLE_FIX';
    else stage = 'READY';
  } else {
    // released: Oracle fix still open, delivery to stores, the ERS invoice(s), AP keys them, read-back matches and Oracle validated
    if (await fixes()) stage = 'ORACLE_FIX';
    else if (await q(`SELECT count(*) n FROM po_check WHERE invoice_id=$1 AND active AND code='DELIVERY' AND actual::numeric < expected::numeric`)) stage = 'AWAITING_DELIVERY';
    else if (await q(`SELECT count(*) n FROM po_check WHERE invoice_id=$1 AND active AND code='QC' AND actual='WAIT'`)) stage = 'AWAITING_QC';   // v46b OPM lot QC
    else if (!await q(`SELECT count(*) n FROM po_ers_link WHERE invoice_id=$1 AND active`)) stage = 'WAITING_ORACLE';
    // AP keys only once every GRN has its ERS invoice, so the -A / -B suffixes do not change after keying
    else if (await q(`SELECT count(DISTINCT g.receipt_num) n FROM po_grn_link g WHERE g.invoice_id=$1 AND g.active
                        AND NOT EXISTS (SELECT 1 FROM po_ers_link e WHERE e.invoice_id=g.invoice_id AND e.active AND e.receipt_num=g.receipt_num)`)) stage = 'WAITING_ORACLE';
    else if (await q(`SELECT count(*) n FROM po_ers_link WHERE invoice_id=$1 AND active AND (jsonb_array_length(diffs) > 0 OR synced_at IS NULL)`)) stage = 'AP_TO_KEY';
    else stage = 'DONE';
  }
  if (stage !== inv.po_stage) {
    await db.query(`UPDATE invoice SET po_stage=$2, po_stage_at=now(), updated_at=now() WHERE id=$1`, [invoiceId, stage]);
    await audit(db, { actorId, action: 'PO_BILL_STAGE', entity: 'invoice', entityKey: String(invoiceId), oldValue: { stage: inv.po_stage }, newValue: { stage } });
  }
  if (stage === 'DONE' && inv.status !== 'IN_ORACLE') {
    await db.query(`UPDATE invoice SET status='IN_ORACLE', oracle_invoice_id=(SELECT MIN(ers_invoice_id) FROM po_ers_link WHERE invoice_id=$1 AND active), updated_at=now() WHERE id=$1`, [invoiceId]);
    await audit(db, { actorId, action: 'INVOICE_IN_ORACLE', entity: 'invoice', entityKey: String(invoiceId), newValue: { via: 'ERS read-back' } });
  }
  return stage;
}

// ------------------------------------------------------------------ e-mails for Oracle fixes (3.24 Q4)
export async function teamEmail(db: Q, ora: OracleSource | null, team: string, orgId: number, poHeaderId: number, location?: string | null): Promise<string | null> {
  const c = await poContacts(db);
  if (team === 'STORES') return (await storesContact(db, orgId, location)) ?? (c.stores?.[String(orgId)] || null);
  // v47 (3.49): GST rate / HSN issues go to the PO buyer (no Tax e-mail); the old TAX team falls back to the buyer
  if (team === 'TAX') team = 'STORES';   // v48d (4.19 E49): no Tax team mail; receipt tax is corrected by Stores
  if (team === 'STORES') return (await storesContact(db, orgId, location)) ?? (c.stores?.[String(orgId)] || null);
  if (ora) {
    try {
      const a = (await ora.select(`SELECT MAX(agent_id) AS agent_id FROM apps.xxdk_ap_portal_po_v WHERE org_id = :o AND po_header_id = :p`, { o: orgId, p: poHeaderId }))[0];
      if (a?.agent_id) {
        const b = (await ora.select(`SELECT email_address FROM apps.xxdk_ap_portal_po_buyer_v WHERE agent_id = :a`, { a: Number(a.agent_id) }))[0];
        if (b?.email_address) return String(b.email_address);
      }
    } catch { /* V39 not created yet: fallback */ }
  }
  return c.buyerFallback || null;
}
// v47 (3.49): GST rate / amount / type and GSTIN issues go to the buyer too (the PO carries the tax); no Tax e-mail
// v48d (4.19 E49, Mitesh 12-Dec 23:54 "receipt tax to Stores - yes"): the receipt tax (GST rate / amount / type on the receipt) goes to Stores
const TEAM_OF: Record<string, string> = { PRICE: 'BUYER', HSN: 'BUYER', LD: 'BUYER', QTY: 'STORES', DELIVERY: 'STORES', INV_REF: 'STORES', GST_RATE: 'STORES', GST_AMT: 'STORES', GST_TYPE: 'STORES', GSTIN: 'BUYER', TOTAL: 'BUYER' };

/** v47 (3.49 / 3.50): Stores contacts master - the OU / location's 1st owner, the 2nd when the 1st is away; one row of the OU when
 *  the location is not known. Null when the master has nobody (then the old po_contacts setting). */
// v48e (4.29 point 3, Mitesh 15-Dec 11:38 "Like stores"): the same master holds the QC 1st / 2nd owners per unit and location (team QC)
export async function storesContact(db: Q, orgId: number, location?: string | null, team: 'STORES' | 'QC' = 'STORES'): Promise<string | null> {
  const rows = (await db.query(`SELECT * FROM stores_contact WHERE status='ACTIVE' AND org_id=$1 AND COALESCE(team,'STORES')=$3 ORDER BY (lower(location)=lower($2)) DESC, id`, [orgId, location ?? '', team])).rows;
  const r = location ? rows.find(x => String(x.location).toLowerCase() === location.toLowerCase()) ?? (rows.length === 1 ? rows[0] : null) : rows[0];
  if (!r) return null;
  const { isAway } = await import('./work.js');
  for (const l of [r.owner1_login, r.owner2_login].filter(Boolean)) {
    const u = (await db.query(`SELECT id, login_id FROM app_user WHERE lower(login_id)=lower($1) AND status='ACTIVE'`, [l])).rows[0];
    if (u && !(await isAway(db, Number(u.id)))) return u.login_id;
  }
  return r.owner1_login ?? r.owner2_login ?? null;
}
export const defaultTeam = (code: string) => TEAM_OF[code] ?? 'BUYER';

export async function openFixTask(db: Q, ora: OracleSource | null, invoiceId: number, check: Row, team: string, note: string | null, actorId: number) {
  const inv = (await db.query(`SELECT i.portal_ref, i.invoice_num, i.org_id, i.po_header_id, i.po_number, c.legal_name, l.dashboard_location FROM invoice i JOIN supplier_case c ON c.id=i.case_id
                                 LEFT JOIN ou_location l ON l.id=i.ou_location_id WHERE i.id=$1`, [invoiceId])).rows[0];
  if (team === 'TAX') team = 'STORES';   // v48d (4.19 E49)
  let email = await teamEmail(db, ora, team, Number(inv.org_id), Number(inv.po_header_id), inv.dashboard_location);
  const what = `${check.message}${check.expected ? ` (Oracle ${check.expected}, bill ${check.actual})` : ''}${note ? `. ${note}` : ''}`;
  // v48e (4.29 point 1, Mitesh 15-Dec 11:27 "it should go to respective AP owner for redirection"): no buyer / Stores e-mail found ->
  // the AP review owner of the unit / location gets the request to pass it to the right person
  const redirect = email ? null : await apReviewOwner(db, Number(inv.org_id), inv.dashboard_location);
  if (!email && redirect) email = redirect;
  const t = (await db.query(`INSERT INTO po_fix_task(invoice_id, check_code, line_no, team, email, what, opened_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [invoiceId, check.code, check.line_no, team, email, redirect ? `${what} [no ${team === 'BUYER' ? 'buyer' : 'Stores'} e-mail found: sent to the AP review owner to redirect]` : what, actorId])).rows[0];
  if (email) await sendMail(db, email, `${redirect ? 'To redirect: ' : ''}Please correct Oracle for PO ${inv.po_number ?? ''} – portal bill ${inv.portal_ref}`,
    (redirect ? redirectNote(team) : '') + fixMailBody(inv, check, what, team));
  return { id: Number(t.id), email, redirected: !!redirect };
}
const redirectNote = (team: string) => `The portal found no ${team === 'BUYER' ? 'buyer e-mail on the PO' : team === 'QC' ? 'QC contact' : 'Stores contact'} for this unit / location, so it comes to you as the AP review owner. `
  + `Please forward it to the right person${team === 'BUYER' ? '' : ` and ask the AP Admin to add them in Masters › Stores contacts${team === 'QC' ? ' (team QC)' : ''}`}.\n\n`;
/** v48e (4.29 point 1): the AP review owner (Masters › Work owners) of the unit / location - login e-mail, or null */
export async function apReviewOwner(db: Q, orgId: number, location?: string | null): Promise<string | null> {
  const { ownerFor } = await import('./work.js');
  const loc = location ?? (await db.query('SELECT dashboard_location FROM ou_location WHERE org_id=$1 ORDER BY id LIMIT 1', [orgId])).rows[0]?.dashboard_location ?? null;
  const pick = await ownerFor(db, 'AP_REVIEW', { location: loc, orgId, billKind: 'PO' });
  return pick.userId ? (await db.query(`SELECT login_id FROM app_user WHERE id=$1`, [pick.userId])).rows[0]?.login_id ?? null : null;
}
function fixMailBody(inv: Row, check: Row, what: string, team: string) {
  const doWhat = team === 'BUYER' ? 'Please revise the PO in Oracle (price / HSN / terms) and approve it again.'
    : 'Please correct the receipt in Oracle (quantity / receipt details / delivery / receipt tax).';   // v48d (4.19 E49: Tax line removed)
  return `Supplier ${inv.legal_name} billed PO ${inv.po_number ?? ''} with bill ${inv.invoice_num} (portal ${inv.portal_ref}).\n` +
    `AP found that Oracle is not right${check.line_no ? ` on bill line ${check.line_no}` : ''}:\n\n  ${what}\n\n${doWhat}\n` +
    `The portal checks Oracle again every few minutes and closes this request by itself once it matches. You will get a reminder until then.\n`;
}

// ------------------------------------------------------------------ the PO job (every few minutes, with Oracle)
export async function poBillTick(db: Q, ora?: OracleSource): Promise<{ synced: number; reminders: number; alerts: number }> {
  if (!ora && !oracleConfigured()) return { synced: 0, reminders: 0, alerts: 0 };
  ora ??= await oracle();
  const cfg = await poMatch(db);
  let synced = 0, reminders = 0, alerts = 0;
  // drafts waiting for the GRN: tell the supplier once every line has one (3.24 Q1)
  const drafts = (await db.query(`SELECT i.*, u.login_id FROM invoice i JOIN supplier_case c ON c.id=i.case_id LEFT JOIN app_user u ON u.id=c.app_user_id
                                   WHERE i.kind='PO' AND i.status='DRAFT' AND NOT (i.po_alerted ? 'grnReady') LIMIT 50`)).rows;
  for (const d of drafts) {
    const lines = (await db.query(`SELECT line_no, po_line_location_id, qty, rate, taxable FROM invoice_line WHERE invoice_id=$1`, [d.id])).rows
      .map(l => ({ lineNo: Number(l.line_no), poLineLocationId: Number(l.po_line_location_id), qty: Number(l.qty), rate: Number(l.rate), taxable: Number(l.taxable) }));
    if (!lines.length) continue;
    const c = await candidatesFor(db, ora, { id: Number(d.id), org_id: Number(d.org_id), po_header_id: Number(d.po_header_id), invoice_num: d.invoice_num, invoice_date: day(d.invoice_date)! }, lines);
    if (lines.every(l => (c[l.lineNo] ?? []).reduce((a, x) => a + x.available, 0) + 0.0001 >= l.qty)) {
      if (d.login_id) await sendMail(db, d.login_id, `GRN ready – you can submit bill ${d.invoice_num}`,
        `Dorf Ketal has received the goods for your draft bill ${d.invoice_num} (PO ${d.po_number ?? ''}). Open Invoices › My invoices on the supplier portal, open the draft, pick the GRN on each line and submit it.\n`);
      await db.query(`UPDATE invoice SET po_alerted = po_alerted || jsonb_build_object('grnReady', now()::text) WHERE id=$1`, [d.id]);
      alerts++;
    }
  }
  // submitted bills: read Oracle back, re-check, move the stage
  const bills = (await db.query(`SELECT id FROM invoice WHERE kind='PO' AND status IN ('AP_REVIEW','RELEASED') ORDER BY po_synced_at NULLS FIRST LIMIT 40`)).rows;
  for (const b of bills) {
    try {
      await syncErs(db, ora, Number(b.id));
      await runChecks(db, ora, Number(b.id), null);
      await evaluate(db, Number(b.id));
      synced++;
    } catch (e) { await db.query(`UPDATE invoice SET po_synced_at=now(), oracle_log = oracle_log || $2 WHERE id=$1`, [b.id, JSON.stringify([{ at: new Date().toISOString(), step: 'PO_SYNC', error: (e as Error).message }])]); }
  }
  // reminders for open Oracle fixes
  const due = (await db.query(`SELECT t.*, i.portal_ref, i.invoice_num, i.po_number, c.legal_name FROM po_fix_task t JOIN invoice i ON i.id=t.invoice_id JOIN supplier_case c ON c.id=i.case_id
                                WHERE t.status='OPEN' AND t.email IS NOT NULL AND COALESCE(t.reminded_at, t.opened_at) < now() - make_interval(days => $1)`, [cfg.fixReminderDays])).rows;
  for (const t of due) {
    await sendMail(db, t.email, `Reminder ${t.reminders + 1}: please correct Oracle for PO ${t.po_number ?? ''} – portal bill ${t.portal_ref}`,
      fixMailBody(t, { line_no: t.line_no }, t.what, t.team));
    await db.query(`UPDATE po_fix_task SET reminded_at=now(), reminders=reminders+1 WHERE id=$1`, [t.id]);
    reminders++;
  }
  // waits: Stores when delivery is pending too long
  const waits = (await db.query(`SELECT i.id, i.org_id, i.portal_ref, i.invoice_num, i.po_number, i.po_stage, i.po_stage_at,
                                         (SELECT dashboard_location FROM ou_location l WHERE l.id=i.ou_location_id) AS loc FROM invoice i
                                  WHERE i.kind='PO' AND i.status IN ('AP_REVIEW','RELEASED') AND i.po_stage='AWAITING_DELIVERY'
                                    AND i.po_stage_at < now() - make_interval(days => $1) AND NOT (i.po_alerted ? 'AWAITING_DELIVERY')`, [cfg.deliveryAlertDays])).rows;
  for (const w of waits) {
    const st = await teamEmail(db, null, 'STORES', Number(w.org_id), 0, w.loc);
    const to = st ?? await apReviewOwner(db, Number(w.org_id), w.loc);   // v48e (4.29 point 1)
    if (to) await sendMail(db, to, `${st ? '' : 'To redirect: '}Goods received but not delivered – PO ${w.po_number ?? ''}, portal bill ${w.portal_ref}`,
      (st ? '' : redirectNote('STORES')) + `The goods of supplier bill ${w.invoice_num} (portal ${w.portal_ref}) were received in Oracle more than ${cfg.deliveryAlertDays} days ago but are not yet delivered to stores. Please deliver them in Oracle.\n`);
    await db.query(`UPDATE invoice SET po_alerted = po_alerted || jsonb_build_object('AWAITING_DELIVERY', now()::text) WHERE id=$1`, [w.id]);
    alerts++;
  }
  // v46b: QC every day while a lot of a portal bill waits for quality (Mitesh 29-Nov: "every day as soon as material is received and not accepted")
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const qcWait = (await db.query(`SELECT i.id, i.org_id, i.portal_ref, i.invoice_num, i.po_number, c.legal_name,
                                         string_agg(k.message, E'\n  ' ORDER BY k.line_no) AS lots
                                    FROM invoice i JOIN supplier_case c ON c.id=i.case_id JOIN po_check k ON k.invoice_id=i.id AND k.active AND k.code='QC' AND k.actual='WAIT'
                                   WHERE i.kind='PO' AND i.status IN ('AP_REVIEW','RELEASED') AND COALESCE(i.po_alerted->>'qcDay', '') <> $1
                                   GROUP BY i.id, c.legal_name`, [today])).rows;
  if (qcWait.length) {
    const qc = (await poContacts(db)).qc ?? {};
    for (const w of qcWait) {
      // v48e (4.29 point 3): QC owner of the unit / location (Masters › Stores contacts, team QC), then po_contacts.qc, then the AP review owner
      const loc = (await db.query(`SELECT l.dashboard_location FROM invoice i LEFT JOIN ou_location l ON l.id=i.ou_location_id WHERE i.id=$1`, [w.id])).rows[0]?.dashboard_location ?? null;
      const qcTo = await storesContact(db, Number(w.org_id), loc, 'QC') ?? (qc[String(w.org_id)] || null);
      const to = qcTo ?? await apReviewOwner(db, Number(w.org_id), loc);
      if (to) await sendMail(db, to, `${qcTo ? '' : 'To redirect: '}Quality approval pending – PO ${w.po_number ?? ''}, supplier bill ${w.invoice_num} (portal ${w.portal_ref})`,
        (qcTo ? '' : redirectNote('QC')) + `Supplier ${w.legal_name} has billed PO ${w.po_number ?? ''} (bill ${w.invoice_num}, portal ${w.portal_ref}). ` +
        `The goods are received in Oracle but the lot is not yet accepted by QC:\n\n  ${w.lots}\n\n` +
        `Please complete the quality check and change the lot status in Oracle. You will get this e-mail every day until the lot is accepted.\n`);
      await db.query(`UPDATE invoice SET po_alerted = po_alerted || jsonb_build_object('qcDay', $2::text) WHERE id=$1`, [w.id, today]);
      if (to) alerts++;
    }
  }
  // v46g (Decision Log 3.36 points 10a, 10b): PO revisions
  const revAlerts = await revisionTick(db, ora);
  alerts += revAlerts;
  return { synced, reminders, alerts };
}

/** ERS invoices dated on or after go-live with no portal bill after unclaimedDays (3.24 Q6). */
export async function unclaimedErs(db: Q, ora: OracleSource, orgIds: number[]): Promise<Row[]> {
  const cfg = await poMatch(db);
  const live = await goLive(db);
  if (!live) return [];
  const portalVendors = new Map((await db.query(`SELECT vendor_id, legal_name, portal_ref FROM supplier_case WHERE vendor_id IS NOT NULL AND status='ACTIVE'`)).rows
    .map(r => [Number(r.vendor_id), r]));
  const linked = new Set((await db.query(`SELECT ers_invoice_id FROM po_ers_link WHERE active`)).rows.map(r => Number(r.ers_invoice_id)));
  const out: Row[] = [];
  for (const o of orgIds) {
    const rows = await ora.select(`SELECT invoice_id, org_id, invoice_num, invoice_date, invoice_amount, vendor_id, receipt_num, packing_slip, grn_supplier_invoice_num
                                     FROM apps.xxdk_ap_portal_ers_v
                                    WHERE org_id = :o AND invoice_date >= TO_DATE(:g, 'YYYY-MM-DD') AND invoice_date <= TRUNC(SYSDATE) - :d`, { o, g: live, d: cfg.unclaimedDays });
    for (const r of rows) {
      if (linked.has(Number(r.invoice_id))) continue;
      const v = portalVendors.get(Number(r.vendor_id));
      if (!v) continue;
      out.push({ invoiceId: Number(r.invoice_id), orgId: Number(r.org_id), ersNum: r.invoice_num, date: day(r.invoice_date), amount: num(r.invoice_amount),
        receiptNum: r.receipt_num, supplierInvoice: r.grn_supplier_invoice_num ?? r.packing_slip ?? null, supplier: v.legal_name, supplierRef: v.portal_ref,
        days: daysBetween(day(r.invoice_date)!, new Date().toISOString().slice(0, 10)) });
    }
  }
  return out.sort((a, b) => b.days - a.days);
}

// ------------------------------------------------------------------ PO copy (3.25)
type Fetcher = (url: string) => Promise<Buffer>;
let fetcher: Fetcher = async (url: string) => {
  // the portal server reaches the EBS web tier itself (IT opens the route); ORACLE_WEB_URL replaces the host Oracle gives
  const base = process.env.ORACLE_WEB_URL;
  const u = new URL(url);
  const target = base ? new URL(u.pathname + u.search, base).toString() : url;
  const r = await fetch(target, { redirect: 'follow', signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`Web tier answered ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};
/** Tests replace the download of the PDF. */
export function setPdfFetcher(f: Fetcher | null) { if (f) fetcher = f; }

export async function supplierEmails(db: Q, vendorId: number): Promise<string[]> {
  const rows = (await db.query(`SELECT u.login_id, c.data->>'cemail' AS cemail FROM supplier_case c LEFT JOIN app_user u ON u.id=c.app_user_id
                                 WHERE c.vendor_id=$1 AND c.status='ACTIVE'`, [vendorId])).rows;
  return [...new Set(rows.flatMap(r => [r.login_id, r.cemail]).filter((x): x is string => !!x && x.includes('@')).map(x => x.toLowerCase()))];
}

/** Queues approved / revised POs of portal suppliers since the last run, and each new supplier's open POs once. */
export async function queuePoCopies(db: Q, ora: OracleSource): Promise<number> {
  const vendors = new Set((await db.query(`SELECT vendor_id FROM supplier_case WHERE vendor_id IS NOT NULL AND status='ACTIVE'`)).rows.map(r => Number(r.vendor_id)));
  let n = 0;
  const wm = (await db.query(`SELECT watermark FROM ora_sync_state WHERE key='PO_COPY'`)).rows[0]?.watermark as Date | undefined;
  if (wm) {
    const since = new Date(wm.getTime() - 5 * 60_000);
    const rows = await ora.select(`SELECT po_header_id, MAX(po_number) AS po_number, MAX(org_id) AS org_id, MAX(vendor_id) AS vendor_id, MAX(revision_num) AS revision_num,
                                          MAX(approved_date) AS approved_date
                                     FROM apps.xxdk_ap_portal_po_v
                                    WHERE org_id IN (722, 102, 1193, 1499, 1801) AND authorization_status = 'APPROVED' AND approved_date >= :s
                                    GROUP BY po_header_id`, { s: since });
    let top = wm;
    for (const r of rows) {
      if (r.approved_date && new Date(r.approved_date) > top) top = new Date(r.approved_date);
      if (!vendors.has(Number(r.vendor_id))) continue;
      const x = await db.query(`INSERT INTO po_copy(org_id, po_header_id, po_number, revision_num, vendor_id, reason, approved_at) VALUES ($1,$2,$3,$4,$5,'APPROVED',$6)
                                ON CONFLICT (po_header_id, revision_num) DO NOTHING`, [r.org_id, r.po_header_id, r.po_number, num(r.revision_num), r.vendor_id, r.approved_date ?? null]);
      n += x.rowCount ?? 0;
    }
    await db.query(`UPDATE ora_sync_state SET watermark=$1, updated_at=now() WHERE key='PO_COPY'`, [top]);
  } else await db.query(`INSERT INTO ora_sync_state(key, watermark) VALUES ('PO_COPY', now()) ON CONFLICT (key) DO NOTHING`);
  // one-time: open POs of a supplier that became active on the portal
  const fresh = (await db.query(`SELECT c.id, c.vendor_id, s.org_id FROM supplier_case c JOIN (SELECT DISTINCT case_id, org_id FROM supplier_oracle_site WHERE vendor_site_id IS NOT NULL) s ON s.case_id=c.id
                                  WHERE c.vendor_id IS NOT NULL AND c.status='ACTIVE' AND c.po_backfill_at IS NULL LIMIT 20`)).rows;
  const done = new Set<number>();
  for (const f of fresh) {
    // v48f (tracker row 25, Mitesh 18-Dec 12:27): the open POs of a supplier approved before go-live (or while portal_go_live is empty)
    // are NOT printed in bulk - a copy is printed when someone presses the PO copy button; later approvals are queued as before
    const gl = await goLive(db);
    const pos = await supplierPoList(ora, Number(f.org_id), Number(f.vendor_id));
    for (const p of pos) {
      if (!gl || !p.approved_date || day(p.approved_date)! < gl) continue;
      const x = await db.query(`INSERT INTO po_copy(org_id, po_header_id, po_number, revision_num, vendor_id, reason, approved_at) VALUES ($1,$2,$3,$4,$5,'ACTIVATION',$6)
                                ON CONFLICT (po_header_id, revision_num) DO NOTHING`, [f.org_id, p.po_header_id, p.po_number, num(p.revision_num), f.vendor_id, p.approved_date ?? null]);
      n += x.rowCount ?? 0;
    }
    done.add(Number(f.id));
  }
  for (const id of done) await db.query(`UPDATE supplier_case SET po_backfill_at=now() WHERE id=$1`, [id]);
  return n;
}

/** Prints, fetches and e-mails queued PO copies. */
/** onlyId (v46d point 13): "Print the PO copy now" submits that one copy at once instead of waiting for the next run. */
export async function processPoCopies(db: Q, ora: OracleSource, onlyId?: number): Promise<{ requested: number; done: number; failed: number }> {
  const cfg = await poCopyCfg(db);
  let requested = 0, failed = 0;
  const fail = async (c: Row, msg: string) => {
    const a = Number(c.attempts) + 1;
    const st = a >= cfg.maxAttempts ? 'FAILED' : 'TO_PRINT';
    await db.query(`UPDATE po_copy SET attempts=$2, status=$3, last_error=$4, tried_at=now(), request_id=CASE WHEN $3='TO_PRINT' THEN NULL ELSE request_id END WHERE id=$1`, [c.id, a, st, msg.slice(0, 2000)]);
    if (st === 'FAILED') failed++;
  };
  for (const c of (await db.query(`SELECT * FROM po_copy WHERE status='TO_PRINT' AND ($1::bigint IS NULL OR id=$1)
                                   AND ($1::bigint IS NOT NULL OR reapproval_seen_at IS NULL OR reapproval_seen_at < now() - interval '30 minutes') ORDER BY id LIMIT 10`, [onlyId ?? null])).rows) {
    try {
      // v48f (tracker row 19): print only an Approved PO; while it requires reapproval wait quietly (no failure, no My work item, no mail)
      const rev = await poRevision(ora, Number(c.org_id), Number(c.po_header_id));
      if (rev.status && rev.status !== 'APPROVED') { await db.query(`UPDATE po_copy SET reapproval_seen_at=now(), last_error=NULL, waiting_note=$2 WHERE id=$1`, [c.id, `Waiting: PO is ${String(rev.status).toLowerCase()} – printed once approved`]); continue; }
      if (c.waiting_note) await db.query(`UPDATE po_copy SET waiting_note=NULL, reapproval_seen_at=NULL WHERE id=$1`, [c.id]);
      const r = await ora.call!(`BEGIN apps.xxdk_ap_portal_pkg.submit_po_print(p_org_id => :o, p_po_header_id => :p, p_request_id => :r, p_program => :g, p_status => :s, p_message => :m); END;`,
        { o: Number(c.org_id), p: Number(c.po_header_id) }, ['r', 'g', 's', 'm']);
      if (r.s === 'S' && Number(r.r) > 0) {
        await db.query(`UPDATE po_copy SET status='REQUESTED', request_id=$2, program=$3, last_error=NULL, tried_at=now() WHERE id=$1`, [c.id, Number(r.r), r.g ?? null]);
        requested++;
      } else await fail(c, String(r.m ?? 'Print not submitted'));
    } catch (e) { await fail(c, (e as Error).message); }
  }
  if (onlyId) return { requested, done: 0, failed };   // the 1-minute collector picks the PDF up
  const r = await collectPoCopies(db, ora);
  return { requested, done: r.done, failed: failed + r.failed };
}

let collecting = false;   // the 5-minute job and the 1-minute collector never fetch the same PDF twice (one portal process)
/** Fetch the PDFs of print requests already submitted, store them and e-mail the supplier (v46d: also run every minute). */
export async function collectPoCopies(db: Q, ora: OracleSource): Promise<{ done: number; failed: number }> {
  if (collecting) return { done: 0, failed: 0 };
  collecting = true;
  try { return await collectRun(db, ora); } finally { collecting = false; }
}
async function collectRun(db: Q, ora: OracleSource): Promise<{ done: number; failed: number }> {
  const cfg = await poCopyCfg(db);
  let done = 0, failed = 0;
  const fail = async (c: Row, msg: string) => {
    const a = Number(c.attempts) + 1;
    const st = a >= cfg.maxAttempts ? 'FAILED' : 'TO_PRINT';
    await db.query(`UPDATE po_copy SET attempts=$2, status=$3, last_error=$4, tried_at=now(), request_id=CASE WHEN $3='TO_PRINT' THEN NULL ELSE request_id END WHERE id=$1`, [c.id, a, st, msg.slice(0, 2000)]);
    if (st === 'FAILED') failed++;
  };
  // v48f (tracker row 21): every waiting copy is looked at, least recently checked first (the 20 oldest used to block the rest while
  // they were still running in Oracle); a request still running after collectTimeoutHours fails with Oracle's phase / status
  const timeoutH = Number((cfg as any).collectTimeoutHours ?? 24);
  for (const c of (await db.query(`SELECT * FROM po_copy WHERE status='REQUESTED' ORDER BY checked_at NULLS FIRST, id LIMIT $1`, [Number((cfg as any).collectPerRun ?? 200)])).rows) {
    try {
      const r = await ora.call!(`BEGIN :res := apps.xxdk_ap_portal_pkg.po_print_url(p_request_id => :r); END;`, { r: Number(c.request_id) }, ['res']);
      const url = String(r.res ?? '');
      await db.query(`UPDATE po_copy SET checked_at=now() WHERE id=$1`, [c.id]);
      if (url.startsWith('WAIT:')) {
        if (c.tried_at && Date.now() - new Date(c.tried_at).getTime() > timeoutH * 3_600_000) await fail(c, `Oracle request ${c.request_id} still not finished after ${timeoutH} hours (${url.slice(5) || 'pending / running'})`);
        continue;
      }
      if (url.startsWith('ERROR:') || !url) { await fail(c, `The Oracle print ended ${url || 'without output'}`); continue; }
      const pdf = await fetcher(url);
      if (pdf.subarray(0, 4).toString('latin1') !== '%PDF') { await fail(c, 'The output is not a PDF'); continue; }
      const { createHash } = await import('node:crypto');
      const name = `PO_${c.po_number}_rev${c.revision_num}.pdf`;
      await db.query(`UPDATE po_copy SET status='DONE', content=$2, size_bytes=$3, sha256=$4, file_name=$5, done_at=now(), last_error=NULL WHERE id=$1`,
        [c.id, pdf, pdf.length, createHash('sha256').update(pdf).digest('hex'), name]);
      done++;
      // v48f (tracker row 25): no e-mail while portal_go_live is empty, nor for a PO approved / revised before go-live (copy stays on the portal)
      const gl = await goLive(db);
      const mailIt = !!gl && !!c.approved_at && day(c.approved_at)! >= gl;
      if (cfg.emailSupplier && c.vendor_id && mailIt) {
        const to = await supplierEmails(db, Number(c.vendor_id));
        for (const t of to) await sendMail(db, t, `Dorf Ketal purchase order ${c.po_number}${Number(c.revision_num) ? ` revision ${c.revision_num}` : ''}`,
          `Please find ${cfg.attachPdf ? 'attached' : 'on the supplier portal (My POs & GRNs)'} Dorf Ketal purchase order ${c.po_number}` +
          `${Number(c.revision_num) ? ` revision ${c.revision_num}` : ''} (portal copy ${c.ref}).\nPlease submit the invoice on the Supplier Portal under Invoices › Submit invoice with this PO number.\n`,
          false, cfg.attachPdf ? [{ filename: name, content: pdf, contentType: 'application/pdf' }] : undefined);
        if (to.length) await db.query(`UPDATE po_copy SET emailed_at=now(), emailed_to=$2 WHERE id=$1`, [c.id, to.join(', ')]);
      }
    } catch (e) { await fail(c, (e as Error).message); }
  }
  return { done, failed };
}

export async function poCopyTick(db: Q, ora?: OracleSource) {
  const cfg = await poCopyCfg(db);
  if (!cfg.enabled || (!ora && !oracleConfigured())) return null;
  ora ??= await oracle();
  const queued = await queuePoCopies(db, ora);
  return { queued, ...(await processPoCopies(db, ora)) };
}

/** v46g PO revisions: (10b) saved bills waiting for a PO revision - the supplier is e-mailed once the PO is approved again;
 *  (10a) bills with AP on a PO under revision - since when (shown on the bill; the buyer is reminded every Monday, v46h). */
export async function revisionTick(db: Q, ora: OracleSource): Promise<number> {
  let n = 0;
  const waiting = (await db.query(`SELECT i.id, i.org_id, i.po_header_id, i.po_number, i.invoice_num, u.login_id FROM invoice i JOIN supplier_case c ON c.id=i.case_id
                                     LEFT JOIN app_user u ON u.id=c.app_user_id WHERE i.kind='PO' AND i.status='DRAFT' AND i.po_rev_wait LIMIT 100`)).rows;
  for (const w of waiting) {
    const r = await poRevision(ora, Number(w.org_id), Number(w.po_header_id));
    if (r.underRevision || !r.status) continue;
    if (r.status === 'APPROVED' && w.login_id)
      await sendMail(db, w.login_id, `PO ${w.po_number} is confirmed – you can submit invoice ${w.invoice_num}`,
        `Dorf Ketal has confirmed the updated purchase order ${w.po_number}. Open Invoices › My invoices on the supplier portal, open your saved invoice ${w.invoice_num} and submit it.
`
        + 'The checks now use the confirmed PO: if its price or quantity changed, correct your invoice (or issue a new one) before you submit.\n');
    await db.query(`UPDATE invoice SET po_rev_wait=false WHERE id=$1`, [w.id]);
    await audit(db, { actorId: null, action: 'PO_REVISION_APPROVED_SUPPLIER_TOLD', entity: 'invoice', entityKey: String(w.id), newValue: { po: w.po_number, status: r.status } });
    n++;
  }
  const bills = (await db.query(`SELECT i.id, i.org_id, i.po_header_id, i.po_number, i.portal_ref, i.invoice_num, i.po_rev_since FROM invoice i
                                  WHERE i.kind='PO' AND i.status='AP_REVIEW' AND i.po_header_id IS NOT NULL LIMIT 200`)).rows;
  for (const b of bills) {
    const r = await poRevision(ora, Number(b.org_id), Number(b.po_header_id));
    if (!r.underRevision) { if (b.po_rev_since) await db.query(`UPDATE invoice SET po_rev_since=NULL, po_rev_reminded_at=NULL WHERE id=$1`, [b.id]); continue; }
    if (!b.po_rev_since) { await db.query(`UPDATE invoice SET po_rev_since=now() WHERE id=$1`, [b.id]); continue; }
    // v46h (Mitesh 01-Dec point 2): the buyer is reminded in the Monday e-mail (lib/poReminders.ts), not per bill
  }
  return n;
}
