// Creates an approved supplier (or the new-OU sites of an existing one, FSD A5) in Oracle through
// APPS.XXDK_AP_PORTAL_PKG, one step per scheduler tick, as tested on CRP2 (TC-OB-01..07, D2.17, D2.21):
//   LOAD          supplier / site / contact open interfaces + Supplier (or Sites) import
//   WAIT_SUPPLIER Supplier Open Interface Import finished → Sites import (v48: one request for all OUs with package v3.9, else per OU)
//   WAIT_SITES    Sites import finished → vendor_site_ids; Contacts import
//   WAIT_CONTACTS Contacts import finished (a rejected contact is a warning only)
//   BANKS         IBY create account + assign to each site (TC-OB-02b)
//   REGS          India registrations per site via Enginatics (PAN + TDS section, GST/URD, Vendor Type,
//                 Party Classification)
//   VERIFY        V11 shows the supplier with PAN, GSTIN per OU and TDS section → ACTIVE
// A failure stops the case at that step (ORACLE_ERROR) with Oracle's message; Retry runs the step again.
import { ouName, ouNames } from '../lib/ou.js';
import { pool, type Q } from '../db.js';
import { audit } from './audit.js';
import { sendMail } from './mail.js';
import { oracle, oracleConfigured, oracleLive, type OracleSource } from './oracle.js';
import { older, oracleVersions } from './oracleVersion.js';
import { decrypt, STATES } from './kyc.js';
import { termDays } from './onboarding.js';

const PKG = 'apps.xxdk_ap_portal_pkg';
export const OU_STATE: Record<number, string> = { 722: '27', 102: '26', 1193: '24', 1499: '27', 1801: '24' };

const fail = (message: string) => Object.assign(new Error(message), { oracle: true });

async function setting<T>(db: Q, key: string): Promise<T> {
  return (await db.query('SELECT value FROM setting WHERE key=$1', [key])).rows[0]?.value as T;
}

/** "Sec. 194(C)" → "194C"; site code CITY-194C, max 15 characters (DK pattern, P3.4-OB0b D12).
 *  Codes are compared without case (Oracle "Mumbai" = "MUMBAI"). When the city is already used by another GST
 *  registration of the supplier (Wowtruck: Mumbai sites on 33…, new 27… site, Mitesh 24-Nov), the GST state code
 *  goes in: MUMBAI-27, MUMBAI-27-194C; a number only if that is taken too. */
export function siteCode(city: string, section: string | null, taken: string[], gstState?: string | null, otherRegs: string[] = taken): string {
  const sec = (section ?? '').toUpperCase().replace(/^SEC\.?\s*/, '').replace(/[^0-9A-Z]/g, '');
  // "Mumbai City" / "Pune District" → MUMBAI / PUNE (Mitesh 25-Nov: sites came out as MUMBAI CIT-194C)
  const base = city.toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim().replace(/\s+/g, ' ').replace(/ (CITY|DISTRICT|DIST|URBAN|SUBURBAN)$/, '').trim();
  const used = new Set(taken.map(t => t.toUpperCase()));
  const first = base.split(' ')[0];
  const cityUsed = otherRegs.some(t => t.toUpperCase().startsWith(base) || t.toUpperCase().split(/[ -]/)[0] === first);   // codes of the supplier's OTHER GST registrations in the OU
  const make = (suffix: string) => (base.slice(0, 15 - suffix.length) + suffix).trim();
  const st = gstState && /^\d{2}$/.test(gstState) ? `-${gstState}` : '';
  let code = make(`${cityUsed ? st : ''}${sec ? `-${sec}` : ''}`);
  for (let i = 2; used.has(code); i++) code = make(`${cityUsed ? st : ''}${sec ? `-${sec}` : ''}-${i}`);
  return code;
}

export const vendorType = (pan: string, map: Record<string, string>) => map[pan[3]] ?? map['*'] ?? 'OTHER PERSONS-IND';
/** GST India / Party Classification (S5 codes). FOR TAX REVIEW: SEZ units get SEZ. */
export const partyClass = (regType: string, siteState: string | null, orgId: number) =>
  regType === 'Importer' ? 'Import' : regType === 'Unregistered' ? 'URD' : regType === 'SEZ' ? 'SEZ' : siteState === OU_STATE[orgId] ? 'Intrastate' : 'Interstate';
const gstNumber = (s: { reg_type: string; gstin: string | null }) => s.reg_type === 'Importer' ? 'IMPORT' : s.reg_type === 'Unregistered' ? null : s.gstin;

