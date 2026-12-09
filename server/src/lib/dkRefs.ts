// v43n: Dorf Ketal numbers printed on freight / C&F / import bills looked up in Oracle (Mitesh 25-Nov 19:53 "finalized";
// discovery and decisions in the project doc DK_AP_DK_Document_Numbering.md, views v1.30 V21 + V31-V35).
//  N3/S2  a number not found -> WARNING, only on freight / C&F / import type bills ("related")
//  N4     not found but the same number with two neighbouring digits swapped exists -> "Did you mean …?"
//  N8     "/1" (revised invoice) matched with or without
//  N10    cancelled custom invoice -> warning "cancelled"
//  S1     import shipment by its number (V31), else by container / BL / AWB (V32) -> "found from …, please confirm"
//  C1     OSP challan (V33): the bill's LR / vehicle against the move order's, only where Oracle has them
//  E1     export shipping bill / BL / container (V34) against the custom invoice, warning only
//  L1     LCM expected cost (V35) - for AP only (lcmFor)
//  L2     LCM expense type -> approval matrix row (lcmExpenseTypes + matchesLcm)
// The bills quote documents of other OUs (Filtra invoice on a Taloja bill), so every lookup covers all five OUs.
import { ouName, ouNames } from '../lib/ou.js';
import type { Q } from '../db.js';
import type { Check } from './kyc.js';
import { oracle, oracleConfigured, type OracleSource } from './oracle.js';

export type RefHit = { kind: string; number: string; orgId: number; date: string | null; cancelled?: boolean; extra?: string };
type RefLine = { lineNo: number; salesDocNo?: string | null; importRef?: string | null; importRefType?: string | null;
  containerNo?: string | null; lrNo?: string | null; vehicleNo?: string | null };

const KIND: Record<string, string> = { AR_INVOICE: 'Dorf Ketal AR invoice', GST_INVOICE: 'Dorf Ketal GST invoice', CUSTOM_INVOICE: 'Dorf Ketal custom invoice',
  COMMERCIAL_INVOICE: 'Dorf Ketal commercial invoice', SHIPMENT: 'Dorf Ketal import shipment', CHALLAN: 'Dorf Ketal OSP challan' };
const norm = (s: string) => s.trim().toUpperCase().replace(/\s+/g, '');
const day = (d: any) => d ? new Date(d).toISOString().slice(0, 10) : null;

/** The numbers in a reference field ("DPRE/26-27/0133, EXP/26120231"). */
export function splitNumbers(s: string | null | undefined): string[] {
  return [...new Set(String(s ?? '').split(/[,;&]|\s+and\s+/i).map(norm).filter(x => x.length >= 5))].slice(0, 6);
}
/** N8: with and without the "/1" of a revised invoice. */
export function variants(n: string): string[] {
  const u = norm(n); const base = u.replace(/\/\d$/, '');
  return [...new Set([u, base, `${base}/1`])];
}
/** N4: the number with two neighbouring digits swapped (EXP/26310057 -> EXP/26130057 …). */
export function swaps(n: string): string[] {
  const u = norm(n); const out = new Set<string>();
  for (let i = 0; i + 1 < u.length; i++) {
    if (/\d/.test(u[i]) && /\d/.test(u[i + 1]) && u[i] !== u[i + 1]) out.add(u.slice(0, i) + u[i + 1] + u[i] + u.slice(i + 2));
  }
  return [...out].slice(0, 24);
}

// the supplier's page re-checks while typing: Oracle answers are kept 5 minutes per query
const cache = new Map<string, { at: number; rows: any[] }>();
export const clearRefCache = () => cache.clear();
async function sel(ora: OracleSource, sql: string, binds: Record<string, unknown>): Promise<any[]> {
  const k = sql + JSON.stringify(binds); const c = cache.get(k);
  if (c && Date.now() - c.at < 600_000) return c.rows;   // v47e (3.68): kept 10 minutes
  const rows: any[] = await ora.select(sql, binds);
  if (cache.size > 2000) cache.clear();
  cache.set(k, { at: Date.now(), rows }); return rows;
}
const inList = (xs: string[], p: string) => ({ sql: xs.map((_, i) => `:${p}${i}`).join(','), binds: Object.fromEntries(xs.map((x, i) => [`${p}${i}`, x])) });

