// Vendor onboarding rules (FSD Module A, Solution Design Module A, prototype "Supplier registration" and
// "Vendor onboarding review"): the 7 registration steps with their fields, what is mandatory (red fields of the
// Vendor Master Creation Template + Onboarding fields settings), the documents each step needs, and the checks
// grouped by Area as the prototype shows them. Statutory points are FOR TAX REVIEW, not final treatment.
import type { Q } from '../db.js';
import { oracle, oracleConfigured, oracleLive, type OracleSource } from './oracle.js';
import {
  type Check, CONSTITUTIONS, PIN_RE, STATES, bankChecks, companyChecks, gstSiteChecks, maskAcct, maskGstin, maskPan,
  msmeChecks, nameSim, normName, panChecks,
} from './kyc.js';
import { foreignAddressErrors } from './foreignAddress.js';

export const OUS: Record<number, string> = { 722: 'Taloja / Mumbai', 102: 'Dadra', 1193: 'Dahej', 1499: 'Lote', 1801: 'Mundra' };
export const OPEN = ['PENDING_INVITE', 'INVITED', 'DRAFT', 'SUBMITTED', 'RETURNED', 'APPROVED', 'CREATING', 'ORACLE_ERROR', 'ACTIVE'];
export const STEPS = ['Company', 'Tax identity', 'GST sites', 'MSME', 'Bank', 'Contacts', 'Review'];
/** Check areas shown under "Checks on this step" (prototype stepCs). */
export const STEP_AREAS: string[][] = [['Company'], ['PAN'], ['GST'], ['MSME'], ['Bank'], [], []];
export const REG_TYPES = ['Registered', 'Unregistered', 'Composite', 'SEZ', 'Importer'];
export const BUSINESS = ['Manufacturer', 'Trader', 'Dealer', 'Service provider', 'Indentor'];
export const ENTERPRISE = ['Micro', 'Small', 'Medium'];
export const ACTIVITY = ['MANUFACTURING', 'SERVICE', 'TRADING'];
export const ACCT_TYPES = ['Current', 'Savings', 'Cash credit'];
export const SERVICE_TYPES = ['Not applicable', '105-ZZX - Travel Agents', '105-ZZA - Storage & Warehouse', '105-ZZP - Transport of goods by Road',
  '105-H - Custom House Agent', "105-R - Management Consultant's Services", '105-ZZZZA - Works contract service', '105-ZZQ - Commercial or Industrial construction services'];
export const NO_TDS = 'No Taxes Applicable';

export type Mode = 'H' | 'O' | 'R';
export type Fields = Record<string, Mode>;
export type Reg = Record<string, any>;     // the supplier's form (prototype field names)
export type GstRow = { id?: number; regType: string; gstin?: string | null; addressLine1?: string | null; addressLine2?: string | null;
  addressLine3?: string | null; addressLine4?: string | null; city?: string | null; stateCode?: string | null; province?: string | null; pin?: string | null; oracleKnown?: boolean;
  /** "Different bank account for a site" (prototype step 5): the site's own account, else the main one */
  bank?: { id: number; ifsc: string | null; holder: string; acctType: string | null; masked: string; hash?: string } | null };
export type Doc = { kind: string; ref_id: number | null };

