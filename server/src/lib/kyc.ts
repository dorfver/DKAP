// Supplier KYC checks (FSD A3). Pure functions: each returns PASS / WARN / FAIL with a message and an owner.
// Tax / statutory points here are FOR TAX TEAM REVIEW (PAN holder types, GSTIN rules, MSME), not final treatment.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export type Result = 'PASS' | 'WARN' | 'FAIL' | 'INFO';   // v48e: INFO = for information only (grey; no reason, never stops)
export type Owner = 'Supplier' | 'Finance' | 'Tax' | 'Master Data';
/** One check as shown in the prototype's table: Area, Check, Result, Detail, Owner. */
export type Check = { area: string; check: string; result: Result; message: string; owner: Owner };

export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
export const UDYAM_RE = /^UDYAM-[A-Z]{2}-[0-9]{2}-[0-9]{7}$/;
export const PIN_RE = /^[1-9][0-9]{5}$/;
export const CIN_RE = /^[LU][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}$/;
export const LLPIN_RE = /^[A-Z]{3}-[0-9]{4}$/;
export const SWIFT_RE = /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/;

// constitution (prototype list, Solution Design Module A) -> PAN 4th character
export const CONSTITUTIONS: Record<string, { pan: string; tds: string }> = {
  'Company': { pan: 'C', tds: 'Company' },
  'Individual': { pan: 'P', tds: 'Individual' },
  'Hindu Undivided Family': { pan: 'H', tds: 'Hindu Undivided Family' },
  'Firm': { pan: 'F', tds: 'Other Persons' },
  'LLP': { pan: 'F', tds: 'Other Persons' },
  'AOP': { pan: 'A', tds: 'Other Persons' },
  'BOI': { pan: 'B', tds: 'Other Persons' },
  'Trust': { pan: 'T', tds: 'Other Persons' },
};

export const STATES: Record<string, string> = {
  '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana',
  '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland',
  '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand',
  '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra & Nagar Haveli and Daman & Diu',
  '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman & Nicobar', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory',
};

/** v48d (4.18 point 4b, Mitesh 12-Dec "4b ok"): suppliers never see Oracle messages – Dorf Ketal's own rows (duplicates, sanctions,
 *  Master Data) are left out and any sentence that talks about Oracle is taken out of the rest. Finance sees the full list. */
export function supplierSafeChecks(checks: Check[]): Check[] {
  const clean = (t: string) => t.split(/(?<=[.;])\s+/).filter(x => !/\boracle\b/i.test(x)).join(' ').replace(/;\s*$/, '.').trim();
  return checks.filter(c => !['Duplicates', 'Sanctions'].includes(c.area) && c.owner !== 'Master Data' && !/\boracle\b/i.test(c.check))
    .map(c => ({ ...c, message: /\boracle\b/i.test(c.message) ? clean(c.message) || (c.result === 'PASS' ? 'OK' : 'Dorf Ketal checks this') : c.message }));
}

const mk = (area: string, check: string, result: Result, message: string, owner: Owner): Check => ({ area, check, result, message, owner });

export const maskPan = (p?: string | null) => p && p.length === 10 ? `XXXXX${p.slice(5, 9)}X` : p ? 'XXXXXXXXXX' : '';
export const maskGstin = (g?: string | null) => g && g.length === 15 ? `${g.slice(0, 2)}XXXXX${g.slice(7, 11)}${g.slice(11)}` : g ?? '';
export const maskAcct = (last4?: string | null) => last4 ? `XXXXXX${last4}` : '';

/** Words left after removing legal suffixes, for name comparisons. */
export function normName(s: string): string {
  return String(s ?? '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ')
    .replace(/\b(M S|MS|SHRI|SHREE|PRIVATE|PVT|LIMITED|LTD|LLP|COMPANY|CO|INDIA|THE|AND|INC|CORPORATION|CORP)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

/** Similarity of two names, 0..1 (bigram Dice on the normalised names). */
export function nameSim(a: string, b: string): number {
  const x = normName(a).replace(/ /g, ''), y = normName(b).replace(/ /g, '');
  if (!x || !y) return 0;
  if (x === y) return 1;
  const bi = (s: string) => { const m = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); m.set(k, (m.get(k) ?? 0) + 1); } return m; };
  const A = bi(x), B = bi(y); let n = 0;
  for (const [k, v] of A) n += Math.min(v, B.get(k) ?? 0);
  return (2 * n) / (Math.max(1, x.length - 1) + Math.max(1, y.length - 1));
}

export function companyChecks(d: { constitution?: string; domestic?: string; cin?: string }): Check[] {
  if (d.domestic === 'Import' || !['Company', 'LLP'].includes(d.constitution ?? '')) return [];
  const cin = String(d.cin ?? '').toUpperCase(), llp = d.constitution === 'LLP';
  const good = llp ? LLPIN_RE.test(cin) : CIN_RE.test(cin);
  return [mk('Company', 'CIN / LLPIN', good ? 'PASS' : 'FAIL',
    good ? 'Valid format. MCA master data check is not connected yet (EY quote awaited): Finance compares with the incorporation certificate.'
         : cin ? `Format not valid (${llp ? 'LLPIN e.g. AAB-1234' : 'CIN is 21 characters, e.g. U24100MH1992PTC069296'}).` : `Mandatory for an Indian ${llp ? 'LLP' : 'company'}.`, 'Supplier')];
}

