// v48f helpers (Decision Log 4.55 / 5.59; tracker "Portal changes" rows 5 - 39, finalized 18-Dec and 22-Dec-2026)
import type { Q } from '../db.js';
import { roleUsers, isAway } from './work.js';
import type { OracleSource } from './oracle.js';

// ------------------------------------------------------------------ row 13: advance % of the PO payment terms
/** Advance % allowed by the PO: v48l (tracker row 64, Mitesh 31-Dec 20:23 "ok") in this order - the terms text ("20% advance, 80% ...";
 *  "100% advance" = 100), then the PO's Note to Vendor (special instructions, "30% advance ..."), then the AP Admin's list
 *  Masters > Settings > advance_terms_pct (terms name -> %), kept as a fallback. null = not known (the request stops). AP still confirms. */
export async function advancePctOf(db: Q, termsName: string | null | undefined, noteToVendor?: string | null): Promise<{ pct: number; source: 'TERMS' | 'NOTE' | 'LIST' } | null> {
  const t = String(termsName ?? '').trim();
  // a % written in the terms text ("20% advance", "100% advance") comes first; the guess "Advance …" / "against PI" = 100 % only last
  const fromTerms = t ? pctFromNote(t) : null;
  if (fromTerms !== null) return { pct: fromTerms, source: 'TERMS' };
  const fromNote = pctFromNote(noteToVendor);
  if (fromNote !== null) return { pct: fromNote, source: 'NOTE' };
  if (!t) return null;
  const list = ((await db.query(`SELECT value FROM setting WHERE key='advance_terms_pct'`)).rows[0]?.value ?? {}) as Record<string, number>;
  const hit = Object.entries(list).find(([k]) => k.trim().toLowerCase() === t.toLowerCase());
  if (hit && Number.isFinite(Number(hit[1]))) return { pct: Number(hit[1]), source: 'LIST' };
  const guess = pctFromTerms(t);
  return guess !== null ? { pct: guess, source: 'TERMS' } : null;
}
export async function advancePct(db: Q, termsName: string | null | undefined, noteToVendor?: string | null): Promise<number | null> {
  return (await advancePctOf(db, termsName, noteToVendor))?.pct ?? null;
}
/** % advance written in the PO's Note to Vendor: only an explicit "NN% advance" / "advance NN%" counts (no 100 % guess from other words). */
export function pctFromNote(note: string | null | undefined): number | null {
  const t = String(note ?? '');
  if (!t.trim()) return null;
  const m = /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:adv|advance)\b/i.exec(t) ?? /(?:adv|advance)\s*(?:payment\s*)?(?:of\s*)?(\d{1,3}(?:\.\d+)?)\s*%/i.exec(t);
  if (!m) return null;
  const n = Number(m[1]); return n >= 0 && n <= 100 ? n : null;
}
export function pctFromTerms(t: string): number | null {
  const m = /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:adv|advance)/i.exec(t) ?? /(?:adv|advance)\s*(?:of\s*)?(\d{1,3}(?:\.\d+)?)\s*%/i.exec(t);
  if (m) { const n = Number(m[1]); return n >= 0 && n <= 100 ? n : null; }
  if (/^\s*(full\s+)?advance\b|against\s+(pi|proforma)/i.test(t)) return 100;
  return null;
}

// ------------------------------------------------------------------ row 5: second approval by the AP Manager
/** AP Manager of the unit for the 2nd advance approval: never the requester or the 1st approver; not away if possible. */
export async function apManagerFor(db: Q, orgId: number, notIds: number[]) {
  const all = (await roleUsers(db, ['AP_MANAGER'], orgId)).filter(u => !notIds.includes(Number(u.id)));
  for (const u of all) if (!(await isAway(db, u.id))) return u;
  return all[0] ?? null;
}

// ------------------------------------------------------------------ rows 35 / 36: DBK fields of the PO (views v1.40, V60)
export type Dbk = { billOfExport: string | null; claimedBy: string | null; scheme: string | null; exim: boolean };
/** DBK = PO header DFF, context "DKC PO Additional Fields": ATTRIBUTE2 Bill of Export, ATTRIBUTE3 Claimed By, ATTRIBUTE4 Scheme
 *  (DF2 on EBS_TEST). EXIM Team when Bill of Export = Yes and Claimed By = Dorf Ketal (tracker row 36). */