export async function onboardingFields(db: Q): Promise<Fields> {
  return (await db.query(`SELECT value FROM setting WHERE key='onboarding_fields'`)).rows[0]?.value ?? {};
}
const on = (F: Fields, k: string) => (F[k] ?? 'O') !== 'H';
const req = (F: Fields, k: string) => (F[k] ?? 'O') === 'R';
const imp = (d: Reg) => d.domestic === 'Import';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Field errors of one step (blocks Next and Submit). docs = documents uploaded so far. */
export function stepErrors(step: number, d: Reg, gst: GstRow[], F: Fields, docs: Doc[], hasAccount: boolean, account?: { acct?: string; acct2?: string }): Record<string, string> {
  const e: Record<string, string> = {};
  const need = (k: string, label: string, cond = true) => { if (cond && (d[k] === undefined || d[k] === null || String(d[k]).trim() === '')) e[k] = `${label} is mandatory`; };
  const doc = (kind: string, ref?: number) => docs.some(x => x.kind === kind && (ref === undefined || Number(x.ref_id) === ref));
  if (step === 0) {
    need('legalName', 'Legal name'); need('constitution', 'Constitution'); need('domestic', 'Domestic or import');
    need('trade', 'Trade name', req(F, 'trade')); need('business', 'Type of business', req(F, 'business'));
    need('goods', 'Supplies'); need('currency', 'Invoice currency'); need('purpose', 'Business purpose');
    if (!imp(d)) need('cin', d.constitution === 'LLP' ? 'LLPIN' : 'CIN', ['Company', 'LLP'].includes(d.constitution) || req(F, 'cin'));
    if (!imp(d)) need('tan', 'TAN', req(F, 'tan'));
    if (imp(d)) need('country', 'Country');
    need('iecCode', 'IEC code', d.iec === 'Yes');
    if (d.constitution && !CONSTITUTIONS[d.constitution]) e.constitution = 'Pick a constitution from the list';
    if (d.tan && !/^[A-Z]{4}[0-9]{5}[A-Z]$/.test(String(d.tan).toUpperCase())) e.tan = 'TAN must be 4 letters, 5 digits, 1 letter';
    if (d.iecCode && !/^[A-Z0-9]{10}$/.test(String(d.iecCode).toUpperCase())) e.iecCode = 'IEC code is 10 characters';
    if (!imp(d) && req(F, 'incorporation') && ['Company', 'LLP', 'Firm'].includes(d.constitution) && !doc('INCORPORATION')) e.incorporationDoc = 'Upload the incorporation certificate / partnership deed';
    if (req(F, 'quality') && !doc('QUALITY')) e.qualityDoc = 'Upload the quality certificate';
  }
  if (step === 1) {
    if (!imp(d)) need('pan', 'PAN');            // v44 item 3: a foreign supplier gives its tax ID only if it has one
    if (!imp(d)) need('s194q', '194Q applicable', req(F, 's194q'));
    if (!imp(d) && d.pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(String(d.pan))) e.pan = 'PAN must be 5 letters, 4 digits, 1 letter (e.g. AAAAA9999A)';
    if (!imp(d) && !doc('PAN')) e.panDoc = 'Upload the PAN copy';
    if (req(F, 'ldc') && !doc('LDC')) e.ldcDoc = 'Upload the lower-deduction certificate';
    if (imp(d) && req(F, 'trc') && !doc('TRC')) e.trcDoc = 'Upload the TRC / Form 10F';
  }
  if (step === 2) {
    if (!gst.length) e.gst = 'Add at least one GST site';
    gst.forEach((g, n) => {
      const p = `gst.${n}.`;
      if (!REG_TYPES.includes(g.regType)) e[p + 'regType'] = 'Pick the registration type';
      if (!['Unregistered', 'Importer'].includes(g.regType) && !g.gstin) e[p + 'gstin'] = 'GSTIN is mandatory';
      if (!g.addressLine1) e[p + 'addressLine1'] = 'Address line 1 is mandatory';
      if (req(F, 'city') && !g.city) e[p + 'city'] = 'City is mandatory';
      if (!imp(d) && !g.stateCode) e[p + 'stateCode'] = 'State is mandatory';
      if (g.stateCode && !STATES[g.stateCode]) e[p + 'stateCode'] = 'Pick a state from the list';
      if (req(F, 'pin') && !g.pin) e[p + 'pin'] = 'PIN code is mandatory';
      if (g.pin && !imp(d) && !PIN_RE.test(g.pin)) e[p + 'pin'] = 'PIN code is 6 digits';
      // v46g point 6: suppliers outside India - state / province, postal code per country, address line 1 not the country
      if (imp(d)) for (const [k, m] of Object.entries(foreignAddressErrors(d.country, g))) e[p + k] = m;
      // v48f (tracker row 7): one GSTIN may have several supply addresses; the certificate is uploaded once for the GSTIN
      const sameGstinDoc = !!g.gstin && gst.some(o => o !== g && o.id && String(o.gstin ?? '').toUpperCase() === String(g.gstin).toUpperCase() && doc('GST', o.id));
      if (g.id && !g.oracleKnown) {
        if (['Registered', 'Composite', 'SEZ'].includes(g.regType) && !doc('GST', g.id) && !sameGstinDoc) e[p + 'doc'] = 'Upload the GST registration certificate';
        if (g.regType === 'Unregistered' && !doc('GST_DECL', g.id)) e[p + 'doc'] = 'Upload the GST non-registration declaration';
      } else if (!g.oracleKnown && g.regType !== 'Importer') e[p + 'doc'] = 'Upload the GST certificate or declaration';
    });
    // v48f (tracker row 7): the same GSTIN may come again with another supply address (each address = its own Oracle site);
    // the same GSTIN with the same address is a duplicate
    const ga = gst.filter(g => g.gstin).map(g => `${String(g.gstin).toUpperCase()}|${String(g.addressLine1 ?? '').trim().toUpperCase().replace(/\s+/g, ' ')}|${String(g.pin ?? '').trim()}`);
    if (new Set(ga).size !== ga.length) e.gst = 'The same GSTIN is entered twice with the same address: add a different supply address, or remove the extra row';
  }
  if (step === 3 && !imp(d)) {   // MSME (MSMED Act) applies to Indian enterprises only (item 3)
    need('msme', 'Registered under MSMED Act');
    if (d.msme === 'Yes') {
      need('udyam', 'Udyam number'); need('enterprise', 'Type of enterprise');
      need('activity', 'Major activity', req(F, 'activity')); need('year', 'Classification year', req(F, 'year'));
      if (!doc('UDYAM')) e.udyamDoc = 'Upload the Udyam certificate';
    }
    if (d.msme === 'No' && !doc('MSME_DECL')) e.msmeDecl = 'Upload the signed MSME non-registration declaration';
  }
  if (step === 4) {
    if (!hasAccount || account?.acct) {
      if (!account?.acct) e.acct = 'Account number is mandatory';
      else if (!imp(d) && !/^[0-9]{9,18}$/.test(account.acct)) e.acct = 'Account number must be 9 to 18 digits';
      if (account?.acct !== account?.acct2) e.acct2 = 'Account numbers do not match';
    }
    need('bankName', 'Name on bank account'); need('acctType', 'Account type', req(F, 'acctType'));
    if (imp(d)) need('swift', 'SWIFT code'); else need('ifsc', 'IFSC');
    if (!docs.some(x => x.kind === 'CHEQUE' && x.ref_id == null)) e.cheque = 'Upload a cancelled cheque or bank letter';
    gst.forEach((g, n) => { if (g.bank && g.id && !doc('CHEQUE', g.id)) e[`site.${n}.cheque`] = `Site ${n + 1}: upload the cancelled cheque of its own account`; });
  }
  if (step === 5) {
    need('first', 'Contact first name', req(F, 'contact')); need('last', 'Contact last name', req(F, 'contact'));
    need('title', 'Job title', req(F, 'title')); need('phone', 'Phone', req(F, 'phone'));
    need('cemail', 'Email 1'); need('email2', 'Email 2', req(F, 'email2'));
    for (const k of ['cemail', 'email2', 'email3', 'email4']) if (d[k] && !EMAIL.test(String(d[k]))) e[k] = 'Not a valid e-mail address';
    if (d.phone && !/^\+?[0-9 -]{8,16}$/.test(String(d.phone))) e.phone = 'Phone: 8 to 16 digits';
  }
  if (step === 6 && d.decl !== true) e.decl = 'Tick the declaration';
  return e;
}

