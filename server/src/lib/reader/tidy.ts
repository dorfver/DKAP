// v43l: references on transporter / forwarder bills put where they belong (Mitesh 25-Nov, Wowtruck bills, Document1 points 3, 4, 7, 8).
// The AI reading is a proposal; these rules correct the usual mix-ups with what is printed, before the supplier checks it.
//  - container numbers (ISO 6346: 4 letters + 7 digits) go to container_no, never to the import / export reference;
//  - the forwarder's own job / voucher numbers (EXP/..., IMP/..., EXEM/..., MTPT/...) are not Dorf Ketal references;
//  - "S/B NO" = shipping bill (export), "BE NO" = bill of entry (import);
//  - Dorf Ketal's shipment references "<..>/M/26-27/0232" are not sales invoices: they go to the import / export reference;
//  - Dorf Ketal export invoice numbers (DPRE/26-27/0148, MPRE/.., DHPRE/.., FPRE/..) printed as "INV NO" / "Voucher Ref" are the sales document;
//  - v43n: DK GST / AR invoices (EXP/26130057, DOM/…), commercial invoices (…EXP/26-27/…) and OSP challans (TCHN/…) too.
import type { Q } from '../../db.js';

const CONTAINER = /\b[A-Z]{4}\d{7}\b/g;
const FORWARDER_RE = /^(EXP|IMP|EXEM|MTPT|IMPT|EXPT)\s*\/|^(JOB|BK)[-\s]/i;
// v43n (N1): Dorf Ketal GST / AR invoices EXP/26130057, DOM/26121365, GUJ/112610146, DCON/124400460 (+ "/1" revised) are NOT
// forwarder numbers; Wowtruck's own are EXP/MUM/601/2026-2027, EXEM/..., MTPT/... (DK_AP_DK_Document_Numbering.md)
const DK_GST_ONE = /^(EXP|DOM|GUJ|DCON)\/\d{8,9}(\/\d)?$/i;
const DK_GST = /\b(?:EXP|DOM|GUJ|DCON)\/\d{8,9}(?:\/\d)?\b/g;
export const isForwarder = (s: string) => FORWARDER_RE.test(s.trim()) && !DK_GST_ONE.test(s.trim());
// import shipment numbers: unit / FY / serial, one prefix per OU (SH6): D Dadra, T Taloja, DH Dahej, F Filtra, M Mundra
const SHIP_NO = '(?:DH|D|T|F|M)\\/\\d{2}-\\d{2}\\/\\d{3,5}';
const DK_SHIPMENT = new RegExp(`(?:^|\\/)${SHIP_NO}\\s*$`, 'i');
// "504346/M/26-27/0098": consignment no. 504346 (not in Oracle) + Oracle import shipment number M/26-27/0098 (Mitesh 25-Nov 14:56)
const SHIP_SPLIT = new RegExp(`^\\s*([^/\\s]+)\\s*\\/\\s*(${SHIP_NO})\\s*$`, 'i');
export function splitShipment(ref: string): { consignment: string | null; shipment: string } | null {
  const m = SHIP_SPLIT.exec(ref); if (m) return { consignment: m[1].toUpperCase(), shipment: m[2].toUpperCase() };
  const n = new RegExp(`^\\s*(${SHIP_NO})\\s*$`, 'i').exec(ref); return n ? { consignment: null, shipment: n[1].toUpperCase() } : null;
}
// custom (…PRE / …SEZ) and commercial (…EXP) invoices: DPRE/26-27/0148, MSEZ/26-27/0291, DHEXP/26-27/0085
const DK_EXPORT_INV = /\b[A-Z]{1,2}(?:PRE|SEZ|EXP)\/\d{2}-\d{2}\/\d{3,5}\b/g;
// OSP challans: TCHN/26111134, DCHN/…, DKCDCHN/… (APPS.XXDK_MO_SEQ)
const DK_CHALLAN = /\b[A-Z]{1,5}CHN\/\d{8}\b/g;

/** ISO 6346 check digit: real container numbers only (not IFSC codes such as ICIC0000001). */
export function isContainer(c: string): boolean {
  const m = /^([A-Z]{3})([UJZ])(\d{6})(\d)$/.exec(c.toUpperCase()); if (!m) return false;
  const val = (ch: string) => { if (/\d/.test(ch)) return Number(ch); let v = 10; for (let x = 65; x < ch.charCodeAt(0); x++) { v++; if (v % 11 === 0) v++; } return v; };
  const s = (m[1] + m[2] + m[3]).split('').reduce((a, ch, i) => a + val(ch) * 2 ** i, 0);
  return (s % 11) % 10 === Number(m[4]);
}

