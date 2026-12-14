// v46g point 7 (Mitesh 01-Dec, Decision Log 3.36): the portal's copy of the Oracle data its screens read.
// - Tables mx.<view> in the portal's Postgres, one per XXDK_AP_PORTAL_* view, built from the view's own columns.
// - Every 15 minutes only what changed is taken again: POs from V50 (indexed dates only), suppliers from V51, DK documents
//   by their document date (last few days), lot QC status for POs with a bill waiting for QC, ERS invoices by invoice id.
// - First full load once at night per OU; full re-check every Sunday night (rows deleted in Oracle go).
// - One Oracle connection, one OU at a time; a run is skipped while the previous one is still going; each OU's time is
//   recorded and shown on Admin › Oracle connection (red, and e-mailed to Admin, over warnMinutes).
// - Reads: mirrored(ora) answers a SELECT on copied views from the copy once that part is loaded and current,
//   otherwise (and on any error) from Oracle itself. Package calls always go to Oracle.
import type { Q } from '../db.js';
import { pool, tx } from '../db.js';
import type { OracleSource, Row } from './oracle.js';
import { audit } from './audit.js';
import { OPEN_BILL, openBillPos, poMonths, tooOld } from './poAge.js';

export const ORGS = [722, 102, 1193, 1499, 1801];
type Group = 'PO' | 'SUP' | 'DOC' | 'REF';
type Key = { kind: 'po' } | { kind: 'col'; col: string } | { kind: 'all' };
/** view → group, and how its rows are keyed for a partial reload */
export const VIEWS: Record<string, { g: Group; key: Key; date?: string; liveOnEmpty?: boolean }> = {
  po_v: { g: 'PO', key: { kind: 'po' } }, grn_v: { g: 'PO', key: { kind: 'po' } }, grn_lot_v: { g: 'PO', key: { kind: 'po' } },
  gate_v: { g: 'PO', key: { kind: 'po' } }, po_hdr_v: { g: 'PO', key: { kind: 'po' } }, po_tot_v: { g: 'PO', key: { kind: 'po' } },
  po_party_v: { g: 'PO', key: { kind: 'po' } }, po_people_v: { g: 'PO', key: { kind: 'po' } }, po_appr_v: { g: 'PO', key: { kind: 'po' } },
  ers_v: { g: 'PO', key: { kind: 'col', col: 'shipment_header_id' } }, rtv_dm_v: { g: 'PO', key: { kind: 'col', col: 'shipment_header_id' } },
  grn_taxinv_v: { g: 'PO', key: { kind: 'col', col: 'receipt_num' } },
  sup_v: { g: 'SUP', key: { kind: 'col', col: 'vendor_id' } }, sup_bank_v: { g: 'SUP', key: { kind: 'col', col: 'vendor_id' } },
  site_tol_v: { g: 'SUP', key: { kind: 'col', col: 'vendor_id' } },
  sales_doc_v: { g: 'DOC', key: { kind: 'all' }, date: 'doc_date', liveOnEmpty: true },
  imp_ship_v: { g: 'DOC', key: { kind: 'all' }, date: 'shipment_date', liveOnEmpty: true },
  imp_ship_ref_v: { g: 'DOC', key: { kind: 'col', col: 'shipment_no' }, liveOnEmpty: true },
  exp_ship_ref_v: { g: 'DOC', key: { kind: 'all' }, date: 'invoice_date', liveOnEmpty: true },
  osp_challan_v: { g: 'DOC', key: { kind: 'all' }, date: 'challan_date', liveOnEmpty: true },
  lcm_exp_v: { g: 'DOC', key: { kind: 'all' }, date: 'creation_date', liveOnEmpty: true },
  location_v: { g: 'REF', key: { kind: 'all' } }, person_v: { g: 'REF', key: { kind: 'all' } },
  po_buyer_v: { g: 'REF', key: { kind: 'all' } }, bank_branch_v: { g: 'REF', key: { kind: 'all' } },
};
const PO_VIEWS = Object.keys(VIEWS).filter(v => VIEWS[v].g === 'PO' && VIEWS[v].key.kind === 'po');
const INDEX: Record<string, string[][]> = {
  po_v: [['org_id', 'po_header_id'], ['org_id', 'vendor_id']], grn_v: [['org_id', 'po_header_id'], ['org_id', 'shipment_header_id']],
  grn_lot_v: [['org_id', 'po_header_id']], gate_v: [['org_id', 'po_header_id']], po_hdr_v: [['org_id', 'po_header_id'], ['org_id', 'vendor_id']],
  po_tot_v: [['org_id', 'po_header_id']], po_party_v: [['org_id', 'po_header_id']], po_people_v: [['person_id'], ['org_id', 'po_header_id']],
  po_appr_v: [['org_id', 'po_header_id'], ['line_location_id']], ers_v: [['org_id', 'shipment_header_id'], ['org_id', 'invoice_date']],
  rtv_dm_v: [['org_id', 'shipment_header_id']], grn_taxinv_v: [['org_id', 'receipt_num']],
  sup_v: [['vendor_id'], ['supplier_number'], ['pan'], ['gstin'], ['vendor_site_id']], sup_bank_v: [['vendor_id'], ['account_hash'], ['ifsc']],
  site_tol_v: [['vendor_site_id']], sales_doc_v: [['org_id', 'doc_number']], imp_ship_v: [['org_id', 'shipment_no']],
  imp_ship_ref_v: [['ref_no'], ['org_id', 'shipment_no']], exp_ship_ref_v: [['ref_no'], ['org_id', 'custom_invoice_no']],
  osp_challan_v: [['org_id', 'challan_no']], lcm_exp_v: [['org_id', 'custom_invoice_no'], ['org_id', 'gst_invoice_no']],
  location_v: [['location_id']], person_v: [['employee_number'], ['person_id']], po_buyer_v: [['agent_id']], bank_branch_v: [['ifsc']],
};