/** Every Oracle document with one of these numbers (sales documents, cancelled custom invoices, import shipments, OSP challans). */
export async function findDocs(ora: OracleSource, numbers: string[]): Promise<RefHit[]> {
  if (!numbers.length) return [];
  const l = inList(numbers, 'n');
  const out: RefHit[] = [];
  for (const r of await sel(ora, `SELECT doc_type, doc_number, org_id, MIN(doc_date) AS doc_date FROM apps.xxdk_ap_portal_sales_doc_v
                                     WHERE UPPER(doc_number) IN (${l.sql}) AND org_id IN (722, 102, 1193, 1499, 1801) GROUP BY doc_type, doc_number, org_id`, l.binds))
    out.push({ kind: r.doc_type, number: String(r.doc_number), orgId: Number(r.org_id), date: day(r.doc_date) });
  for (const r of await sel(ora, `SELECT custom_invoice_no, org_id, invoice_date, cancelled_flag FROM apps.xxdk_ap_portal_exp_ship_ref_v
                                     WHERE ref_type = 'INVOICE' AND ref_no IN (${l.sql}) AND cancelled_flag = 'Y' AND org_id IN (722, 102, 1193, 1499, 1801)`, l.binds))
    out.push({ kind: 'CUSTOM_INVOICE', number: String(r.custom_invoice_no), orgId: Number(r.org_id), date: day(r.invoice_date), cancelled: true });
  for (const r of await sel(ora, `SELECT shipment_no, org_id, shipment_date, vendor_name, po_number, receipt_num FROM apps.xxdk_ap_portal_imp_ship_v
                                     WHERE UPPER(shipment_no) IN (${l.sql}) AND org_id IN (722, 102, 1193, 1499, 1801)`, l.binds))
    out.push({ kind: 'SHIPMENT', number: String(r.shipment_no), orgId: Number(r.org_id), date: day(r.shipment_date),
      extra: [r.vendor_name, r.po_number && `PO ${r.po_number}`, r.receipt_num && `receipt ${r.receipt_num}`].filter(Boolean).join(', ') });
  for (const r of await sel(ora, `SELECT challan_no, org_id, challan_date, move_order, vehicle_no, lr_no, transporter FROM apps.xxdk_ap_portal_osp_challan_v
                                     WHERE UPPER(challan_no) IN (${l.sql}) AND org_id IN (722, 102, 1193, 1499, 1801)`, l.binds))
    out.push({ kind: 'CHALLAN', number: String(r.challan_no), orgId: Number(r.org_id), date: day(r.challan_date),
      extra: JSON.stringify({ moveOrder: r.move_order, vehicle: r.vehicle_no, lr: r.lr_no, transporter: r.transporter }) });
  return out;
}

/** S1 / E1: shipments or custom invoices behind a container / BL / AWB / shipping bill number. */
export async function findByShipRef(ora: OracleSource, type: 'CONTAINER' | 'BL' | 'AWB' | 'SB', refs: string[]) {
  if (!refs.length) return { imports: [] as any[], exports: [] as any[] };
  const l = inList(refs.map(norm), 'r');
  const imports = type === 'SB' ? [] : await sel(ora, `SELECT DISTINCT org_id, shipment_no, ref_type, ref_no FROM apps.xxdk_ap_portal_imp_ship_ref_v
                                                          WHERE ref_type ${type === 'AWB' ? "= 'AWB'" : `= '${type}'`} AND ref_no IN (${l.sql}) AND org_id IN (722, 102, 1193, 1499, 1801)`, l.binds);
  const exports = type === 'AWB' ? [] : await sel(ora, `SELECT DISTINCT org_id, custom_invoice_no, cancelled_flag, ref_type, ref_no FROM apps.xxdk_ap_portal_exp_ship_ref_v
                                                          WHERE ref_type = '${type}' AND org_id IN (722, 102, 1193, 1499, 1801)
                                                            AND (ref_no IN (${l.sql})${type === 'CONTAINER' ? ` OR ${refs.map((_, i) => `INSTR(ref_no, :r${i}) > 0`).join(' OR ')}` : ''})`, l.binds);
  return { imports, exports };
}