async function log(db: Q, id: number, step: string, status: string, message: string, requestId?: number | null) {
  await db.query(`UPDATE supplier_case SET oracle_log = oracle_log || $2::jsonb, updated_at=now() WHERE id=$1`,
    [id, JSON.stringify([{ at: new Date().toISOString(), step, status, message: message.slice(0, 1500), requestId: requestId ?? null }])]);
}

/** v48 (3.84 - 3.88): the all-OU Payables responsibility for the Sites / Contacts imports, when the setting is on and Oracle has
 *  package v3.9; null = one request per OU as before. */
export async function allOuKey(): Promise<string | null> {
  const s = await setting<{ enabled?: boolean; respKey?: string } | null>(pool, 'oracle_all_ou_resp').catch(() => null);
  if (!s?.enabled || !s.respKey) return null;
  const v: any = await oracleVersions().catch(() => null);
  if (!v?.configured || older(v.pkg ?? null, '3.9')) return null;
  return s.respKey;
}
/** v48: one Sites or Contacts import for every OU of the case; falls back to the per-OU request when the package says the
 *  all-OU responsibility cannot be used (ALL_OU_RESP_MISSING). */
export async function submitImport(ora: OracleSource, ref: string, what: 'SITES' | 'CONTACTS', orgId: number | undefined, key: string | null): Promise<Record<string, any>> {
  if (key) {
    try { return { ...(await call(ora, 'submit_import_all', { portal_ref: ref, what, resp_key: key }, ['request_id', 'status', 'message'])), allOu: true }; }
    catch (e) { if (!/ALL_OU_RESP_MISSING/.test(String((e as Error).message))) throw e; }
  }
  return { ...(await call(ora, 'submit_import', { portal_ref: ref, what, org_id: orgId }, ['request_id', 'status', 'message'])), allOu: false };
}

async function call(ora: OracleSource, proc: string, binds: Record<string, unknown>, outs: string[]) {
  if (!ora.call) throw fail('Oracle connection cannot run the package');
  const args = [...Object.keys(binds), ...outs].map(k => `p_${k} => :${k}`).join(', ');
  const r = await ora.call(`BEGIN ${PKG}.${proc}(${args}); END;`, binds, outs);
  if (outs.includes('message') && r.status !== 'S') throw fail(`${proc}: ${r.message ?? 'failed'}`);
  return r;
}
const loadResult = async (ora: OracleSource, ref: string) => {
  if (!ora.call) throw fail('Oracle connection cannot run the package');
  const r = await ora.call(`BEGIN :res_clob := ${PKG}.load_result(p_portal_ref => :portal_ref); END;`, { portal_ref: ref }, ['res_clob']);
  return JSON.parse(r.res_clob || '{}') as { vendorId?: number; supplierNumber?: string; supplierStatus?: string; supplierReject?: string;
    sites: { siteCode: string; orgId: number; status: string; reject?: string; vendorSiteId?: number }[]; contacts: { siteCode: string; status: string; reject?: string }[] };
};

/** Is the concurrent request finished? Returns null while it runs; throws when it ended in error. */
async function finished(ora: OracleSource, req: number): Promise<boolean> {
  const r = await call(ora, 'request_status', { request_id: req }, ['phase', 'status', 'completion_text']);
  if (r.phase !== 'C') return false;
  if (!['C', 'G'].includes(r.status)) throw fail(`Request ${req} ended with status ${r.status}: ${r.completion_text ?? ''}`);
  return true;
}

/** Builds the load_supplier payload from the Oracle site plan (GST site x OU x TDS section). Site codes are fixed
 *  here and kept on the plan rows. DK-only fields set by Finance win over the OU defaults (S4). */