export type CopyCfg = { enabled: boolean; minutes: number; lookbackMinutes: number; nightHour: number; weeklyDay: number; warnMinutes: number;
  poMonths: number; docMonths: number; docDays: number };
export async function copyCfg(db: Q): Promise<CopyCfg> {
  const v = ((await db.query(`SELECT value FROM setting WHERE key='oracle_copy'`)).rows[0]?.value ?? {}) as Partial<CopyCfg>;
  return { enabled: v.enabled !== false, minutes: Number(v.minutes ?? 15), lookbackMinutes: Number(v.lookbackMinutes ?? 5), nightHour: Number(v.nightHour ?? 1),
    weeklyDay: Number(v.weeklyDay ?? 0), warnMinutes: Number(v.warnMinutes ?? 10), poMonths: await poMonths(db), docMonths: Number(v.docMonths ?? 12),
    docDays: Number(v.docDays ?? 3) };
}

// ---------------------------------------------------------------- serving: which groups the copy answers for now
type State = { at: number; served: Set<Group> };
let state: State = { at: 0, served: new Set() };
export function resetCopyState() { state = { at: 0, served: new Set() }; }
async function served(): Promise<Set<Group>> {
  if (Date.now() - state.at < 30_000) return state.served;
  const s = new Set<Group>();
  try {
    const cfg = await copyCfg(pool);
    if (cfg.enabled) {
      const rows = (await pool.query(`SELECT grp, org_id, full_at, ok_at FROM mx_state`)).rows;
      const fresh = (g: Group) => {
        const need = g === 'SUP' || g === 'REF' ? [0] : ORGS;
        return need.every(o => { const r = rows.find(x => x.grp === g && Number(x.org_id) === o);
          // v48c1 (Decision Log 4.20, Mitesh 14-Dec 14:18 "can it check with the latest available loaded data"): once a part is
          // loaded, screens and checks read the copy whatever its age - no switch to live Oracle when the copy falls behind (that
          // switch froze the portal when Oracle stopped answering). How old it is shows in the banner (copyAge).
          return !!r?.full_at; });
      };
      for (const g of ['PO', 'SUP', 'DOC', 'REF'] as Group[]) if (fresh(g)) s.add(g);
    }
  } catch { /* migration not run yet: nothing served */ }
  state = { at: Date.now(), served: s };
  return s;
}