export const allErrors = (d: Reg, gst: GstRow[], F: Fields, docs: Doc[], hasAccount: boolean): Record<string, string> =>
  Object.assign({}, ...[0, 1, 2, 3, 4, 5].map(s => stepErrors(s, d, gst, F, docs, hasAccount)));

/** Supplier-side checks: what the prototype's kycChecks shows (area, check, result, detail, owner). */
export function formChecks(d: Reg, gst: GstRow[], F: Fields, docs: Doc[], bank: { ifsc?: string; swift?: string; last4?: string; holder?: string } | null,
                           branchKnown: boolean | null, account?: { acct?: string; acct2?: string }): Check[] {
  const c: Check[] = [];
  const pan = String(d.pan ?? '').toUpperCase();
  c.push(...companyChecks(d));
  if (d.legalName !== undefined) {
    const miss = (Object.values(allErrors(d, gst, F, docs, !!bank)) as string[]).filter(m => m.endsWith('is mandatory')).map(m => m.replace(' is mandatory', ''));
    c.push({ area: 'Form', check: 'Mandatory fields', result: miss.length ? 'FAIL' : 'PASS', message: miss.length ? `Missing: ${[...new Set(miss)].join(', ')}.` : 'All mandatory fields filled.', owner: 'Supplier' });
  }
  if (!imp(d) && d.pan !== undefined) c.push(...panChecks(pan, d.constitution ?? '', d.legalName ?? ''));
  gst.forEach((g, i) => c.push(...gstSiteChecks(g, pan, i + 1)));
  if (gst.some(g => g.regType === 'Unregistered') && gst.length === 1 && d.domestic !== 'Import') { /* URD only: Tax note already on the site */ }
  if (!imp(d)) c.push(...msmeChecks(d, docs.some(x => x.kind === 'MSME_DECL')));
  if (bank || account?.acct) c.push(...bankChecks({ domestic: !imp(d), ifsc: d.ifsc, swift: d.swift, account: account?.acct, account2: account?.acct2,
    holderName: d.bankName, hasCheque: docs.some(x => x.kind === 'CHEQUE' && x.ref_id == null) }, d.legalName ?? '', branchKnown));
  gst.forEach((g, n) => { if (g.bank) c.push(...bankChecks({ domestic: !imp(d), ifsc: g.bank.ifsc, holderName: g.bank.holder,
    hasCheque: docs.some(x => x.kind === 'CHEQUE' && Number(x.ref_id) === g.id) }, d.legalName ?? '', null, `Bank site ${n + 1}`).filter(x => x.check !== 'IFSC in Oracle')); });
  return c;
}