async function payload(db: Q, ora: OracleSource, k: any) {
  const sites = (await db.query(`SELECT o.*, s.reg_type, s.gstin, s.state_code, s.address_line1, s.address_line2, s.address_line3, s.address_line4, s.city, s.pin, s.country, s.province
                                   FROM supplier_oracle_site o JOIN supplier_site s ON s.id = o.gst_site_id
                                  WHERE o.case_id=$1 AND o.vendor_site_id IS NULL ORDER BY o.org_id, o.id`, [k.id])).rows;
  const defaults = await setting<Record<string, any>>(db, 'supplier_site_defaults');
  const vtype = await setting<Record<string, string>>(db, 'supplier_vendor_type_lookup');
  const d = k.data ?? {}, dk = k.dk ?? {};
  const smallMsme = d.msme === 'Yes' && ['Micro', 'Small'].includes(d.enterprise);
  // codes already used by the supplier in each OU (existing supplier or earlier sites of this case)
  const takenRows = (await db.query(`SELECT o.org_id, o.site_code, s.gstin FROM supplier_oracle_site o JOIN supplier_site s ON s.id=o.gst_site_id
                                      WHERE o.case_id=$1 AND o.site_code IS NOT NULL AND o.vendor_site_id IS NOT NULL`, [k.id])).rows;
  const taken: string[] = takenRows.map(r => `${r.org_id}|${r.site_code}`);
  const regOf = new Map<string, string | null>(takenRows.map(r => [`${r.org_id}|${String(r.site_code).toUpperCase()}`, r.gstin ?? null]));
  const primaryOu = new Set<number>((await db.query(`SELECT DISTINCT org_id FROM supplier_oracle_site WHERE case_id=$1 AND vendor_site_id IS NOT NULL`, [k.id])).rows.map(r => r.org_id));
  if (k.vendor_id) {
    for (const r of await ora.select(`SELECT org_id, vendor_site_code, gstin FROM apps.xxdk_ap_portal_sup_v WHERE vendor_id = :v`, { v: Number(k.vendor_id) })) {
      taken.push(`${r.org_id}|${r.vendor_site_code}`); primaryOu.add(Number(r.org_id));
      regOf.set(`${r.org_id}|${String(r.vendor_site_code).toUpperCase()}`, r.gstin ?? null);
    }
  }
  const out: any[] = [];
  for (const s of sites) {
    const def = defaults?.[String(s.org_id)] ?? {};
    const terms = dk.terms ?? (smallMsme ? def.msmeTerms : def.terms);
    if (smallMsme && !(termDays(terms) !== null && termDays(terms)! <= 45)) throw fail(`MSME ${d.enterprise}: payment terms "${terms}" are over 45 days`);
    const row = { payGroup: dk.payGroup ?? def.payGroup, paymentMethod: dk.method ?? def.paymentMethod, liabCcid: def.liabCcid, prepayCcid: def.prepayCcid, terms };
    const missing = Object.entries(row).filter(([, v]) => !v).map(([x]) => x);
    if (missing.length) throw fail(`Site values for ${ouName(s.org_id)} are missing ${missing.join(', ')} (DK-only fields, or Masters › Settings › supplier_site_defaults)`);
    let code = s.site_code;
    if (!code) {
      const mine = taken.filter(t => t.startsWith(`${s.org_id}|`)).map(t => t.slice(String(s.org_id).length + 1));
      const others = mine.filter(c => (regOf.get(`${s.org_id}|${c.toUpperCase()}`) ?? null) !== (s.gstin ?? null));
      code = siteCode(s.city ?? 'SITE', s.tds_section, mine, s.reg_type === 'Registered' && s.gstin ? String(s.gstin).slice(0, 2) : s.state_code, others);
      await db.query('UPDATE supplier_oracle_site SET site_code=$2 WHERE id=$1', [s.id, code]);
    }
    taken.push(`${s.org_id}|${code}`); regOf.set(`${s.org_id}|${code.toUpperCase()}`, s.gstin ?? null);
    const primary = !primaryOu.has(s.org_id);          // one primary pay site per supplier per OU (CRP 06-Nov)
    primaryOu.add(s.org_id);
    await db.query('UPDATE supplier_oracle_site SET primary_flag=$2 WHERE id=$1', [s.id, primary]);
    out.push({ key: String(s.id), gstSiteId: Number(s.gst_site_id), orgId: s.org_id, siteCode: code, primary: primary ? 'Y' : 'N',
      address1: s.address_line1, address2: s.address_line2, address3: s.address_line3, address4: s.address_line4, city: s.city,
      // v46g point 6: a site outside India sends its state / province (US / Canada: the 2-letter code)
      state: s.country && s.country !== 'IN' ? s.province ?? null : s.state_code ? STATES[s.state_code] ?? null : null, zip: s.pin, country: s.country ?? 'IN',
      email: d.cemail ?? k.contact_email, remitEmail: d.email2 ?? null, currency: d.currency ?? 'INR',
      payGroup: row.payGroup, terms, paymentMethod: row.paymentMethod, liabCcid: row.liabCcid, prepayCcid: row.prepayCcid,
      payOn: 'RECEIPT',                                  // auto-invoicing (ERS) always Yes for DK (Mitesh 06-Nov)
      createDebitMemo: (dk.dmReturns ?? 'Yes') === 'Yes' ? 'Y' : 'N' });
  }
  const hasDecl = (await db.query(`SELECT 1 FROM supplier_doc WHERE case_id=$1 AND kind='MSME_DECL'`, [k.id])).rowCount;
  return {
    vendorId: k.vendor_id ? Number(k.vendor_id) : null,
    // no DK supplier carries an organization type (pre-check S6), so none is sent
    vendorName: String(d.legalName ?? k.legal_name).toUpperCase(), orgType: null,
    vendorType: vtype?.[d.domestic ?? 'Domestic'] ?? 'DOMESTIC', currency: d.currency ?? 'INR',
    // MSME DFF as DK keeps it (S6b, prototype card): YES + values, or NO + 'Declaration Received'
    msme: d.msme === 'Yes' ? { flag: 'YES', category: d.enterprise, udyam: d.udyam, year: d.year ?? fy(), date: d.msmeDate ? `${String(d.msmeDate).replace(/-/g, '/')} 00:00:00` : null, activity: d.activity ?? null }
         : { flag: 'NO', category: hasDecl ? 'Declaration Received' : 'Not An MSME', udyam: null, year: null, date: null, activity: hasDecl ? 'Declaration Received' : null },
    sites: out,
    // one contact per GST address: Oracle keeps the contact on the address (party site), shared by every TDS site and
    // every OU at that address, so a second copy is rejected as a duplicate name (AP_VEN_CONTACT_DUP_NAME: S000002 per
    // TDS site, S000003 per OU, EBS_TEST 21-Nov)
    contacts: d.cemail ? out.filter((s, i) => out.findIndex(x => x.gstSiteId === s.gstSiteId) === i).map(s => ({ siteKey: s.key, firstName: d.first ?? '', middleName: d.middle ?? null, lastName: d.last ?? d.first ?? '',
      title: d.title ?? null, department: d.dept ?? null, phone: [d.phone, d.ext ? `x${d.ext}` : ''].filter(Boolean).join(' ') || null, fax: d.fax ?? null, email: d.cemail })) : [],
  };
}
const fy = (d = new Date()) => { const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1; return `${y}-${String(y + 1).slice(2)}`; };