/** Oracle SQL of the portal (as written for the views) → Postgres on the copy. null = not translatable: ask Oracle. */
export function toPg(sql: string, binds: Record<string, unknown> = {}): { text: string; values: unknown[]; views: string[] } | null {
  const views: string[] = [];
  let s = sql.replace(/\bapps\.xxdk_ap_portal_(\w+)\b/gi, (_m, v: string) => { views.push(v.toLowerCase()); return `mx.${v.toLowerCase()}`; });
  if (!views.length || views.some(v => !VIEWS[v])) return null;
  let limit: number | null = null;
  const outer = /^\s*SELECT\s+\*\s+FROM\s*\(([\s\S]*)\)\s*WHERE\s+ROWNUM\s*<=\s*(\d+)\s*$/i.exec(s);
  if (outer) { s = outer[1]; limit = Number(outer[2]); }
  const rn = /\s+AND\s+ROWNUM\s*(<=|=)\s*(\d+)\s*$/i.exec(s);
  if (rn) { s = s.slice(0, rn.index); limit = Math.min(limit ?? Infinity, Number(rn[2])); }
  s = s.replace(/\bNVL\s*\(/gi, 'COALESCE(')
       .replace(/ADD_MONTHS\s*\(\s*TRUNC\s*\(\s*SYSDATE\s*\)\s*,\s*(-?\d+)\s*\)/gi, (_m, n) => `(current_date + interval '${Number(n)} months')`)
       .replace(/TO_DATE\s*\(\s*:(\w+)\s*,\s*'YYYY-MM-DD'\s*\)/gi, 'CAST(:$1 AS date)')
       .replace(/TRUNC\s*\(\s*SYSDATE\s*\)\s*-\s*:(\w+)/gi, '(current_date - CAST(:$1 AS int))')
       .replace(/TRUNC\s*\(\s*SYSDATE\s*\)/gi, 'current_date')
       .replace(/SYSDATE\s*\+\s*(\d+)/gi, (_m, n) => `(localtimestamp + interval '${Number(n)} days')`)
       .replace(/\bSYSDATE\b/gi, 'localtimestamp');
  if (/\b(ROWNUM|DECODE|TO_CHAR|TRUNC|TO_NUMBER|DUAL|CONNECT\s+BY|MINUS|LISTAGG|REGEXP_\w+|ADD_MONTHS|TO_DATE|NVL2)\b|\(\+\)/i.test(s)) return null;
  // named binds → $n, outside string literals
  const values: unknown[] = []; const pos = new Map<string, number>(); let out = ''; let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'") { const j = s.indexOf("'", i + 1); if (j < 0) return null; out += s.slice(i, j + 1); i = j + 1; continue; }
    if (ch === ':' && /[A-Za-z_]/.test(s[i + 1] ?? '') && s[i - 1] !== ':') {
      const m = /^[A-Za-z_]\w*/.exec(s.slice(i + 1))!; const name = m[0];
      if (!(name in binds)) return null;
      if (!pos.has(name)) { values.push(normBind(binds[name])); pos.set(name, values.length); }
      out += `$${pos.get(name)}`; i += 1 + name.length; continue;
    }
    out += ch; i++;
  }
  if (limit != null) out = `${out} LIMIT ${limit}`;
  return { text: out, values, views };
}
const pad = (n: number) => String(n).padStart(2, '0');
/** Oracle DATE values come back as local-time Dates: the copy keeps that wall time (timestamp without time zone). */
const wall = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
function normBind(v: unknown) { return v instanceof Date ? wall(v) : v; }

let warned = new Set<string>();
/** What the screens use (lib/oracle.ts oracle()). */
export function mirrored(live: OracleSource): OracleSource {
  return {
    async select(sql, binds = {}) {
      const t = toPg(sql, binds);
      if (t) {
        const sv = await served();
        if (t.views.every(v => sv.has(VIEWS[v].g))) {
          try {
            const rows = (await pool.query(t.text, t.values)).rows as Row[];
            if (rows.length || !t.views.some(v => VIEWS[v].liveOnEmpty)) return rows;
            // DK documents: a reference not in the copy (entered after the last run, or back-dated) is asked in Oracle once
          } catch (e) {
            const k = (e as Error).message.slice(0, 80);
            if (!warned.has(k)) { warned.add(k); console.warn(`[copy] read from Oracle instead: ${k} | ${t.text.slice(0, 200)}`); }
          }
        }
      }
      return live.select(sql, binds);
    },
    call: live.call?.bind(live),
    columns: live.columns?.bind(live),
  };
}