// ---------------------------------------------------------------- loading a case

export async function loadForm(db: Q, id: number) {
  const k = (await db.query('SELECT * FROM supplier_case WHERE id=$1', [id])).rows[0];
  if (!k) return null;
  const gst: GstRow[] = (await db.query('SELECT * FROM supplier_site WHERE case_id=$1 ORDER BY id', [id])).rows.map(s => ({
    id: Number(s.id), regType: s.reg_type, gstin: s.gstin, addressLine1: s.address_line1, addressLine2: s.address_line2, addressLine3: s.address_line3,
    addressLine4: s.address_line4, city: s.city, stateCode: s.state_code, province: s.province ?? null, pin: s.pin, oracleKnown: s.oracle_known, bankId: s.bank_id == null ? null : Number(s.bank_id) }));
  const banks = (await db.query('SELECT * FROM supplier_bank WHERE case_id=$1 ORDER BY id', [id])).rows;
  for (const g of gst as (GstRow & { bankId?: number | null })[]) {
    const b = banks.find(x => Number(x.id) === g.bankId);
    g.bank = b ? { id: Number(b.id), ifsc: b.ifsc, holder: b.holder_name, acctType: b.account_type, masked: `XXXXXX${b.account_last4}`, hash: b.account_hash } : null;
    delete g.bankId;
  }
  const bank = banks.find(b => !gst.some(g => g.bank?.id === Number(b.id))) ?? null;     // the main account
  const docs = (await db.query('SELECT id, kind, ref_id, file_name, mime, size_bytes, uploaded_at, valid_to::text AS valid_to FROM supplier_doc WHERE case_id=$1 ORDER BY id', [id])).rows
    .map(x => ({ ...x, id: Number(x.id), ref_id: x.ref_id == null ? null : Number(x.ref_id) }));
  return { k, d: (k.data ?? {}) as Reg, gst, bank, docs };
}

export async function branchKnown(ifsc?: string | null): Promise<{ known: boolean | null; bank?: string; branch?: string; address?: string; micr?: string }> {
  if (!ifsc || !oracleConfigured()) return { known: null };
  try {
    const r = await (await oracle()).select(`SELECT bank_name, bank_branch_name, city, state FROM apps.xxdk_ap_portal_bank_branch_v
                                             WHERE ifsc = :i AND (end_date IS NULL OR end_date > SYSDATE) AND ROWNUM = 1`, { i: String(ifsc).toUpperCase() });
    return r.length ? { known: true, bank: r[0].bank_name, branch: r[0].bank_branch_name, address: [r[0].city, r[0].state].filter(Boolean).join(', ') || undefined } : { known: false };
  } catch { return { known: null }; }
}