export function dbkOf(r: Record<string, any> | null | undefined): Dbk | null {
  if (!r || (r.dbk_bill_of_export == null && r.dbk_claimed_by == null && r.dbk_scheme == null)) return null;
  const boe = r.dbk_bill_of_export ?? null, by = r.dbk_claimed_by ?? null;
  return { billOfExport: boe, claimedBy: by, scheme: r.dbk_scheme ?? null,
    exim: /^(y|yes)$/i.test(String(boe ?? '').trim()) && /dorf|^dk\b|dkc/i.test(String(by ?? '')) };
}
let v140 = true;
/** DBK and terms description of one PO from V60 (null until views v1.40 are run, or no Oracle). */
export async function poExtra(ora: OracleSource | null, orgId: number, poNumber: string): Promise<{ dbk: Dbk | null; termsDescription: string | null } | null> {
  if (!ora || !v140) return null;
  try {
    const r = (await ora.select(`SELECT terms_description, dbk_bill_of_export, dbk_claimed_by, dbk_scheme FROM apps.xxdk_ap_portal_po_extra_v WHERE org_id = :o AND po_number = :p`,
      { o: orgId, p: poNumber }))[0];
    return r ? { dbk: dbkOf(r), termsDescription: r.terms_description ?? null } : null;
  } catch (e) {
    if (/ORA-00942|ORA-00904|does not exist|invalid identifier/i.test(String((e as Error).message))) v140 = false;
    return null;
  }
}
export function resetV140() { v140 = true; }

// ------------------------------------------------------------------ row 8: blocked supplier
export type Block = { blocked: boolean; reasons: string[] };
/** Blocked = any of: Oracle supplier / site "Hold all payments", supplier or site inactive in Oracle, the portal's sanction-list
 *  block (true match). Read from the portal's copy of Oracle (lov oracle_site attrs, refreshed nightly) and the portal tables. */
export async function supplierBlock(db: Q, o: { caseId?: number | null; supplierNumber?: string | null; orgId?: number | null; vendorSiteId?: number | null }): Promise<Block> {
  const reasons: string[] = [];
  const k = o.caseId ? (await db.query(`SELECT id, supplier_number, status, legal_name FROM supplier_case WHERE id=$1`, [o.caseId])).rows[0] : null;
  const num = k?.supplier_number ?? o.supplierNumber ?? null;
  if (k) {
    const hit = (await db.query(`SELECT 1 FROM sanction_hit WHERE subject=$1 AND status='TRUE_MATCH' LIMIT 1`, [`CASE:${k.id}`])).rowCount;
    if (hit) reasons.push('Sanction list: true match – the supplier is blocked on the portal');
  }
  if (num) {
    const sup = (await db.query(`SELECT attrs FROM lov_value WHERE set_code='oracle_supplier' AND code=$1`, [num])).rows[0]?.attrs ?? null;
    if (sup?.holdAll === 'Y' || sup?.hold_all_payments_flag === 'Y') reasons.push('Oracle: supplier on "Hold all payments"');
    if (sup && (sup.enabled === 'N' || (sup.endDate && String(sup.endDate).slice(0, 10) <= new Date().toISOString().slice(0, 10)))) reasons.push('Oracle: supplier inactive');
    const sites = (await db.query(`SELECT code, enabled, attrs FROM lov_value WHERE set_code='oracle_site' AND parent=$1 ${o.orgId ? `AND (attrs->>'orgId')::int=${Number(o.orgId)}` : ''}`, [num])).rows;
    const site = o.vendorSiteId ? sites.find(s => Number(s.attrs?.vendorSiteId ?? s.code) === Number(o.vendorSiteId)) : null;
    const pick = site ? [site] : sites;
    if (pick.length && pick.every(s => s.attrs?.holdAll === 'Y' || s.attrs?.hold_all_payments_flag === 'Y')) reasons.push(`Oracle: site${site ? ` ${site.attrs?.siteCode ?? ''}` : 's of the unit'} on "Hold all payments"`);
    if (o.orgId && sites.length === 0 && (await db.query(`SELECT 1 FROM lov_value WHERE set_code='oracle_site' AND parent=$1 LIMIT 1`, [num])).rowCount) reasons.push('Oracle: no active site in this unit');
    if (site && site.enabled === false) reasons.push(`Oracle: site ${site.attrs?.siteCode ?? ''} inactive`);
  }
  if (o.caseId) {
    const s = (await db.query(`SELECT count(*) FILTER (WHERE oracle_status='ENDED_IN_ORACLE') e, count(*) FILTER (WHERE vendor_site_id IS NOT NULL) n
                                 FROM supplier_oracle_site WHERE case_id=$1 ${o.orgId ? 'AND org_id=$2' : ''}`, o.orgId ? [o.caseId, o.orgId] : [o.caseId])).rows[0];
    if (Number(s?.n) > 0 && Number(s.e) === Number(s.n) && !reasons.some(r => /inactive/.test(r))) reasons.push('Oracle: every site of the unit ended');
  }
  return { blocked: reasons.length > 0, reasons };
}
export const blockText = (b: Block) => `Supplier blocked: ${b.reasons.join('; ')}. The action is stopped (tracker row 8).`;
/** Blocked-supplier state of a bill (its supplier, unit and Oracle site). */
export async function billBlock(db: Q, invoiceId: number): Promise<Block> {
  const i = (await db.query(`SELECT i.case_id, i.org_id, i.vendor_site_id, c.supplier_number FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1`, [invoiceId])).rows[0];
  if (!i) return { blocked: false, reasons: [] };
  return supplierBlock(db, { caseId: Number(i.case_id), supplierNumber: i.supplier_number, orgId: i.org_id ? Number(i.org_id) : null, vendorSiteId: i.vendor_site_id ? Number(i.vendor_site_id) : null });
}

