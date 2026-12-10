// v48 (Decision Log 3.83 - 3.90, Mitesh 08-Dec 23:47 "finalized"): PO page Revisions tab.
//   Every approved revision of a PO and what changed in it against the revision before, from Oracle's PO archive
//   (views v1.38: V57 header, V58 lines, V59 shipments). Oracle archives a line / shipment only in the revision that
//   changed it (PO_REVHIST_PRECHECK RH2), so revision N = each line's and shipment's newest archived row at or before N.
//   Read for ONE PO by po_header_id (RH4: a scan by date takes 1 min 32 s) and kept in po_rev_cache until the PO's
//   approved revision changes. The buyer's change summary is not used (filled on 12 of 3,420 revisions, RH3).
//   GST of earlier revisions: Oracle keeps no archive of PO tax lines (PO_ARCHIVE_PRECHECK AR3) - FOR TAX TEAM REVIEW.
import { pool } from '../db.js';
import type { OracleSource, Row } from './oracle.js';

export type RevChange = { where: string; what: string; before: string | null; after: string | null };
export type Revision = { revision: number; approvedOn: string | null; revisedOn: string | null; lines: number; changes: RevChange[]; summary: string };
export type ArchiveRows = { hdr: Row[]; lines: Row[]; ships: Row[] };

const num = (x: unknown) => (x === null || x === undefined || x === '' ? 0 : Number(x));
const iso = (d: unknown) => (d ? (d instanceof Date ? new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10) : String(d).slice(0, 10)) : null);
const dmy = (d: unknown) => { const x = iso(d); return x ? `${x.slice(8, 10)}-${x.slice(5, 7)}-${x.slice(0, 4)}` : null; };
const qty = (x: unknown) => (x == null ? null : num(x).toLocaleString('en-IN', { maximumFractionDigits: 4 }));
const money = (x: unknown) => (x == null ? null : num(x).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 5 }));
const txt = (x: unknown) => (x == null || x === '' ? null : String(x));

/** The rows of `rows` (one per id per changed revision) as they stood at revision n: the newest row at or before n per id. */
function stateAt(rows: Row[], idKey: string, n: number): Map<number, Row> {
  const out = new Map<number, Row>();
  for (const r of rows) {
    const rev = num(r.revision_num); if (rev > n) continue;
    const id = num(r[idKey]); const cur = out.get(id);
    if (!cur || num(cur.revision_num) < rev) out.set(id, r);
  }
  return out;
}

const LABEL: Record<string, string> = {
  'Payment terms': 'payment terms', Freight: 'freight', FOB: 'FOB', Carrier: 'carrier', 'Ship-to': 'ship-to', 'Note to supplier': 'note to supplier', Currency: 'currency',
  'Line added': 'line added', 'Line cancelled': 'line cancelled', Item: 'item', Rate: 'rate', UOM: 'UOM', 'Line note': 'line note',
  'Shipment added': 'shipment added', 'Shipment cancelled': 'shipment cancelled', Quantity: 'quantity', 'Quantity cancelled': 'quantity cancelled',
  'Need-by date': 'date', 'Promised date': 'date', 'Shipment price': 'rate',
};
function summarise(changes: RevChange[]): string {
  if (!changes.length) return 'No change in the fields the portal shows';
  const counts = new Map<string, number>();
  for (const c of changes) { const l = LABEL[c.what] ?? c.what.toLowerCase(); counts.set(l, (counts.get(l) ?? 0) + 1); }
  const parts = [...counts].map(([l, n]) => (n > 1 && /added|cancelled/.test(l) ? `${n} ${l.replace('line ', 'lines ').replace('shipment ', 'shipments ')}` : n > 1 ? `${l} (${n})` : l));
  return `${changes.length} change${changes.length > 1 ? 's' : ''} – ${parts.join(', ')}`;
}