/** All checks of a case (supplier form + duplicates + sanctions), stored on the case. */
export async function runChecks(db: Q, id: number): Promise<Check[]> {
  const f = await loadForm(db, id);
  if (!f) return [];
  const { k, d, gst, bank, docs } = f;
  const F = await onboardingFields(db);
  const br = await branchKnown(bank?.ifsc);
  let out = formChecks(d, gst, F, docs, bank ? { ifsc: bank.ifsc, swift: bank.swift, last4: bank.account_last4, holder: bank.holder_name } : null, br.known);
  // an existing Oracle supplier (portal access, new GST site, new OU): company, bank and contacts are already in Oracle and were not
  // asked again (Mitesh 24-Nov: Wowtruck's new GST site could not be approved) – only the NEW sites must be complete
  if (k.kind === 'EXISTING') {
    const newIdx = gst.map((g, i) => (g.oracleKnown ? -1 : i)).filter(i => i >= 0);
    const miss = Object.entries(allErrors(d, gst, F, docs, !!bank)).filter(([key, m]) => newIdx.some(i => key.startsWith(`gst.${i}.`)) && /mandatory|Upload/i.test(String(m)))
      .map(([, m]) => String(m).replace(' is mandatory', ''));
    out = out.map(c => c.area === 'Form' && c.check === 'Mandatory fields'
      ? { ...c, check: 'Mandatory fields (new sites)', result: miss.length ? 'FAIL' : 'PASS',
          message: miss.length ? `Missing on the new GST site: ${[...new Set(miss)].join(', ')}.` : 'New GST site complete. Company, bank and contacts are as in Oracle (supplier ' + (k.supplier_number ?? '') + ').' } as Check : c);
  }
  const pan = String(d.pan ?? k.pan ?? '').toUpperCase();
  const gstins = gst.filter(g => g.gstin).map(g => String(g.gstin).toUpperCase());

  // duplicates among other portal cases
  const other = (await db.query(
    `SELECT DISTINCT x.portal_ref, x.legal_name, 'PAN' AS what FROM supplier_case x WHERE x.id <> $1 AND x.pan = $2 AND x.status = ANY($3)
     UNION SELECT DISTINCT x.portal_ref, x.legal_name, 'GSTIN' FROM supplier_case x JOIN supplier_site s ON s.case_id = x.id
      WHERE x.id <> $1 AND s.gstin = ANY($4) AND x.status = ANY($3)
     UNION SELECT DISTINCT x.portal_ref, x.legal_name, 'bank account' FROM supplier_case x JOIN supplier_bank b ON b.case_id = x.id
      WHERE x.id <> $1 AND b.account_hash = ANY($5) AND x.status = ANY($3)`,
    [id, pan || null, OPEN, gstins, [bank?.account_hash, ...gst.map(g => g.bank?.hash)].filter(Boolean)])).rows;
  for (const o of other) out.push({ area: 'Duplicates', check: `Same ${o.what} in the portal`, result: o.what === 'bank account' ? 'FAIL' : 'WARN',
    message: `Same ${o.what} as portal request ${o.portal_ref} (${o.legal_name})${o.what === 'bank account' ? ' – possible fraud, Finance to review' : ': merge or reject one request'}.`, owner: 'Finance' });
  const ora = await oracleDuplicates(k, pan, gstins, [bank?.account_hash, ...gst.map(g => g.bank?.hash)].filter(Boolean) as string[], d.legalName ?? k.legal_name);
  out.push(...ora.checks);

  // sanction screening state (D34): screening runs at submission and weekly
  const hits = (await db.query(`SELECT status, count(*)::int AS n FROM sanction_hit WHERE subject=$1 GROUP BY status`, [`CASE:${id}`])).rows;
  const open = hits.filter(h => ['POSSIBLE', 'AWAITING_CFO'].includes(h.status)).reduce((a, h) => a + h.n, 0);
  const tm = hits.some(h => h.status === 'TRUE_MATCH');
  if (k.sanction_at || hits.length) out.push(tm ? { area: 'Sanctions', check: 'Sanction screening', result: 'FAIL', message: 'True match confirmed by the CFO: the supplier is blocked.', owner: 'Finance' }
    : open ? { area: 'Sanctions', check: 'Sanction screening', result: 'WARN', message: `${open} possible match(es) in Sanction screening: the supplier cannot be approved until Finance clears them (a true match needs the CFO).`, owner: 'Finance' }
    : { area: 'Sanctions', check: 'Sanction screening', result: 'PASS', message: 'No match above the threshold on OFAC, UN, EU, UK and India MHA lists.', owner: 'Finance' });
  await db.query('UPDATE supplier_case SET checks=$2, checks_at=now() WHERE id=$1', [id, JSON.stringify(out)]);
  return out;
}