/** v47d (3.66): contact person through package v3.8 create_contact (AP_VENDOR_PUB_PKG.CREATE_VENDOR_CONTACT), one per address,
 *  on the first created site of that address. Logged as step CONTACT_API: OK, or WARN with Oracle's message (never blocks). */
async function contactByApi(ora: OracleSource, k: any, ref: string, caseId: number, res: Awaited<ReturnType<typeof loadResult>>) {
  try {
    const d = k.data ?? {};
    if (!d.cemail) { await log(pool, caseId, 'CONTACT_API', 'WARN', 'No contact person on the request; add it in Oracle by hand if needed'); return; }
    // one contact per GST address (Oracle keeps it on the address), on a site of that address Oracle has created
    const created = new Map(res.sites.filter(x => x.vendorSiteId).map(x => [`${x.orgId}|${x.siteCode}`, Number(x.vendorSiteId)]));
    const rows = (await pool.query(`SELECT gst_site_id, org_id, site_code, vendor_site_id FROM supplier_oracle_site WHERE case_id=$1 ORDER BY org_id, id`, [caseId])).rows;
    const byAddress = new Map<number, number>();
    for (const r of rows) {
      const vs = Number(r.vendor_site_id ?? 0) || created.get(`${r.org_id}|${r.site_code}`);
      if (vs && !byAddress.has(Number(r.gst_site_id))) byAddress.set(Number(r.gst_site_id), vs);
    }
    if (!byAddress.size) { await log(pool, caseId, 'CONTACT_API', 'WARN', 'Contact not created: no Oracle site yet; add it in Oracle by hand'); return; }
    const person = { firstName: d.first ?? '', middleName: d.middle ?? null, lastName: d.last ?? d.first ?? '', title: d.title ?? null, department: d.dept ?? null,
      phone: [d.phone, d.ext ? `x${d.ext}` : ''].filter(Boolean).join(' ') || null, fax: d.fax ?? null, email: d.cemail };
    for (const vs of byAddress.values()) {
      try {
        const r = await call(ora, 'create_contact', { portal_ref: ref, vendor_site_id: vs, payload: JSON.stringify(person) }, ['vendor_contact_id', 'status', 'message']);
        await log(pool, caseId, 'CONTACT_API', 'OK', r.message);
      } catch (e) {
        await log(pool, caseId, 'CONTACT_API', 'WARN', `${String((e as Error).message).slice(0, 400)}; add the contact in Oracle by hand`);
      }
    }
  } catch (e) {
    await log(pool, caseId, 'CONTACT_API', 'WARN', `${String((e as Error).message).slice(0, 400)}; add the contact in Oracle by hand`);
  }
}