/** Every approved revision, newest first, with its changes against the revision before (revision 0 = the original PO). */
export function buildRevisions(a: ArchiveRows, upTo: number | null = null): Revision[] {
  const hdrs = [...a.hdr].filter(h => upTo == null || num(h.revision_num) <= upTo).sort((x, y) => num(x.revision_num) - num(y.revision_num));
  const out: Revision[] = [];
  let prev: { h: Row; lines: Map<number, Row>; ships: Map<number, Row> } | null = null;
  for (const h of hdrs) {
    const n = num(h.revision_num);
    const lines = stateAt(a.lines, 'po_line_id', n), ships = stateAt(a.ships, 'line_location_id', n);
    const changes: RevChange[] = [];
    if (prev) {
      const cmpH = (what: string, b: unknown, c: unknown) => { const x = txt(b), y = txt(c); if (x !== y) changes.push({ where: 'Header', what, before: x, after: y }); };
      cmpH('Payment terms', prev.h.terms_name, h.terms_name); cmpH('Freight', prev.h.freight_terms, h.freight_terms); cmpH('FOB', prev.h.fob, h.fob);
      cmpH('Carrier', prev.h.carrier, h.carrier); cmpH('Ship-to', prev.h.ship_to_location, h.ship_to_location); cmpH('Currency', prev.h.currency_code, h.currency_code);
      cmpH('Note to supplier', prev.h.po_note_to_vendor, h.po_note_to_vendor);
      const lineNum = (id: number) => num(lines.get(id)?.line_num ?? prev!.lines.get(id)?.line_num);
      for (const [id, l] of [...lines].sort((x, y) => num(x[1].line_num) - num(y[1].line_num))) {
        const p = prev.lines.get(id); const where = `Line ${num(l.line_num)}`;
        if (!p) { changes.push({ where, what: 'Line added', before: null, after: [txt(l.item_description), l.quantity != null ? `${qty(l.quantity)} ${l.unit_meas_lookup_code ?? ''}`.trim() : null, l.unit_price != null ? `₹ ${money(l.unit_price)}` : null].filter(Boolean).join(' · ') }); continue; }
        if (l.cancel_flag === 'Y' && p.cancel_flag !== 'Y') { changes.push({ where, what: 'Line cancelled', before: 'open', after: 'cancelled' }); continue; }
        const cmp = (what: string, b: string | null, c: string | null) => { if (b !== c) changes.push({ where, what, before: b, after: c }); };
        cmp('Item', txt(p.item_description), txt(l.item_description));
        cmp('Rate', money(p.unit_price), money(l.unit_price));
        cmp('UOM', txt(p.unit_meas_lookup_code), txt(l.unit_meas_lookup_code));
        cmp('Line note', txt(p.line_note_to_vendor), txt(l.line_note_to_vendor));
      }
      for (const [id, s] of [...ships].sort((x, y) => lineNum(num(x[1].po_line_id)) - lineNum(num(y[1].po_line_id)) || num(x[1].shipment_num) - num(y[1].shipment_num))) {
        const p = prev.ships.get(id); const where = `Line ${lineNum(num(s.po_line_id))} · ship ${num(s.shipment_num)}`;
        if (!p) { if (prev.lines.has(num(s.po_line_id))) changes.push({ where, what: 'Shipment added', before: null, after: [qty(s.quantity), dmy(s.need_by_date) ? `need-by ${dmy(s.need_by_date)}` : null].filter(Boolean).join(' · ') }); continue; }
        if (s.cancel_flag === 'Y' && p.cancel_flag !== 'Y') { if (!(lines.get(num(s.po_line_id))?.cancel_flag === 'Y' && prev.lines.get(num(s.po_line_id))?.cancel_flag !== 'Y')) changes.push({ where, what: 'Shipment cancelled', before: 'open', after: 'cancelled' }); continue; }
        const cmp = (what: string, b: string | null, c: string | null) => { if (b !== c) changes.push({ where, what, before: b, after: c }); };
        cmp('Quantity', qty(p.quantity), qty(s.quantity));
        cmp('Quantity cancelled', num(p.quantity_cancelled) ? qty(p.quantity_cancelled) : null, num(s.quantity_cancelled) ? qty(s.quantity_cancelled) : null);
        // the shipment price follows the line rate: shown only when it moved on its own
        const lp = lines.get(num(s.po_line_id)), lpp = prev.lines.get(num(s.po_line_id));
        if (money(lp?.unit_price) === money(lpp?.unit_price)) cmp('Shipment price', money(p.price_override), money(s.price_override));
        cmp('Need-by date', dmy(p.need_by_date), dmy(s.need_by_date));
        cmp('Promised date', dmy(p.promised_date), dmy(s.promised_date));
        cmp('Ship-to', txt(p.ship_to_location), txt(s.ship_to_location));
      }
    }
    const live = [...lines.values()].filter(l => l.cancel_flag !== 'Y').length;
    out.push({ revision: n, approvedOn: iso(h.approved_date), revisedOn: n === 0 ? null : iso(h.revised_date), lines: live, changes,
      summary: prev ? summarise(changes) : `Original PO – ${live} line${live === 1 ? '' : 's'}` });
    prev = { h, lines, ships };
  }
  return out.reverse();
}

/** The archive rows of one PO: from po_rev_cache while its approved revision is the same, else from Oracle (views v1.38). */
export async function archiveRows(ora: OracleSource, orgId: number, poHeaderId: number, approvedRev: number): Promise<ArchiveRows> {
  const c = (await pool.query(`SELECT data FROM po_rev_cache WHERE po_header_id=$1 AND org_id=$2 AND approved_revision=$3`, [poHeaderId, orgId, approvedRev])).rows[0];
  if (c) return c.data as ArchiveRows;
  const b = { o: orgId, p: poHeaderId };
  let data: ArchiveRows;
  try {
    data = {
      hdr: await ora.select(`SELECT * FROM apps.xxdk_ap_portal_po_rev_hdr_v WHERE org_id = :o AND po_header_id = :p`, b),
      lines: await ora.select(`SELECT * FROM apps.xxdk_ap_portal_po_rev_line_v WHERE org_id = :o AND po_header_id = :p`, b),
      ships: await ora.select(`SELECT * FROM apps.xxdk_ap_portal_po_rev_ship_v WHERE org_id = :o AND po_header_id = :p`, b),
    };
  } catch (e) {
    if (/ORA-00942|ORA-04063/.test(String((e as Error).message))) throw Object.assign(new Error('Revision history needs Oracle views v1.38 (V57 - V59)'), { statusCode: 503 });
    throw e;
  }
  // dates as the India-time day (yyyy-mm-dd), so the cache returns the same days Oracle showed
  const plain = (rows: Row[]) => rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? iso(v) : v])));
  data = { hdr: plain(data.hdr), lines: plain(data.lines), ships: plain(data.ships) };
  await pool.query(`INSERT INTO po_rev_cache(po_header_id, org_id, approved_revision, data) VALUES ($1,$2,$3,$4)
                    ON CONFLICT (po_header_id) DO UPDATE SET org_id=EXCLUDED.org_id, approved_revision=EXCLUDED.approved_revision, data=EXCLUDED.data, read_at=now()`,
    [poHeaderId, orgId, approvedRev, JSON.stringify(data)]);
  return data;
}
