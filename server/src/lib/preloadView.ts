// v48a point 25 (Decision Log 4.05 - 4.08): Supplier pre-load › "Pre-loaded suppliers" – every supplier added by any pre-load,
// with the minimum Oracle data. Refreshed every hour (25a, Mitesh: "Keep it every hour"): name, PAN, GSTIN, units / sites and
// Oracle status from the portal's copy of Oracle (mx.sup_v), and the last transaction date (25c: latest AP invoice date of the
// supplier in any portal unit, not cancelled) read from Oracle itself (view XXDK_AP_PORTAL_INV_V, READ-ONLY, filtered by ORG_ID).
import type { Q } from '../db.js';
import { ORGS } from './mirror.js';
import { ouName } from './ou.js';
import { oracleConfigured, oracleLive } from './oracle.js';

const hasTable = async (db: Q, t: string) => !!(await db.query(`SELECT to_regclass($1) AS t`, [t])).rows[0]?.t;

/** Rebuilds the snapshot of every pre-loaded supplier. Returns how many rows were refreshed. */
export async function refreshPreloadSnapshot(db: Q, opts: { oracle?: boolean } = {}): Promise<{ suppliers: number; lastTxnRead: boolean }> {
  const cases = (await db.query(`SELECT id, vendor_id, supplier_number, legal_name FROM supplier_case WHERE ref_source = 'PRELOAD' AND vendor_id IS NOT NULL ORDER BY id`)).rows;
  if (!cases.length) return { suppliers: 0, lastTxnRead: false };
  const copy = await hasTable(db, 'mx.sup_v');
  const cols = copy ? new Set((await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='mx' AND table_name='sup_v'`)).rows.map(r => r.column_name)) : new Set<string>();
  const ids = cases.map(c => Number(c.vendor_id));
  const sites = copy ? (await db.query(
    `SELECT vendor_id, vendor_site_id, vendor_name, pan, gstin, org_id, ${cols.has('inactive_date') ? 'inactive_date' : 'NULL::date AS inactive_date'}
       FROM mx.sup_v WHERE vendor_id = ANY($1)`, [ids])).rows : [];
  // 25c: latest AP invoice date per supplier from Oracle (READ-ONLY; ORG_ID of the portal units; not cancelled), 500 suppliers per read
  const last = new Map<number, string>(); let lastTxnRead = false;
  if (opts.oracle !== false && oracleConfigured()) {
    try {
      const ora = await oracleLive();
      for (let i = 0; i < ids.length; i += 500) {
        const part = ids.slice(i, i + 500);
        const binds: Record<string, number> = {}; part.forEach((v, n) => { binds[`v${n}`] = v; });
        const rows = await ora.select(
          `SELECT vendor_id, TO_CHAR(MAX(invoice_date),'YYYY-MM-DD') AS last_date FROM apps.xxdk_ap_portal_inv_v
            WHERE org_id IN (${ORGS.join(',')}) AND cancelled_date IS NULL AND vendor_id IN (${part.map((_, n) => `:v${n}`).join(',')})
            GROUP BY vendor_id`, binds);
        for (const r of rows) if (r.last_date) last.set(Number(r.vendor_id), String(r.last_date));
      }
      lastTxnRead = true;
    } catch { /* Oracle not reachable: the last transaction date keeps its previous value */ }
  }
  const today = new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
  for (const c of cases) {
    const mine = sites.filter(s => Number(s.vendor_id) === Number(c.vendor_id));
    const active = mine.filter(s => !s.inactive_date || String(s.inactive_date instanceof Date ? s.inactive_date.toISOString() : s.inactive_date).slice(0, 10) > today);
    const units = [...new Set(active.map(s => Number(s.org_id)))].map(o => ouName(o));
    const gstins = [...new Set(active.map(s => s.gstin).filter(Boolean).map(String))];
    const status = !copy ? null : !mine.length ? 'Not in Oracle copy' : active.length ? 'Active' : 'Inactive';
    await db.query(
      `INSERT INTO preload_snapshot(case_id, vendor_name, pan, gstins, units, active_sites, oracle_status, last_txn_date, refreshed_at, last_txn_read_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,now(), CASE WHEN $9 THEN now() END)
       ON CONFLICT (case_id) DO UPDATE SET vendor_name=COALESCE(EXCLUDED.vendor_name, preload_snapshot.vendor_name), pan=COALESCE(EXCLUDED.pan, preload_snapshot.pan),
              gstins=EXCLUDED.gstins, units=EXCLUDED.units, active_sites=EXCLUDED.active_sites, oracle_status=COALESCE(EXCLUDED.oracle_status, preload_snapshot.oracle_status),
              last_txn_date=CASE WHEN $9 THEN EXCLUDED.last_txn_date ELSE preload_snapshot.last_txn_date END,
              last_txn_read_at=CASE WHEN $9 THEN now() ELSE preload_snapshot.last_txn_read_at END, refreshed_at=now()`,
      [c.id, mine[0]?.vendor_name ?? c.legal_name, mine.find(s => s.pan)?.pan ?? null, gstins, units.join(', '), new Set(active.map(s => String(s.vendor_site_id))).size, status,
       last.get(Number(c.vendor_id)) ?? null, lastTxnRead]);
  }
  return { suppliers: cases.length, lastTxnRead };
}
