// v47g (Decision Log 3.70 - 3.72): e-mail intake from suppliers not on the portal (D30 of 04-Nov: e-mail intake is for suppliers not
// registered on the portal). After the portal look-up by GSTIN, the Indexer looks in the nightly copy of Oracle's supplier sites
// (mx.sup_v, view V01): by GSTIN, then by the PAN inside the GSTIN.
//  - one Oracle supplier with an active site for the GSTIN: the portal makes the Oracle reference record and links it; no Master Data step.
//  - the PAN is an Oracle supplier but no site for this GSTIN: AP Finance adds the GST site (pre-filled from the invoice) and starts it.
//  - not in Oracle at all: AP Finance adds the supplier (pre-filled from the invoice) and starts the creation.
// Suppliers in the pre-load exclusions (types / numbers, setting supplier_preload) are never linked by themselves.
import type { Q } from '../db.js';
import { audit } from './audit.js';
import { refCaseFromRows } from '../routes/nonpo.js';

export const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/;
const COLS = `vendor_id, supplier_number, vendor_name, vendor_site_id, vendor_site_code, org_id, pan, gstin, tds_section, address_line1, city, state, zip`;

export async function preloadCfg(db: Q): Promise<{ excludeTypes: string[]; excludeSuppliers: string[] }> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='supplier_preload'`)).rows[0]?.value ?? {};
  return { excludeTypes: (v.excludeTypes ?? []).map((x: string) => String(x).toUpperCase()), excludeSuppliers: (v.excludeSuppliers ?? []).map(String) };
}
async function hasCopy(db: Q) { return !!(await db.query(`SELECT to_regclass('mx.sup_v') AS t`)).rows[0]?.t; }
async function hasCol(db: Q, col: string) {
  return !!(await db.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='mx' AND table_name='sup_v' AND column_name=$1`, [col])).rowCount;
}

/** Active Oracle site rows of the nightly copy, without the excluded suppliers. by: 'gstin' | 'pan' | 'number'. */
export async function oracleSites(db: Q, by: 'gstin' | 'pan' | 'number', val: string): Promise<Record<string, any>[]> {
  if (!val || !(await hasCopy(db))) return [];
  const cfg = await preloadCfg(db);
  const inactive = (await hasCol(db, 'inactive_date')) ? `AND (inactive_date IS NULL OR inactive_date > now())` : '';
  const col = by === 'gstin' ? 'upper(gstin)' : by === 'pan' ? 'upper(pan)' : 'supplier_number';
  const rows = (await db.query(`SELECT ${COLS}${(await hasCol(db, 'vendor_type_lookup_code')) ? ', vendor_type_lookup_code' : ''} FROM mx.sup_v WHERE ${col} = $1 ${inactive}`,
    [by === 'number' ? val : val.toUpperCase()])).rows;
  return rows.filter(r => !cfg.excludeSuppliers.includes(String(r.supplier_number)) && !cfg.excludeTypes.includes(String(r.vendor_type_lookup_code ?? '').toUpperCase()));
}

/** Every active site of one Oracle supplier (the whole supplier goes into its reference record). */
async function allSites(db: Q, vendorId: unknown) {
  const inactive = (await hasCol(db, 'inactive_date')) ? `AND (inactive_date IS NULL OR inactive_date > now())` : '';
  return (await db.query(`SELECT ${COLS} FROM mx.sup_v WHERE vendor_id=$1 ${inactive}`, [vendorId])).rows;
}

export type IntakeResult = { linked?: number; how?: string; task?: 'NEW_SUPPLIER' | 'NEW_SITE'; note?: string };