/** Line checks for the supplier (warnings only; "related" = a freight / C&F / import type bill, N3). */
export async function refChecks(db: Q, lines: RefLine[], related: boolean, ora?: OracleSource, budgetMs?: number,
                                late?: { p?: Promise<Check[]>; submit?: boolean }): Promise<Check[]> {
  // v47e (3.68 point 2): on the live checks while typing, Oracle gets at most budgetMs; the look-up goes on in the background and
  // fills the cache, so the next check shows it. At Submit there is no limit.
  if (budgetMs) {
    let timer: NodeJS.Timeout | undefined;
    const run = refChecks(db, lines, related, ora);
    run.catch(() => undefined);
    // v47i (3.78 point 3): at Submit too (20 s); what is still running is handed back (late.p) and added to the bill when Oracle answers
    const msg = late?.submit
      ? 'Oracle did not answer within 20 seconds: the Dorf Ketal references are still being checked; the result is added to the checks of this bill when Oracle answers'
      : 'The Dorf Ketal references are being checked in Oracle (slow just now): the result shows in a moment, and they are checked in full when the invoice is submitted';
    let timedOut = false;
    const slow = new Promise<Check[]>(res => { timer = setTimeout(() => { timedOut = true; res([{ area: 'DK references', check: 'Oracle lookup', result: 'WARN', owner: 'Supplier', message: msg }]); }, budgetMs); });
    try { const r = await Promise.race([run, slow]); if (timedOut && late) late.p = run; return r; } finally { clearTimeout(timer); }
  }
  const out: Check[] = [];
  const add = (check: string, result: Check['result'], message: string) => out.push({ area: 'DK references', check, result, message, owner: 'Supplier' });
  const withRefs = lines.filter(l => l.salesDocNo?.trim() || l.importRef?.trim() || l.containerNo?.trim());
  if (!withRefs.length) return out;
  if (!ora) { if (!oracleConfigured()) return out; ora = await oracle(); }
  const ous = new Map((await db.query('SELECT DISTINCT org_id, ou_name FROM ou_location')).rows.map(r => [Number(r.org_id), String(r.ou_name).replace(/\s*OU$/i, '')]));
  const ou = (id: number) => ous.get(id) ?? ouName(id);
  const say = (h: RefHit) => `${KIND[h.kind] ?? h.kind}, ${ou(h.orgId)}${h.date ? `, ${h.date}` : ''}${h.kind === 'SHIPMENT' && h.extra ? ` (${h.extra})` : ''}`;
  try {
    for (const l of withRefs) {
      const n = `Line ${l.lineNo}`;
      let shipmentFound = false; const customFound: string[] = [];
      // sales document field (also holds OSP challans and, at times, a shipment number)
      for (const num of splitNumbers(l.salesDocNo)) {
        const hits = await findDocs(ora, variants(num));
        const live = hits.filter(h => !h.cancelled); const cancelled = hits.filter(h => h.cancelled);
        if (live.length) {
          add(`${n} ${num}`, 'PASS', live.map(say).join('; '));
          if (live.some(h => h.kind === 'SHIPMENT')) shipmentFound = true;
          live.filter(h => h.kind === 'CUSTOM_INVOICE').forEach(h => customFound.push(h.number));
          for (const h of live.filter(x => x.kind === 'CHALLAN')) {     // C1: LR / vehicle against the move order where Oracle has them
            const mo = JSON.parse(h.extra ?? '{}');
            const diff = (a?: string | null, b?: string | null) => a && b && norm(a).replace(/[^A-Z0-9]/g, '') !== norm(b).replace(/[^A-Z0-9]/g, '') && !norm(b).includes(norm(a));
            if (diff(l.lrNo, mo.lr)) add(`${n} LR number`, 'WARN', `LR ${l.lrNo} on the bill; challan ${h.number} (move order ${mo.moveOrder}) has LR ${mo.lr}`);
            if (diff(l.vehicleNo, mo.vehicle)) add(`${n} vehicle`, 'WARN', `Vehicle ${l.vehicleNo} on the bill; challan ${h.number} has vehicle ${mo.vehicle}`);
          }
        } else if (cancelled.length) add(`${n} ${num}`, 'WARN', `${cancelled.map(say).join('; ')} is CANCELLED in Oracle: check that this is the right Dorf Ketal document`);
        else if (related) {
          const near = (await findDocs(ora, swaps(num))).filter(h => !h.cancelled);
          add(`${n} ${num}`, 'WARN', `Not found in Oracle (sales, export, import or challan documents of the five Dorf Ketal units)${near.length ? `. Did you mean ${near.map(h => `${h.number} (${ou(h.orgId)})`).join(' or ')}?` : ': check the number'}`);
        }
      }
      // import / export reference
      const ref = l.importRef?.trim(); const type = String(l.importRefType ?? '').toUpperCase();
      if (ref) {
        if (type === 'SHIPMENT' || type === 'CONSIGNMENT') {
          const hits = await findDocs(ora, [norm(ref)]);
          const ship = hits.filter(h => h.kind === 'SHIPMENT');
          if (ship.length) { shipmentFound = true; add(`${n} shipment ${ref}`, 'PASS', ship.map(say).join('; ')); }
          else if (type === 'SHIPMENT' && related) {
            const near = (await findDocs(ora, swaps(ref))).filter(h => h.kind === 'SHIPMENT');
            add(`${n} shipment ${ref}`, 'WARN', `Import shipment not found in Oracle${near.length ? `. Did you mean ${near.map(h => `${h.number} (${ou(h.orgId)})`).join(' or ')}?` : ''}`);
          }
        } else if (['BL', 'AWB', 'SB'].includes(type)) {
          const r = await findByShipRef(ora, type as any, [ref]);
          if (r.imports.length && !shipmentFound) {
            shipmentFound = true;
            add(`${n} ${type} ${ref}`, 'WARN', `Found from the ${type}: import shipment ${[...new Set(r.imports.map((x: any) => `${x.shipment_no} (${ou(Number(x.org_id))})`))].join(', ')} – please confirm it is this shipment`);
          } else if (r.exports.length) {
            const inv = [...new Set<string>(r.exports.map((x: any) => String(x.custom_invoice_no)))];
            const other = customFound.length && !inv.some(i => customFound.includes(i));
            add(`${n} ${type} ${ref}`, other ? 'WARN' : 'PASS', other ? `${type} ${ref} belongs to ${inv.join(', ')}, not to ${customFound.join(', ')}: check the references`
              : `${type} of Dorf Ketal custom invoice ${inv.join(', ')}${customFound.length ? '' : ' – found from the ' + type + ', please confirm'}`);
          } else if (related && !(type === 'SB' && customFound.length))
            add(`${n} ${type} ${ref}`, 'WARN', `${type} not found in Oracle${type === 'SB' ? ' (shipping bills are entered a few days after the export invoice)' : ''}`);
        }
      }
      // S1: no shipment number but a container -> the shipment behind it; export: the custom invoice behind it
      const cont = String(l.containerNo ?? '').split(/[,;\s]+/).map(norm).filter(c => /^[A-Z]{4}\d{7}$/.test(c));
      if (cont.length && !shipmentFound) {
        const r = await findByShipRef(ora, 'CONTAINER', cont);
        if (r.imports.length)
          add(`${n} container`, 'WARN', `Found from container ${[...new Set(r.imports.map((x: any) => x.ref_no))].join(', ')}: import shipment ${[...new Set(r.imports.map((x: any) => `${x.shipment_no} (${ou(Number(x.org_id))})`))].join(', ')} – please confirm it is this shipment`);
        else if (r.exports.length && !customFound.length)
          add(`${n} container`, 'WARN', `Found from the container: Dorf Ketal custom invoice ${[...new Set(r.exports.map((x: any) => x.custom_invoice_no))].join(', ')} – please confirm and enter it as the sales document`);
      }
    }
  } catch (e: any) {
    add('Oracle lookup', 'WARN', `The Dorf Ketal references could not be checked in Oracle now (${String(e.message).slice(0, 80)}); AP checks them`);
  }
  return out;
}