/** READ-ONLY duplicate search in Oracle (V11 PAN / GSTIN / name, V12 bank). An EXISTING case's own supplier is not a duplicate. */
export async function oracleDuplicates(k: any, pan: string, gstins: string[], acctHashes: string[], name: string, live = false) {
  const checks: Check[] = [];
  const rows: { rule: string; result: 'FAIL' | 'WARN'; vendorId: number; supplierNumber: string; vendorName: string; action: string }[] = [];
  if (!oracleConfigured()) {
    checks.push({ area: 'Duplicates', check: 'Duplicate in Oracle', result: 'WARN', message: 'Oracle is not connected on this server: Master Data checks PAN, GSTIN and bank in Oracle by hand.', owner: 'Master Data' });
    return { checks, rows, ran: false };
  }
  let ora: OracleSource;
  // v46g point 7: the portal copy of Oracle, except the live re-check just before creation in Oracle (live = true)
  try { ora = live ? await oracleLive() : await oracle(); } catch (e) {
    checks.push({ area: 'Duplicates', check: 'Duplicate in Oracle', result: 'WARN', message: `Oracle not reachable: ${(e as Error).message.slice(0, 200)}`, owner: 'Master Data' });
    return { checks, rows, ran: false };
  }
  try {
    const own = k.vendor_id ? Number(k.vendor_id) : -1;
    const b: Record<string, unknown> = { p: pan || '-', own, n: normName(name).split(' ')[0] || '-' };
    gstins.forEach((g, i) => { b['g' + i] = g; });
    const hits = await ora.select(
      `SELECT DISTINCT vendor_id, supplier_number, vendor_name, pan, gstin FROM apps.xxdk_ap_portal_sup_v
        WHERE vendor_id <> :own AND (pan = :p ${gstins.length ? `OR gstin IN (${gstins.map((_, i) => ':g' + i).join(',')})` : ''}
              OR UPPER(vendor_name) LIKE '%' || :n || '%') AND ROWNUM <= 200`, b);
    const seen = new Set<string>();
    for (const h of hits) {
      const add = (rule: string, result: 'FAIL' | 'WARN', action: string) => {
        const key = `${rule}|${h.vendor_id}`; if (seen.has(key)) return; seen.add(key);
        rows.push({ rule, result, vendorId: Number(h.vendor_id), supplierNumber: String(h.supplier_number), vendorName: String(h.vendor_name), action });
      };
      if (pan && h.pan === pan) add('Same PAN on active supplier', 'FAIL', 'Link existing / add site');
      if (h.gstin && gstins.includes(h.gstin)) add('Same GSTIN', 'FAIL', 'Link existing');
      if (normName(h.vendor_name) === normName(name) && h.pan !== pan) add('Same normalised name', 'WARN', 'Review');
      else if (nameSim(h.vendor_name, name) >= 0.85 && h.pan !== pan) add('Similar name', 'WARN', 'Review');
    }
    for (const acctHash of acctHashes) {
      const bh = await ora.select(`SELECT DISTINCT b.vendor_id, s.supplier_number, s.vendor_name FROM apps.xxdk_ap_portal_sup_bank_v b
                                     JOIN apps.xxdk_ap_portal_sup_v s ON s.vendor_id = b.vendor_id
                                    WHERE b.vendor_id <> :own AND b.account_hash = :h AND ROWNUM <= 20`, { own, h: acctHash });
      for (const h of bh) rows.push({ rule: 'Same bank account on a different supplier', result: 'FAIL', vendorId: Number(h.vendor_id), supplierNumber: String(h.supplier_number),
        vendorName: String(h.vendor_name), action: 'Stop: Finance fraud check' });
    }
    for (const r of rows) checks.push({ area: 'Duplicates', check: r.rule, result: r.rule.startsWith('Same bank') ? 'FAIL' : r.result === 'FAIL' ? 'WARN' : 'WARN',
      message: `${r.vendorName} (${r.supplierNumber}) in Oracle. ${r.rule.startsWith('Same bank') ? 'Possible fraud: Finance to review.' : r.result === 'FAIL' ? 'Master Data links to it and adds the site instead of creating a duplicate.' : 'Reviewer to check.'}`,
      owner: r.rule.startsWith('Same bank') ? 'Finance' : 'Master Data' });
    if (!rows.length) checks.push({ area: 'Duplicates', check: 'Duplicate in Oracle', result: 'PASS', message: 'No supplier in Oracle with the same PAN, GSTIN, bank account or normalised name.', owner: 'Master Data' });
    return { checks, rows, ran: true };
  } catch (e) {
    checks.push({ area: 'Duplicates', check: 'Duplicate in Oracle', result: 'WARN', message: `Oracle duplicate check could not run: ${(e as Error).message.slice(0, 200)}. Re-run the checks.`, owner: 'Master Data' });
    return { checks, rows, ran: false };
  }
}