/** The Oracle look-up for a queue item that has no portal supplier. x = index item row with its reading (result). */
export async function intakeLookup(db: Q, x: any): Promise<IntakeResult> {
  const res = x.result ?? {};
  const g = String(res.seller_gstin ?? '').toUpperCase().replace(/\s/g, '');
  if (res.is_import || !GSTIN_RE.test(g)) return {};          // imports: AP books them as today (R7); no GSTIN: the Indexer picks
  const byG = await oracleSites(db, 'gstin', g);
  const vendors = [...new Set(byG.map(r => String(r.vendor_id)))];
  if (vendors.length === 1) {
    const caseId = await refCaseFromRows(db, await allSites(db, vendors[0]), null, 'INTAKE');
    await db.query(`UPDATE index_item SET case_id=$2, supplier_by='AUTO_ORACLE', supplier_wait=NULL WHERE id=$1 AND case_id IS NULL`, [x.id, caseId]);
    await db.query(`UPDATE intake_supplier_task SET status='DONE', done_at=now(), case_id=$2, note=COALESCE(note,'')||' Linked from Oracle' WHERE item_id=$1 AND status IN ('OPEN','STARTED')`, [x.id, caseId]);
    await audit(db, { actorId: null, action: 'INDEX_SUPPLIER_AUTO_LINKED', entity: 'index_item', entityKey: String(x.id), newValue: { caseId, how: 'ORACLE_GSTIN', gstin: g, supplierNumber: byG[0].supplier_number } });
    return { linked: caseId, how: 'ORACLE_GSTIN' };
  }
  if (vendors.length > 1) return { note: `${vendors.length} Oracle suppliers have GSTIN ${g}: pick the supplier` };
  if (x.supplier_wait) return {};                              // a creation is already started / waiting
  const pan = g.slice(2, 12);
  // in Oracle but excluded from automatic linking (setting supplier_preload): never a creation task, which would duplicate the supplier
  const ex = (await db.query(`SELECT supplier_number, vendor_name FROM mx.sup_v WHERE upper(gstin)=$1 OR upper(pan)=$2 LIMIT 1`, [g, pan])).rows[0];
  if (ex && !(await oracleSites(db, 'pan', pan)).length)
    return { note: `Oracle supplier ${ex.vendor_name} (${ex.supplier_number}) is excluded from automatic linking: AP books it as today` };
  const byP = await oracleSites(db, 'pan', pan);
  const pv = [...new Set(byP.map(r => String(r.vendor_id)))];
  const dkOrg = res.buyer_gstin ? (await db.query(`SELECT org_id FROM ou_location WHERE upper(dk_gstin)=upper($1) AND active ORDER BY id LIMIT 1`, [res.buyer_gstin])).rows[0]?.org_id ?? null : null;
  const base = [x.id, g, pan, res.seller_name ?? null, res.seller_address ?? null, res.seller_state ?? null, res.seller_pin ?? null,
    String(res.seller_email ?? x.mail_from ?? '').toLowerCase() || null, dkOrg];
  if (pv.length === 1) {
    await db.query(`INSERT INTO intake_supplier_task(item_id, kind, gstin, pan, name, address, state, pin, email, org_id, vendor_id, supplier_number)
                    VALUES ($1,'NEW_SITE',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`, [...base, byP[0].vendor_id, byP[0].supplier_number]);
    await db.query(`UPDATE index_item SET supplier_wait='SITE' WHERE id=$1`, [x.id]);
    return { task: 'NEW_SITE', note: `Oracle supplier ${byP[0].vendor_name} (${byP[0].supplier_number}) has no site for GSTIN ${g}: AP Finance adds the site` };
  }
  await db.query(`INSERT INTO intake_supplier_task(item_id, kind, gstin, pan, name, address, state, pin, email, org_id)
                  VALUES ($1,'NEW_SUPPLIER',$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, base);
  await db.query(`UPDATE index_item SET supplier_wait='SUPPLIER' WHERE id=$1`, [x.id]);
  return { task: 'NEW_SUPPLIER', note: `Not in Oracle: AP Finance adds the supplier` };
}

/** Nightly: reference records follow Oracle - a site added in Oracle comes in, a supplier no longer active is flagged.
 *  v48a point 25b (Decision Log 4.07 / 4.08): also a new supplier name, and a site end-dated in Oracle is marked ended on the record
 *  (oracle_status 'ENDED_IN_ORACLE') so bills e-mailed in no longer link to it; a site active again comes back. */
export async function refreshRefCases(db: Q) {
  if (!(await hasCopy(db))) return { refreshed: 0, inactive: 0 };
  let refreshed = 0, inactive = 0;
  for (const c of (await db.query(`SELECT id, vendor_id FROM supplier_case WHERE oracle_only AND vendor_id IS NOT NULL ORDER BY id`)).rows) {
    const rows = await allSites(db, c.vendor_id);
    const off = rows.length === 0;
    if (off) { if ((await db.query(`UPDATE supplier_case SET oracle_inactive=true WHERE id=$1 AND NOT oracle_inactive`, [c.id])).rowCount) inactive++; continue; }
    await db.query(`UPDATE supplier_case SET oracle_inactive=false WHERE id=$1 AND oracle_inactive`, [c.id]);
    const name = rows[0].vendor_name ? String(rows[0].vendor_name) : null;
    if (name && (await db.query(`UPDATE supplier_case SET legal_name=$2, data = jsonb_set(COALESCE(data,'{}'::jsonb), '{legalName}', to_jsonb($2::text)), updated_at=now()
                                  WHERE id=$1 AND legal_name IS DISTINCT FROM $2`, [c.id, name])).rowCount) refreshed++;
    const live = rows.map(r => String(r.vendor_site_id));
    refreshed += (await db.query(`UPDATE supplier_oracle_site SET oracle_status='ENDED_IN_ORACLE' WHERE case_id=$1 AND vendor_site_id IS NOT NULL
                                    AND NOT (vendor_site_id::text = ANY($2)) AND oracle_status IS DISTINCT FROM 'ENDED_IN_ORACLE'`, [c.id, live])).rowCount ?? 0;
    refreshed += (await db.query(`UPDATE supplier_oracle_site SET oracle_status='DONE' WHERE case_id=$1 AND vendor_site_id::text = ANY($2) AND oracle_status = 'ENDED_IN_ORACLE'`, [c.id, live])).rowCount ?? 0;
    const have = new Set((await db.query(`SELECT vendor_site_id FROM supplier_oracle_site WHERE case_id=$1`, [c.id])).rows.map(r => String(r.vendor_site_id)));
    for (const r of rows.filter(r => !have.has(String(r.vendor_site_id)))) {
      const gs = r.gstin ? (await db.query(`SELECT id FROM supplier_site WHERE case_id=$1 AND upper(gstin)=upper($2)`, [c.id, r.gstin])).rows[0]?.id : null;
      const siteId = gs ?? Number((await db.query(`INSERT INTO supplier_site(case_id, reg_type, gst_registered, gstin, state_code, address_line1, city, pin, oracle_known)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true) RETURNING id`, [c.id, r.gstin ? 'Registered' : 'Unregistered', !!r.gstin, r.gstin ?? null, r.gstin ? String(r.gstin).slice(0, 2) : null, r.address_line1 ?? null, r.city ?? null, r.zip ?? null])).rows[0].id);
      await db.query(`INSERT INTO supplier_oracle_site(case_id, gst_site_id, org_id, tds_section, tds_name, site_code, vendor_site_id, oracle_status)
                      VALUES ($1,$2,$3,$4,$4,$5,$6,'DONE') ON CONFLICT DO NOTHING`, [c.id, siteId, r.org_id, r.tds_section ?? null, r.vendor_site_code, r.vendor_site_id]);
      refreshed++;
    }
  }
  return { refreshed, inactive };
}