// ---------------------------------------------------------------- the copy tables
const ident = (c: string) => `"${c.replace(/"/g, '')}"`;
async function ensureTable(ora: OracleSource, view: string): Promise<string[]> {
  if (!ora.columns) throw new Error('Oracle source cannot describe columns');
  const cols = (await ora.columns(`SELECT * FROM apps.xxdk_ap_portal_${view}`)).filter(c => c.type !== 'blob');
  const pgType = (t: string) => t === 'number' ? 'float8' : t === 'date' ? 'timestamp' : 'text';
  await pool.query(`CREATE TABLE IF NOT EXISTS mx.${view} (${cols.map(c => `${ident(c.name)} ${pgType(c.type)}`).join(', ')})`);
  const have = new Set((await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='mx' AND table_name=$1`, [view])).rows.map(r => r.column_name));
  for (const c of cols) if (!have.has(c.name)) await pool.query(`ALTER TABLE mx.${view} ADD COLUMN ${ident(c.name)} ${pgType(c.type)}`);
  for (const ix of INDEX[view] ?? []) if (ix.every(c => cols.some(x => x.name === c)))
    await pool.query(`CREATE INDEX IF NOT EXISTS ${view}_${ix.join('_')}_ix ON mx.${view} (${ix.map(ident).join(', ')})`);
  return cols.map(c => c.name);
}
const tableCols = new Map<string, string[]>();
async function colsOf(ora: OracleSource, view: string) {
  if (!tableCols.has(view)) tableCols.set(view, await ensureTable(ora, view));
  return tableCols.get(view)!;
}
async function insertRows(c: Q, view: string, cols: string[], rows: Row[]) {
  for (let i = 0; i < rows.length; i += 2000) {
    const part = rows.slice(i, i + 2000).map(r => Object.fromEntries(cols.map(k => { const v = r[k]; return [k, v instanceof Date ? wall(v) : Buffer.isBuffer(v) ? null : v ?? null]; })));
    await c.query(`INSERT INTO mx.${view} (${cols.map(ident).join(', ')}) SELECT ${cols.map(ident).join(', ')} FROM json_populate_recordset(NULL::mx.${view}, $1::json)`, [JSON.stringify(part)]);
  }
}
const inList = (p: string, ids: (string | number)[]) => ({ sql: ids.map((_, i) => `:${p}${i}`).join(', '), binds: Object.fromEntries(ids.map((x, i) => [`${p}${i}`, x])) });
const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

/** Takes again everything of these POs (all PO views, then their receipts' ERS / RTV / tax invoices). Returns rows copied. */
export async function refreshPos(ora: OracleSource, org: number, ids: number[]): Promise<number> {
  let n = 0;
  for (const v of [...PO_VIEWS, 'ers_v', 'rtv_dm_v', 'grn_taxinv_v']) await colsOf(ora, v);
  for (const part of chunk([...new Set(ids)], 200)) {
    const l = inList('p', part); const got: Record<string, Row[]> = {};
    for (const v of PO_VIEWS) got[v] = await ora.select(`SELECT * FROM apps.xxdk_ap_portal_${v} WHERE org_id = :o AND po_header_id IN (${l.sql})`, { o: org, ...l.binds });
    // v46h: a PO older than po_months is not kept (a change in Oracle does not bring it back) unless a portal bill on it is open
    const months = await poMonths(pool); const keep = await openBillPos(pool, part);
    const old = new Set(got.po_hdr_v.filter(h => tooOld(h.po_date ?? h.approved_date, months) && !keep.has(Number(h.po_header_id))).map(h => Number(h.po_header_id)));
    if (old.size) for (const v of PO_VIEWS) got[v] = got[v].filter(r => !old.has(Number(r.po_header_id)));
    const shs = [...new Set(got.grn_v.map(r => Number(r.shipment_header_id)).filter(Boolean))];
    const rcpts = [...new Set(got.grn_v.map(r => String(r.receipt_num ?? '')).filter(Boolean))];
    const oldSh = (await pool.query(`SELECT DISTINCT shipment_header_id AS s, receipt_num AS r FROM mx.grn_v WHERE org_id=$1 AND po_header_id = ANY($2)`, [org, part])).rows;
    const allSh = [...new Set([...shs, ...oldSh.map(r => Number(r.s)).filter(Boolean)])];
    const allR = [...new Set([...rcpts, ...oldSh.map(r => String(r.r ?? '')).filter(Boolean)])];
    for (const [v, key, vals] of [['ers_v', 'shipment_header_id', shs], ['rtv_dm_v', 'shipment_header_id', shs], ['grn_taxinv_v', 'receipt_num', rcpts]] as const) {
      got[v] = [];
      for (const c of chunk(vals as (string | number)[], 500)) { const k = inList('k', c);
        got[v].push(...await ora.select(`SELECT * FROM apps.xxdk_ap_portal_${v} WHERE org_id = :o AND ${key} IN (${k.sql})`, { o: org, ...k.binds })); }
    }
    const cols: Record<string, string[]> = {};
    for (const v of Object.keys(got)) cols[v] = await colsOf(ora, v);
    await tx(async c => {
      for (const v of PO_VIEWS) { await c.query(`DELETE FROM mx.${v} WHERE org_id=$1 AND po_header_id = ANY($2)`, [org, part]); await insertRows(c, v, cols[v], got[v]); n += got[v].length; }
      await c.query(`DELETE FROM mx.ers_v WHERE org_id=$1 AND shipment_header_id = ANY($2)`, [org, allSh]);
      await c.query(`DELETE FROM mx.rtv_dm_v WHERE org_id=$1 AND shipment_header_id = ANY($2)`, [org, allSh]);
      await c.query(`DELETE FROM mx.grn_taxinv_v WHERE org_id=$1 AND receipt_num = ANY($2)`, [org, allR]);
      for (const v of ['ers_v', 'rtv_dm_v', 'grn_taxinv_v']) { await insertRows(c, v, cols[v], got[v]); n += got[v].length; }
    });
  }
  return n;
}

async function refreshSuppliers(ora: OracleSource, vendorIds: number[] | null): Promise<number> {
  let n = 0;
  const views = ['sup_v', 'sup_bank_v', 'site_tol_v'];
  const cols: Record<string, string[]> = {}; for (const v of views) cols[v] = await colsOf(ora, v);
  if (!vendorIds) {           // all
    const got: Record<string, Row[]> = {};
    for (const v of views) got[v] = await ora.select(`SELECT * FROM apps.xxdk_ap_portal_${v}`);
    await tx(async c => { for (const v of views) { await c.query(`DELETE FROM mx.${v}`); await insertRows(c, v, cols[v], got[v]); n += got[v].length; } });
    return n;
  }
  for (const part of chunk([...new Set(vendorIds)], 500)) {
    const l = inList('v', part); const got: Record<string, Row[]> = {};
    for (const v of views) got[v] = await ora.select(`SELECT * FROM apps.xxdk_ap_portal_${v} WHERE vendor_id IN (${l.sql})`, l.binds);
    await tx(async c => { for (const v of views) { await c.query(`DELETE FROM mx.${v} WHERE vendor_id = ANY($1)`, [part]); await insertRows(c, v, cols[v], got[v]); n += got[v].length; } });
  }
  return n;
}

/** DK documents of one OU: all of the last docMonths (full), or those dated in the last docDays (each run). */
async function refreshDocs(ora: OracleSource, org: number, full: boolean, cfg: CopyCfg): Promise<number> {
  let n = 0;
  const since = full ? `ADD_MONTHS(TRUNC(SYSDATE), -${cfg.docMonths})` : `TRUNC(SYSDATE) - ${cfg.docDays}`;
  const pgSince = full ? `current_date - interval '${cfg.docMonths} months'` : `current_date - ${cfg.docDays}`;
  for (const v of ['sales_doc_v', 'imp_ship_v', 'exp_ship_ref_v', 'osp_challan_v', 'lcm_exp_v']) {
    const d = VIEWS[v].date!; const cols = await colsOf(ora, v);
    const rows = await ora.select(`SELECT * FROM apps.xxdk_ap_portal_${v} WHERE org_id = :o AND ${d} >= ${since}`, { o: org });
    await tx(async c => {
      if (full) await c.query(`DELETE FROM mx.${v} WHERE org_id=$1`, [org]);
      else await c.query(`DELETE FROM mx.${v} WHERE org_id=$1 AND ${ident(d)} >= ${pgSince}`, [org]);
      await insertRows(c, v, cols, rows);
    });
    n += rows.length;
    if (v === 'imp_ship_v') {          // references (BL / AWB / container) of these shipments
      const cols2 = await colsOf(ora, 'imp_ship_ref_v');
      const nos = [...new Set(rows.map(r => String(r.shipment_no ?? '')).filter(Boolean))];
      const refs: Row[] = [];
      for (const c of chunk(nos, 500)) { const l = inList('s', c);
        refs.push(...await ora.select(`SELECT * FROM apps.xxdk_ap_portal_imp_ship_ref_v WHERE org_id = :o AND shipment_no IN (${l.sql})`, { o: org, ...l.binds })); }
      await tx(async c => {
        if (full) await c.query(`DELETE FROM mx.imp_ship_ref_v WHERE org_id=$1`, [org]);
        else await c.query(`DELETE FROM mx.imp_ship_ref_v WHERE org_id=$1 AND shipment_no = ANY($2)`, [org, nos]);
        await insertRows(c, 'imp_ship_ref_v', cols2, refs);
      });
      n += refs.length;
    }
  }
  return n;
}

async function refreshRef(ora: OracleSource): Promise<number> {
  let n = 0;
  for (const v of ['location_v', 'person_v', 'po_buyer_v', 'bank_branch_v']) {
    const cols = await colsOf(ora, v);
    const rows = await ora.select(`SELECT * FROM apps.xxdk_ap_portal_${v}`);
    await tx(async c => { await c.query(`DELETE FROM mx.${v}`); await insertRows(c, v, cols, rows); });
    n += rows.length;
  }
  return n;
}

// ---------------------------------------------------------------- runs
async function oracleNow(ora: OracleSource): Promise<Date> {
  return (await ora.select(`SELECT SYSDATE AS now FROM dual`))[0].now as Date;
}
async function hasView(ora: OracleSource, v: string) {
  try { await ora.select(`SELECT 1 AS x FROM apps.xxdk_ap_portal_${v} WHERE 1 = 0`); return true; } catch { return false; }
}
async function setState(g: Group, org: number, f: Record<string, unknown>) {
  const keys = Object.keys(f);
  await pool.query(`INSERT INTO mx_state(grp, org_id, ${keys.join(', ')}) VALUES ($1, $2, ${keys.map((_, i) => `$${i + 3}`).join(', ')})
                    ON CONFLICT (grp, org_id) DO UPDATE SET ${keys.map(k => `${k}=EXCLUDED.${k}`).join(', ')}`, [g, org, ...Object.values(f)]);
}
async function stateOf(g: Group, org: number) {
  return (await pool.query(`SELECT * FROM mx_state WHERE grp=$1 AND org_id=$2`, [g, org])).rows[0] ?? null;
}
async function logRun(kind: string, org: number, started: number, rows: number, error: string | null) {
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  await pool.query(`INSERT INTO mx_run(kind, org_id, started_at, seconds, rows_copied, error) VALUES ($1,$2,$3,$4,$5,$6)`,
    [kind, org, new Date(started), seconds, rows, error]);
  return seconds;
}

/** Full load (first, nightly REF, Sunday re-check) of one OU's POs and DK documents, or of the suppliers / reference lists (org 0). */
export async function fullLoad(ora: OracleSource, org: number, cfg: CopyCfg): Promise<{ rows: number; seconds: number }> {
  const t0 = Date.now(); let rows = 0; let error: string | null = null;
  try {
    const hw = await oracleNow(ora);
    if (org === 0) {
      rows += await refreshSuppliers(ora, null); await setState('SUP', 0, { full_at: new Date(), ok_at: new Date(), hw });
      rows += await refreshRef(ora); await setState('REF', 0, { full_at: new Date(), ok_at: new Date(), hw });
    } else {
      // v46h: POs of the last po_months (PO date), open or not; older ones only while a portal bill on them is open
      const ids = [...new Set([...(await ora.select(`SELECT po_header_id FROM apps.xxdk_ap_portal_po_hdr_v WHERE org_id = :o
                                       AND po_date >= ADD_MONTHS(TRUNC(SYSDATE), -${cfg.poMonths})`, { o: org })).map(r => Number(r.po_header_id)),
        ...(await pool.query(`SELECT DISTINCT po_header_id FROM invoice WHERE org_id=$1 AND po_header_id IS NOT NULL AND status IN ${OPEN_BILL}`, [org])).rows.map(r => Number(r.po_header_id))])];
      rows += await refreshPos(ora, org, ids);
      for (const v of PO_VIEWS) { await colsOf(ora, v); await pool.query(`DELETE FROM mx.${v} WHERE org_id=$1 AND NOT (po_header_id = ANY($2))`, [org, ids]); }
      const ersHw = (await pool.query(`SELECT max(invoice_id) AS m FROM mx.ers_v WHERE org_id=$1`, [org])).rows[0]?.m;
      await setState('PO', org, { full_at: new Date(), ok_at: new Date(), hw, ers_id: ersHw ?? 0 });
      rows += await refreshDocs(ora, org, true, cfg); await setState('DOC', org, { full_at: new Date(), ok_at: new Date(), hw });
    }
  } catch (e) { error = (e as Error).message.slice(0, 500); }
  const seconds = await logRun('FULL', org, t0, rows, error);
  if (error) throw new Error(error);
  return { rows, seconds };
}

/** One 15-minute run for one OU (POs, DK documents) or org 0 (suppliers). */
export async function incremental(ora: OracleSource, org: number, cfg: CopyCfg): Promise<{ rows: number; seconds: number; pos?: number }> {
  const t0 = Date.now(); let rows = 0; let error: string | null = null; let pos = 0;
  try {
    const hw = await oracleNow(ora);
    if (org === 0) {
      const s = await stateOf('SUP', 0);
      if (s?.full_at && await hasView(ora, 'sup_chg_v')) {
        const since = new Date(new Date(s.hw).getTime() - cfg.lookbackMinutes * 60_000);
        const ids = (await ora.select(`SELECT DISTINCT vendor_id FROM apps.xxdk_ap_portal_sup_chg_v WHERE changed_at > :s`, { s: since })).map(r => Number(r.vendor_id));
        if (ids.length) rows += await refreshSuppliers(ora, ids);
        await setState('SUP', 0, { ok_at: new Date(), hw });
      }
    } else {
      const s = await stateOf('PO', org);
      if (s?.full_at && await hasView(ora, 'po_chg_v')) {
        const since = new Date(new Date(s.hw).getTime() - cfg.lookbackMinutes * 60_000);
        const ids = new Set((await ora.select(`SELECT DISTINCT po_header_id FROM apps.xxdk_ap_portal_po_chg_v WHERE org_id = :o AND changed_at > :s`, { o: org, s: since }))
          .map(r => Number(r.po_header_id)));
        // new ERS / RTV invoices: by invoice id above the last seen (its own index), not by date
        const ers = await ora.select(`SELECT DISTINCT r.po_header_id FROM apps.xxdk_ap_portal_ers_v e JOIN apps.xxdk_ap_portal_grn_v r ON r.org_id = e.org_id AND r.shipment_header_id = e.shipment_header_id
                                       WHERE e.org_id = :o AND e.invoice_id > :i`, { o: org, i: Number(s.ers_id ?? 0) }).catch(() => [] as Row[]);
        for (const r of ers) if (Number.isFinite(Number(r.po_header_id))) ids.add(Number(r.po_header_id));
        // lot QC status: POs with a portal bill waiting for quality
        for (const r of (await pool.query(`SELECT DISTINCT i.po_header_id FROM invoice i WHERE i.org_id=$1 AND i.kind='PO' AND i.po_header_id IS NOT NULL
                                             AND i.status NOT IN ('IN_ORACLE','REJECTED','CANCELLED','DRAFT')
                                             AND EXISTS (SELECT 1 FROM po_check c WHERE c.invoice_id=i.id AND c.active AND c.code='QC' AND c.actual='WAIT')`, [org]).catch(() => ({ rows: [] as Row[] }))).rows)
          ids.add(Number(r.po_header_id));
        if (ids.size) rows += await refreshPos(ora, org, [...ids]);
        pos = ids.size;
        const ersHw = (await pool.query(`SELECT max(invoice_id) AS m FROM mx.ers_v WHERE org_id=$1`, [org])).rows[0]?.m;
        await setState('PO', org, { ok_at: new Date(), hw, ers_id: ersHw ?? s.ers_id ?? 0 });
      }
      const d = await stateOf('DOC', org);
      if (d?.full_at) { rows += await refreshDocs(ora, org, false, cfg); await setState('DOC', org, { ok_at: new Date(), hw }); }
    }
  } catch (e) { error = (e as Error).message.slice(0, 500); }
  const seconds = await logRun('CHANGES', org, t0, rows, error);
  if (error) throw new Error(error);
  return { rows, seconds, pos };
}

// ---------------------------------------------------------------- the job (lib index.ts, every minute)
let running = false;
let lastIncAt = 0;
let forceFull = false;
export const copyRunning = () => running;
/** Admin › Oracle connection: "Full load now" (TEST / first load outside the night). */
export function requestFullLoad() { forceFull = true; }
const ist = () => { const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', weekday: 'short', hour12: false }).formatToParts(new Date());
  return { hour: Number(p.find(x => x.type === 'hour')?.value ?? 0) % 24, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.find(x => x.type === 'weekday')?.value ?? '') }; };

export async function copyTick(ora: OracleSource, mail: (subject: string, body: string) => Promise<void>, log: (m: string) => void): Promise<string> {
  const cfg = await copyCfg(pool);
  if (!cfg.enabled) return 'disabled';
  if (running) { await pool.query(`INSERT INTO mx_run(kind, org_id, started_at, seconds, rows_copied, error) VALUES ('SKIPPED', 0, now(), 0, 0, 'Previous run still going')`); return 'skipped'; }
  running = true;
  try {
    const { hour, dow } = ist();
    const night = hour === cfg.nightHour;
    const states = (await pool.query(`SELECT * FROM mx_state`)).rows;
    const st = (g: Group, o: number) => states.find(r => r.grp === g && Number(r.org_id) === o);
    const day = 86_400_000;
    const slow: string[] = [];
    const did: string[] = [];
    // full loads: first load at night (or asked by Admin), REF every night, Sunday night re-check of everything
    for (const o of [0, ...ORGS]) {
      const s = o === 0 ? st('SUP', 0) : st('PO', o);
      const age = s?.full_at ? Date.now() - new Date(s.full_at).getTime() : Infinity;
      const due = forceFull ? age > 60 * 60_000
        : night && (age === Infinity || (dow === cfg.weeklyDay && age > 2 * day) || (o === 0 && age > 20 * 3_600_000));
      if (!due) continue;
      try { const r = await fullLoad(ora, o, cfg); did.push(`full ${o || 'suppliers'} ${r.rows} rows ${r.seconds}s`); if (r.seconds > cfg.warnMinutes * 60) slow.push(`${o || 'suppliers'} full load ${Math.round(r.seconds / 60)} min`); }
      catch (e) { log(`[copy] full load ${o} failed: ${(e as Error).message}`); }
    }
    forceFull = false;
    if (night) { const n = await prunePos(); if (n) did.push(`${n} POs past ${cfg.poMonths} months left the copy`); }
    // changes every cfg.minutes
    if (Date.now() - lastIncAt >= cfg.minutes * 60_000 - 5_000) {
      lastIncAt = Date.now();
      for (const o of [...ORGS, 0]) {
        try { const r = await incremental(ora, o, cfg); if (r.rows) did.push(`changes ${o || 'suppliers'} ${r.rows} rows ${r.seconds}s`);
          if (r.seconds > cfg.warnMinutes * 60) slow.push(`${o || 'suppliers'} ${Math.round(r.seconds / 60)} min`); }
        catch (e) { log(`[copy] changes ${o} failed: ${(e as Error).message}`); }
      }
    }
    if (slow.length) {
      await mail(`Portal copy of Oracle data took over ${cfg.warnMinutes} minutes`, `The portal's copy of Oracle data took longer than ${cfg.warnMinutes} minutes: ${slow.join('; ')}.\n`
        + 'Screens keep working (they read Oracle itself while the copy is behind). See Admin › Oracle connection for the times per OU.');
      await audit(pool, { actorId: null, action: 'ORACLE_COPY_SLOW', entity: 'oracle_copy', entityKey: 'run', newValue: { slow } });
    }
    resetCopyState();
    return did.join('; ') || 'nothing due';
  } finally { running = false; }
}