/** L1 (AP only): expected cost in LCM for the bill's DK documents and this supplier (Oracle vendor). */
export async function lcmFor(ora: OracleSource, vendorId: number | null, lines: { lineNo: number; salesDocNo?: string | null; taxable: number }[]) {
  const out: { lineNo: number; docs: string[]; expected: { type: string; amount: number }[]; expectedTotal: number; billed: number; diff: number; otherVendors: number }[] = [];
  for (const l of lines) {
    const docs = splitNumbers(l.salesDocNo); if (!docs.length) continue;
    const v = inList(docs.flatMap(variants), 'd');
    const rows = await sel(ora, `SELECT vendor_id, expense_type, SUM(amount_inr) AS amount FROM apps.xxdk_ap_portal_lcm_exp_v
                                    WHERE (UPPER(custom_invoice_no) IN (${v.sql}) OR UPPER(gst_invoice_no) IN (${v.sql})) AND org_id IN (722, 102, 1193, 1499, 1801)
                                    GROUP BY vendor_id, expense_type`, v.binds);
    if (!rows.length) continue;
    const mine = rows.filter(r => vendorId != null && Number(r.vendor_id) === vendorId);
    const expected = mine.map(r => ({ type: String(r.expense_type ?? '(no type)'), amount: Math.round(Number(r.amount) * 100) / 100 }));
    const expectedTotal = Math.round(expected.reduce((a, b) => a + b.amount, 0) * 100) / 100;
    out.push({ lineNo: l.lineNo, docs, expected, expectedTotal, billed: l.taxable, diff: Math.round((l.taxable - expectedTotal) * 100) / 100,
      otherVendors: rows.filter(r => !mine.includes(r)).length });
  }
  return out;
}