export function tidyRefs(result: Record<string, any>, text: string): string[] {
  const notes: string[] = [];
  const lines: any[] = Array.isArray(result.lines) ? result.lines : [];
  const sb = /S\/B\s*NO[\s.:-]*([0-9]{6,8})/i.exec(text)?.[1] ?? null;
  const be = /\bBE\s*NO[\s.:-]*([0-9]{6,8})/i.exec(text)?.[1] ?? null;
  const up = text.toUpperCase();
  const exportInv = [...new Set([...(up.match(DK_EXPORT_INV) ?? []), ...(up.match(DK_GST) ?? []), ...(up.match(DK_CHALLAN) ?? [])])];
  const containers = [...new Set(text.toUpperCase().match(CONTAINER) ?? [])].filter(isContainer);
  for (const l of lines) {
    // the forwarder's own job number is not a Dorf Ketal reference
    if (l.import_ref && isForwarder(String(l.import_ref))) { notes.push(`${l.import_ref} is the supplier's job / voucher number, not a Dorf Ketal reference`); l.import_ref = null; l.import_ref_type = null; }
    // a container number in the import reference
    const imp = String(l.import_ref ?? '').trim();
    if (imp && imp.toUpperCase().split(/[\s,/]+/).filter(Boolean).every(isContainer)) {
      l.container_no = [l.container_no, imp].filter(Boolean).join(', '); l.import_ref = null; l.import_ref_type = null; notes.push(`container ${imp} moved to Container no.`);
    }
    if (l.sales_doc_no && isForwarder(String(l.sales_doc_no))) { notes.push(`${l.sales_doc_no} is the supplier's voucher number, not a Dorf Ketal sales document`); l.sales_doc_no = null; }
    // a Dorf Ketal shipment reference read as a sales invoice
    // a DK GST invoice read as the import / export reference goes to the sales document (N1)
    if (l.import_ref && DK_GST_ONE.test(String(l.import_ref).trim()) && !l.sales_doc_no) { l.sales_doc_no = String(l.import_ref).trim().toUpperCase(); l.import_ref = null; l.import_ref_type = null; }
    if (l.sales_doc_no && DK_SHIPMENT.test(String(l.sales_doc_no)) && !DK_EXPORT_INV.test(String(l.sales_doc_no))) {
      if (!l.import_ref || !splitShipment(String(l.import_ref))) { l.import_ref = l.sales_doc_no; l.import_ref_type = 'CONSIGNMENT'; }
      notes.push(`${l.sales_doc_no} is a Dorf Ketal shipment reference, not a sales invoice`); l.sales_doc_no = null;
    }
    // consignment no. + Oracle import shipment number: shipment in the reference, consignment in its own field
    const sp = l.import_ref ? splitShipment(String(l.import_ref)) : null;
    if (sp) { l.import_ref = sp.shipment; l.import_ref_type = 'SHIPMENT'; if (sp.consignment) l.consignment_no = sp.consignment; }
    DK_EXPORT_INV.lastIndex = 0;
    // export / import document from the header
    if (!l.import_ref && sb) { l.import_ref = sb; l.import_ref_type = 'SB'; }
    else if (!l.import_ref && be) { l.import_ref = be; l.import_ref_type = 'BOE'; }
    if (!l.sales_doc_no && exportInv.length) l.sales_doc_no = exportInv.join(', ');
    if (!l.container_no && containers.length && containers.length <= 6) l.container_no = containers.join(', ');
  }
  return notes;
}

/** v46i (3.41 pt 5, 3.42 pt 4): the bill-to block of the invoice text - from "Bill to" / "Billed to" / "Buyer" / "To" up to
 *  "Ship to" / "Consignee" / "Delivery" (at most 600 characters). The ship-to / consignee block is not used. */