/** Admin › Oracle connection: state per part and OU, and the last runs. */
export async function copyStatus(db: Q) {
  const cfg = await copyCfg(db);
  const states = (await db.query(`SELECT grp, org_id, full_at, ok_at, hw FROM mx_state ORDER BY grp, org_id`)).rows;
  const runs = (await db.query(`SELECT kind, org_id, started_at, seconds, rows_copied, error FROM mx_run ORDER BY id DESC LIMIT 60`)).rows;
  const sv = await served();
  return { cfg, running, served: [...sv], states: states.map(s => ({ part: s.grp, orgId: Number(s.org_id), fullAt: s.full_at, okAt: s.ok_at })),
    runs: runs.map(r => ({ kind: r.kind, orgId: Number(r.org_id), at: r.started_at, seconds: Number(r.seconds), rows: Number(r.rows_copied), error: r.error,
      slow: Number(r.seconds) > cfg.warnMinutes * 60 })) };
}

/** v48c1: minutes since the oldest loaded part of the copy last caught up (null = no copy yet / copy switched off), for the banner. */
export async function copyAge(db: Q): Promise<{ minutes: number | null; asOf: string | null; warnAfter: number; enabled: boolean }> {
  const cfg = await copyCfg(db);
  if (!cfg.enabled) return { minutes: null, asOf: null, warnAfter: 60, enabled: false };
  const r = (await db.query(`SELECT MIN(COALESCE(ok_at, full_at)) AS t FROM mx_state WHERE grp IN ('PO','SUP','DOC') AND full_at IS NOT NULL`)).rows[0];
  if (!r?.t) return { minutes: null, asOf: null, warnAfter: 60, enabled: true };
  return { minutes: Math.floor((Date.now() - new Date(r.t).getTime()) / 60_000), asOf: new Date(r.t).toISOString(), warnAfter: Math.max(60, 4 * cfg.minutes), enabled: true };
}