export function panChecks(pan: string, constitution: string, legalName: string): Check[] {
  if (!PAN_RE.test(pan)) return [mk('PAN', 'Format', 'FAIL', 'PAN must be 5 letters, 4 digits, 1 letter (e.g. AAAAA9999A).', 'Supplier')];
  const out = [mk('PAN', 'Format', 'PASS', 'Valid format.', 'Supplier')];
  const c = CONSTITUTIONS[constitution];
  if (c) out.push(pan[3] === c.pan ? mk('PAN', 'Holder type vs constitution', 'PASS', `4th character ${pan[3]} matches ${constitution}.`, 'Supplier')
                                   : mk('PAN', 'Holder type vs constitution', 'FAIL', `4th character is ${pan[3]}, but constitution ${constitution} needs ${c.pan}.`, 'Supplier'));
  const first = normName(legalName)[0];
  out.push(first && pan[4] === first ? mk('PAN', '5th character vs name', 'PASS', 'Matches first letter of name.', 'Finance')
                                     : mk('PAN', '5th character vs name', 'WARN', '5th character does not match the first letter of the name. Reviewer to check.', 'Finance'));
  out.push(mk('PAN', 'Verification', 'WARN', 'Online PAN check (valid, operative, name) is not connected yet (EY quote awaited): Finance compares the PAN copy. An inoperative PAN means the higher TDS rate (Tax).', 'Finance'));
  return out;
}

