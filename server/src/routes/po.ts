// v46a PO screens as the prototype (Mitesh 27-Nov "finalized"; Decision Log 3.24 / 3.25 / 3.27).
//   Supplier: My POs & GRNs (cards) and Open PO (5 tabs); the PO invoice itself goes through Submit invoice (routes/invoices.ts).
//   AP:       the PO part of the bill review – 3-way match grid, issue cards (Accept / Ask), LD proposal, match analysis, GRN confirm,
//             what AP keys on Oracle's ERS invoice; Purchase orders (list + the same 5 tabs); ERS not claimed; PO copies.
//   DK Requester: Purchase orders they raised the requisition for, raised, or approved (V43).
import { supplierVisibleFrom } from '../lib/poAge.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { poExtra } from '../lib/v48f.js';
import { pool, tx } from '../db.js';
import { audit } from '../lib/audit.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { sendMail } from '../lib/mail.js';
import { oracle, oracleConfigured, type OracleSource, type Row } from '../lib/oracle.js';
import { OPEN_BILL, poMonths, tooOld } from '../lib/poAge.js';
import { archiveRows, buildRevisions } from '../lib/poRevisions.js';
import { approvedRows, asApproved, revisionChanges, underRevision, candidatesFor, defaultTeam, evaluate, gateEntries, gateOf, grnLines, ldAmount, ldMentioned, openFixTask, parseLd, poMatch, poShipments, runChecks, supplierPoShipments,
  syncErs, unclaimedErs, processPoCopies } from '../lib/po.js';

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const me = (req: FastifyRequest) => req.user!.id;
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const num = (x: any) => (x === null || x === undefined || x === '' ? 0 : Number(x));
const day = (d: any) => (d ? (d instanceof Date ? new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10) : String(d).slice(0, 10)) : null);
const STAFF = ['AP_FINANCE', 'AP_MANAGER', 'CFO'];
const ALL_ORGS = [722, 102, 1193, 1499, 1801];
const orgsOf = (req: FastifyRequest, roles = STAFF) => req.user!.roles.filter(r => roles.includes(r.role)).map(r => r.orgId);
const allowed = (req: FastifyRequest, orgId: number, roles = STAFF) => { const o = orgsOf(req, roles); return o.includes(null) || o.map(Number).includes(orgId); };
const needOracle = async () => { if (!oracleConfigured()) throw err(503, 'Oracle is not connected on this server'); return oracle(); };