// ---------------------------------------------------------------- views of a case

const TDS_TYPE = (d: Reg) => d.domestic === 'Import' ? 'Foreign' : !d.pan ? 'No PAN' : CONSTITUTIONS[d.constitution]?.tds ?? 'Other Persons';
export const tdsTypeOf = TDS_TYPE;
// v48f (tracker row 6, Decision Log 4.55): 100% advance terms are paid before supply, so they are within the MSME 45 days
// (Sec 43B(h); Tax team to confirm). Terms that are an advance plus a balance count the balance's days ("20% advance, 80% 30 days" = 30).
export const termDays = (name?: string | null) => {
  if (!name) return null;
  if (/immediate/i.test(name) || /100\s*%\s*(adv|advance)|^\s*(full\s+)?advance\b|against\s+(pi|proforma)/i.test(name)) return 0;
  return Number((/(\d+)\s*days?/i.exec(name) ?? [])[1] ?? NaN);
};

/** Masked form as Finance / Master Data see it. */
export function maskedForm(f: NonNullable<Awaited<ReturnType<typeof loadForm>>>) {
  const { d, gst, bank } = f;
  return {
    d: { ...d, pan: d.domestic === 'Import' ? d.pan : maskPan(d.pan), acct: bank ? maskAcct(bank.account_last4) : '' },
    gst: gst.map(g => ({ ...g, gstinMasked: maskGstin(g.gstin), bank: g.bank ? { ...g.bank, hash: undefined } : null })),
    bank: bank ? { ifsc: bank.ifsc, swift: bank.swift, iban: bank.iban ? `XXXX${String(bank.iban).slice(-4)}` : null, bank: bank.bank_name, branch: bank.branch_name,
                   bankAddr: bank.bank_address, micr: bank.micr, holder: bank.holder_name, type: bank.account_type, masked: maskAcct(bank.account_last4) } : null,
  };
}

/** Oracle MSME flexfield as it goes to Oracle (context MSME, ATTRIBUTE1-6; DK_EBS_MSME_DFF_Values.xlsx, S6b). */
export function msmeDff(d: Reg, hasDecl: boolean) {
  const y = d.msme === 'Yes';
  return { ATTRIBUTE1: y ? 'YES' : 'NO', ATTRIBUTE2: y ? d.udyam ?? null : null, ATTRIBUTE3: y ? d.enterprise ?? null : hasDecl ? 'Declaration Received' : 'Not An MSME',
           ATTRIBUTE4: y ? d.year ?? null : null, ATTRIBUTE5: y ? d.msmeDate ?? null : null, ATTRIBUTE6: y ? d.activity ?? null : hasDecl ? 'Declaration Received' : null };
}