/** GSTIN check digit (mod-36, as published by GSTN). */
export function gstinCheckDigit(g14: string): string {
  const cs = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = cs.indexOf(g14[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return cs[(36 - (sum % 36)) % 36];
}

/** Checks of one GST site; area = "GST site n". */
export function gstSiteChecks(g: { regType: string; gstin?: string | null; stateCode?: string | null }, pan: string, n: number): Check[] {
  const tag = `GST site ${n}`;
  if (g.regType === 'Unregistered') return [mk(tag, 'Registration', 'WARN', 'Unregistered: GST non-registration declaration required; RCM may apply (Tax to review). Oracle gets the GST line URD.', 'Tax')];
  if (g.regType === 'Importer') return [mk(tag, 'Registration', 'PASS', 'Importer: no GSTIN; Oracle gets the GST line IMPORT (2.12).', 'Tax')];
  const G = String(g.gstin ?? '').toUpperCase();
  if (!GSTIN_RE.test(G)) return [mk(tag, 'GSTIN format', 'FAIL', 'GSTIN must be 15 characters in the GST pattern.', 'Supplier')];
  const cd = gstinCheckDigit(G.slice(0, 14));
  const out = [
    mk(tag, 'GSTIN check digit', cd === G[14] ? 'PASS' : 'FAIL', cd === G[14] ? 'Check digit valid.' : `Check digit should be ${cd}. Recheck the number.`, 'Supplier'),
    mk(tag, 'GSTIN contains PAN', G.slice(2, 12) === pan ? 'PASS' : 'FAIL', G.slice(2, 12) === pan ? 'Characters 3–12 equal PAN.' : 'Characters 3–12 do not match the PAN entered.', 'Supplier'),
    mk(tag, 'State code vs address', G.slice(0, 2) === g.stateCode ? 'PASS' : 'FAIL',
      G.slice(0, 2) === g.stateCode ? `State ${g.stateCode} ${STATES[g.stateCode!] ?? ''} matches address.` : `GSTIN state ${G.slice(0, 2)} differs from address state ${g.stateCode || '—'}.`, 'Supplier'),
  ];
  out.push(g.regType === 'Composite'
    ? mk(tag, 'GSTN status', 'WARN', 'Composition taxpayer: cannot charge GST. Tax to review. Online GSTN status is not connected yet (EY GSP quote awaited).', 'Tax')
    : mk(tag, 'GSTN status', 'WARN', 'Online GSTN status (active, legal name, e-invoice) is not connected yet (EY GSP quote awaited): Finance checks the GST certificate or services.gst.gov.in.', 'Finance'));
  if (g.regType === 'SEZ') out.push(mk(tag, 'SEZ', 'WARN', 'SEZ unit: supplies under IGST or LUT at 0%. Tax to review.', 'Tax'));
  return out;
}

export function msmeChecks(d: { msme?: string; udyam?: string; enterprise?: string }, hasDecl: boolean): Check[] {
  if (d.msme === 'Yes') {
    const u = String(d.udyam ?? '').toUpperCase();
    return [mk('MSME', 'Udyam format', UDYAM_RE.test(u) ? 'PASS' : 'FAIL', UDYAM_RE.test(u) ? 'Valid Udyam number.' : 'Udyam number must look like UDYAM-MH-33-0012345.', 'Supplier'),
            mk('MSME', 'Certificate check', 'WARN', 'Finance to confirm on udyamregistration.gov.in against the certificate (no public API).', 'Finance')];
  }
  if (d.msme === 'No') return [mk('MSME', 'Non-registration declaration', hasDecl ? 'PASS' : 'FAIL',
    hasDecl ? 'Declaration uploaded; Oracle DFF = Declaration Received.' : 'Upload the MSME non-registration declaration.', 'Supplier')];
  return [];
}

export function bankChecks(b: { domestic: boolean; ifsc?: string | null; swift?: string | null; account?: string; account2?: string; holderName?: string; hasCheque: boolean },
                           legalName: string, branchKnown: boolean | null, area = 'Bank'): Check[] {
  const out: Check[] = [];
  if (b.domestic) {
    const i = String(b.ifsc ?? '').toUpperCase();
    if (!IFSC_RE.test(i)) out.push(mk(area, 'IFSC format', 'FAIL', 'IFSC must be 4 letters, 0, then 6 characters.', 'Supplier'));
    else {
      out.push(mk(area, 'IFSC format', 'PASS', 'Valid IFSC.', 'Supplier'));
      if (branchKnown === false) out.push(mk(area, 'IFSC in Oracle', 'WARN', `IFSC ${i} is not in the Oracle bank branch list; Master Data creates the branch before the supplier.`, 'Master Data'));
      else if (branchKnown === null) out.push(mk(area, 'IFSC in Oracle', 'WARN', `IFSC ${i} could not be looked up (Oracle not connected).`, 'Master Data'));
      else out.push(mk(area, 'IFSC in Oracle', 'PASS', 'Branch found in Oracle (IFSC on the branch party).', 'Master Data'));
    }
  } else {
    const sw = String(b.swift ?? '').toUpperCase();
    out.push(SWIFT_RE.test(sw) ? mk(area, 'SWIFT format', 'PASS', 'Valid SWIFT / BIC.', 'Supplier') : mk(area, 'SWIFT format', 'FAIL', 'SWIFT / BIC must be 8 or 11 characters.', 'Supplier'));
  }
  if (b.account !== undefined) {
    const ac = b.account;
    out.push(b.account2 !== undefined && ac !== b.account2 ? mk(area, 'Account number', 'FAIL', 'Account numbers do not match.', 'Supplier')
      : (b.domestic ? /^[0-9]{9,18}$/.test(ac) : /^[A-Z0-9]{5,34}$/.test(ac)) ? mk(area, 'Account number', 'PASS', b.domestic ? 'Digits only, length OK.' : 'Format OK.', 'Supplier')
      : mk(area, 'Account number', b.domestic ? 'FAIL' : 'WARN', b.domestic ? 'Account number must be 9 to 18 digits.' : 'Unusual account number; Finance to check.', 'Supplier'));
  }
  const s = nameSim(b.holderName ?? '', legalName);
  out.push(s >= 0.8 ? mk(area, 'Name on account', 'PASS', `"${b.holderName}" matches the legal name (${Math.round(s * 100)}%).`, 'Finance')
         : s >= 0.4 ? mk(area, 'Name on account', 'WARN', `"${b.holderName}" matches the legal name only partly (${Math.round(s * 100)}%). Third-party accounts need Finance approval with documents.`, 'Finance')
         : mk(area, 'Name on account', 'FAIL', `"${b.holderName || '—'}" does not match the legal name (${Math.round(s * 100)}%). The account must be in the supplier's own name.`, 'Supplier'));
  out.push(mk(area, 'Penny-drop', 'WARN', "Penny-drop by DK's bank is not connected yet (Decision Log 2.23): Finance checks the cancelled cheque / bank letter shows this account, IFSC and name.", 'Finance'));
  // v48a point 22: a foreign supplier's proof is the bank's letter confirming the account
  const proof = b.domestic ? 'Cancelled cheque' : 'Bank letter';
  out.push(b.hasCheque ? mk(area, proof, 'PASS', 'Uploaded.', 'Supplier') : mk(area, proof, 'FAIL', b.domestic ? 'Upload a cancelled cheque or bank letter.' : 'Upload the bank\'s letter confirming this account (account number, SWIFT and name).', 'Supplier'));
  return out;
}

export const accountHash = (acct: string) => createHash('sha256').update(acct.replace(/ /g, '').toUpperCase()).digest('hex');

// ---- encryption of the full account number (needed later for the Oracle bank account API)
function key(): Buffer {
  const k = process.env.DATA_KEY ?? (process.env.APP_ENV === 'dev' || process.env.NODE_ENV === 'test' || !process.env.APP_ENV ? 'dev-only-key-not-for-uat' : '');
  if (!k || k.length < 16) throw Object.assign(new Error('DATA_KEY is not set on the server; IT adds it to .env (INSTALL s.3)'), { statusCode: 500 });
  return createHash('sha256').update(k).digest();
}
export function encrypt(s: string): string {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(s, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map(x => x.toString('base64')).join('.');
}
export function decrypt(s: string): string {
  const [iv, tag, enc] = s.split('.').map(x => Buffer.from(x, 'base64'));
  const d = createDecipheriv('aes-256-gcm', key(), iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}
