// v46e (Mitesh 30-Nov 23:34): which package and views version Oracle has, compared with what this portal build needs.
// Package: apps.xxdk_ap_portal_pkg.pkg_version (from v3.4a). Views: the version in each view's comment
// (DK_AP_Portal_View_Comments_v1.0.sql, then every views script). READ-ONLY.
import { oracle, oracleConfigured } from './oracle.js';

export const NEEDS = { pkg: '4.2', views: '1.47' } as const;   // v48l: views v1.47 (V84 invoice details for the AR sales person rules)   // v48k: views v1.46 (V79 - V83 bank accounts, receipt methods, salespersons, AR limits, activities)   // v48h: package v4.2 (EXPENSE REPORT, journal category), views v1.45 (V78 employee suppliers)   // v48g: package v4.1 (AR receipts: ar_post, ar_move, ar_reverse, ar_clear_multi), views v1.41 (V70 - V77 AR)   // v48f: package v4.0 (BRS steps, one-time vendor DFF), views v1.40 (V60 - V69: PO extras, held suppliers, lower TDS, ageing, BRS)   // v48d (4.18 point 4): views v1.39 (V13 Indian branch = NVL(branch country, bank home country));   // v48 (3.84 - 3.90): package v3.9 (one Sites / Contacts import for all OUs), views v1.38 (V57 - V59 PO revision history); v47d (3.66): package v3.8 (SWIFT bank by BRANCH_NUMBER + home country, create_contact); v3.7 reload_sites; views v1.37

/** "3.4a (01-Dec-2026)" -> [3, 4, 'a']; compares number parts, then the letter. */
const parts = (v: string) => (v.match(/(\d+)\.(\d+)([a-z]?)/) ?? []).slice(1).map((x, i) => i < 2 ? Number(x) : x ?? '');
export function older(have: string | null, need: string) {
  if (!have) return true;
  const a = parts(have), b = parts(need);
  if (!a.length) return true;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] ?? '') < (b[i] ?? '');
  return false;
}

let cache: { at: number; v: any } | null = null;
export async function oracleVersions(force = false) {
  if (!oracleConfigured()) return { configured: false };
  if (!force && cache && Date.now() - cache.at < 600_000) return cache.v;
  const ora = await oracle();
  let pkg: string | null = null; let pkgNote: string | null = null;
  try { pkg = String((await ora.select(`SELECT apps.xxdk_ap_portal_pkg.pkg_version AS v FROM dual`, {}))[0]?.v ?? '') || null; }
  catch (e) { pkgNote = /PLS-00302|ORA-00904|ORA-06553/.test(String((e as Error).message)) ? 'older than 3.4a (no pkg_version yet)' : `not readable: ${String((e as Error).message).slice(0, 120)}`; }
  let views: string | null = null; let viewCount = 0; let withComment = 0;
  try {
    const rows = await ora.select(`SELECT c.table_name, c.comments FROM all_tab_comments c
                                    WHERE c.owner = 'APPS' AND c.table_name LIKE 'XXDK_AP_PORTAL%' AND c.table_type = 'VIEW'`, {});
    viewCount = rows.length;
    const vs = rows.map((r: any) => { withComment += r.comments ? 1 : 0; return (String(r.comments ?? '').match(/views v(1\.\d+[a-z]?)/)   /* v46j: keep the letter (v1.36a) */ ?? [])[1]; }).filter(Boolean) as string[];
    views = vs.sort((x, y) => (older(x, y) ? 1 : -1))[0] ?? null;     // the highest version found in the comments
  } catch { /* the user may not see the comments: shown as unknown */ }
  const v = { configured: true, pkg, pkgNote, pkgOld: older(pkg, NEEDS.pkg), views, viewCount, withComment, viewsOld: older(views, NEEDS.views), needs: NEEDS, at: new Date().toISOString() };
  cache = { at: Date.now(), v };
  return v;
}