export function billToBlock(text: string): string {
  const start = /(bill(?:ed)?\s*to|invoice\s*to|buyer(?:'s)?(?:\s*name)?|(?:^|\n)\s*to\b)/i.exec(text);
  if (!start) return '';
  const rest = text.slice(start.index + start[0].length, start.index + start[0].length + 900);
  const stop = /(ship(?:ped)?\s*to|consignee|deliver(?:y|ed)\s*(?:to|at|address)|place\s*of\s*supply)/i.exec(rest);
  return rest.slice(0, Math.min(stop ? stop.index : rest.length, 600));
}

export type DkLocationPick = { id: number | null; note?: string };
/** The Dorf Ketal location the bill is addressed to. 1) the DK GSTIN on the invoice; several locations share one GSTIN
 *  (Maharashtra: Taloja, Malad HO …) or no GSTIN was read: 2) the PIN code in the bill-to block against the location's PIN
 *  (Oracle V49, loaded nightly); 3) the town / location name in the bill-to block. Not sure, or the GSTIN and the address
 *  point to different units: null with a note - the Indexer / AP picks the unit (both shown). */
export async function dkLocationPick(db: Q, gstin: string | null | undefined, text: string): Promise<DkLocationPick> {
  const all = (await db.query(`SELECT id, location_code, dashboard_location, ou_name, dk_gstin, postal_code, town FROM ou_location WHERE active ORDER BY id`)).rows;
  const byGstin = gstin ? all.filter(l => String(l.dk_gstin).toUpperCase() === String(gstin).toUpperCase()) : [];
  if (byGstin.length === 1) {
    // GSTIN decides; an address that clearly names another unit is shown to the Indexer / AP
    const pinOther = pinMatches(all, billToBlock(text)).filter(l => Number(l.id) !== Number(byGstin[0].id) && String(l.dk_gstin).toUpperCase() !== String(gstin).toUpperCase());
    return pinOther.length ? { id: null, note: `GSTIN ${gstin} is ${label(byGstin[0])}, the bill-to address is ${pinOther.map(label).join(' / ')}` } : { id: Number(byGstin[0].id) };
  }
  const block = billToBlock(text);
  const pool = byGstin.length ? byGstin : all;
  const pins = pinMatches(pool, block);
  if (pins.length === 1) return { id: Number(pins[0].id) };
  if (byGstin.length) {
    const elsewhere = pinMatches(all, block).filter(l => !byGstin.some(g => Number(g.id) === Number(l.id)));
    if (elsewhere.length && !pins.length) return { id: null, note: `GSTIN ${gstin} is ${byGstin.map(label).join(' / ')}, the bill-to address is ${elsewhere.map(label).join(' / ')}` };
  }
  const cand = pins.length ? pins : pool;
  const t = block.toUpperCase();
  const score = (l: any) => [l.town, l.dashboard_location, l.location_code].filter(Boolean)
    .flatMap((x: string) => String(x).toUpperCase().split(/[^A-Z]+/).filter(w => w.length >= 4 && !['DKCD', 'DKCM', 'PLANT', 'PROCESS', 'WAREHOUSE', 'OFFICE', 'DORF', 'KETAL', 'INDIA'].includes(w)))
    .filter((w: string, i: number, a: string[]) => a.indexOf(w) === i && t.includes(w)).length;
  const ranked = cand.map(l => ({ l, s: score(l) })).sort((a, b) => b.s - a.s);
  if (ranked.length && ranked[0].s > 0 && ranked[0].s > (ranked[1]?.s ?? 0)) return { id: Number(ranked[0].l.id) };
  return { id: null, note: block ? 'the bill-to address does not match one Dorf Ketal location' : undefined };
}
const label = (l: any) => String(l.dashboard_location ?? l.location_code);
function pinMatches(locs: any[], block: string): any[] {
  const pins = new Set((block.match(/\b[1-8]\d{2}\s?\d{3}\b/g) ?? []).map(p => p.replace(/\s/g, '')));
  return pins.size ? locs.filter(l => l.postal_code && pins.has(String(l.postal_code).replace(/\s/g, ''))) : [];
}
/** Kept for callers that need only the id. */
export async function dkLocation(db: Q, gstin: string | null | undefined, text: string): Promise<number | null> {
  return (await dkLocationPick(db, gstin, text)).id;
}

/** Dorf Ketal people named on the bill ("Approver: 1st Approver-Paris Sir, 2nd Approver-Manoj Puthran Sir", "Attn: …",
 *  "Kind attention …"): names only, honorifics dropped. The supplier's page picks the matching person (Mitesh 25-Nov). */
export function namedPeople(text: string): string[] {
  const out: string[] = [];
  const re = /(?:\b\d(?:st|nd|rd|th)\s*)?(?:approver|attn\.?|kind attention|requested by|user)\s*[-:.]\s*([A-Za-z][A-Za-z .]{1,40}?)(?=\s*(?:sir|mam|madam|ma'am|ji)?\s*(?:[,;\n]|$))/gi;
  for (const m of text.matchAll(re)) {
    const n = m[1].replace(/\b(sir|mam|madam|ma'am|ji|mr|mrs|ms|dr)\b\.?/gi, '').replace(/\s+/g, ' ').trim();
    if (n.length >= 3 && !/^(approver|\d)/i.test(n) && !out.includes(n)) out.push(n);
  }
  // v43n (N2) tabular layout: "1st Approval Person    Paris Bhandarkar            2nd Approval Person    Santosh Chavan"
  for (const m of text.matchAll(/\b\d(?:st|nd|rd|th)\s*approval\s*person\s*[-:.]?[ \t]+([A-Za-z][A-Za-z.]*(?: [A-Za-z][A-Za-z.]*){0,3})(?=[ \t]{2,}|[ \t]*(?:\r?\n|$))/gi)) {
    const n = m[1].replace(/\b(sir|mam|madam|ji|mr|mrs|ms|dr)\b\.?/gi, '').replace(/\s+/g, ' ').trim();
    if (n.length >= 3 && !out.includes(n)) out.push(n);
  }
  return out.slice(0, 4);
}