/** Advances one case by one step. Returns the new status. */
export async function advance(caseId: number): Promise<string> {
  const k = (await pool.query('SELECT * FROM supplier_case WHERE id=$1', [caseId])).rows[0];
  if (!k || k.status !== 'CREATING') return k?.status;
  // v48a point 3 (Decision Log 3.94): every creation step - and VERIFY - reads Oracle itself, not the portal's 15-minute copy
  const ora = await oracleLive();
  // a second load of the same request (new site / OU later) gets its own interface group: DKAP-S000012-2
  const loadNo = Number(k.oracle_load ?? 0) + (k.oracle_step === 'LOAD' || !k.oracle_step ? 1 : 0);
  const base = String(k.former_ref || k.portal_ref);   // v45: a case already in Oracle keeps its old key there
  const ref = loadNo > 1 ? `${base}-${loadNo}` : base;
  const step = (k.oracle_step ?? 'LOAD') as string;
  const go = (next: string, req: number | null = null) => pool.query('UPDATE supplier_case SET oracle_step=$2, oracle_req=$3, updated_at=now() WHERE id=$1', [caseId, next, req]);
  try {
    if (step === 'LOAD') {
      const p = await payload(pool, ora, k);
      const key = await allOuKey();     // v48: an existing supplier's new sites go in one Sites request for all OUs
      const r = await call(ora, 'load_supplier', { portal_ref: ref, payload: JSON.stringify(p), ...(key ? { resp_key: key } : {}) }, ['request_id', 'next', 'status', 'message']);
      await pool.query('UPDATE supplier_case SET oracle_load=$2 WHERE id=$1', [caseId, loadNo]);
      await log(pool, caseId, step, 'OK', r.message, Number(r.request_id));
      await go(`WAIT_${r.next}`, Number(r.request_id));
    } else if (step === 'WAIT_SUPPLIER' || step === 'WAIT_SITES' || step === 'WAIT_CONTACTS') {
      // after Retry of a cancelled / failed import the request is cleared: read the interface again and submit what is still NEW
      if (k.oracle_req && !(await finished(ora, Number(k.oracle_req)))) return 'CREATING';
      const res = await loadResult(ora, ref);
      if (step === 'WAIT_SUPPLIER') {
        if (res.supplierStatus !== 'PROCESSED') throw fail(`Supplier import: ${res.supplierStatus ?? 'no row'} ${res.supplierReject ?? ''}`.trim());
        await pool.query('UPDATE supplier_case SET vendor_id=$2, supplier_number=$3 WHERE id=$1', [caseId, res.vendorId, res.supplierNumber]);
        await log(pool, caseId, step, 'OK', `Supplier ${res.supplierNumber} created`, Number(k.oracle_req));
      }
      if (step !== 'WAIT_CONTACTS') {
        const rej = res.sites.filter(s => s.status === 'REJECTED');
        if (rej.length && k.site_reload) {
          // v46i (3.42 pt 7): Retry after Master Data corrected the address - the corrected sites go in again as new interface rows
          // v47c (3.65): also the sites still waiting (NEW) with the old values - package v3.7 corrects those rows in place and
          // reuses the address (party site / location) the supplier already has in another OU (AP_DUP_PARTY_SITE_NAME, 33807)
          const p = await payload(pool, ora, k);
          const redo = res.sites.filter(s => s.status === 'REJECTED' || s.status === 'NEW');
          const sites = redo.map(r => { const x = (p.sites as any[]).find(y => Number(y.orgId) === Number(r.orgId)); return x ? { ...x, siteCode: r.siteCode } : null; }).filter(Boolean);
          await pool.query('UPDATE supplier_case SET site_reload=false WHERE id=$1', [caseId]);
          if (!sites.length) throw fail(`Site import rejected: ${rej.map(s => `${s.siteCode} (${ouName(s.orgId)}) ${s.reject ?? 'no reason given by Oracle'}`).join('; ')}`);
          const key = await allOuKey();
          const r = await call(ora, 'reload_sites', { portal_ref: ref, payload: JSON.stringify({ vendorId: res.vendorId ?? k.vendor_id, sites }), ...(key ? { resp_key: key } : {}) }, ['request_id', 'status', 'message']);
          await log(pool, caseId, step, 'OK', r.message, Number(r.request_id));
          await go('WAIT_SITES', Number(r.request_id));
          return 'CREATING';
        }
        if (rej.length) throw fail(`Site import rejected: ${rej.map(s => `${s.siteCode} (${ouName(s.orgId)}) ${s.reject ?? 'no reason given by Oracle'}`).join('; ')}`);
        const waiting = res.sites.find(s => s.status === 'NEW');
        if (waiting) {                                      // v48: one Sites import for all OUs (package v3.9), else per OU as before
          const r = await submitImport(ora, ref, 'SITES', waiting.orgId, await allOuKey());
          await log(pool, caseId, step, 'OK', r.message, Number(r.request_id));
          await go('WAIT_SITES', Number(r.request_id));
          return 'CREATING';
        }
        for (const s of res.sites)
          await pool.query(`UPDATE supplier_oracle_site SET vendor_site_id=$3, oracle_status='SITE' WHERE case_id=$1 AND site_code=$2 AND org_id=$4 AND vendor_site_id IS NULL`, [caseId, s.siteCode, s.vendorSiteId, s.orgId]);
        await pool.query('UPDATE supplier_case SET vendor_id=COALESCE(vendor_id,$2), supplier_number=COALESCE(supplier_number,$3) WHERE id=$1', [caseId, res.vendorId, res.supplierNumber]);
        await log(pool, caseId, step, 'OK', `Sites created: ${res.sites.map(s => `${s.siteCode} (${ouName(s.orgId)})`).join(', ')}`);
        const contactOrg = res.contacts.find(c => c.status === 'NEW') ? res.sites.find(s => res.contacts.some(c => c.status === 'NEW' && c.siteCode === s.siteCode))?.orgId : undefined;
        if (contactOrg) {
          const r = await submitImport(ora, ref, 'CONTACTS', contactOrg, await allOuKey());
          await go('WAIT_CONTACTS', Number(r.request_id));
        } else await go('BANKS');
      } else {
        const next = res.contacts.find(c => c.status === 'NEW');
        if (next) {
          const org = res.sites.find(s => s.siteCode === next.siteCode)?.orgId;
          const r = await submitImport(ora, ref, 'CONTACTS', org, await allOuKey());
          await go('WAIT_CONTACTS', Number(r.request_id));
          return 'CREATING';
        }
        const rej = res.contacts.filter(c => c.status === 'REJECTED');
        const done = res.contacts.filter(c => c.status === 'PROCESSED');
        // the supplier has one contact person: once Oracle has it, a rejected copy is the same person (duplicate name)
        if (rej.length && !done.length) {
          // v47d (3.66): the import can reject a contact without any reason (33807, request 184960301) - create it through
          // Oracle's contact API instead (package v3.8 create_contact); a refusal is a warning, the supplier goes on
          await log(pool, caseId, step, 'WARN', `Contact not created by the import${rej.some(c => c.reject) ? ` (${rej.map(c => c.reject).filter(Boolean).join(', ')})` : ' (no reason given by Oracle)'}; creating it through Oracle's contact API`);
          await contactByApi(ora, k, ref, caseId, res);
        } else
          await log(pool, caseId, step, 'OK', rej.length ? `Contact created on ${done.map(c => c.siteCode).join(', ')}; ${rej.length} copy(ies) at the same address skipped by Oracle (duplicate name)` : 'Contacts created');
        await go('BANKS');
      }
    } else if (step === 'BANKS') {
      // v47d (3.66): a case whose contact the import rejected before v47d (33807) gets it through the contact API once, on Retry
      const lg = (k.oracle_log ?? []) as { step: string; status: string; message: string }[];
      if (lg.some(e => e.step === 'WAIT_CONTACTS' && e.status === 'WARN' && /^Contact not created/.test(e.message)) && !lg.some(e => e.step === 'CONTACT_API'))
        await contactByApi(ora, k, ref, caseId, await loadResult(ora, ref));
      const banks = (await pool.query('SELECT * FROM supplier_bank WHERE case_id=$1 ORDER BY id', [caseId])).rows;
      const sites = (await pool.query(`SELECT o.*, g.bank_id FROM supplier_oracle_site o JOIN supplier_site g ON g.id=o.gst_site_id
                                        WHERE o.case_id=$1 AND o.oracle_status='SITE' ORDER BY o.id`, [caseId])).rows;
      const siteBankIds = (await pool.query('SELECT bank_id FROM supplier_site WHERE case_id=$1 AND bank_id IS NOT NULL', [caseId])).rows.map(r => Number(r.bank_id));
      const main = banks.find(b => !siteBankIds.includes(Number(b.id)));
      const defaults = await setting<Record<string, any>>(pool, 'supplier_site_defaults');
      for (const s of sites) {
        // the site's own account ("Different bank account for a site"), else the supplier's main account
        const bank = banks.find(b => Number(b.id) === Number(s.bank_id)) ?? main;
        if (!bank) throw fail('No verified bank account on the request');
        const r = await call(ora, 'set_bank', { portal_ref: ref, vendor_site_id: Number(s.vendor_site_id), ifsc: bank.ifsc, account_num: decrypt(bank.account_enc),
          holder_name: bank.holder_name, swift: bank.swift, iban: bank.iban, currency: bank.currency ?? 'INR' }, ['ext_bank_account_id', 'status', 'message']);
        await log(pool, caseId, step, 'OK', `${s.site_code} (${ouName(s.org_id)}): ${r.message}`);
        // default payment method on the site payee: the Sites import does not set it from the interface
        // (SUP_PAYMETHOD.xlsx PM1/R2, EBS_TEST 21-Nov); package v2.5 set_site_pay_method (Decision Log 2.90/2.91)
        const method = k.dk?.method ?? defaults?.[String(s.org_id)]?.paymentMethod;
        if (method) {
          const m = await call(ora, 'set_site_pay_method', { portal_ref: ref, vendor_site_id: Number(s.vendor_site_id), method }, ['status', 'message']);
          await log(pool, caseId, step, 'OK', `${s.site_code} (${ouName(s.org_id)}): ${m.message}`);
        }
        await pool.query(`UPDATE supplier_oracle_site SET ext_bank_account_id=$2, oracle_status='BANK' WHERE id=$1`, [s.id, Number(r.ext_bank_account_id)]);
      }
      await go('REGS');
    } else if (step === 'REGS') {
      const map = await setting<Record<string, string>>(pool, 'supplier_vendor_type');
      const pan = k.data?.domestic === 'Import' ? null : k.pan;
      const sites = (await pool.query(`SELECT o.*, s.reg_type, s.gstin, s.state_code FROM supplier_oracle_site o JOIN supplier_site s ON s.id=o.gst_site_id
                                        WHERE o.case_id=$1 AND o.oracle_status='BANK' ORDER BY o.id`, [caseId])).rows;
      for (const s of sites) {
        const r = await call(ora, 'set_registrations', { portal_ref: ref, vendor_site_id: Number(s.vendor_site_id), pan,
          gstin: gstNumber(s), tds_section: pan ? s.tds_section : null, vendor_type: pan ? vendorType(pan, map) : null,
          party_class: partyClass(s.reg_type, s.state_code, s.org_id) }, ['status', 'message']);
        await pool.query(`UPDATE supplier_oracle_site SET oracle_status='REGISTRATIONS' WHERE id=$1`, [s.id]);
        await log(pool, caseId, step, 'OK', `${s.site_code} (${ouName(s.org_id)}): ${r.message}`);
      }
      await go('VERIFY');
    } else if (step === 'VERIFY') {
      const sites = (await pool.query(`SELECT o.*, s.reg_type, s.gstin FROM supplier_oracle_site o JOIN supplier_site s ON s.id=o.gst_site_id
                                        WHERE o.case_id=$1 AND o.oracle_status='REGISTRATIONS' ORDER BY o.id`, [caseId])).rows;
      const issues: string[] = [];
      if (sites.length) {
        const binds: Record<string, unknown> = {}; sites.forEach((s, i) => { binds['s' + i] = Number(s.vendor_site_id); });
        const rows = await ora.select(`SELECT vendor_site_id, gstin, pan, tds_section FROM apps.xxdk_ap_portal_sup_v
                                        WHERE vendor_site_id IN (${sites.map((_, i) => ':s' + i).join(',')})`, binds);
        const n = (x: unknown) => String(x ?? '').toUpperCase().replace(/\s/g, '');
        for (const s of sites) {
          const o = rows.find(r => Number(r.vendor_site_id) === Number(s.vendor_site_id));
          if (!o) { issues.push(`${s.site_code}: not visible in Oracle`); continue; }
          if (k.data?.domestic !== 'Import' && o.pan !== k.pan) issues.push(`${s.site_code}: PAN not registered`);
          const want = s.reg_type === 'Unregistered' || s.reg_type === 'Importer' ? null : s.gstin;
          if (want !== (['URD', 'IMPORT'].includes(o.gstin) ? null : o.gstin ?? null)) issues.push(`${s.site_code}: GSTIN not registered`);
          if (k.data?.domestic !== 'Import' && n(o.tds_section) !== n(s.tds_section)) issues.push(`${s.site_code}: TDS section ${o.tds_section ?? 'none'} instead of ${s.tds_section ?? 'none'}`);
        }
      }
      if (issues.length) throw fail(`Check after creation: ${issues.join('; ')}`);
      await pool.query(`UPDATE supplier_oracle_site SET oracle_status='DONE' WHERE case_id=$1 AND vendor_site_id IS NOT NULL`, [caseId]);
      const kk = (await pool.query('SELECT * FROM supplier_case WHERE id=$1', [caseId])).rows[0];
      await pool.query(`UPDATE supplier_case SET status='ACTIVE', oracle_step='DONE', oracle_req=NULL, change_kind=NULL, new_ou_ids='{}', linked_at=now(), updated_at=now() WHERE id=$1`, [caseId]);
      if (kk.app_user_id) await pool.query(`UPDATE app_user SET supplier_ref=$2 WHERE id=$1`, [kk.app_user_id, kk.supplier_number]);
      await audit(pool, { actorId: null, action: 'SUPPLIER_CREATED_IN_ORACLE', entity: 'supplier_case', entityKey: String(caseId),
        newValue: { supplierNumber: kk.supplier_number, vendorId: kk.vendor_id, sites: sites.map(s => ({ org: s.org_id, site: s.site_code, id: s.vendor_site_id })) } });
      await log(pool, caseId, step, 'OK', `Active: supplier ${kk.supplier_number}`);
      await sendMail(pool, kk.contact_email, kk.change_kind ? `Dorf Ketal: new site ready (${ref})` : `Your Dorf Ketal supplier account is ready (${ref})`,
        kk.change_kind ? `Your new site with Dorf Ketal is set up (supplier number ${kk.supplier_number}, request ${ref}).`
                       : `Your supplier number with Dorf Ketal is ${kk.supplier_number}. You can now see purchase orders and submit invoices on the supplier portal.`);
      return 'ACTIVE';
    }
    return 'CREATING';
  } catch (e) {
    const msg = (e as Error).message;
    await log(pool, caseId, step, 'ERROR', msg, k.oracle_req);
    await pool.query(`UPDATE supplier_case SET status='ORACLE_ERROR', updated_at=now() WHERE id=$1`, [caseId]);
    await audit(pool, { actorId: null, action: 'SUPPLIER_ORACLE_ERROR', entity: 'supplier_case', entityKey: String(caseId), newValue: { step, message: msg.slice(0, 500) } });
    const inv = (await pool.query('SELECT login_id FROM app_user WHERE id=$1', [k.master_by ?? k.approved_by ?? k.invited_by])).rows[0];
    if (inv) await sendMail(pool, inv.login_id, `Supplier ${k.legal_name} (${ref}): Oracle creation stopped`   /* v48d (4.19 E16: SP reference in the subject) */, `Case ${ref} stopped at step ${step}:\n${msg}\n\nFix the cause, then click Retry on the request (Master data › Ready for Oracle).`);
    return 'ORACLE_ERROR';
  }
}

/** Scheduler: moves every case in CREATING on by one step. */
export async function supplierTick(): Promise<number> {
  if (!oracleConfigured()) return 0;
  const ids = (await pool.query(`SELECT id FROM supplier_case WHERE status='CREATING' ORDER BY updated_at LIMIT 10`)).rows.map(r => Number(r.id));
  for (const id of ids) {
    // run steps back to back until the case waits for a concurrent request or stops
    for (let i = 0; i < 10; i++) {
      const before = (await pool.query('SELECT oracle_step FROM supplier_case WHERE id=$1', [id])).rows[0]?.oracle_step;
      if ((await advance(id)) !== 'CREATING') break;
      const after = (await pool.query('SELECT oracle_step FROM supplier_case WHERE id=$1', [id])).rows[0]?.oracle_step;
      if (after === before) break;
    }
  }
  return ids.length;
}