// ------------------------------------------------------------------ row 33: one invoice with two TDS sections
/** AP marks each line with its TDS section in AP review. At Send, a bill whose lines carry two (or more) sections becomes one
 *  Oracle invoice per section (invoice number -A, -B ...), each on the supplier's Oracle site that carries that section; Oracle
 *  applies each site's TDS at validation as today. Returns the ids of the bills to send, or an error when a section has no site. */
export async function splitByTds(db: import('pg').PoolClient, invoiceId: number, actor: number): Promise<{ ids: number[]; error?: string }> {
  const inv = (await db.query(`SELECT * FROM invoice WHERE id=$1 FOR UPDATE`, [invoiceId])).rows[0];
  const lines = (await db.query(`SELECT id, line_no, tds_section, taxable, gst_amount FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no`, [invoiceId])).rows;
  const norm = (x: unknown) => String(x ?? '').toUpperCase().replace(/[\s.()]/g, '');
  const groups = new Map<string, any[]>();
  for (const l of lines) { const k = l.tds_section ? norm(l.tds_section) : ''; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(l); }
  if (groups.size < 2) return { ids: [invoiceId] };
  if (groups.has('')) return { ids: [], error: 'Two TDS sections on this bill: mark every line with its TDS section (Accounting & tax › TDS per line)' };
  const sites = (await db.query(`SELECT vendor_site_id, site_code, tds_section FROM supplier_oracle_site WHERE case_id=$1 AND org_id=$2 AND vendor_site_id IS NOT NULL
                                  AND oracle_status IS DISTINCT FROM 'ENDED_IN_ORACLE'`, [inv.case_id, inv.org_id])).rows;
  const siteOf = new Map<string, any>();
  for (const k of groups.keys()) {
    const s = sites.find(x => norm(x.tds_section) === k);
    if (!s) return { ids: [], error: `The supplier has no Oracle site in this unit with TDS ${groups.get(k)![0].tds_section}. Master Data adds the site; the bill waits in AP review.` };
    siteOf.set(k, s);
  }
  const cols = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name='invoice' AND table_schema=current_schema()
                                 AND column_name NOT IN ('id','portal_ref','invoice_num','vendor_site_id','taxable_total','gst_total','invoice_total','split_of','split_part','oracle_invoice_id','oracle_log','created_at','updated_at','round_off')`)).rows.map(r => `"${r.column_name}"`).join(', ');
  const letters = 'ABCDEFGH'; const ids: number[] = [];
  let i = 0;
  for (const [k, ls] of groups) {
    const part = letters[i++]; const s = siteOf.get(k);
    const taxable = ls.reduce((a, l) => a + Number(l.taxable ?? 0), 0), gst = ls.reduce((a, l) => a + Number(l.gst_amount ?? 0), 0);
    const ro = part === 'A' ? Number(inv.round_off ?? 0) : 0;   // the round-off stays on -A
    let id = invoiceId;
    if (part === 'A') {
      await db.query(`UPDATE invoice SET invoice_num=$2, vendor_site_id=$3, taxable_total=$4, gst_total=$5, invoice_total=$6, split_of=$1, split_part='A', updated_at=now() WHERE id=$1`,
        [invoiceId, `${inv.invoice_num}-A`, s.vendor_site_id, taxable, gst, Math.round((taxable + gst + ro) * 100) / 100]);
    } else {
      id = Number((await db.query(`INSERT INTO invoice(portal_ref, invoice_num, vendor_site_id, taxable_total, gst_total, invoice_total, split_of, split_part, round_off, ${cols})
                                     SELECT $2, $3, $4, $5, $6, $7, $1, $8, 0, ${cols} FROM invoice WHERE id=$1 RETURNING id`,
        [invoiceId, `${inv.portal_ref}-${part}`, `${inv.invoice_num}-${part}`, s.vendor_site_id, taxable, gst, Math.round((taxable + gst) * 100) / 100, part])).rows[0].id);
      const lineIds = ls.map(l => Number(l.id));
      await db.query(`UPDATE invoice_line SET invoice_id=$2 WHERE id = ANY($1)`, [lineIds, id]);
      await db.query(`UPDATE invoice_line_dist SET invoice_id=$2 WHERE line_id = ANY($1)`, [lineIds, id]);
      await db.query(`INSERT INTO invoice_doc(invoice_id, kind, doc_name, file_name, mime, size_bytes, sha256, content, uploaded_by)
                      SELECT $2, kind, doc_name, file_name, mime, size_bytes, sha256, content, uploaded_by FROM invoice_doc WHERE invoice_id=$1`, [invoiceId, id]);
    }
    ids.push(id);
  }
  const { audit } = await import('./audit.js');
  await audit(db, { actorId: actor, action: 'INVOICE_SPLIT_BY_TDS', entity: 'invoice', entityKey: String(invoiceId),
    newValue: { parts: [...groups.keys()].map((k, j) => ({ part: letters[j], section: groups.get(k)![0].tds_section, site: siteOf.get(k).site_code, id: ids[j] })) } });
  return { ids };
}