/** v46h, every night: POs whose PO date passed po_months leave the copy (POs with an open portal bill stay). */
export async function prunePos(): Promise<number> {
  const months = await poMonths(pool);
  const has = (await pool.query(`SELECT 1 FROM information_schema.tables WHERE table_schema='mx' AND table_name='po_hdr_v'`)).rowCount;
  if (!has) return 0;
  // v46j: the date columns are those the copy actually holds (a copy built before V09 carried po_date has neither)
  const cols = new Set((await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='mx' AND table_name='po_hdr_v'`)).rows.map(r => r.column_name));
  const dt = ['po_date', 'approved_date'].filter(c => cols.has(c));
  if (!dt.length) return 0;
  const gone = (await pool.query(`SELECT org_id, po_header_id FROM mx.po_hdr_v WHERE COALESCE(${dt.join(', ')}) < (current_date - make_interval(months => $1))
                                    AND po_header_id NOT IN (SELECT po_header_id FROM invoice WHERE po_header_id IS NOT NULL
                                                              AND status IN ${OPEN_BILL})`,
    [months])).rows;
  if (!gone.length) return 0;
  const ids = gone.map(r => Number(r.po_header_id));
  await tx(async c => { for (const v of PO_VIEWS) {
    if ((await c.query(`SELECT 1 FROM information_schema.tables WHERE table_schema='mx' AND table_name=$1`, [v])).rowCount)
      await c.query(`DELETE FROM mx.${v} WHERE po_header_id = ANY($1)`, [ids]); } });
  return ids.length;
}