// ------------------------------------------------------------------ who may see a PO
type Audience = { kind: 'SUPPLIER'; vendorId: number; caseId: number } | { kind: 'STAFF' } | { kind: 'REQUESTER'; employeeCode: string };
async function audienceOf(req: FastifyRequest): Promise<Audience> {
  if (hasRole(req.user, 'SUPPLIER')) {
    const c = (await pool.query('SELECT id, vendor_id FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
    if (!c?.vendor_id) throw err(400, 'Your purchase orders show here once your registration is active');
    return { kind: 'SUPPLIER', vendorId: Number(c.vendor_id), caseId: Number(c.id) };
  }
  if (req.user!.roles.some(r => STAFF.includes(r.role))) return { kind: 'STAFF' };
  const e = (await pool.query('SELECT employee_code FROM app_user WHERE id=$1', [me(req)])).rows[0]?.employee_code;
  if (!e) throw err(403, 'Your portal user is not linked to an employee code');
  return { kind: 'REQUESTER', employeeCode: String(e).toUpperCase() };
}
/** POs a DK Requester may see (Mitesh 27-Nov Q5): their employee code -> person (V47), then the POs where that person is buyer, PO creator
 *  (submitter) or approver, requisition preparer / requester / approver, or PO distribution requester (V43, views v1.33: each role through
 *  its own index). v46h: last po_months (24) from the PO date only, open or not (Mitesh 01-Dec). */
export async function requesterPos(ora: OracleSource, employeeCode: string, orgId?: number): Promise<number[]> {
  try {
    const people = await ora.select(`SELECT person_id FROM apps.xxdk_ap_portal_person_v WHERE employee_number = :e`, { e: employeeCode });
    const out = new Set<number>();
    for (const p of people.slice(0, 5)) {
      const rows = await ora.select(`SELECT DISTINCT po_header_id FROM apps.xxdk_ap_portal_po_people_v
                                      WHERE person_id = :p AND ${orgId ? 'org_id = :o' : 'org_id IN (722, 102, 1193, 1499, 1801)'}
                                        AND po_date >= ADD_MONTHS(TRUNC(SYSDATE), -${await poMonths(pool)})`,
        orgId ? { p: Number(p.person_id), o: orgId } : { p: Number(p.person_id) });
      rows.forEach(r => out.add(Number(r.po_header_id)));
    }
    return [...out];
  } catch { return []; }   // V43 / V47 (views v1.33) not created yet
}

// ------------------------------------------------------------------ the PO page (prototype: Header & terms · Lines & delivery schedule · Receipts (GRN) · Invoices & advances · Attachments)
const statusLabel = (a: any, c: any) => `${a === 'APPROVED' ? 'Approved' : String(a ?? '').toLowerCase().replace(/^\w/, (x: string) => x.toUpperCase())} · ${['CLOSED', 'FINALLY CLOSED'].includes(String(c)) ? 'closed' : 'open'}`;
async function poDetail(ora: OracleSource, orgId: number, poHeaderId: number, aud: Audience) {
  let ship = await poShipments(ora, orgId, poHeaderId);
  if (!ship.length) return null;
  // v46h: older than po_months from the PO date - not shown, unless it has an open portal bill (then for that bill's users only)
  if (tooOld(ship[0].po_date ?? ship[0].approved_date, await poMonths(pool))) {
    const bill = (await pool.query(`SELECT 1 FROM invoice WHERE po_header_id=$1 AND status IN ${OPEN_BILL} ${aud.kind === 'SUPPLIER' ? 'AND case_id=$2' : ''} LIMIT 1`,
      aud.kind === 'SUPPLIER' ? [poHeaderId, aud.caseId] : [poHeaderId])).rowCount;
    if (!bill) return null;
  }
  if (aud.kind === 'SUPPLIER' && Number(ship[0].vendor_id) !== aud.vendorId) return null;
  // v46g (Decision Log 3.36): suppliers see the last approved revision only (a PO never approved: not found);
  // DK users see the current values with the list of changes against it
  let revision: any = null; let approvedRev: number | null = null;
  if (underRevision(ship[0].authorization_status)) {
    const appr = (await approvedRows(ora, orgId, [poHeaderId])).get(poHeaderId) ?? [];
    if (aud.kind === 'SUPPLIER') { if (!appr.length) return null; ship = asApproved(ship, appr); approvedRev = num(appr[0].approved_revision); }
    else revision = { status: String(ship[0].authorization_status), currentRevision: num(ship[0].revision_num),
      approvedRevision: appr.length ? num(appr[0].approved_revision) : null, approvedOn: appr.length ? day(appr[0].approved_date) : null,
      changes: appr.length ? revisionChanges(ship, appr) : [] };
  } else if (aud.kind === 'SUPPLIER' && ship[0].authorization_status !== 'APPROVED') return null;
  const h = ship[0];
  if (aud.kind === 'REQUESTER' && !(await requesterPos(ora, aud.employeeCode, orgId)).includes(poHeaderId)) return null;
  let hdr: Row | null = null;
  try { hdr = (await ora.select(`SELECT * FROM apps.xxdk_ap_portal_po_hdr_v WHERE org_id = :o AND po_header_id = :p`, { o: orgId, p: poHeaderId }))[0] ?? null; } catch { hdr = null; }
  const grns = await grnLines(ora, orgId, poHeaderId);
  const gates = await gateEntries(ora, orgId, poHeaderId);
  const loc = (await pool.query(`SELECT dk_gstin, location_code, dashboard_location, ou_name FROM ou_location WHERE org_id=$1 AND (inv_org_id=$2 OR $2 IS NULL) AND active ORDER BY id LIMIT 1`,
    [orgId, h.ship_to_organization_id ? Number(h.ship_to_organization_id) : null])).rows[0]
    ?? (await pool.query(`SELECT dk_gstin, location_code, dashboard_location, ou_name FROM ou_location WHERE org_id=$1 AND active ORDER BY id LIMIT 1`, [orgId])).rows[0];
  // portal bills against the PO (supplier: its own), GRN → bill
  const bills = (await pool.query(`SELECT i.id, i.portal_ref, i.invoice_num, i.invoice_date, i.invoice_total, i.status, i.case_id, i.kind, i.oracle_invoice_id FROM invoice i
                                    WHERE i.po_header_id=$1 AND i.status NOT IN ('CANCELLED') ${aud.kind === 'SUPPLIER' ? 'AND i.case_id=$2' : "AND i.status <> 'DRAFT'"} ORDER BY i.id`,
    aud.kind === 'SUPPLIER' ? [poHeaderId, aud.caseId] : [poHeaderId])).rows;
  const links = bills.length ? (await pool.query(`SELECT l.shipment_line_id, i.invoice_num, i.status FROM po_grn_link l JOIN invoice i ON i.id=l.invoice_id
                                                  WHERE l.active AND l.invoice_id = ANY($1)`, [bills.map(b => b.id)])).rows : [];
  const value = ship.reduce((a, s) => a + num(s.quantity) * num(s.price_override ?? s.unit_price), 0);
  const gst = hdr?.gst_amount != null && approvedRev == null ? num(hdr.gst_amount) : ship.reduce((a, s) => a + num(s.gst_amount), 0);
  // Oracle invoices of the PO's receipts (ERS) and advances raised on the portal against the PO
  let oraInv: Row[] = [];
  const shs = [...new Set(grns.map(g => Number(g.shipment_header_id)))];
  for (const sh of shs.slice(0, 40)) {
    try { oraInv.push(...await ora.select(`SELECT invoice_id, invoice_num, invoice_date, invoice_amount, receipt_num FROM apps.xxdk_ap_portal_ers_v WHERE org_id = :o AND shipment_header_id = :h`, { o: orgId, h: sh })); }
    catch { break; }
  }
  oraInv = [...new Map(oraInv.map(x => [Number(x.invoice_id), x])).values()];
  const ersStatus = new Map((await pool.query(`SELECT invoice_id, validation_status, payment_status_flag, doc_sequence_value, first_due_date, cancelled_date FROM ora_invoice WHERE invoice_id = ANY($1)`,
    [oraInv.map(x => Number(x.invoice_id))])).rows.map(r => [Number(r.invoice_id), r]));
  // v46g point 4: suppliers never see Oracle's raw status on ERS invoices. Which ERS a portal bill has claimed, and the last payment date.
  const ersClaim = new Map((await pool.query(`SELECT l.ers_invoice_id, i.status FROM po_ers_link l JOIN invoice i ON i.id=l.invoice_id WHERE l.active AND l.ers_invoice_id = ANY($1)`,
    [oraInv.map(x => Number(x.invoice_id))])).rows.map(r => [Number(r.ers_invoice_id), r.status]));
  const ersPaid = new Map((await pool.query(`SELECT invoice_id, max(check_date) AS d FROM ora_payment WHERE invoice_id = ANY($1) AND void_date IS NULL GROUP BY invoice_id`,
    [oraInv.map(x => Number(x.invoice_id))])).rows.map(r => [Number(r.invoice_id), r.d]));
  const dmy = (d: unknown) => { const x = day(d); return x ? `${x.slice(8, 10)}-${x.slice(5, 7)}-${x.slice(0, 4)}` : ''; };
  const ersForSupplier = (x: Row) => {
    const st = ersStatus.get(Number(x.invoice_id)); const validated = st?.validation_status === 'VALIDATED' || st?.validation_status === 'APPROVED';
    if (st?.payment_status_flag === 'Y') return { status: `Paid${ersPaid.get(Number(x.invoice_id)) ? ` on ${dmy(ersPaid.get(Number(x.invoice_id)))}` : ''}`, voucher: st.doc_sequence_value ?? null, canBill: false };
    if (validated) return { status: `Accepted${st?.first_due_date ? ` – due ${dmy(st.first_due_date)}` : ''}`, voucher: st?.doc_sequence_value ?? null, canBill: false };
    if (ersClaim.has(Number(x.invoice_id))) return { status: 'With Dorf Ketal AP', voucher: null, canBill: false };
    return { status: 'Waiting for your tax invoice', voucher: null, canBill: true };
  };
  const advances = (await pool.query(`SELECT id, portal_ref, invoice_num, invoice_total, status, invoice_date FROM invoice WHERE kind='ADVANCE' AND po_number=$1 AND org_id=$2
                                       ${aud.kind === 'SUPPLIER' ? 'AND case_id=$3' : ''} ORDER BY id`, aud.kind === 'SUPPLIER' ? [h.po_number, orgId, aud.caseId] : [h.po_number, orgId])).rows;
  // v46b (Mitesh 29-Nov point 3): no Oracle attachments other than the PO copy
  // v46g point 11: suppliers see only copies of approved revisions (a copy printed for a revision in progress: DK users only)
  const copies = (await pool.query(`SELECT id, ref, revision_num, status, attempts, last_error, emailed_to, done_at, reason, request_id, tried_at FROM po_copy WHERE po_header_id=$1
                                     ${aud.kind === 'SUPPLIER' ? "AND status='DONE' AND ($2::int IS NULL OR revision_num <= $2::int)" : ''} ORDER BY revision_num DESC`,
    aud.kind === 'SUPPLIER' ? [poHeaderId, approvedRev] : [poHeaderId])).rows;
  // v46d (Mitesh 30-Nov point 12): bill-to / ship-to with the full address (views v1.34; until they are run: ship-to code only)
  let party: Row | null = null; const addr = new Map<number, Row>();
  try {
    party = (await ora.select(`SELECT bill_to_location_id, ship_to_location_id FROM apps.xxdk_ap_portal_po_party_v WHERE org_id = :o AND po_header_id = :p`, { o: orgId, p: poHeaderId }))[0] ?? null;
    const ids = [...new Set([party?.bill_to_location_id, party?.ship_to_location_id, ...ship.map(x => x.ship_to_location_id)].filter(x => x != null).map(Number))].slice(0, 50);
    if (ids.length) for (const r of await ora.select(`SELECT * FROM apps.xxdk_ap_portal_location_v WHERE location_id IN (${ids.map((_, i) => `:l${i}`).join(',')})`,
      Object.fromEntries(ids.map((x, i) => [`l${i}`, x])))) addr.set(Number(r.location_id), r);
  } catch { party = null; }
  const dkLoc = async (id: unknown) => id == null ? null : (await pool.query(`SELECT dk_gstin, dashboard_location FROM ou_location WHERE org_id=$1 AND location_id=$2 AND active LIMIT 1`, [orgId, Number(id)])).rows[0] ?? null;
  const place = async (id: unknown) => {
    if (id == null) return null;
    const a = addr.get(Number(id)); const d = await dkLoc(id);
    return { locationId: Number(id), code: a?.location_code ?? null, location: d?.dashboard_location ?? null, dkGstin: d?.dk_gstin ?? null,
      address: a ? [a.address_line_1, a.address_line_2, a.address_line_3, a.town_or_city, a.region_2 ?? a.region_1, a.postal_code, a.country].filter(Boolean).join(', ') : null };
  };
  const billTo = await place(party?.bill_to_location_id), shipToP = await place(party?.ship_to_location_id ?? h.ship_to_location_id);
  // V134_VALIDATION PC3 (30-Nov): many bill-to locations (Ambernath, R & D, OT warehouses, Bay Area…) are not rows of the OU / GST master.
  // Their DK GSTIN is taken only when the OU has one GSTIN; OU 722 has three (27 Maharashtra, 27 ISD, 24 Jamnagar), so it is not guessed there.
  const orgGstins = (await pool.query(`SELECT DISTINCT dk_gstin FROM ou_location WHERE org_id=$1 AND active AND NOT isd`, [orgId])).rows.map(r => r.dk_gstin as string);
  const billGstin = billTo?.dkGstin ?? (orgGstins.length === 1 ? orgGstins[0] : null);
  const hdrShip = party?.ship_to_location_id ?? h.ship_to_location_id;
  // supplier GSTIN of the PO's supplier site (portal master: Oracle site ↔ GST registration)
  const supGstin = h.vendor_site_id ? (await pool.query(`SELECT s.gstin FROM supplier_oracle_site o JOIN supplier_site s ON s.id=o.gst_site_id WHERE o.vendor_site_id=$1 AND o.org_id=$2 LIMIT 1`,
    [Number(h.vendor_site_id), orgId])).rows[0]?.gstin ?? null : null;
  // v48f (tracker row 22): payment details of each booked invoice from the portal's copy of Oracle payments (no view change)
  const payIds = [...bills.filter(b => b.oracle_invoice_id).map(b => Number(b.oracle_invoice_id)), ...oraInv.map(x => Number(x.invoice_id))];
  const pays = new Map<number, Row[]>();
  for (const p of (await pool.query(`SELECT invoice_id, check_date, amount_paid, COALESCE(payment_voucher, check_number) AS ref, utr FROM ora_payment
                                      WHERE invoice_id = ANY($1) AND void_date IS NULL ORDER BY check_date`, [payIds])).rows) {
    const k = Number(p.invoice_id); if (!pays.has(k)) pays.set(k, []); pays.get(k)!.push(p);
  }
  const payOf = (oracleInvoiceId: unknown) => {
    const l = oracleInvoiceId ? pays.get(Number(oracleInvoiceId)) ?? [] : [];
    return l.length ? { paidOn: day(l[l.length - 1].check_date), paymentRef: l.map(x => x.ref).filter(Boolean).join(', ') || null,
      utr: l.map(x => x.utr).filter(Boolean).join(', ') || null, amountPaid: l.reduce((a, x) => a + num(x.amount_paid), 0) } : { paidOn: null, paymentRef: null, utr: null, amountPaid: null };
  };
  // v48f (tracker rows 12 / 35): terms description and the DBK fields of the PO header DFF (views v1.40, V60)
  const extra = await poExtra(ora, orgId, String(h.po_number));
  return {
    termsDescription: extra?.termsDescription ?? null, dbk: extra?.dbk ?? null,
    orgId, ouName: loc?.ou_name ?? null, poHeaderId, poNumber: String(h.po_number), revision: num(h.revision_num), type: hdr?.type_lookup_code ?? 'STANDARD', pendingRevision: revision,
    status: statusLabel(h.authorization_status, h.po_closed_code), open: !['CLOSED', 'FINALLY CLOSED'].includes(String(h.po_closed_code ?? 'OPEN')),
    poDate: day(h.po_date ?? hdr?.po_date ?? h.approved_date), approvedDate: day(h.approved_date), buyer: hdr?.buyer_name ?? null, currency: h.currency_code,
    terms: h.terms_name, supplier: { name: hdr?.vendor_name ?? null, number: hdr?.supplier_number ?? null, gstin: supGstin },
    shipTo: { code: shipToP?.code ?? h.po_ship_to_location_code ?? hdr?.ship_to_location_code ?? loc?.location_code ?? null, location: shipToP ? shipToP.location : loc?.dashboard_location ?? null,
      dkGstin: loc?.dk_gstin ?? null, address: shipToP?.address ?? null },
    billTo: billTo ? { ...billTo, dkGstin: billGstin, gstinNote: billGstin ? null : 'Bill-to location is not in the OU / GST master: check the GSTIN on the PO copy' } : null,
    freight: h.freight_terms ?? null, fob: h.fob ?? null, carrier: h.carrier ?? null, quotation: h.supplier_quotation ?? null, vendorOrderNum: h.vendor_order_num ?? null,
    note: h.po_note_to_vendor ?? null, noteToReceiver: h.note_to_receiver ?? null,
    value: r2(value), gst: r2(gst), valueInclGst: r2(value + gst),
    lines: ship.map(s => {
      const price = num(s.price_override ?? s.unit_price);
      const gl = s.gst_rate_code ? `${/IGST/i.test(s.gst_rate_code) ? 'IGST' : 'CGST+SGST'} ${num(s.gst_pct)}%` : null;
      return { poLineLocationId: Number(s.line_location_id), lineNum: num(s.line_num), shipmentNum: num(s.shipment_num), itemCode: s.item_code ?? null, item: s.item_description,
        lineNote: s.line_note_to_vendor ?? null, hsnSac: s.hsn_code ?? s.sac_code ?? null, qty: num(s.quantity), uom: s.unit_meas_lookup_code, price, amount: r2(num(s.quantity) * price),
        gst: gl, gstAmount: s.gst_amount != null ? num(s.gst_amount) : null, needBy: day(s.need_by_date), promised: day(s.promised_date), shipTo: s.ship_to_location_code ?? null,
        // v46d point 12: a line shipped somewhere else than the header ship-to shows its address
        shipElsewhere: s.ship_to_location_id != null && hdrShip != null && Number(s.ship_to_location_id) !== Number(hdrShip),
        shipToAddress: s.ship_to_location_id != null ? (() => { const a = addr.get(Number(s.ship_to_location_id)); return a ? [a.address_line_1, a.town_or_city, a.postal_code].filter(Boolean).join(', ') : null; })() : null,
        received: num(s.quantity_received), accepted: s.shipment_qty_accepted != null ? num(s.shipment_qty_accepted) : null, rejected: s.shipment_qty_rejected != null ? num(s.shipment_qty_rejected) : null,
        billed: num(s.quantity_billed), open: r2(num(s.quantity) - num(s.quantity_billed) - num(s.quantity_cancelled)),
        openToInvoice: r2(Math.max(0, num(s.quantity_received) - num(s.quantity_billed))) };
    }),
    receipts: grns.map(g => {
      const s = ship.find(x => Number(x.line_location_id) === Number(g.po_line_location_id));
      const gate = gateOf(g, gates);
      const b = links.filter(k => Number(k.shipment_line_id) === Number(g.shipment_line_id));
      return { shipmentLineId: Number(g.shipment_line_id), receiptNum: g.receipt_num, receiptDate: day(g.receipt_date), gateEntryNo: gate?.gate_entry_no ?? g.gate_entry_no ?? null,
        gateDate: day(gate?.gate_entry_date ?? null), poLine: s ? `${num(s.line_num)} · ${s.item_description}` : null, poLineLocationId: Number(g.po_line_location_id),
        received: num(g.quantity_received), accepted: g.accepted_qty != null ? num(g.accepted_qty) : null, rejected: g.rejected_qty != null ? num(g.rejected_qty) : null,
        delivered: num(g.delivered_qty), returned: num(g.returned_qty), uom: s?.unit_meas_lookup_code ?? null, packingSlip: g.packing_slip ?? g.grn_supplier_invoice_num ?? null,
        invoice: b.length ? b.map(x => `${x.invoice_num} ${x.status === 'IN_ORACLE' ? 'In Oracle' : x.status === 'RELEASED' ? 'Released' : 'With AP'}`).join(', ') : 'Not invoiced' };
    }),
    invoices: [
      ...bills.filter(b => b.kind === 'PO').map(b => ({ source: 'PORTAL', id: Number(b.id), ref: b.portal_ref, invoiceNum: b.invoice_num, date: day(b.invoice_date), amount: num(b.invoice_total), status: b.status, ...payOf(b.oracle_invoice_id) })),
      ...oraInv.map(x => { const st = ersStatus.get(Number(x.invoice_id));
        const base = { source: 'ORACLE', id: Number(x.invoice_id), ref: null, invoiceNum: x.invoice_num, date: day(x.invoice_date), amount: num(x.invoice_amount), receiptNum: x.receipt_num, ...payOf(x.invoice_id) };
        if (aud.kind === 'SUPPLIER') { const f = ersForSupplier(x); return { ...base, status: f.status, voucher: f.voucher, canBill: f.canBill, poNumber: h.po_number }; }
        return { ...base, status: st?.payment_status_flag === 'Y' ? 'Paid' : st?.validation_status ?? 'In Oracle', voucher: st?.doc_sequence_value ?? null }; }),
    ],
    advances: advances.map(a => ({ id: Number(a.id), ref: a.portal_ref, invoiceNum: a.invoice_num, amount: num(a.invoice_total), status: a.status, date: day(a.invoice_date) })),
    copies: copies.map(c => ({ id: Number(c.id), ref: c.ref, revision: num(c.revision_num), status: c.status, attempts: c.attempts, error: aud.kind === 'SUPPLIER' ? undefined : c.last_error,
      emailedTo: aud.kind === 'SUPPLIER' ? undefined : c.emailed_to, at: c.done_at, reason: c.reason,
      // v46d point 13c: Oracle request id, last try and when the next try is (TO_PRINT: next 5-minute run; REQUESTED: the 1-minute collector)
      requestId: aud.kind === 'SUPPLIER' || c.request_id == null ? undefined : Number(c.request_id), triedAt: aud.kind === 'SUPPLIER' ? undefined : c.tried_at,
      nextTry: aud.kind === 'SUPPLIER' ? undefined : c.status === 'TO_PRINT' ? 'within 5 minutes' : c.status === 'REQUESTED' ? 'PDF collected within a minute of Oracle finishing' : null })),
  };
}

// ------------------------------------------------------------------ the PO part of a bill (3-way match tab, issues, LD, analysis, ERS keying)
const TITLE: Record<string, string> = { PRICE: 'Price above PO', QTY: 'Quantity difference', HSN: 'HSN mismatch', LD: 'Late delivery', INV_REF: 'Invoice number not on GRN',
  GSTIN: 'Wrong Dorf Ketal unit', GST_AMT: 'GST amount differs', GST_RATE: 'GST rate differs', TOTAL: 'Total differs from ERS' };
const SUGGEST: Record<string, string> = {
  PRICE: 'Debit note for the difference (611201), or ask the buyer to revise the PO if the rate was agreed.',
  QTY: 'Within 0.5%: accept with an adjustment (612605). Otherwise ask the supplier to bill what was received, or Stores to correct the GRN.',
  HSN: 'Confirm the right HSN with the supplier and update the bill or the item master. GST classification is for Tax review.',
  LD: 'Check the LD clause in the PO (proposal below). Finance decides.',
  INV_REF: 'The GRN does not quote this invoice number: check the GRN with Stores; accept if it is the right receipt.',
  GSTIN: 'The bill must be addressed to the Dorf Ketal unit of the PO: ask the supplier for a corrected invoice.',
  GST_AMT: 'Compare with the receipt tax in Oracle: ask the supplier, Stores to correct the receipt tax, or the buyer to correct the tax on the PO.',
  GST_RATE: 'Compare with the receipt tax in Oracle: ask the supplier, Stores to correct the receipt tax, or the buyer to correct the tax on the PO.',
  TOTAL: 'Bill total against Oracle\'s ERS invoice(s) after debit notes and adjustments.',
};
/** Q1 (Mitesh 27-Nov 19:15): two buttons, Accept / Ask, with a choice only where more than one outcome applies; the suggested one first. */
type Opt = { value: string; label: string };
function optionsOf(c: Row, cfg: { shortQtyPct: number }): { accept: Opt[]; ask: Opt[]; preset: { action: 'ACCEPT' | 'ASK'; value: string } | null } {
  const A = (v: string, l: string) => ({ value: v, label: l });
  const team = defaultTeam(c.code);
  const fix = A(`ORACLE:${team}`, team === 'BUYER' ? 'DK fixes Oracle (buyer revises the PO)' : team === 'STORES' ? 'DK fixes Oracle (Stores corrects the GRN)' : 'DK fixes Oracle (Tax corrects the receipt tax)');
  const sup = A('SUPPLIER', 'Supplier corrects the bill');
  const amt = c.amount != null ? ` ₹${Math.abs(num(c.amount)).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` : '';
  switch (c.code) {
    case 'PRICE': return { accept: [A('DEBIT_NOTE', `with debit note${amt} (611201)`), A('AS_BILLED', 'as billed')], ask: [fix], preset: { action: 'ACCEPT', value: 'DEBIT_NOTE' } };
    case 'QTY': {
      const minor = c.result === 'WARN';
      return { accept: [...(minor ? [A('ADJUSTMENT', `with adjustment${amt} (612605)`)] : []), A('DEBIT_NOTE', `with debit note${amt} (611201)`)], ask: [sup, fix],
        preset: minor ? { action: 'ACCEPT', value: 'ADJUSTMENT' } : { action: 'ASK', value: 'SUPPLIER' } };
    }
    case 'HSN': return { accept: [A('AS_BILLED', 'as billed')], ask: [sup, fix], preset: { action: 'ASK', value: 'SUPPLIER' } };
    // v48e (Decision Log 4.29, Mitesh 15-Dec 11:27 "tax on Receipt is wrong ... Stores ... if Tax on PO is wrong then it is buyer"): AP picks who corrects Oracle
    case 'GST_RATE': case 'GST_AMT': case 'GST_TYPE': return { accept: [], ask: [sup, A('ORACLE:STORES', 'DK fixes Oracle (Stores corrects the receipt tax)'), A('ORACLE:BUYER', 'DK fixes Oracle (buyer corrects the tax on the PO)')], preset: { action: 'ASK', value: 'SUPPLIER' } };
    case 'GSTIN': return { accept: [A('AS_BILLED', 'as billed')], ask: [sup], preset: { action: 'ASK', value: 'SUPPLIER' } };
    case 'LD': return { accept: [A('AS_BILLED', 'no LD (comment why)')], ask: [], preset: null };
    default: return { accept: [A('AS_BILLED', 'as billed')], ask: [sup], preset: { action: 'ACCEPT', value: 'AS_BILLED' } };
  }
}
const DECIDED: Record<string, string> = { ACCEPT: 'Accepted as billed', DEBIT_NOTE: 'Accepted with debit note', ADJUSTMENT: 'Accepted with adjustment',
  ORACLE_WRONG: 'Asked DK to fix Oracle', SUPPLIER_WRONG: 'Asked the supplier' };

export async function poBillPart(id: number, forSupplier: boolean) {
  const inv = (await pool.query(`SELECT * FROM invoice WHERE id=$1 AND kind='PO'`, [id])).rows[0];
  if (!inv) return null;
  const lines = (await pool.query(`SELECT * FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no`, [id])).rows;
  const links = (await pool.query(`SELECT l.*, u.full_name AS linked_by_name FROM po_grn_link l LEFT JOIN app_user u ON u.id=l.linked_by WHERE l.invoice_id=$1 AND l.active ORDER BY line_no, id`, [id])).rows;
  const checks = (await pool.query(`SELECT k.*, u.full_name AS decided_by_name FROM po_check k LEFT JOIN app_user u ON u.id=k.decided_by WHERE k.invoice_id=$1 AND k.active ORDER BY line_no, id`, [id])).rows;
  const fixes = (await pool.query(`SELECT * FROM po_fix_task WHERE invoice_id=$1 ORDER BY id DESC`, [id])).rows;
  const ers = (await pool.query(`SELECT * FROM po_ers_link WHERE invoice_id=$1 AND active ORDER BY suffix NULLS FIRST, id`, [id])).rows;
  const cfg = await poMatch(pool);
  let ship: Row[] = []; let grns: Row[] = []; let oraOk = false;
  if (oracleConfigured() && inv.po_header_id) {
    try { const ora = await oracle(); ship = await poShipments(ora, Number(inv.org_id), Number(inv.po_header_id)); grns = await grnLines(ora, Number(inv.org_id), Number(inv.po_header_id)); oraOk = true; }
    catch { oraOk = false; }
  }
  const worst = (ln: number) => { const r = checks.filter(k => Number(k.line_no) === ln && ['PRICE', 'QTY', 'HSN'].includes(k.code)).map(k => k.result);
    return r.includes('FAIL') ? 'Exception' : r.includes('WARN') ? 'Review' : r.length ? 'Matched' : '—'; };
  const match = lines.map(l => {
    const s = ship.find(x => Number(x.line_location_id) === Number(l.po_line_location_id));
    const mine = links.filter(k => Number(k.line_no) === Number(l.line_no));
    const mg = grns.filter(g => mine.some(k => Number(k.shipment_line_id) === Number(g.shipment_line_id)));
    const gst = (t: any, r: any) => t === 'NONE' ? 'No GST' : `${t === 'CGST+SGST' ? 'CGST+SGST' : 'IGST'} ${num(r)}%`;
    return { lineNo: Number(l.line_no), item: l.description, poLine: l.po_line_num ? `${l.po_line_num}.${l.po_shipment_num ?? 1}` : null,
      po: s ? { qty: num(s.quantity), rate: num(s.price_override ?? s.unit_price), gst: s.gst_rate_code ? `${/IGST/i.test(s.gst_rate_code) ? 'IGST' : 'CGST+SGST'} ${num(s.gst_pct)}%` : null } : null,
      receipt: { grns: [...new Set(mine.map(k => String(k.receipt_num)))], received: r2(mg.reduce((a, g) => a + num(g.quantity_received), 0)),
        billedBefore: s ? num(s.quantity_billed) : null, available: r2(mine.reduce((a, k) => a + num(k.qty), 0)) },
      bill: { qty: num(l.qty), rate: num(l.rate), gst: gst(l.gst_type, l.gst_rate) }, status: worst(Number(l.line_no)) };
  });
  const issues = checks.filter(k => ['WARN', 'FAIL'].includes(k.result) && (k.code !== 'LD' || true)).map(k => ({
    id: Number(k.id), code: k.code, title: TITLE[k.code] ?? k.code, severity: k.severity ?? (k.result === 'FAIL' ? 'HIGH' : 'MEDIUM'), lineNo: Number(k.line_no), lineDesc: k.line_desc,
    message: k.message, suggestion: SUGGEST[k.code] ?? null, amount: k.amount === null ? null : num(k.amount), expected: k.expected, actual: k.actual,
    decision: k.decision, decisionLabel: k.decision ? DECIDED[k.decision] ?? k.decision : null, team: k.team, note: k.decision_note, decidedBy: k.decided_by_name, decidedAt: k.decided_at,
    ...(forSupplier ? {} : { options: optionsOf(k, cfg) }) }));
  // LD proposal (prototype: clause text, two bases, proposed LD; Finance enters the LD it accepts)
  let ld: any = null;
  const ldChecks = checks.filter(k => k.code === 'LD' && k.result === 'WARN');
  if (ldChecks.length && ship.length) {
    const clause = ship.map(s => s.line_note_to_vendor).find(n => parseLd(n)) ?? (parseLd(ship[0].po_note_to_vendor) ? ship[0].po_note_to_vendor : null)
      ?? ship.map(s => s.line_note_to_vendor).find(n => ldMentioned(n)) ?? (ldMentioned(ship[0].po_note_to_vendor) ? ship[0].po_note_to_vendor : null) ?? null;
    const p = parseLd(clause);
    const rows: any[] = [];
    for (const k of ldChecks) {
      const l = lines.find(x => Number(x.line_no) === Number(k.line_no));
      if (!l || !k.expected || !k.actual) continue;
      const a = p ? ldAmount(p, num(l.taxable), String(k.expected), String(k.actual)) : null;
      rows.push({ lineNo: Number(k.line_no), basis: 'PO line delivery date', due: k.expected, received: k.actual,
        daysLate: Math.round((Date.parse(String(k.actual)) - Date.parse(String(k.expected))) / 86_400_000),
        proposed: a?.amount ?? 0, how: p ? `${p.ratePct}% per ${p.per.toLowerCase()} after ${p.graceDays} days${p.maxPct !== null ? `, max ${p.maxPct}%` : ''}` : clause ? 'no rate given: AP to decide' : 'no LD clause found: AP to decide' });
    }
    const memos = (await pool.query(`SELECT id, portal_ref, invoice_total, status FROM invoice WHERE kind='LD' AND dn_reason='LD' AND (against_invoice_id=$1 OR against_oracle_invoice_id = ANY($2)) ORDER BY id`,
      [id, ers.map(e => Number(e.ers_invoice_id))])).rows;
    ld = { clause, rows, proposed: r2(rows.reduce((a, x) => a + x.proposed, 0)), memos: memos.map(m => ({ id: Number(m.id), ref: m.portal_ref, amount: num(m.invoice_total), status: m.status })) };
  }
  const open = issues.filter(i => !i.decision);
  const sev = (s: string) => open.filter(i => i.severity === s).length;
  const grnConfirm = links.some(k => k.method === 'SUPPLIER' && num(k.score) < cfg.autoScore) || (inv.is_import && links.some(k => k.method !== 'AP'));
  let candidates: Record<number, any[]> | null = null;
  if (!forSupplier && oraOk && ['AP_REVIEW', 'QUERY'].includes(inv.status)) {
    try {
      candidates = await candidatesFor(pool, await oracle(), { id, org_id: Number(inv.org_id), po_header_id: Number(inv.po_header_id), invoice_num: inv.invoice_num,
        invoice_date: day(inv.invoice_date)!, invoice_total: num(inv.invoice_total) },
        lines.map(l => ({ lineNo: Number(l.line_no), poLineLocationId: Number(l.po_line_location_id), qty: num(l.qty), rate: num(l.rate), taxable: num(l.taxable) })));
    } catch { candidates = null; }
  }
  return {
    stage: inv.po_stage, stageAt: inv.po_stage_at, oracle: oraOk, poNumber: inv.po_number, poHeaderId: inv.po_header_id ? Number(inv.po_header_id) : null,
    buyer: null as string | null, termsBasis: inv.po_terms_basis, isImport: !!inv.is_import, releaseNote: inv.po_release_note ?? null,
    matching: inv.po_stage === 'READY' || ['RELEASED', 'IN_ORACLE'].includes(inv.status) ? 'MATCHED' : 'REVIEW_REQUIRED',
    // v46g point 3 / 10a: DK users see that the PO is under revision (release blocked) and for how long
    poRevision: !forSupplier && ship.length && underRevision(ship[0].authorization_status)
      ? { status: String(ship[0].authorization_status), revision: num(ship[0].revision_num), since: inv.po_rev_since ?? null, remindedAt: inv.po_rev_reminded_at ?? null } : null,
    match, ld: forSupplier ? null : ld,          // v46a: the LD proposal and AP's suggestions (GL accounts, debit notes) are DK internal
    issues: forSupplier ? issues.map(({ suggestion, team, note, decidedBy, ...i }: any) => ({ ...i, message: String(i.message ?? '').replace(/ (LD clause|Within the LD|The PO mentions LD|No LD clause).*$/, '') })) : issues,
    analysis: { open: open.length + (grnConfirm ? 1 : 0), high: sev('HIGH'), medium: sev('MEDIUM'), low: sev('LOW'), lines: lines.length, grnConfirm,
      at: inv.po_synced_at ?? inv.updated_at, kind: 'THREE-WAY' },
    links: links.map(k => ({ id: Number(k.id), lineNo: Number(k.line_no), receiptNum: k.receipt_num, shipmentLineId: Number(k.shipment_line_id), qty: num(k.qty), method: k.method,
      score: k.score, linkedBy: k.linked_by_name, linkedAt: k.linked_at })),
    candidates,
    grnDetails: grns.filter(g => links.some(k => Number(k.shipment_line_id) === Number(g.shipment_line_id))).map(g => ({ receiptNum: g.receipt_num, receiptDate: day(g.receipt_date),
      received: num(g.quantity_received), delivered: num(g.delivered_qty), returned: num(g.returned_qty), packingSlip: g.packing_slip, gateEntryNo: g.gate_entry_no ?? null })),
    ers: ers.map(e => ({ ersInvoiceId: Number(e.ers_invoice_id), ersNum: e.ers_num_original, receiptNum: e.receipt_num, suffix: e.suffix, amount: e.amount === null ? null : num(e.amount),
      current: forSupplier ? { status: e.current?.status ?? null, remaining: e.current?.remaining ?? null } : e.current, diffs: forSupplier ? undefined : e.diffs, syncedAt: e.synced_at })),
    expected: forSupplier ? null : inv.po_expected,
    fixes: forSupplier ? [] : fixes.map(f => ({ id: Number(f.id), code: f.check_code, lineNo: Number(f.line_no), team: f.team, email: f.email, what: f.what, status: f.status,
      openedAt: f.opened_at, reminders: f.reminders, closedAt: f.closed_at, closedNote: f.closed_note })),
  };
}

export default async function poRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------ supplier: My POs & GRNs (cards)
  app.get('/api/supplier/pos', { preHandler: requireUser('SUPPLIER') }, async (req) => {
    const aud = await audienceOf(req) as Extract<Audience, { kind: 'SUPPLIER' }>;
    const orgs = (await pool.query(`SELECT DISTINCT org_id FROM supplier_oracle_site WHERE case_id=$1 AND vendor_site_id IS NOT NULL`, [aud.caseId])).rows.map(r => Number(r.org_id));
    if (!oracleConfigured()) return { oracle: false, pos: [] };
    const ora = await oracle();
    const copies = (await pool.query(`SELECT id, po_header_id, revision_num FROM po_copy WHERE vendor_id=$1 AND status='DONE' ORDER BY po_header_id, revision_num DESC`, [aud.vendorId])).rows;
    const out: any[] = [];
    for (const o of orgs) {
      const rows = await supplierPoShipments(ora, o, aud.vendorId);
      const ous = (await pool.query(`SELECT inv_org_id, dk_gstin, dashboard_location, location_code, ou_name FROM ou_location WHERE org_id=$1 AND active`, [o])).rows;
      for (const [poId, sh] of Object.entries(rows.reduce((m: Record<string, Row[]>, r) => { (m[r.po_header_id] ??= []).push(r); return m; }, {}))) {
        const h = sh[0];
        const loc = ous.find(l => Number(l.inv_org_id) === Number(h.ship_to_organization_id)) ?? ous[0];
        const value = sh.reduce((a, s) => a + num(s.quantity) * num(s.price_override ?? s.unit_price), 0);
        const gst = sh.reduce((a, s) => a + num(s.gst_amount), 0);
        out.push({ orgId: o, unit: loc?.dashboard_location ?? loc?.ou_name ?? String(o), poHeaderId: Number(poId), poNumber: String(h.po_number), revision: num(h.revision_num),
          status: statusLabel(h.authorization_status, h.po_closed_code), poDate: day(h.po_date ?? h.approved_date), buyer: null,
          shipTo: `${h.po_ship_to_location_code ?? loc?.location_code ?? ''}${loc?.dk_gstin ? ` · ${loc.dk_gstin}` : ''}`, currency: h.currency_code,
          valueInclGst: r2(value + gst), terms: h.terms_name, note: h.po_note_to_vendor ?? null,
          // v46g point 11: the copy of the approved revision (h is already the approved revision for a PO under revision)
          copyId: Number(copies.find(c => Number(c.po_header_id) === Number(poId) && num(c.revision_num) <= num(h.revision_num))?.id ?? 0) || null,
          lines: sh.map(s => ({ lineNum: num(s.line_num), shipmentNum: num(s.shipment_num), item: s.item_description, qty: num(s.quantity), uom: s.unit_meas_lookup_code,
            needBy: day(s.promised_date ?? s.need_by_date), received: num(s.quantity_received), invoiced: num(s.quantity_billed),
            openToInvoice: r2(Math.max(0, num(s.quantity_received) - num(s.quantity_billed))) })) });
      }
    }
    // buyer names (V44) for the cards, one read per unit
    for (const o of orgs) {
      const mine = out.filter(p => p.orgId === o);
      if (!mine.length) continue;
      try {
        const b = await ora.select(`SELECT po_header_id, buyer_name FROM apps.xxdk_ap_portal_po_hdr_v WHERE org_id = :o AND vendor_id = :v`, { o, v: aud.vendorId });
        for (const p of mine) p.buyer = b.find(x => Number(x.po_header_id) === p.poHeaderId)?.buyer_name ?? null;
      } catch { /* V44 not created yet */ }
    }
    return { oracle: true, visibleFrom: await supplierVisibleFrom(pool), pos: out.sort((a, b) => String(b.poDate ?? '').localeCompare(String(a.poDate ?? ''))) };
  });

  // ------------------------------------------------------------ the PO page (supplier, AP, DK Requester)
  app.get('/api/po/:poHeaderId', { preHandler: requireUser('SUPPLIER', 'REQUESTER', ...STAFF) }, async (req, reply) => {
    const aud = await audienceOf(req);
    const poId = Number((req.params as any).poHeaderId);
    const orgId = Number((req.query as any).orgId);
    if (!orgId) throw err(400, 'Give the unit (orgId)');
    if (aud.kind === 'STAFF' && !allowed(req, orgId)) return reply.code(404).send({ error: 'Not found' });
    const ora = await needOracle();
    const d = await poDetail(ora, orgId, poId, aud);
    if (!d) return reply.code(404).send({ error: 'PO not found' });
    return d;
  });
  // ------------------------------------------------------------ v48 (3.83 - 3.90): Revisions tab - every approved revision and what changed
  // Same rules as the PO page: suppliers only their own POs and approved revisions; nothing of a revision in progress.
  app.get('/api/po/:poHeaderId/revisions', { preHandler: requireUser('SUPPLIER', 'REQUESTER', ...STAFF) }, async (req, reply) => {
    const aud = await audienceOf(req);
    const poId = Number((req.params as any).poHeaderId);
    const orgId = Number((req.query as any).orgId);
    if (!orgId) throw err(400, 'Give the unit (orgId)');
    if (aud.kind === 'STAFF' && !allowed(req, orgId)) return reply.code(404).send({ error: 'Not found' });
    const ora = await needOracle();
    const ship = await poShipments(ora, orgId, poId);
    if (!ship.length) return reply.code(404).send({ error: 'PO not found' });
    if (aud.kind === 'SUPPLIER' && Number(ship[0].vendor_id) !== aud.vendorId) return reply.code(404).send({ error: 'PO not found' });
    if (tooOld(ship[0].po_date ?? ship[0].approved_date, await poMonths(pool))) {
      const bill = (await pool.query(`SELECT 1 FROM invoice WHERE po_header_id=$1 AND status IN ${OPEN_BILL} ${aud.kind === 'SUPPLIER' ? 'AND case_id=$2' : ''} LIMIT 1`,
        aud.kind === 'SUPPLIER' ? [poId, aud.caseId] : [poId])).rowCount;
      if (!bill) return reply.code(404).send({ error: 'PO not found' });
    }
    if (aud.kind === 'REQUESTER' && !(await requesterPos(ora, aud.employeeCode, orgId)).includes(poId)) return reply.code(404).send({ error: 'PO not found' });
    let approvedRev: number | null = null;
    if (underRevision(ship[0].authorization_status)) {
      const appr = (await approvedRows(ora, orgId, [poId])).get(poId) ?? [];
      approvedRev = appr.length ? num(appr[0].approved_revision) : null;
    } else if (ship[0].authorization_status === 'APPROVED') approvedRev = num(ship[0].revision_num);
    if (approvedRev == null) {
      if (aud.kind === 'SUPPLIER') return reply.code(404).send({ error: 'PO not found' });
      return { approvedRevision: null, revisions: [] };
    }
    let arch;
    try { arch = await archiveRows(ora, orgId, poId, approvedRev); }
    catch (e: any) { if (e.statusCode === 503) return reply.code(503).send({ error: e.message }); throw e; }
    const revisions = buildRevisions(arch, approvedRev);
    const copies = new Map((await pool.query(`SELECT DISTINCT ON (revision_num) revision_num, id FROM po_copy WHERE po_header_id=$1 AND status='DONE' AND revision_num <= $2
                                              ORDER BY revision_num, id DESC`, [poId, approvedRev])).rows.map(r => [num(r.revision_num), Number(r.id)]));
    return { approvedRevision: approvedRev, revisions: revisions.map(r => ({ ...r, copyId: copies.get(r.revision) ?? null })) };
  });
  // ------------------------------------------------------------ PO copy (PDF)
  app.get('/api/po-copy/:id', { preHandler: requireUser('SUPPLIER', 'REQUESTER', ...STAFF) }, async (req, reply) => {
    const c = (await pool.query(`SELECT * FROM po_copy WHERE id=$1 AND status='DONE'`, [Number((req.params as any).id)])).rows[0];
    if (!c) return reply.code(404).send({ error: 'Not found' });
    const aud = await audienceOf(req);
    if (aud.kind === 'SUPPLIER' && aud.vendorId !== Number(c.vendor_id)) return reply.code(404).send({ error: 'Not found' });
    if (aud.kind === 'SUPPLIER' && oracleConfigured()) {       // v46g point 11: only copies of approved revisions
      const ora = await oracle();
      const h = (await ora.select(`SELECT authorization_status FROM apps.xxdk_ap_portal_po_hdr_v WHERE org_id = :o AND po_header_id = :p`, { o: Number(c.org_id), p: Number(c.po_header_id) }))[0];
      if (h && h.authorization_status !== 'APPROVED') {
        const a = (await approvedRows(ora, Number(c.org_id), [Number(c.po_header_id)])).get(Number(c.po_header_id));
        if (!a?.length || num(c.revision_num) > num(a[0].approved_revision)) return reply.code(404).send({ error: 'Not found' });
      }
    }
    if (aud.kind === 'STAFF' && !allowed(req, Number(c.org_id))) return reply.code(404).send({ error: 'Not found' });
    if (aud.kind === 'REQUESTER' && !(await requesterPos(await needOracle(), aud.employeeCode, Number(c.org_id))).includes(Number(c.po_header_id))) return reply.code(404).send({ error: 'Not found' });
    await audit(pool, { actorId: me(req), action: 'PO_COPY_VIEWED', entity: 'po_copy', entityKey: c.ref });
    reply.header('Content-Disposition', `inline; filename="${c.file_name}"`).header('X-Frame-Options', 'SAMEORIGIN').type('application/pdf');
    return reply.send(c.content);
  });

  // ------------------------------------------------------------ Purchase orders (Finance and DK Requester): list with filters, newest first
  app.get('/api/pos', { preHandler: requireUser('REQUESTER', ...STAFF) }, async (req) => {
    const aud = await audienceOf(req);
    const q = req.query as { po?: string; vendor?: string; from?: string; to?: string; org?: string; shipTo?: string; status?: string; buyer?: string };
    const ora = await needOracle();
    const orgs = aud.kind === 'STAFF' ? (orgsOf(req).includes(null) ? ALL_ORGS : (orgsOf(req).map(Number))) : ALL_ORGS;
    const org = q.org ? Number(q.org) : null;
    if (org && !orgs.includes(org)) throw err(403, 'Not your unit');
    const mine = aud.kind === 'REQUESTER' ? await requesterPos(ora, aud.employeeCode) : null;
    if (mine && !mine.length) return { pos: [], requester: true };
    const where: string[] = [`org_id IN (${(org ? [org] : orgs).map(Number).join(', ')})`]; const b: Record<string, unknown> = {};
    if (q.po) { where.push('po_number LIKE :po'); b.po = `${q.po.trim()}%`; }
    if (q.vendor) { where.push('(UPPER(vendor_name) LIKE :v OR supplier_number = :vn)'); b.v = `%${q.vendor.trim().toUpperCase()}%`; b.vn = q.vendor.trim(); }
    if (q.from) { where.push(`po_date >= TO_DATE(:f, 'YYYY-MM-DD')`); b.f = q.from; }
    if (q.to) { where.push(`po_date < TO_DATE(:t, 'YYYY-MM-DD') + 1`); b.t = q.to; }
    if (q.shipTo) { where.push('ship_to_location_code = :st'); b.st = q.shipTo; }
    if (q.status === 'OPEN') where.push(`closed_code NOT IN ('CLOSED', 'FINALLY CLOSED')`); else if (q.status === 'CLOSED') where.push(`closed_code IN ('CLOSED', 'FINALLY CLOSED')`);
    if (q.buyer) { where.push('UPPER(buyer_name) LIKE :bu'); b.bu = `%${q.buyer.trim().toUpperCase()}%`; }
    if (mine) where.push(`po_header_id IN (${mine.slice(0, 900).map(Number).join(', ')})`);
    if (!q.po && !q.vendor && !q.from && !mine) where.push(`po_date >= ADD_MONTHS(TRUNC(SYSDATE), -12)`);
    where.push(`po_date >= ADD_MONTHS(TRUNC(SYSDATE), -${await poMonths(pool)})`);       // v46h: never older than po_months, for anyone
    const rows = await ora.select(`SELECT * FROM (SELECT po_header_id, org_id, po_number, revision_num, po_date, authorization_status, closed_code, vendor_name, supplier_number,
                                                     ship_to_location_code, buyer_name, currency_code
                                                FROM apps.xxdk_ap_portal_po_hdr_v WHERE ${where.join(' AND ')} ORDER BY po_date DESC) WHERE ROWNUM <= 300`, b);
    // v46b (views v1.33): totals only for the POs listed (V45), per unit, in groups of 100
    const tot = new Map<number, Row>();
    for (const o of [...new Set(rows.map(r => Number(r.org_id)))]) {
      const ids = rows.filter(r => Number(r.org_id) === o).map(r => Number(r.po_header_id));
      for (let i = 0; i < ids.length; i += 100) {
        try {
          (await ora.select(`SELECT po_header_id, po_value, received_value, billed_value, gst_amount FROM apps.xxdk_ap_portal_po_tot_v
                              WHERE org_id = :o AND po_header_id IN (${ids.slice(i, i + 100).map(Number).join(', ')})`, { o }))
            .forEach(t => tot.set(Number(t.po_header_id), t));
        } catch { break; }   // V45 not created yet
      }
    }
    rows.forEach(r => Object.assign(r, tot.get(Number(r.po_header_id)) ?? {}));
    const copies = new Map((await pool.query(`SELECT DISTINCT ON (po_header_id) po_header_id, id FROM po_copy WHERE status='DONE' AND po_header_id = ANY($1) ORDER BY po_header_id, revision_num DESC`,
      [rows.map(r => Number(r.po_header_id))])).rows.map(r => [Number(r.po_header_id), Number(r.id)]));
    const units = new Map((await pool.query(`SELECT DISTINCT ON (org_id) org_id, dashboard_location FROM ou_location WHERE active ORDER BY org_id, id`)).rows.map(r => [Number(r.org_id), r.dashboard_location]));
    return { requester: aud.kind === 'REQUESTER', pos: rows.map(r => {
      const v = num(r.po_value);
      return { poHeaderId: Number(r.po_header_id), orgId: Number(r.org_id), unit: units.get(Number(r.org_id)) ?? String(r.org_id), poNumber: String(r.po_number), revision: num(r.revision_num),
        supplier: r.vendor_name, supplierNumber: r.supplier_number, shipTo: r.ship_to_location_code, poDate: day(r.po_date), buyer: r.buyer_name,
        status: ['CLOSED', 'FINALLY CLOSED'].includes(String(r.closed_code)) ? 'Closed' : r.authorization_status === 'APPROVED' ? 'Open' : String(r.authorization_status ?? '').toLowerCase(),
        currency: r.currency_code, valueInclGst: r2(v + num(r.gst_amount)), receivedPct: v ? Math.round(num(r.received_value) / v * 100) : 0, billedPct: v ? Math.round(num(r.billed_value) / v * 100) : 0,
        copyId: copies.get(Number(r.po_header_id)) ?? null };
    }) };
  });
  app.post('/api/pos/:poHeaderId/print', { preHandler: requireUser('AP_FINANCE') }, async (req) => {
    const poId = Number((req.params as any).poHeaderId);
    const b = z.object({ orgId: z.coerce.number().int() }).safeParse(req.body);
    if (!b.success || !allowed(req, b.data.orgId, ['AP_FINANCE'])) throw err(400, 'Give your unit');
    const ora = await needOracle();
    const s = (await poShipments(ora, b.data.orgId, poId))[0];
    if (!s) throw err(404, 'PO not found');
    const r = await pool.query(`INSERT INTO po_copy(org_id, po_header_id, po_number, revision_num, vendor_id, reason) VALUES ($1,$2,$3,$4,$5,'ON_DEMAND')
                                ON CONFLICT (po_header_id, revision_num) DO UPDATE SET status = CASE WHEN po_copy.status='FAILED' THEN 'TO_PRINT' ELSE po_copy.status END,
                                  attempts = CASE WHEN po_copy.status='FAILED' THEN 0 ELSE po_copy.attempts END RETURNING id, ref, status`,
      [b.data.orgId, poId, s.po_number, num(s.revision_num), s.vendor_id]);
    await audit(pool, { actorId: me(req), action: 'PO_COPY_REQUESTED', entity: 'po_copy', entityKey: r.rows[0].ref });
    // v46d (Mitesh 30-Nov point 13a): submit the Oracle print now; the PDF is collected by the 1-minute job
    if (r.rows[0].status === 'TO_PRINT') await processPoCopies(pool, ora, Number(r.rows[0].id));
    const c = (await pool.query(`SELECT ref, status, request_id, last_error FROM po_copy WHERE id=$1`, [r.rows[0].id])).rows[0];
    return { ref: c.ref, status: c.status, requestId: c.request_id == null ? null : Number(c.request_id), error: c.last_error };
  });
  app.get('/api/po/unclaimed', { preHandler: requireUser(...STAFF) }, async (req) => {
    const o = orgsOf(req);
    return unclaimedErs(pool, await needOracle(), o.includes(null) ? ALL_ORGS : (o.map(Number)));
  });
  // v48f (tracker row 18): My work opens the PO of a PO copy item, whatever the PO's status
  app.get('/api/po-copy-info/:id', { preHandler: requireUser(...STAFF) }, async (req, reply) => {
    const c = (await pool.query(`SELECT org_id, po_header_id, po_number FROM po_copy WHERE id=$1`, [Number((req.params as any).id)])).rows[0];
    if (!c || !allowed(req, Number(c.org_id))) return reply.code(404).send({ error: 'Not found' });
    return { orgId: Number(c.org_id), poHeaderId: Number(c.po_header_id), poNumber: c.po_number };
  });
  app.get('/api/po-copies/failed', { preHandler: requireUser(...STAFF) }, async (req) => {
    const o = orgsOf(req);
    return (await pool.query(`SELECT id, ref, org_id, po_number, revision_num, attempts, last_error, created_at FROM po_copy WHERE status='FAILED' AND ($1::boolean OR org_id = ANY($2)) ORDER BY id DESC LIMIT 200`,
      [o.includes(null), o.filter(x => x != null)])).rows;
  });

  // ------------------------------------------------------------ the PO part of a bill (bill review tabs)
  const staffBill = async (req: FastifyRequest, roles = [...STAFF, 'APPROVER', 'REQUESTER']) => {
    const inv = (await pool.query(`SELECT * FROM invoice WHERE id=$1 AND kind='PO'`, [Number((req.params as any).id)])).rows[0];
    if (!inv || !allowed(req, Number(inv.org_id), roles)) throw err(404, 'Not found');
    return inv;
  };
  app.get('/api/invoices/:id/po', { preHandler: requireUser(...STAFF) }, async (req) => { const inv = await staffBill(req, STAFF); return poBillPart(Number(inv.id), false); });
  app.get('/api/supplier/invoices/:id/po', { preHandler: requireUser('SUPPLIER') }, async (req, reply) => {
    const c = (await pool.query('SELECT id FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
    const ok = c && (await pool.query(`SELECT 1 FROM invoice WHERE id=$1 AND case_id=$2 AND kind='PO'`, [Number((req.params as any).id), c.id])).rowCount;
    if (!ok) return reply.code(404).send({ error: 'Not found' });
    return poBillPart(Number((req.params as any).id), true);
  });
  const apBill = async (req: FastifyRequest, statuses = ['AP_REVIEW']) => {
    const inv = await staffBill(req, ['AP_FINANCE']);
    if (!statuses.includes(inv.status)) throw err(400, 'The bill is not with AP');
    return inv;
  };
  const after = async (inv: Row, req: FastifyRequest, recheck = true) => {
    if (recheck && oracleConfigured()) { const ora = await oracle(); await syncErs(pool, ora, Number(inv.id)); await runChecks(pool, ora, Number(inv.id), me(req)); }
    await evaluate(pool, Number(inv.id), me(req));
    return poBillPart(Number(inv.id), false);
  };

  app.post('/api/invoices/:id/po/link-grn', { preHandler: requireUser('AP_FINANCE') }, async (req) => {
    const inv = await apBill(req);
    const b = z.object({ lineNo: z.coerce.number().int().positive(), grn: z.array(z.object({ shipmentLineId: z.coerce.number().int().positive(), qty: z.coerce.number().positive().optional() })).min(1).max(10),
      reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) throw err(400, 'Pick the GRN(s) and give the reason');
    const ora = await needOracle();
    const l0 = (await pool.query(`SELECT line_no, po_line_location_id, qty, rate, taxable FROM invoice_line WHERE invoice_id=$1 AND line_no=$2`, [inv.id, b.data.lineNo])).rows[0];
    if (!l0) throw err(400, 'No such line');
    const l = { lineNo: b.data.lineNo, poLineLocationId: Number(l0.po_line_location_id), qty: num(l0.qty), rate: num(l0.rate), taxable: num(l0.taxable) };
    const cand = (await candidatesFor(pool, ora, { id: Number(inv.id), org_id: Number(inv.org_id), po_header_id: Number(inv.po_header_id), invoice_num: inv.invoice_num,
      invoice_date: day(inv.invoice_date)!, invoice_total: num(inv.invoice_total) }, [l]))[l.lineNo];
    await tx(async db => {
      await db.query(`UPDATE po_grn_link SET active=false, unlinked_by=$3, unlinked_at=now(), unlink_reason=$4 WHERE invoice_id=$1 AND line_no=$2 AND active`, [inv.id, l.lineNo, me(req), b.data.reason]);
      let left = l.qty;
      for (const p of b.data.grn) {
        const c = cand.find(x => x.shipmentLineId === p.shipmentLineId);
        if (!c) throw err(400, 'That GRN is not on this PO line');
        const q = Math.min(left, p.qty ?? c.available, c.available);
        if (q <= 0) continue;
        await db.query(`INSERT INTO po_grn_link(invoice_id, line_no, org_id, shipment_header_id, shipment_line_id, receipt_num, qty, method, score, candidates, linked_by)
                        VALUES ($1,$2,$3,$4,$5,$6,$7,'AP',$8,$9,$10)`, [inv.id, l.lineNo, inv.org_id, c.shipmentHeaderId, c.shipmentLineId, c.receiptNum, q, c.score, JSON.stringify(cand.slice(0, 3)), me(req)]);
        left -= q;
      }
      await audit(db, { actorId: me(req), action: 'PO_GRN_LINKED', entity: 'invoice', entityKey: String(inv.id), newValue: { lineNo: l.lineNo, grn: b.data.grn, reason: b.data.reason } });
    });
    return after(inv, req);
  });
  app.post('/api/invoices/:id/po/confirm-grn', { preHandler: requireUser('AP_FINANCE') }, async (req) => {
    const inv = await apBill(req);
    await pool.query(`UPDATE po_grn_link SET method='AP', linked_by=$2, linked_at=now() WHERE invoice_id=$1 AND active AND method <> 'AP'`, [inv.id, me(req)]);
    await audit(pool, { actorId: me(req), action: 'PO_GRN_CONFIRMED', entity: 'invoice', entityKey: String(inv.id) });
    return after(inv, req, false);
  });
  app.post('/api/invoices/:id/po/recheck', { preHandler: requireUser('AP_FINANCE') }, async (req) => {
    const inv = await apBill(req, ['AP_REVIEW', 'RELEASED']);
    await needOracle();
    return after(inv, req);
  });

  // issue card (Q1): Accept or Ask, with the outcome picked under the button
  const issueBody = z.object({ checkId: z.coerce.number().int().positive(), action: z.enum(['ACCEPT', 'ASK']), outcome: z.string().max(30),
    note: z.string().trim().min(3, 'Comment (needed)').max(500), amount: z.coerce.number().optional() });
  app.post('/api/invoices/:id/po/issue', { preHandler: requireUser('AP_FINANCE') }, async (req) => {
    const inv = await apBill(req, ['AP_REVIEW', 'RELEASED']);
    if (String((req.body as any)?.note ?? '').trim().length < 3) throw err(400, 'Write a comment (needed)');
    const p = issueBody.safeParse(req.body);
    if (!p.success) throw err(400, 'Pick what to do');
    const k = (await pool.query(`SELECT * FROM po_check WHERE id=$1 AND invoice_id=$2 AND active`, [p.data.checkId, inv.id])).rows[0];
    if (!k) throw err(400, 'That issue is no longer current: refresh');
    const cfg = await poMatch(pool);
    const opts = optionsOf(k, cfg);
    const list = p.data.action === 'ACCEPT' ? opts.accept : opts.ask;
    if (!list.some(o => o.value === p.data.outcome)) throw err(400, 'That outcome does not apply to this issue');
    const [kind, team] = p.data.outcome.split(':');
    const decision = p.data.action === 'ACCEPT' ? ({ AS_BILLED: 'ACCEPT', DEBIT_NOTE: 'DEBIT_NOTE', ADJUSTMENT: 'ADJUSTMENT' } as Record<string, string>)[kind]
      : kind === 'SUPPLIER' ? 'SUPPLIER_WRONG' : 'ORACLE_WRONG';
    const amount = p.data.amount ?? (k.amount === null ? null : num(k.amount));
    const signed = decision === 'DEBIT_NOTE' ? -Math.abs(amount ?? 0) : decision === 'ADJUSTMENT' ? (amount ?? 0) : amount;
    await pool.query(`UPDATE po_check SET decision=$2, team=$3, decision_note=$4, amount=$5, decided_by=$6, decided_at=now() WHERE id=$1`,
      [k.id, decision, decision === 'ORACLE_WRONG' ? team : null, p.data.note, signed, me(req)]);
    await audit(pool, { actorId: me(req), action: 'PO_CHECK_DECIDED', entity: 'invoice', entityKey: String(inv.id),
      newValue: { code: k.code, lineNo: k.line_no, action: p.data.action, outcome: p.data.outcome, amount: signed, note: p.data.note } });
    let fix: any = null;
    if (decision === 'ORACLE_WRONG') fix = await openFixTask(pool, oracleConfigured() ? await oracle() : null, Number(inv.id), k, team, p.data.note, me(req));
    if (decision === 'SUPPLIER_WRONG') {
      await pool.query(`UPDATE invoice SET status='QUERY', note=$2, updated_at=now() WHERE id=$1`, [inv.id, `${TITLE[k.code] ?? k.code}${k.line_no ? ` (line ${k.line_no})` : ''}: ${p.data.note}`]);
      const to = (await pool.query(`SELECT c.contact_email FROM supplier_case c WHERE c.id=$1`, [inv.case_id])).rows[0]?.contact_email;
      if (to) await sendMail(pool, to, `Dorf Ketal: invoice ${inv.invoice_num} has a query`,
        `Dorf Ketal has a query on your invoice ${inv.invoice_num} (${inv.portal_ref}) for PO ${inv.po_number ?? ''}:\n\n${k.message}\n${p.data.note}\n\nOpen it under Invoices › My invoices, correct it and submit again.`);
      await audit(pool, { actorId: me(req), action: 'INVOICE_QUERY', entity: 'invoice', entityKey: String(inv.id), newValue: { note: p.data.note } });
      return { ...(await poBillPart(Number(inv.id), false)), fix };
    }
    await evaluate(pool, Number(inv.id), me(req));
    return { ...(await poBillPart(Number(inv.id), false)), fix,
      raiseDebitNote: decision === 'DEBIT_NOTE' ? { reasonCode: k.code === 'QTY' ? 'QTY' : 'PRICE', amount: Math.abs(signed ?? 0), reason: `${TITLE[k.code]}${k.line_no ? ` line ${k.line_no}` : ''}: ${p.data.note}` } : null };
  });
  app.post('/api/invoices/:id/po/accept-low', { preHandler: requireUser('AP_FINANCE') }, async (req) => {
    const inv = await apBill(req, ['AP_REVIEW', 'RELEASED']);
    const note = String((req.body as any)?.note ?? '').trim();
    if (note.length < 3) throw err(400, 'Write one comment for the low issues');
    const r = await pool.query(`UPDATE po_check SET decision='ACCEPT', decision_note=$2, decided_by=$3, decided_at=now()
                                WHERE invoice_id=$1 AND active AND decision IS NULL AND result IN ('WARN','FAIL') AND severity='LOW' AND code <> 'LD' RETURNING code, line_no`, [inv.id, note, me(req)]);
    await audit(pool, { actorId: me(req), action: 'PO_CHECK_DECIDED', entity: 'invoice', entityKey: String(inv.id), newValue: { acceptLow: r.rows, note } });
    await evaluate(pool, Number(inv.id), me(req));
    return poBillPart(Number(inv.id), false);
  });
  /** LD panel: Finance accepts an LD amount (0 = no LD); a positive amount is raised as an LD debit note (second Finance user approves). */
  app.post('/api/invoices/:id/po/ld', { preHandler: requireUser('AP_FINANCE') }, async (req) => {
    const inv = await apBill(req, ['AP_REVIEW', 'RELEASED']);
    const b = z.object({ amount: z.coerce.number().min(0), note: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!b.success) throw err(400, 'Enter the LD amount (0 for no LD) and a comment');
    await pool.query(`UPDATE po_check SET decision=$2, decision_note=$3, amount=$4, decided_by=$5, decided_at=now() WHERE invoice_id=$1 AND active AND code='LD' AND result='WARN'`,
      [inv.id, b.data.amount > 0 ? 'DEBIT_NOTE' : 'ACCEPT', b.data.note, b.data.amount > 0 ? -b.data.amount : null, me(req)]);
    await audit(pool, { actorId: me(req), action: 'PO_LD_DECIDED', entity: 'invoice', entityKey: String(inv.id), newValue: { amount: b.data.amount, note: b.data.note } });
    await evaluate(pool, Number(inv.id), me(req));
    const ers = (await pool.query(`SELECT MIN(ers_invoice_id) AS e FROM po_ers_link WHERE invoice_id=$1 AND active`, [inv.id])).rows[0]?.e;
    return { ...(await poBillPart(Number(inv.id), false)),
      raiseDebitNote: b.data.amount > 0 ? { reasonCode: 'LD', amount: b.data.amount, reason: `LD on PO ${inv.po_number}: ${b.data.note}`, against: ers ? `O${ers}` : `P${inv.id}` } : null };
  });
}