/** L2: the LCM expense types of this supplier for the bill's DK documents. */
export async function lcmExpenseTypes(vendorId: number | null, docNumbers: string[]): Promise<string[]> {
  if (!vendorId || !docNumbers.length || !oracleConfigured()) return [];
  const ora = await oracle();
  const v = inList(docNumbers.flatMap(variants), 'd');
  return (await sel(ora, `SELECT DISTINCT expense_type FROM apps.xxdk_ap_portal_lcm_exp_v WHERE vendor_id = :vid
                             AND (UPPER(custom_invoice_no) IN (${v.sql}) OR UPPER(gst_invoice_no) IN (${v.sql})) AND org_id IN (722, 102, 1193, 1499, 1801)`,
    { ...v.binds, vid: vendorId })).map(r => String(r.expense_type)).filter(Boolean);
}

/** L2: does a matrix expense type correspond to an LCM expense type? Setting lcm_matrix_map (Masters › Settings) first, then the names. */
export function matchesLcm(matrixType: string, lcmTypes: string[], map: Record<string, string[] | string> = {}): boolean {
  const k = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
  return lcmTypes.some(t => {
    const mapped = Object.entries(map).find(([key]) => k(key) === k(t))?.[1];
    if (mapped) return (Array.isArray(mapped) ? mapped : [mapped]).some(m => k(m) === k(matrixType));
    return k(t) === k(matrixType);
  });
}
