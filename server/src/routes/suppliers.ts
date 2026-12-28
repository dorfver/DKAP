// Vendor onboarding, built to the prototype and the design freeze (FSD Module A, Solution Design Module A,
// Mitesh 20-Nov "stick to the prototype for everything"):
//   Finance:     Invite supplier (new / existing Oracle supplier) · Vendor onboarding (queue + review with the
//                7 sections and the DK-only fields; approve / reject & request changes)
//   Supplier:    7-step registration (per-step validation, draft saved on every step) · registered view
//                (change bank account, add a GST site)
//   Master Data: Ready for Oracle (duplicate check; Create in Oracle / Link existing & add site) · Created / linked
// Segregation of duties: inviter ≠ approver ≠ Master Data user (Users and roles, Solution Design).
// Oracle: READ-ONLY views V11 / V12 / V13 for lookups; writes only through XXDK_AP_PORTAL_PKG (supplierCreate.ts).
import { ouName, ouNames } from '../lib/ou.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pool, settingNum, tx, type Q } from '../db.js';
import { config } from '../config.js';
import { audit } from '../lib/audit.js';
import { manual, rerun, supplierValidate, supplierValidation, verifications, verifySubmission } from '../lib/verify.js';
import { sendMail } from '../lib/mail.js';
import { hasRole, newSecret, requireUser, sha256 } from '../lib/auth.js';
import { lovList } from '../lib/lov.js';
import { oracle, oracleConfigured, oracleLive } from '../lib/oracle.js';
import { CONSTITUTIONS, STATES, accountHash, encrypt, maskGstin, maskPan, supplierSafeChecks, type Check } from '../lib/kyc.js';
import {
  ACCT_TYPES, ACTIVITY, BUSINESS, ENTERPRISE, NO_TDS, OPEN, OUS, REG_TYPES, STEPS, STEP_AREAS, type GstRow, type Reg,
  allErrors, branchKnown, formChecks, loadForm, maskedForm, msmeDff, onboardingFields, oracleDuplicates, runChecks, stepErrors, tdsTypeOf, termDays,
} from '../lib/onboarding.js';
import { caseSanction, listsStale, screenCase } from '../lib/sanctions.js';
import { PROVINCE_LISTS, foreignAddressErrors, oracleProvince } from '../lib/foreignAddress.js';

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const dkMail = z.string().trim().toLowerCase().email().refine(s => s.endsWith('@dorfketal.com'), 'copy-to e-mails must be @dorfketal.com');
const EDITABLE = ['INVITED', 'DRAFT', 'RETURNED'];
export const STATUS_LABEL: Record<string, string> = {
  PENDING_INVITE: 'Invite awaiting approval', INVITED: 'Invited', DRAFT: 'Draft', SUBMITTED: 'Submitted', RETURNED: 'Changes requested',
  APPROVED: 'Approved', CREATING: 'Creating in Oracle', ORACLE_ERROR: 'Oracle error', ACTIVE: 'Active', REJECTED: 'Rejected', CANCELLED: 'Cancelled',
};
const isImport = (d: Reg) => d.domestic === 'Import';

async function inviteLink(db: Q, userId: number, loginId: string, legalName: string, cc: string[]) {
  const days = await settingNum(db, 'supplier_invite_days');
  const secret = newSecret();
  await db.query(`UPDATE auth_token SET consumed_at = now() WHERE app_user_id=$1 AND purpose='SETPW' AND consumed_at IS NULL`, [userId]);
  await db.query(`INSERT INTO auth_token(app_user_id, purpose, secret_hash, expires_at) VALUES ($1,'SETPW',$2, now() + make_interval(days => $3))`,
    [userId, sha256(secret), days]);
  await sendMail(db, loginId, 'Invitation to the Dorf Ketal supplier portal',
    `Dorf Ketal invites ${legalName} to register as a supplier. It takes about 15 minutes. Keep your PAN, GST certificate(s), MSME certificate or declaration and a cancelled cheque ready.\n\n` +
    `User ID: ${loginId}\nSet your password here (valid ${days} days, single use):\n${config.baseUrl}/set-password?token=${secret}\n\n` +
    `If you did not expect this e-mail, ignore it and tell the Dorf Ketal AP team.`, true);   // v48d (4.19 E05)
  const ref = (await db.query('SELECT portal_ref FROM supplier_case WHERE app_user_id=$1 ORDER BY id DESC LIMIT 1', [userId])).rows[0]?.portal_ref ?? '';   // v48d (4.19: portal reference)
  for (const c of cc) await sendMail(db, c, `Supplier invited: ${legalName}${ref ? ` (${ref})` : ''}`, `${legalName} (${loginId}) has been invited to the Dorf Ketal Supplier Portal${ref ? ` (request ${ref})` : ''}.`);
}

/** Which suppliers a TDS tax is for, from its Oracle name (or the prototype list's type). */
export function tdsGroupOf(name: string, type?: string): 'Individual' | 'Others' | 'Foreign' | 'No PAN' | 'Hidden' | 'All' {
  const n = String(name ?? '');
  if (/\bWCT\b/i.test(n)) return 'Hidden';
  if (/non[\s-]*resi/i.test(n) || type === 'Foreign') return 'Foreign';
  if (/no\s*pan|206\s*AA/i.test(n) || type === 'No PAN') return 'No PAN';
  if (/\bindv\b|individual|hindu undivided/i.test(n) || type === 'Individual' || type === 'Hindu Undivided Family') return 'Individual';
  if (/\bothers?\b|company|other persons/i.test(n) || type === 'Company' || type === 'Other Persons') return 'Others';
  return 'All';
}

/** The Oracle sites Finance chose (Mitesh 21-Nov, six cases): any number of service TDS sections, a goods site with
 *  SEC. 194(Q), and / or a plain site without TDS. Older requests kept one "tds" value (or No Taxes Applicable). */
export function siteChoice(dk: any): { tdsList: string[]; goods194q: boolean; plainSite: boolean } {
  const legacy = dk?.tds && !dk?.tdsList;
  const tdsList: string[] = legacy ? (dk.tds === NO_TDS ? [] : [dk.tds]) : Array.isArray(dk?.tdsList) ? dk.tdsList : [];
  return { tdsList, goods194q: !!dk?.goods194q, plainSite: legacy ? dk.tds === NO_TDS : !!dk?.plainSite };
}

/** Lists for the Finance review: Oracle lists (V20 / V18 copies), TDS filtered by the constitution (prototype tdsFor). */
async function dkLists(db: Q, d: Reg, orgId: number) {
  const items = async (set: string) => (await lovList(db, set) ?? []).map(i => ({ code: i.code, meaning: i.meaning, attrs: i.attrs }));
  const t = tdsTypeOf(d);
  // TDS taxes the supplier's constitution may use (Mitesh 21-Nov): Oracle names "TDS Indv. …" (individual / HUF),
  // "TDS Others …" (company, firm, LLP, AOP, trust), "… Non-Resident …" (import only); "Pur - WCT" (pre-GST) never;
  // SEC. 194(Q) is the separate goods-site tick, so it is not in this list.
  const want = t === 'Foreign' ? 'Foreign' : ['Individual', 'Hindu Undivided Family'].includes(t) ? 'Individual' : 'Others';
  const tds = (await items('ora_tds'))
    .map(x => ({ code: x.code, section: String((x.attrs as any)?.section ?? x.code), nature: String((x.attrs as any)?.nature ?? ''),
                 label: `${(x.attrs as any)?.nature ?? x.code} → ${x.code}`, group: tdsGroupOf(x.code, (x.attrs as any)?.type) }))
    .filter(x => x.group !== 'Hidden' && !/194\s*\(?\s*Q/i.test(x.section) && (x.group === want || x.group === 'All' || (t === 'No PAN' && x.group === 'No PAN')))
    .map(({ group: _g, ...x }) => x);
  const def = ((await db.query(`SELECT value FROM setting WHERE key='supplier_site_defaults'`)).rows[0]?.value ?? {})[String(orgId)] ?? {};
  return {
    payGroups: await items('ora_pay_group'), terms: (await items('ora_ap_terms')).map(x => ({ ...x, days: termDays(x.meaning) })),
    methods: await items('ora_payment_method'), currencies: await items('ora_currency'), tds, tdsType: t,
    liability: [{ code: '221101', meaning: '221101 · Sundry creditors – domestic and international', ccid: def.liabCcid ?? null }],
    advance: [{ code: '436401', meaning: '436401 · Advance to suppliers', ccid: def.prepayCcid ?? null }],
    defaults: { payGroup: def.payGroup ?? null, terms: def.terms ?? null, msmeTerms: def.msmeTerms ?? null, method: def.paymentMethod ?? null },
  };
}

/** Why Finance cannot approve now (prototype "block" text), or '' when they can. */
async function approveBlock(db: Q, k: any, me: number, checks: Check[]): Promise<string> {
  if (Number(k.invited_by) === me) return 'You invited this supplier, so you cannot approve it. Another Finance user approves.';
  const hitBy = (await db.query(`SELECT 1 FROM sanction_hit WHERE subject=$1 AND decided_by=$2`, [`CASE:${k.id}`, me])).rowCount;
  if (hitBy) return 'You cleared this supplier\'s sanction match, so another Finance user approves.';
  const fails = checks.filter(c => c.result === 'FAIL');
  if (fails.length) return `${fails.length} failed check(s) must be fixed first.`;
  const d = k.data ?? {}, dk = k.dk ?? {};
  const sc = siteChoice(dk);
  if (!dk.payGroup || !dk.terms || !dk.method || !dk.liability) return 'Fill the DK-only fields first (pay group, terms, method, liability account).';
  if (!sc.tdsList.length && !sc.goods194q && !sc.plainSite) return 'Choose the Oracle sites: at least one TDS section, the SEC. 194(Q) goods site or a plain site without TDS.';
  if (sc.plainSite && String(dk.plainReason ?? '').trim().length < 3) return 'Give the reason for the plain site without TDS (Finance approval).';
  const days = termDays(dk.terms);
  if (d.msme === 'Yes' && ['Micro', 'Small'].includes(d.enterprise) && (days === null || isNaN(days) || days > 45)) return 'MSME payment terms over 45 days.';
  const s = await caseSanction(db, Number(k.id));
  if (s === 'TRUE_MATCH') return 'True sanction match: the supplier is blocked.';
  if (s === 'POSSIBLE') return 'A possible sanction match is open: Finance clears it in Sanction screening first.';
  const stale = await listsStale(db);
  if (stale) return stale;
  return '';
}

/** Oracle sites the approval creates: GST site x OU x TDS section (D08, D15, Decision Log 2.12). */
async function planSites(db: Q, k: any) {
  const dk = k.dk ?? {};
  const sc = siteChoice(dk);
  const lists = await dkLists(db, k.data ?? {}, k.ou_ids[0]);
  const sections: { section: string | null; name: string | null }[] = sc.tdsList.map(n => ({ section: lists.tds.find(t => t.code === n)?.section ?? (dk.tdsSection || n), name: n }));
  if (sc.goods194q) sections.push({ section: 'SEC. 194(Q)', name: 'SEC. 194(Q) – goods' });
  if (sc.plainSite) sections.push({ section: null, name: 'No TDS (plain site)' });
  const gst = (await db.query('SELECT id FROM supplier_site WHERE case_id=$1 ORDER BY id', [k.id])).rows;
  const ous: number[] = k.ou_ids;
  for (const g of gst) for (const o of ous) for (const s of sections) {
    const have = (await db.query(`SELECT 1 FROM supplier_oracle_site WHERE gst_site_id=$1 AND org_id=$2 AND tds_section IS NOT DISTINCT FROM $3`, [g.id, o, s.section])).rowCount;
    if (!have) await db.query(`INSERT INTO supplier_oracle_site(case_id, gst_site_id, org_id, tds_section, tds_name) VALUES ($1,$2,$3,$4,$5)`, [k.id, g.id, o, s.section, s.name]);
  }
  // sites not yet in Oracle follow the TDS decision of this approval
  const keep = sections.map(x => x.section);
  for (const r of (await db.query(`SELECT id, tds_section FROM supplier_oracle_site WHERE case_id=$1 AND vendor_site_id IS NULL`, [k.id])).rows)
    if (!keep.includes(r.tds_section)) await db.query('DELETE FROM supplier_oracle_site WHERE id=$1', [r.id]);
}

async function oracleSites(db: Q, caseId: number) {
  return (await db.query(`SELECT o.*, s.gstin, s.reg_type, s.city, s.state_code, s.country, s.province, s.pin, s.address_line1, s.address_line2 FROM supplier_oracle_site o JOIN supplier_site s ON s.id = o.gst_site_id
                           WHERE o.case_id=$1 ORDER BY o.org_id, o.id`, [caseId])).rows.map(r => ({
    id: Number(r.id), orgId: r.org_id, ou: OUS[r.org_id] ?? String(r.org_id), gstin: maskGstin(r.gstin), regType: r.reg_type, city: r.city,
    tdsSection: r.tds_section, tdsName: r.tds_name, siteCode: r.site_code, vendorSiteId: r.vendor_site_id == null ? null : Number(r.vendor_site_id), status: r.oracle_status,
    // v46g point 6: address of a site outside India, for Master Data to correct before Retry
    gstSiteId: Number(r.gst_site_id), country: r.country ?? 'IN', province: r.province ?? null, zip: r.pin ?? null, address1: r.address_line1 ?? null, address2: r.address_line2 ?? null }));
}

/** The case's history as the prototype shows it: the decisions, not every draft save (those stay in the audit trail). */
async function history(db: Q, caseId: number) {
  const rows = (await db.query(`SELECT a.at, COALESCE(u.full_name, 'system') AS who, a.action FROM audit_event a LEFT JOIN app_user u ON u.id = a.actor_id
                                 WHERE a.entity='supplier_case' AND a.entity_key=$1 AND a.action NOT IN ('SUPPLIER_DRAFT_SAVED','SUPPLIER_DOC_ADDED','SUPPLIER_DOC_REMOVED')
                                 ORDER BY a.id`, [String(caseId)])).rows;
  return rows.filter((r, i) => !(i > 0 && rows[i - 1].action === r.action && rows[i - 1].who === r.who && r.action === 'SUPPLIER_DK_FIELDS'));
}

/** Everything the Finance review page and Master Data need. PAN and bank masked. */
async function caseView(db: Q, id: number, me?: number) {
  const f = await loadForm(db, id);
  if (!f) return null;
  const { k, docs } = f;
  const names = (await db.query(`SELECT c.invited_by, iu.full_name inv, au.full_name appr, mu.full_name md FROM supplier_case c JOIN app_user iu ON iu.id=c.invited_by
     LEFT JOIN app_user au ON au.id=c.approved_by LEFT JOIN app_user mu ON mu.id=c.master_by WHERE c.id=$1`, [id])).rows[0];
  const checks: Check[] = k.checks ?? [];
  const m = maskedForm(f);
  return {
    id: Number(k.id), ref: k.portal_ref, kind: k.kind, status: k.status, statusLabel: STATUS_LABEL[k.status] ?? k.status, changeKind: k.change_kind,
    legalName: k.legal_name, email: k.contact_email, ouIds: k.ou_ids, ous: k.ou_ids.map((o: number) => OUS[o] ?? o), newOuIds: k.new_ou_ids,
    purpose: k.purpose, sponsor: k.sponsor, justification: k.justification, invitedBy: names.inv, invitedById: Number(names.invited_by), invitedAt: k.invited_at,
    submittedAt: k.submitted_at, approvedBy: names.appr, approvedAt: k.approved_at, masterBy: names.md, reviewNote: k.review_note,
    vendorId: k.vendor_id == null ? null : Number(k.vendor_id), supplierNumber: k.supplier_number, sanction: k.sanction,
    ...m, docs, checks, dk: k.dk ?? {}, msmeDff: msmeDff(f.d, docs.some(x => x.kind === 'MSME_DECL')),
    oracleSites: await oracleSites(db, id), oracleStep: k.oracle_step, oracleLog: k.oracle_log ?? [], dup: k.dup, provinces: PROVINCE_LISTS,
    lists: await dkLists(db, f.d, k.ou_ids[0]), block: me !== undefined && k.status === 'SUBMITTED' ? await approveBlock(db, k, me, checks) : null,
    // v46d (Mitesh 30-Nov point 7): say up front when approvals wait for the sanction lists, whatever else is open
    sanctionStale: me !== undefined && ['SUBMITTED', 'APPROVED'].includes(k.status) ? await listsStale(db) : null,
    history: await history(db, id),
    whereNow: await whereNow(db, k),
  };
}

/** v48a point 17 (Decision Log 4.05 / 4.06): where a request is now and who can act on it. */
const STAGE: Record<string, [string, string]> = {
  PENDING_INVITE: ['Invitation waiting for approval', 'AP Finance (a user other than the inviter)'],
  INVITED: ['Invited – the supplier has not opened the registration yet', 'Supplier'],
  DRAFT: ['Registration being filled in', 'Supplier'],
  SUBMITTED: ['Submitted – Finance review', 'AP Finance (a user other than the inviter)'],
  RETURNED: ['Changes requested from the supplier', 'Supplier'],
  APPROVED: ['Ready for Oracle – duplicate check and creation', 'Master Data (not the inviter or approver)'],
  CREATING: ['Being created in Oracle', 'Portal – Oracle steps run by themselves'],
  ORACLE_ERROR: ['Oracle creation stopped – fix and Retry', 'Master Data'],
  ACTIVE: ['Active in Oracle – done', '—'],
  REJECTED: ['Rejected – closed', '—'],
};
function whereNowShort(r: any): string {
  const s = STAGE[r.status]; if (!s) return '';
  if (r.status === 'DRAFT' && r.internal_entry) return r.data?.noPortal ? 'AP Finance (supplier without portal access)' : 'AP Finance (foreign supplier form)';
  return s[1];
}
async function whereNow(db: Q, k: any) {
  const s = STAGE[k.status] ?? [k.status, ''];
  const exclude = [k.invited_by, ['APPROVED', 'CREATING', 'ORACLE_ERROR'].includes(k.status) ? k.approved_by : null].filter(Boolean).map(Number);
  const role = ['PENDING_INVITE', 'SUBMITTED'].includes(k.status) ? 'AP_FINANCE' : ['APPROVED', 'ORACLE_ERROR'].includes(k.status) ? 'MASTER_DATA' : null;
  const people = role ? (await db.query(
    `SELECT DISTINCT u.full_name FROM app_user u JOIN role_grant g ON g.app_user_id = u.id AND g.status = 'ACTIVE' AND g.role_code = $1
      WHERE u.status = 'ACTIVE' AND (g.org_id IS NULL OR g.org_id = ANY($2)) AND NOT (u.id = ANY($3)) ORDER BY 1 LIMIT 12`,
    [role, k.ou_ids, exclude])).rows.map(r => r.full_name) : [];
  if (k.status === 'ORACLE_ERROR' && k.master_by) {
    const mb = (await db.query('SELECT full_name FROM app_user WHERE id=$1', [k.master_by])).rows[0]?.full_name;
    if (mb && !people.includes(mb)) people.unshift(mb);
  }
  const since = { PENDING_INVITE: k.invited_at, INVITED: k.invited_at, DRAFT: k.updated_at, SUBMITTED: k.submitted_at, RETURNED: k.reviewed_at,
    APPROVED: k.approved_at, CREATING: k.updated_at, ORACLE_ERROR: k.updated_at, ACTIVE: k.updated_at, REJECTED: k.reviewed_at ?? k.updated_at }[k.status as string] ?? k.updated_at;
  return { stage: s[0], with: k.status === 'DRAFT' && k.internal_entry ? `AP Finance (our team fills the ${k.data?.noPortal ? 'form of a supplier without portal access' : 'foreign supplier form'})` : s[1], people, since,
    step: k.status === 'CREATING' || k.status === 'ORACLE_ERROR' ? k.oracle_step : null };
}

async function ownCase(req: FastifyRequest) {
  // v44 item 3: the AP Finance user who registered a foreign supplier fills its form (header x-dk-case); no supplier login
  const acting = Number(req.headers['x-dk-case'] ?? 0);
  if (acting && hasRole(req.user, 'AP_FINANCE')) {
    const k = (await pool.query('SELECT * FROM supplier_case WHERE id=$1 AND internal_entry AND invited_by=$2', [acting, req.user!.id])).rows[0];
    if (!k) throw err(403, 'Only the Finance user who registered this supplier (foreign, or without portal access) fills its form');
    return k;
  }
  const c = (await pool.query('SELECT * FROM supplier_case WHERE app_user_id=$1', [req.user!.id])).rows[0];
  if (!c) throw err(404, 'No registration found for your user');
  return c;
}

/** EXISTING supplier: GST sites and Oracle sites taken from Oracle (V11), so nothing existing is created again. */
/** A site whose GSTIN is for another state than the site's address (Mitesh 24-Nov: site code / city Mumbai with a 33… GSTIN):
 *  the supplier must be corrected in Oracle before it is invited or its invitation approved. */
export function siteStateIssues(rows: Record<string, any>[]): string[] {
  const out: string[] = [];
  const codeOf = (st: unknown) => { const t = String(st ?? '').trim().toUpperCase(); if (!t) return null;
    return Object.entries(STATES).find(([c, n]) => n.toUpperCase() === t || c === t)?.[0] ?? null; };
  for (const r of rows) {
    if (!r.gstin || !/^\d{2}/.test(String(r.gstin))) continue;
    const g = String(r.gstin).slice(0, 2); const sc = codeOf(r.state);
    if (sc && sc !== g) out.push(`site ${r.vendor_site_code} (${ouName(r.org_id)}, ${r.city ?? ''} ${STATES[sc]}) has GSTIN ${maskGstin(r.gstin)} of ${STATES[g] ?? g}`);
  }
  return [...new Set(out)];
}

export async function prefillFromOracle(c: Q, caseId: number, rows: Record<string, any>[]) {
  // the supplier's set-up in Oracle, so the review before approving shows it (Mitesh 24-Nov): DK-only fields and the registration data
  const f = rows[0] ?? {};
  if (f.pay_group_lookup_code !== undefined) {
    const term = f.terms_id != null ? (await c.query(`SELECT meaning FROM lov_value WHERE set_code='ora_ap_terms' AND code=$1`, [String(f.terms_id)])).rows[0]?.meaning ?? null : null;
    const dk = { payGroup: f.pay_group_lookup_code ?? undefined, terms: term ?? undefined, method: f.payment_method_lookup_code ?? undefined, liability: '221101', advance: '436401',
      dmReturns: 'Yes', fromOracle: true };
    const msme = f.msme_flag ? { msme: /^y/i.test(String(f.msme_flag)) ? 'Yes' : 'No', udyam: f.msme_udyam_number ?? undefined, enterprise: f.msme_type_of_enterprise ?? undefined,
      activity: f.msme_major_activity ?? undefined } : {};
    await c.query(`UPDATE supplier_case SET dk = dk || $2::jsonb, data = data || $3::jsonb WHERE id=$1`, [caseId, JSON.stringify(dk),
      JSON.stringify({ ...msme, currency: f.invoice_currency_code ?? 'INR', oracleSites: rows.length,
      // v48d (4.18 point 5): Email 1 stays the invited e-mail (the login); Oracle's e-mail, when different, goes to Email 2
      email2: f.email_address && String(f.email_address).toLowerCase() !== String((await c.query('SELECT contact_email FROM supplier_case WHERE id=$1', [caseId])).rows[0]?.contact_email ?? '').toLowerCase() ? f.email_address : undefined })]);
  }
  const byGst = new Map<string, Record<string, any>>();
  for (const r of rows) { const g = r.gstin ?? 'URD'; if (!byGst.has(g)) byGst.set(g, r); }
  for (const [g, r] of byGst) {
    const st = g !== 'URD' && /^\d{2}/.test(g) ? g.slice(0, 2) : Object.entries(STATES).find(([, n]) => n.toUpperCase() === String(r.state ?? '').toUpperCase())?.[0] ?? null;
    const s = await c.query(`INSERT INTO supplier_site(case_id, reg_type, gst_registered, gstin, state_code, address_line1, city, pin, oracle_known)
                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true) RETURNING id`,
      [caseId, g === 'URD' ? 'Unregistered' : 'Registered', g !== 'URD', g === 'URD' ? null : g, st, r.address_line1 ?? null, r.city ?? null, r.zip ?? null]);
    for (const x of rows.filter(y => (y.gstin ?? 'URD') === g))
      await c.query(`INSERT INTO supplier_oracle_site(case_id, gst_site_id, org_id, tds_section, tds_name, site_code, vendor_site_id, oracle_status)
                     VALUES ($1,$2,$3,$4,$4,$5,$6,'DONE') ON CONFLICT DO NOTHING`,
        [caseId, s.rows[0].id, x.org_id, x.tds_section ?? null, x.vendor_site_code, x.vendor_site_id]);
  }
}

export default async function supplierRoutes(app: FastifyInstance) {
  const me = (req: FastifyRequest) => req.user!.id;

  // ------------------------------------------------------------ Invite (FSD A1; prototype "Invite a supplier")
  app.get('/api/suppliers/oracle-lookup', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const q = String((req.query as { q?: string }).q ?? '').trim().toUpperCase();
    if (q.length < 3) return { found: null };
    // by name too (Mitesh 24-Nov): a name gives the matching Oracle suppliers to pick from
    if (!/^\d+$/.test(q) && !/^[A-Z]{5}\d{4}[A-Z]$/.test(q)) {
      const m = (await pool.query(`SELECT code, meaning FROM lov_value WHERE set_code='oracle_supplier' AND enabled AND upper(meaning) LIKE '%'||$1||'%' ORDER BY meaning LIMIT 20`, [q])).rows;
      return { found: null, matches: m.map(x => ({ supplierNumber: x.code, name: x.meaning })) };
    }
    if (!oracleConfigured()) return reply.code(409).send({ error: 'Oracle is not connected on this server; an existing supplier cannot be looked up' });
    const rows = await (await oracle()).select(
      `SELECT vendor_id, supplier_number, vendor_name, org_id, pan, gstin, vendor_site_code, city, state, tds_section FROM apps.xxdk_ap_portal_sup_v
        WHERE (supplier_number = :q OR pan = :q) AND (inactive_date IS NULL OR inactive_date > SYSDATE) AND ROWNUM <= 200`, { q });
    if (!rows.length) return { found: null };
    const v = rows[0];
    const bank = await (await oracle()).select(`SELECT account_masked FROM apps.xxdk_ap_portal_sup_bank_v WHERE vendor_id = :v AND (end_date IS NULL OR end_date > SYSDATE) AND ROWNUM = 1`, { v: v.vendor_id }).catch(() => []);
    // v48a point 20 (Decision Log 4.05): a supplier already on the portal keeps its portal login e-mail (shown read-only on the invite)
    const portal = (await pool.query(`SELECT c.portal_ref, c.status, u.login_id AS email FROM supplier_case c LEFT JOIN app_user u ON u.id = c.app_user_id AND u.status <> 'ENDED'
                                       WHERE c.vendor_id=$1 AND c.status = ANY($2) LIMIT 1`, [v.vendor_id, OPEN])).rows[0] ?? null;
    return { found: { vendorId: Number(v.vendor_id), supplierNumber: String(v.supplier_number), name: v.vendor_name, pan: maskPan(rows.find(r => r.pan)?.pan),
      gstins: [...new Set(rows.map(r => r.gstin).filter(Boolean))].map(g => maskGstin(g)), bank: bank[0]?.account_masked ?? '—',
      siteOus: [...new Set(rows.map(r => Number(r.org_id)))], portal,
      sites: rows.map(r => ({ orgId: Number(r.org_id), siteCode: r.vendor_site_code, gstin: r.gstin ? maskGstin(r.gstin) : null, city: r.city, state: r.state, tds: r.tds_section ?? null })),
      issues: siteStateIssues(rows) } };
  });

  const inviteBody = z.object({
    kind: z.enum(['NEW', 'EXISTING']),
    legalName: z.string().trim().max(240).default(''),
    email: z.string().trim().toLowerCase().email('Supplier email is not valid'),
    ouIds: z.array(z.number().int()).min(1, 'tick at least one operating unit'),
    purpose: z.enum(['PURCHASE & PAYMENT', 'ONLY PAYMENT']),
    sponsor: z.string().trim().min(3, 'Sponsoring buyer is mandatory').max(120),
    justification: z.string().trim().min(3, 'Business justification is mandatory').max(1000),
    ccEmails: z.array(dkMail).max(2).default([]),
    oracleKey: z.string().trim().toUpperCase().optional(),
    internalEntry: z.boolean().default(false),   // v44 item 3: foreign supplier, filled by the internal team
    // v48f (tracker row 10): also an Indian supplier without portal access (low volume) - same KYC, documents uploaded by AP, no login
    internalKind: z.enum(['FOREIGN', 'NO_PORTAL']).default('FOREIGN'),
  });
  app.post('/api/suppliers/invite', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const p = inviteBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => i.message).join('; ') });
    const d = p.data;
    if (d.email.endsWith('@dorfketal.com')) return reply.code(400).send({ error: 'A supplier user cannot be a @dorfketal.com address' });
    for (const o of d.ouIds) if (!OUS[o]) return reply.code(400).send({ error: `ORG_ID ${o} is not an operating unit in scope` });
    let rows: Record<string, any>[] = []; let oracleBank: string | null = null;
    if (d.internalEntry && d.kind !== 'NEW') return reply.code(400).send({ error: 'Only a new supplier (foreign, or without portal access) is registered by the internal team' });
    if (d.kind === 'NEW') {
      if (d.legalName.length < 3) return reply.code(400).send({ error: 'Supplier name is mandatory' });
    } else {
      if (!d.oracleKey) return reply.code(400).send({ error: 'Enter the Oracle supplier number or PAN' });
      if (!oracleConfigured()) return reply.code(409).send({ error: 'Oracle is not connected on this server; an existing supplier cannot be checked' });
      rows = await (await oracle()).select(
        `SELECT vendor_id, supplier_number, vendor_name, vendor_site_id, vendor_site_code, org_id, pan, gstin, tds_section, address_line1, city, state, zip, pay_group_lookup_code, payment_method_lookup_code, terms_id, invoice_currency_code, email_address, msme_flag, msme_udyam_number, msme_type_of_enterprise, msme_major_activity
           FROM apps.xxdk_ap_portal_sup_v WHERE (supplier_number = :q OR pan = :q) AND (inactive_date IS NULL OR inactive_date > SYSDATE)`, { q: d.oracleKey });
      if (!rows.length) return reply.code(400).send({ error: 'No active supplier with this number or PAN' });
      if (new Set(rows.map(r => r.vendor_id)).size > 1) return reply.code(400).send({ error: 'This PAN is on more than one Oracle supplier: enter the supplier number' });
      const bad = siteStateIssues(rows);
      if (bad.length) return reply.code(400).send({ error: `Correct the supplier in Oracle first, then invite: ${bad.join('; ')}` });
      d.legalName = String(rows[0].vendor_name);
      oracleBank = (await (await oracle()).select(`SELECT account_masked FROM apps.xxdk_ap_portal_sup_bank_v WHERE vendor_id = :v AND (end_date IS NULL OR end_date > SYSDATE) AND ROWNUM = 1`,
        { v: rows[0].vendor_id }).catch(() => []))[0]?.account_masked ?? null;
    }
    const userExists = (await pool.query('SELECT 1 FROM app_user WHERE login_id=$1', [d.email])).rowCount;
    // an active portal supplier that is invited again for another OU: the same case comes back (FSD A5)
    const ref = d.kind === 'EXISTING' ? (await pool.query(`SELECT * FROM supplier_case WHERE vendor_id=$1 AND oracle_only ORDER BY id DESC LIMIT 1`, [rows[0].vendor_id])).rows[0] : null;
    const back = d.kind === 'EXISTING' && !ref ? (await pool.query(`SELECT * FROM supplier_case WHERE vendor_id=$1 AND status = ANY($2) ORDER BY id DESC LIMIT 1`, [rows[0].vendor_id, OPEN])).rows[0] : null;
    if (back && back.status !== 'ACTIVE') return reply.code(409).send({ error: `Request ${back.portal_ref} for this supplier is still open (${STATUS_LABEL[back.status]})` });
    if (!back && userExists) return reply.code(409).send({ error: 'This e-mail already has a portal user' });
    if (back?.app_user_id) {   // v48a point 20: the portal login stays; the e-mail typed (if any) is not used
      const login = (await pool.query('SELECT login_id FROM app_user WHERE id=$1', [back.app_user_id])).rows[0]?.login_id;
      if (login) d.email = login;
    }
    if (!back && (await pool.query(`SELECT 1 FROM supplier_case WHERE contact_email=$1 AND status = ANY($2)`, [d.email, OPEN])).rowCount)
      return reply.code(409).send({ error: 'There is already an open invitation for this e-mail' });
    const newOus = d.kind === 'EXISTING' ? d.ouIds.filter(o => !rows.some(r => Number(r.org_id) === o)) : [];
    if (back && !newOus.length) return reply.code(400).send({ error: 'The supplier already has a portal account and sites in every OU ticked' });

    const out = await tx(async c => {
      let caseId: number;
      if (ref) {   // reference record made for an advance / debit note: it becomes the invitation (sites stay as read from Oracle)
        caseId = Number(ref.id);
        await c.query(`UPDATE supplier_case SET oracle_only=false, status='PENDING_INVITE', contact_email=$2, ou_ids=$3, new_ou_ids=$4, purpose=$5, sponsor=$6, justification=$7,
                         cc_emails=$8, invited_by=$9, invited_at=now(), updated_at=now() WHERE id=$1`,
          [caseId, d.email, d.ouIds, newOus, d.purpose, d.sponsor, d.justification, d.ccEmails, me(req)]);
        await c.query('DELETE FROM supplier_oracle_site WHERE case_id=$1', [caseId]); await c.query('DELETE FROM supplier_site WHERE case_id=$1', [caseId]);
        await prefillFromOracle(c, caseId, rows);
      } else if (back) {
        caseId = Number(back.id);
        await c.query(`UPDATE supplier_case SET status='PENDING_INVITE', change_kind='NEW_OU', ou_ids=$2, new_ou_ids=$3, purpose=$4, sponsor=$5, justification=$6,
                         invited_by=$7, invited_at=now(), approved_by=NULL, approved_at=NULL, master_by=NULL, review_note=NULL, updated_at=now() WHERE id=$1`,
          [caseId, [...new Set([...back.ou_ids, ...d.ouIds])], newOus, d.purpose, d.sponsor, d.justification, me(req)]);
      } else {
        const r = await c.query(
          `INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, new_ou_ids, purpose, sponsor, justification, cc_emails, vendor_id, supplier_number, pan, invited_by, data)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
          [d.kind, 'PENDING_INVITE', d.legalName, d.email, d.ouIds, newOus, d.purpose, d.sponsor, d.justification, d.ccEmails,
           rows[0]?.vendor_id ?? null, rows[0]?.supplier_number ?? null, rows.find(r => r.pan)?.pan ?? null, me(req),
           JSON.stringify(d.kind === 'EXISTING' ? { legalName: d.legalName, pan: rows.find(r => r.pan)?.pan ?? undefined, domestic: 'Domestic', currency: 'INR', oracleBank: oracleBank ?? undefined }
             : d.internalEntry ? { legalName: d.legalName, domestic: d.internalKind === 'NO_PORTAL' ? 'Domestic' : 'Import', cemail: d.email, noPortal: d.internalKind === 'NO_PORTAL' || undefined } : { legalName: d.legalName, cemail: d.email })]);   // v48d (4.18 point 5): Email 1 = the invited e-mail
        caseId = Number(r.rows[0].id);
        await c.query(`UPDATE supplier_case SET portal_ref = next_ref('SP') WHERE id=$1 AND portal_ref IS NULL`, [caseId]);
        if (d.kind === 'EXISTING') await prefillFromOracle(c, caseId, rows);
      }
      await audit(c, { actorId: me(req), action: 'SUPPLIER_INVITED', entity: 'supplier_case', entityKey: String(caseId),
                       newValue: { kind: d.kind, legalName: d.legalName, email: d.email, ouIds: d.ouIds, newOus, supplierNumber: rows[0]?.supplier_number }, ip: req.ip });
      // v48a point 15 (Decision Log 4.05 / 4.06): every invitation - new supplier, existing supplier, new unit - waits for a second
      // Finance user (Approve invitation); the link goes out only then. A foreign supplier (filled by our team) is unchanged.
      if (d.internalEntry) await c.query(`UPDATE supplier_case SET internal_entry=true, status='DRAFT', updated_at=now() WHERE id=$1`, [caseId]);
      return { id: caseId, ref: (await c.query('SELECT portal_ref FROM supplier_case WHERE id=$1', [caseId])).rows[0].portal_ref };
    });
    return { ...out, status: d.internalEntry ? 'DRAFT' : 'PENDING_INVITE' };
  });

  async function createSupplierUser(c: Q, caseId: number, actor: number) {
    const k = (await c.query('SELECT * FROM supplier_case WHERE id=$1', [caseId])).rows[0];
    const u = await c.query(
      `INSERT INTO app_user(login_id, full_name, user_type, supplier_ref, ou_access, request_ref, created_by)
       VALUES ($1,$2,'SUPPLIER',$3,$4,$5,$6) RETURNING id`,
      [k.contact_email, k.legal_name, k.supplier_number ?? k.portal_ref, k.ou_ids, `Supplier request ${k.portal_ref}`, actor]);
    const uid = Number(u.rows[0].id);
    await c.query(`INSERT INTO role_grant(app_user_id, role_code, status, reason, requested_by, decided_by, decided_at)
                   VALUES ($1,'SUPPLIER','ACTIVE',$2,$3,$3,now())`, [uid, `Supplier request ${k.portal_ref}`, actor]);
    await c.query(`UPDATE supplier_case SET app_user_id=$2, status=CASE WHEN kind='NEW' OR cardinality(new_ou_ids) > 0 THEN 'INVITED' ELSE 'ACTIVE' END,
                          invite_expires_at = now() + make_interval(days => $3), updated_at=now() WHERE id=$1`,
      [caseId, uid, await settingNum(c, 'supplier_invite_days')]);
    await audit(c, { actorId: actor, action: 'USER_CREATED', entity: 'app_user', entityKey: k.contact_email, newValue: { userType: 'SUPPLIER', request: k.portal_ref, ouAccess: k.ou_ids } });
    await inviteLink(c, uid, k.contact_email, k.legal_name, k.cc_emails ?? []);
  }

  // ------------------------------------------------------------ Vendor onboarding queue (prototype columns)
  app.get('/api/suppliers/cases', { preHandler: requireUser('AP_FINANCE', 'MASTER_DATA', 'CFO') }, async (req) => {
    const { status = '', q = '' } = req.query as Record<string, string>;
    const rows = (await pool.query(
      `SELECT c.id, c.portal_ref, c.kind, c.status, c.change_kind, c.legal_name, c.contact_email, c.ou_ids, c.supplier_number, c.invited_at, c.submitted_at,
              c.approved_at, c.data->>'legalName' AS reg_name, iu.full_name AS invited_by_name, au.full_name AS approved_by_name, c.checks, c.oracle_step, c.internal_entry, c.invited_by
         FROM supplier_case c JOIN app_user iu ON iu.id = c.invited_by LEFT JOIN app_user au ON au.id = c.approved_by
        WHERE NOT c.oracle_only AND ($1 = '' OR c.status = ANY(string_to_array($1, ',')))
          AND ($2 = '' OR c.legal_name ILIKE '%'||$2||'%' OR c.contact_email ILIKE '%'||$2||'%' OR c.supplier_number ILIKE '%'||$2||'%' OR c.portal_ref ILIKE '%'||$2||'%' OR c.former_ref ILIKE '%'||$2||'%')
        ORDER BY c.updated_at DESC LIMIT 300`, [status, q.trim()])).rows;
    return rows.map(r => {
      const cs: Check[] = r.checks ?? [];
      const worst = cs.some(x => x.result === 'FAIL') ? 'FAIL' : cs.some(x => x.result === 'WARN') ? 'WARN' : cs.length ? 'PASS' : null;
      return { id: Number(r.id), ref: r.portal_ref, kind: r.kind, status: r.status, statusLabel: STATUS_LABEL[r.status], changeKind: r.change_kind,
        internalEntry: !!r.internal_entry, invitedById: Number(r.invited_by),
        supplier: r.reg_name || r.legal_name || r.contact_email, email: r.contact_email, ous: r.ou_ids.map((o: number) => OUS[o] ?? o), supplierNumber: r.supplier_number,
        invitedBy: r.invited_by_name, invitedAt: r.invited_at, approvedBy: r.approved_by_name, approvedAt: r.approved_at, oracleStep: r.oracle_step,
        withWhom: whereNowShort(r),
        checks: worst ? { worst, toReview: cs.filter(x => x.result !== 'PASS').length } : null };
    });
  });

  app.get('/api/suppliers/cases/:id', { preHandler: requireUser('AP_FINANCE', 'MASTER_DATA', 'CFO') }, async (req, reply) => {
    const v = await caseView(pool, Number((req.params as { id: string }).id), me(req));
    return v ?? reply.code(404).send({ error: 'Not found' });
  });

  app.post('/api/suppliers/cases/:id/recheck', { preHandler: requireUser('AP_FINANCE') }, async (req) => {
    const id = Number((req.params as { id: string }).id);
    await screenCase(pool, id, 'Re-check by Finance');
    return { checks: await runChecks(pool, id) };
  });

  // DK-only fields (Finance; never shown to the supplier)
  const dkBody = z.object({
    payGroup: z.string().trim().max(60).optional(), terms: z.string().trim().max(80).optional(), method: z.string().trim().max(60).optional(),
    tdsList: z.array(z.string().trim().max(120)).max(10).optional(), goods194q: z.boolean().optional(), plainSite: z.boolean().optional(),
    plainReason: z.string().trim().max(300).optional(), liability: z.string().trim().max(20).optional(),
    advance: z.string().trim().max(20).optional(), dmReturns: z.enum(['Yes', 'No']).optional(),
  });
  app.put('/api/suppliers/cases/:id/dk', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const p = dkBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const k = (await pool.query('SELECT * FROM supplier_case WHERE id=$1', [id])).rows[0];
    if (!k) return reply.code(404).send({ error: 'Not found' });
    if (k.status !== 'SUBMITTED') return reply.code(400).send({ error: 'DK-only fields can be changed while the request is with Finance' });
    if (Number(k.invited_by) === me(req)) return reply.code(403).send({ error: 'You invited this supplier; another Finance user reviews it' });
    const lists = await dkLists(pool, k.data ?? {}, k.ou_ids[0]);
    const v = p.data, bad: string[] = [];
    const inList = (val: string | undefined, list: { code: string }[], label: string) => { if (val && !list.some(x => x.code === val)) bad.push(`${label} "${val}" is not in the Oracle list`); };
    inList(v.payGroup, lists.payGroups, 'Pay group'); inList(v.method, lists.methods, 'Payment method');
    for (const t of v.tdsList ?? []) inList(t, lists.tds, 'TDS section');
    const secs = (v.tdsList ?? []).map(t => lists.tds.find(x => x.code === t)?.section ?? t);
    if (new Set(secs.map(x => x.toUpperCase())).size !== secs.length) bad.push('Two TDS taxes with the same section: Oracle keeps one site per section, pick one');
    if (v.terms && !lists.terms.some(t => t.meaning === v.terms)) bad.push(`Payment terms "${v.terms}" are not in the Oracle list`);
    if (bad.length) return reply.code(400).send({ error: bad.join('; ') });
    const base: any = { ...(k.dk ?? {}) };
    if (base.tds && !base.tdsList) { Object.assign(base, siteChoice(base)); delete base.tds; delete base.tdsSection; }   // old single-TDS shape
    const dk = { ...base, ...v };
    delete dk.svc;                                                                                                    // service type removed (21-Nov)
    await pool.query('UPDATE supplier_case SET dk=$2, updated_at=now() WHERE id=$1', [id, JSON.stringify(dk)]);
    await audit(pool, { actorId: me(req), action: 'SUPPLIER_DK_FIELDS', entity: 'supplier_case', entityKey: String(id), oldValue: k.dk, newValue: dk, ip: req.ip });
    return { ok: true, dk, block: await approveBlock(pool, { ...k, dk }, me(req), k.checks ?? []) };
  });

  // one decision per call; each is audited. Who may act is fixed here (maker-checker).
  const noteBody = z.object({ note: z.string().trim().max(1000).optional() });
  const step = (path: string, roles: string[], from: string[], fn: (c: Q, k: any, b: z.infer<typeof noteBody>, req: FastifyRequest) => Promise<string>) =>
    app.post(`/api/suppliers/cases/:id/${path}`, { preHandler: requireUser(...roles) }, async (req, reply) => {
      const id = Number((req.params as { id: string }).id);
      const b = noteBody.safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: 'Note too long' });
      return tx(async c => {
        const k = (await c.query('SELECT * FROM supplier_case WHERE id=$1 FOR UPDATE', [id])).rows[0];
        if (!k) throw err(404, 'Not found');
        if (!from.includes(k.status)) throw err(400, `Not possible while the request is ${STATUS_LABEL[k.status] ?? k.status}`);
        const status = await fn(c, k, b.data, req);
        await audit(c, { actorId: me(req), action: `SUPPLIER_${path.toUpperCase().replace(/-/g, '_')}`, entity: 'supplier_case', entityKey: String(id),
                         oldValue: { status: k.status }, newValue: { status, note: b.data.note }, ip: req.ip });
        return { ok: true, status };
      });
    });

  step('approve-invite', ['AP_FINANCE'], ['PENDING_INVITE'], async (c, k, _b, req) => {
    if (Number(k.invited_by) === me(req)) throw err(403, 'A second Finance user must approve your own invitation');
    if (k.kind === 'EXISTING' && k.supplier_number && oracleConfigured()) {
      const rows = await (await oracle()).select(`SELECT vendor_site_code, org_id, gstin, city, state FROM apps.xxdk_ap_portal_sup_v
                                                   WHERE supplier_number = :q AND (inactive_date IS NULL OR inactive_date > SYSDATE)`, { q: k.supplier_number });
      const bad = siteStateIssues(rows);
      if (bad.length) throw err(400, `Correct the supplier in Oracle first, then approve: ${bad.join('; ')}`);
    }
    if (k.app_user_id) {             // active portal supplier, another OU (A5): straight to the Finance review of the new site(s)
      await c.query(`UPDATE supplier_case SET status='SUBMITTED', submitted_at=now(), updated_at=now() WHERE id=$1`, [k.id]);
      await sendMail(c, k.contact_email, `Dorf Ketal: new unit added (${k.portal_ref})`, `${k.new_ou_ids.map((o: number) => OUS[o]).join(', ')} location has been enabled for you to submit the invoices (${k.portal_ref}). No action is needed from you.`);   // v48d (4.19 E12)
      return 'SUBMITTED';
    }
    await createSupplierUser(c, Number(k.id), me(req));
    return (await c.query('SELECT status FROM supplier_case WHERE id=$1', [k.id])).rows[0].status;
  });

  // "Reject & request changes" (prototype): back to the supplier with the reason
  step('return', ['AP_FINANCE'], ['SUBMITTED'], async (c, k, b, req) => {
    if (!b.note || b.note.length < 3) throw err(400, 'Explain what the supplier needs to update');
    if (Number(k.invited_by) === me(req)) throw err(403, 'You invited this supplier; another Finance user reviews it');
    const to = k.change_kind === 'NEW_OU' ? 'SUBMITTED' : 'RETURNED';
    if (to === 'SUBMITTED') throw err(400, 'Nothing for the supplier to change on a new-unit request: correct the DK-only fields instead');
    await c.query(`UPDATE supplier_case SET status='RETURNED', review_note=$2, reviewed_by=$3, reviewed_at=now(), updated_at=now() WHERE id=$1`, [k.id, b.note, me(req)]);
    await sendMail(c, k.contact_email, `Dorf Ketal supplier registration: needs change (${k.portal_ref})`, `Your registration ${k.portal_ref} needs a change:\n\n${b.note}\n\nSign in to the Supplier Portal, update it and submit it again.`);   // v48d (4.19 E09)
    return 'RETURNED';
  });

  // Two levels (Mitesh 20-Nov): the inviter, and a different Finance user who reviews and approves.
  step('approve', ['AP_FINANCE'], ['SUBMITTED'], async (c, k, b, req) => {
    const checks = await runChecks(c, Number(k.id));
    const block = await approveBlock(c, (await c.query('SELECT * FROM supplier_case WHERE id=$1', [k.id])).rows[0], me(req), checks);
    if (block) throw err(400, block);
    await planSites(c, k);
    await c.query(`UPDATE supplier_case SET status='APPROVED', review_note=$2, approved_by=$3, approved_at=now(), updated_at=now() WHERE id=$1`, [k.id, b.note ?? null, me(req)]);
    if (k.change_kind !== 'NEW_OU') await sendMail(c, k.contact_email, `Dorf Ketal supplier registration approved (${k.portal_ref})`,
      `Your registration ${k.portal_ref} has been approved. You will get an e-mail when your supplier account is set up in our system and you can submit invoices.`);   // v48d (4.19: portal reference)
    return 'APPROVED';
  });

  step('reject', ['AP_FINANCE'], ['PENDING_INVITE', 'INVITED', 'DRAFT', 'SUBMITTED', 'RETURNED'], async (c, k, b, req) => {
    if (!b.note || b.note.length < 3) throw err(400, 'Give the reason');
    if (k.change_kind) {     // an active supplier's change request: the supplier stays active, the request is dropped
      await c.query(`DELETE FROM supplier_oracle_site WHERE case_id=$1 AND vendor_site_id IS NULL`, [k.id]);
      await c.query(`DELETE FROM supplier_site s WHERE s.case_id=$1 AND NOT s.oracle_known
                       AND NOT EXISTS (SELECT 1 FROM supplier_oracle_site o WHERE o.gst_site_id = s.id)`, [k.id]);
      await c.query(`UPDATE supplier_case SET status='ACTIVE', change_kind=NULL, new_ou_ids='{}', review_note=$2, updated_at=now(),
                       ou_ids=COALESCE((SELECT array_agg(DISTINCT org_id) FROM supplier_oracle_site WHERE case_id=$1), ou_ids) WHERE id=$1`, [k.id, b.note]);
      await sendMail(c, k.contact_email, `Dorf Ketal: request not accepted (${k.portal_ref})`, `Your request ${k.portal_ref} could not be accepted: ${b.note}`);
      return 'ACTIVE';
    }
    await c.query(`UPDATE supplier_case SET status='REJECTED', review_note=$2, reviewed_by=$3, reviewed_at=now(), updated_at=now() WHERE id=$1`, [k.id, b.note, me(req)]);
    if (k.app_user_id) {
      await c.query(`UPDATE app_user SET status='DISABLED', disabled_reason='Supplier registration rejected' WHERE id=$1`, [k.app_user_id]);
      await c.query(`UPDATE user_session SET ended_at=now() WHERE app_user_id=$1 AND ended_at IS NULL`, [k.app_user_id]);
      await sendMail(c, k.contact_email, `Dorf Ketal supplier registration (${k.portal_ref})`, `Your registration ${k.portal_ref} could not be accepted: ${b.note}`);
    }
    return 'REJECTED';
  });

  // ------------------------------------------------------------ Master Data (prototype "Ready for Oracle" / "Created / linked")
  const mdCheck = (k: any, req: FastifyRequest) => {
    if ([k.invited_by, k.approved_by].map(Number).includes(me(req))) throw err(403, 'You invited or approved this supplier: another Master Data user creates it in Oracle (segregation of duties)');
  };
  app.post('/api/suppliers/cases/:id/duplicates', { preHandler: requireUser('MASTER_DATA') }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const f = await loadForm(pool, id);
    if (!f) return reply.code(404).send({ error: 'Not found' });
    const pan = String(f.d.pan ?? f.k.pan ?? '').toUpperCase();
    const r = await oracleDuplicates(f.k, pan, f.gst.filter(g => g.gstin).map(g => String(g.gstin)), [f.bank?.account_hash, ...f.gst.map(g => g.bank?.hash)].filter(Boolean) as string[], f.d.legalName ?? f.k.legal_name);
    const dup = { at: new Date().toISOString(), ran: r.ran, rows: r.rows, message: r.ran ? null : r.checks[0]?.message };
    await pool.query('UPDATE supplier_case SET dup=$2 WHERE id=$1', [id, JSON.stringify(dup)]);
    await audit(pool, { actorId: me(req), action: 'SUPPLIER_DUPLICATE_CHECK', entity: 'supplier_case', entityKey: String(id), newValue: { ran: r.ran, found: r.rows.length }, ip: req.ip });
    return dup;
  });

  const oraBody = z.object({ action: z.enum(['CREATE', 'LINK', 'STOP']), vendorId: z.number().int().optional(), note: z.string().trim().max(1000).optional() });
  // v46g point 6: Master Data corrects the address of a site outside India that Oracle rejected (e.g. AP_INVALID_TCA_ERROR), then Retry
  app.put('/api/suppliers/cases/:id/site-address/:siteId', { preHandler: requireUser('MASTER_DATA') }, async (req, reply) => {
    const id = Number((req.params as any).id), siteId = Number((req.params as any).siteId);
    const p = z.object({ addressLine1: z.string().trim().min(3).max(240), addressLine2: z.string().trim().max(240).optional().nullable(), city: z.string().trim().min(1).max(60),
      province: z.string().trim().min(1).max(150), zip: z.string().trim().min(1).max(20) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Address line 1, city, state / province and ZIP are mandatory' });
    const k = (await pool.query('SELECT status FROM supplier_case WHERE id=$1', [id])).rows[0];
    if (!k) return reply.code(404).send({ error: 'Not found' });
    if (!['APPROVED', 'ORACLE_ERROR'].includes(k.status)) return reply.code(400).send({ error: 'The address can be corrected only before the site is in Oracle' });
    const s0 = (await pool.query(`SELECT s.* FROM supplier_site s WHERE s.id=$1 AND s.case_id=$2 AND NOT s.oracle_known
                                    AND NOT EXISTS (SELECT 1 FROM supplier_oracle_site o WHERE o.gst_site_id=s.id AND o.vendor_site_id IS NOT NULL)`, [siteId, id])).rows[0];
    if (!s0) return reply.code(400).send({ error: 'That site is already in Oracle or not on this request' });
    if (!s0.country || s0.country === 'IN') return reply.code(400).send({ error: 'Only sites outside India are corrected here' });
    const bad = foreignAddressErrors(s0.country, { province: p.data.province, pin: p.data.zip, addressLine1: p.data.addressLine1 });
    if (Object.keys(bad).length) return reply.code(400).send({ error: Object.values(bad).join('; ') });
    const nv = { address_line1: p.data.addressLine1, address_line2: p.data.addressLine2 || null, city: p.data.city, province: oracleProvince(s0.country, p.data.province), pin: p.data.zip };
    await tx(async c => {
      await c.query('UPDATE supplier_site SET address_line1=$2, address_line2=$3, city=$4, province=$5, pin=$6 WHERE id=$1', [siteId, nv.address_line1, nv.address_line2, nv.city, nv.province, nv.pin]);
      await audit(c, { actorId: me(req), action: 'SUPPLIER_SITE_ADDRESS_FIXED', entity: 'supplier_case', entityKey: String(id),
        oldValue: { site: siteId, address1: s0.address_line1, city: s0.city, province: s0.province, zip: s0.pin }, newValue: { site: siteId, ...nv }, ip: req.ip });
    });
    return { ok: true };
  });

  app.post('/api/suppliers/cases/:id/oracle', { preHandler: requireUser('MASTER_DATA') }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const p = oraBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Pick create, link or stop' });
    // v46g point 7: the duplicate supplier / bank check runs again LIVE in Oracle just before creation (the screens read the portal copy).
    // A duplicate the earlier check did not show stops the creation and Master Data is told.
    if (p.data.action !== 'STOP' && oracleConfigured()) {
      const f = await loadForm(pool, id);
      if (f && f.k.status === 'APPROVED') {
        const pan = String(f.d.pan ?? f.k.pan ?? '').toUpperCase();
        const r = await oracleDuplicates(f.k, pan, f.gst.filter(g => g.gstin).map(g => String(g.gstin)), [f.bank?.account_hash, ...f.gst.map(g => g.bank?.hash)].filter(Boolean) as string[],
          f.d.legalName ?? f.k.legal_name, true);
        if (!r.ran) return reply.code(409).send({ error: `The live duplicate check in Oracle could not run: ${r.checks[0]?.message ?? 'Oracle not reachable'}. Try again.` });
        const known = new Set(((f.k.dup?.rows ?? []) as any[]).map(x => `${x.rule}|${x.vendorId}`));
        // the case's own Oracle supplier, and the one Master Data links to, are not new duplicates
        const own = [f.k.vendor_id, p.data.action === 'LINK' ? p.data.vendorId : null].filter(x => x != null).map(Number);
        const fresh = r.rows.filter(x => (x.result === 'FAIL' || x.rule.startsWith('Same bank')) && !known.has(`${x.rule}|${x.vendorId}`)
          && !(own.includes(x.vendorId) && !x.rule.startsWith('Same bank')));
        if (fresh.length) {
          const dup = { at: new Date().toISOString(), ran: true, rows: r.rows, message: null, live: true };
          await pool.query('UPDATE supplier_case SET dup=$2 WHERE id=$1', [id, JSON.stringify(dup)]);
          await audit(pool, { actorId: me(req), action: 'SUPPLIER_DUPLICATE_LIVE_STOP', entity: 'supplier_case', entityKey: String(id), newValue: { found: fresh }, ip: req.ip });
          return reply.code(409).send({ error: `Not created: the live check in Oracle found ${fresh.map(x => `${x.rule.toLowerCase()} – ${x.vendorName} (${x.supplierNumber})`).join('; ')}. `
            + 'The duplicate check below is updated: review it, then Link existing, Create or Stop.' });
        }
      }
    }
    return tx(async c => {
      const k = (await c.query('SELECT * FROM supplier_case WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!k) throw err(404, 'Not found');
      if (k.status !== 'APPROVED') throw err(400, 'Only a Finance-approved request is ready for Oracle');
      mdCheck(k, req);
      const dup = k.dup;
      if (!dup) throw err(400, 'Run the duplicate check first');
      const bankClash = (dup.rows ?? []).filter((r: any) => r.rule.startsWith('Same bank'));
      const hard = (dup.rows ?? []).filter((r: any) => r.result === 'FAIL' && !r.rule.startsWith('Same bank'));
      if (p.data.action === 'STOP') {
        if (!p.data.note || p.data.note.length < 3) throw err(400, 'Give the reason');
        await c.query(`UPDATE supplier_case SET status='SUBMITTED', review_note=$2, approved_by=NULL, approved_at=NULL, updated_at=now() WHERE id=$1`, [id, `Stopped by Master Data: ${p.data.note}`]);
        await audit(c, { actorId: me(req), action: 'SUPPLIER_ORACLE_STOP', entity: 'supplier_case', entityKey: String(id), newValue: { note: p.data.note, bankClash }, ip: req.ip });
        return { ok: true, status: 'SUBMITTED' };
      }
      if (!oracleConfigured()) throw err(409, 'Oracle is not connected on this server');
      if (bankClash.length) throw err(400, 'The same bank account sits on a different Oracle supplier: Stop and send it to Finance (possible fraud)');
      let vendorId: number | null = k.vendor_id ? Number(k.vendor_id) : null;
      if (p.data.action === 'CREATE') {
        if (vendorId) throw err(400, 'This supplier is already in Oracle: Link existing & add site');
        if (hard.length) throw err(400, `${hard[0].vendorName} (${hard[0].supplierNumber}) has the same ${hard[0].rule.includes('PAN') ? 'PAN' : 'GSTIN'}: Link existing & add site instead of creating a duplicate`);
      } else {
        vendorId = vendorId ?? p.data.vendorId ?? (hard[0]?.vendorId ?? null);
        if (!vendorId) throw err(400, 'No existing Oracle supplier to link to: Create in Oracle');
        if (!k.vendor_id && !hard.some((h: any) => h.vendorId === vendorId)) throw err(400, 'Link only to the supplier the duplicate check found');
        // sites that already exist in Oracle (same OU, GSTIN and TDS section) are linked, not created again (read live: v46g point 7)
        const ora = await oracleLive();
        const ex = await ora.select(`SELECT vendor_site_id, vendor_site_code, org_id, gstin, tds_section, supplier_number FROM apps.xxdk_ap_portal_sup_v
                                      WHERE vendor_id = :v AND (inactive_date IS NULL OR inactive_date > SYSDATE)`, { v: vendorId });
        const plan = (await c.query(`SELECT o.id, o.org_id, o.tds_section, s.gstin FROM supplier_oracle_site o JOIN supplier_site s ON s.id=o.gst_site_id
                                      WHERE o.case_id=$1 AND o.vendor_site_id IS NULL`, [id])).rows;
        const n = (x: unknown) => String(x ?? '').toUpperCase().replace(/\s/g, '');
        for (const o of plan) {
          const hit = ex.find(e => Number(e.org_id) === o.org_id && (e.gstin ?? null) === (o.gstin ?? null) && n(e.tds_section) === n(o.tds_section));
          if (hit) await c.query(`UPDATE supplier_oracle_site SET vendor_site_id=$2, site_code=$3, oracle_status='DONE' WHERE id=$1`, [o.id, hit.vendor_site_id, hit.vendor_site_code]);
        }
        await c.query('UPDATE supplier_case SET vendor_id=$2, supplier_number=COALESCE(supplier_number,$3) WHERE id=$1', [id, vendorId, ex[0]?.supplier_number ?? null]);
      }
      const todo = (await c.query(`SELECT count(*)::int n FROM supplier_oracle_site WHERE case_id=$1 AND vendor_site_id IS NULL`, [id])).rows[0].n;
      const status = todo ? 'CREATING' : 'ACTIVE';
      await c.query(`UPDATE supplier_case SET status=$2, oracle_step=CASE WHEN $2='CREATING' THEN 'LOAD' ELSE 'DONE' END, oracle_log='[]', master_by=$3, master_at=now(),
                       change_kind=CASE WHEN $2='ACTIVE' THEN NULL ELSE change_kind END, new_ou_ids=CASE WHEN $2='ACTIVE' THEN '{}' ELSE new_ou_ids END, updated_at=now() WHERE id=$1`, [id, status, me(req)]);
      if (status === 'ACTIVE' && k.app_user_id) await c.query(`UPDATE app_user SET supplier_ref=(SELECT supplier_number FROM supplier_case WHERE id=$2) WHERE id=$1`, [k.app_user_id, id]);
      await audit(c, { actorId: me(req), action: p.data.action === 'CREATE' ? 'SUPPLIER_ORACLE_CREATE' : 'SUPPLIER_ORACLE_LINK', entity: 'supplier_case', entityKey: String(id),
                       newValue: { vendorId, sitesToCreate: todo }, ip: req.ip });
      return { ok: true, status };
    });
  });

  step('retry', ['MASTER_DATA'], ['ORACLE_ERROR'], async (c, k, _b, req) => {
    mdCheck(k, req);
    if (!oracleConfigured()) throw err(409, 'Oracle is not connected on this server');
    // a cancelled or failed import request (WAIT_*): the next run reads the interface and re-submits the import for the rows still NEW
    // v46i (3.42 pt 7): a rejected site is loaded again (corrected values) instead of re-reading the old rejected row
    await c.query(`UPDATE supplier_case SET status='CREATING', oracle_req=CASE WHEN oracle_step LIKE 'WAIT_%' THEN NULL ELSE oracle_req END,
                     site_reload=(oracle_step='WAIT_SITES'), updated_at=now() WHERE id=$1`, [k.id]);
    return 'CREATING';
  });

  // documents: Finance / Master Data, or the supplier for its own case
  app.get('/api/suppliers/docs/:docId', { preHandler: requireUser() }, async (req, reply) => {
    const d = (await pool.query('SELECT d.*, c.app_user_id FROM supplier_doc d JOIN supplier_case c ON c.id=d.case_id WHERE d.id=$1',
      [Number((req.params as { docId: string }).docId)])).rows[0];
    if (!d) return reply.code(404).send({ error: 'Not found' });
    if (!hasRole(req.user, 'AP_FINANCE', 'MASTER_DATA', 'CFO') && Number(d.app_user_id) !== me(req)) return reply.code(403).send({ error: 'Your role does not allow this' });
    const dl = (req.query as { download?: string }).download === '1';
    return reply.header('Content-Type', d.mime).header('Content-Disposition', `${dl ? 'attachment' : 'inline'}; filename="${String(d.file_name).replace(/[^\w.\- ]/g, '_')}"`).send(d.content);
  });

  // ------------------------------------------------------------ Supplier: registration (A2, prototype wizard)
  async function supplierView(caseId: number) {
    const f = (await loadForm(pool, caseId))!;
    const F = await onboardingFields(pool);
    const br = await branchKnown(f.bank?.ifsc);
    const k = f.k;
    // while the supplier edits: live checks on the form, with the same bank details Finance's checks use;
    // once submitted: the checks stored at submission, as Finance sees them (Mitesh 21-Nov), less Dorf Ketal's
    // internal duplicate and sanction rows
    const live = EDITABLE.includes(k.status) || !Array.isArray(k.checks);
    const checks = live
      ? formChecks(f.d, f.gst, F, f.docs, f.bank ? { ifsc: f.bank.ifsc, swift: f.bank.swift, last4: f.bank.account_last4, holder: f.bank.holder_name } : null, br.known)
      : (k.checks as Check[]).filter(c => !['Duplicates', 'Sanctions'].includes(c.area) && c.owner !== 'Master Data');
    const planned = (await pool.query('SELECT DISTINCT gst_site_id FROM supplier_oracle_site WHERE case_id=$1', [caseId])).rows.map(r => Number(r.gst_site_id));
    return {
      id: Number(k.id), ref: k.portal_ref, kind: k.kind, status: k.status, statusLabel: STATUS_LABEL[k.status], changeKind: k.change_kind, step: k.step,
      reviewNote: k.status === 'RETURNED' ? k.review_note : null, supplierNumber: k.supplier_number, ous: k.ou_ids.map((o: number) => OUS[o] ?? o),
      locked: [...(k.kind === 'EXISTING' ? ['legalName', 'pan'] : []), ...(k.contact_email ? ['cemail'] : [])],   // v48d (4.18 point 5): Email 1 locked
      d: k.contact_email ? { ...f.d, cemail: k.contact_email } : f.d, gst: f.gst.map(g => ({ ...g, bank: g.bank ? { ...g.bank, hash: undefined } : null, planned: planned.includes(g.id!) })), docs: f.docs,
      bank: f.bank ? { masked: `XXXXXX${f.bank.account_last4}`, bank: f.bank.bank_name ?? br.bank ?? null, branch: f.bank.branch_name ?? br.branch ?? null, address: f.bank.bank_address ?? br.address ?? null, known: br.known } : null,
      checks: supplierSafeChecks(checks), fields: F, editable: EDITABLE.includes(k.status),   // v48d 4b
      lists: { constitutions: Object.keys(CONSTITUTIONS), business: BUSINESS, regTypes: REG_TYPES, enterprise: ENTERPRISE, activity: ACTIVITY, acctTypes: ACCT_TYPES,
               currencies: (await lovList(pool, 'ora_currency') ?? []).map(x => x.code), states: STATES, provinces: PROVINCE_LISTS, steps: STEPS, stepAreas: STEP_AREAS },
      requests: (await pool.query(`SELECT ref, requested_at, status, account_last4, ifsc, oracle_status, hold_status FROM bank_change WHERE case_id=$1 ORDER BY id DESC`, [caseId])).rows,
      sites: k.status === 'ACTIVE' || k.change_kind ? await oracleSites(pool, caseId) : [],
    };
  }
  app.get('/api/supplier/registration', { preHandler: requireUser('SUPPLIER', 'AP_FINANCE') }, async (req) => supplierView(Number((await ownCase(req)).id)));
  // bank, branch and address from the IFSC (Oracle bank branch list V13, READ-ONLY)
  app.get('/api/supplier/ifsc', { preHandler: requireUser('SUPPLIER', 'AP_FINANCE') }, async (req) => {
    const code = String((req.query as { code?: string }).code ?? '').trim().toUpperCase();
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(code)) return { known: false, message: 'IFSC must be 4 letters, 0, then 6 characters' };
    const b = await branchKnown(code);
    // v48d (4.18 point 4b): the supplier never sees Oracle in a message; Finance keeps the Oracle wording
    if (req.user!.userType === 'SUPPLIER') return { ...b, message: b.known === null ? null : b.known ? null : 'Bank branch not found for this IFSC – please check the IFSC; Dorf Ketal will verify it' };
    return { ...b, message: b.known === null ? 'Oracle not connected: the bank is read from the IFSC when Dorf Ketal checks it' : b.known ? null : 'IFSC not found in the Oracle bank branch list' };
  });

  const str = (n = 240) => z.string().trim().max(n).optional().nullable();
  const regBody = z.object({
    d: z.record(z.string(), z.union([z.string().max(1000), z.boolean(), z.null()])).default({}),
    gst: z.array(z.object({ id: z.number().int().optional(), regType: z.string(), gstin: str(15), addressLine1: str(), addressLine2: str(), addressLine3: str(), addressLine4: str(),
                            city: str(60), stateCode: str(2), province: str(150), pin: str(10) })).max(40).optional(),
    account: z.object({ acct: z.string().trim().max(34).optional(), acct2: z.string().trim().max(34).optional() }).optional(),
    siteBanks: z.array(z.object({ siteId: z.number().int(), use: z.boolean(), acct: z.string().trim().max(34).optional(), acct2: z.string().trim().max(34).optional(),
                                  ifsc: z.string().trim().toUpperCase().max(11).optional(), holder: z.string().trim().max(240).optional(), acctType: z.string().max(20).optional() })).max(40).optional(),
    goTo: z.number().int().min(0).max(6).optional(),
  });
  const KEYS: Record<number, string[]> = {
    0: ['legalName', 'trade', 'constitution', 'domestic', 'business', 'goods', 'cin', 'country', 'currency', 'purpose', 'iec', 'iecCode', 'tan'],
    1: ['pan', 's194q', 'ldcNumber', 'ldcRate', 'ldcFrom', 'ldcTo'], 2: [], 3: ['msme', 'udyam', 'enterprise', 'activity', 'year', 'msmeDate'],
    4: ['bankName', 'acctType', 'ifsc', 'swift', 'iban', 'bank', 'branch', 'bankAddr', 'adCode'],
    5: ['first', 'middle', 'last', 'title', 'dept', 'phone', 'ext', 'fax', 'cemail', 'email2', 'email3', 'email4'], 6: ['decl'],
  };
  const UPPER = new Set(['pan', 'cin', 'iecCode', 'tan', 'udyam', 'ifsc', 'swift', 'iban']);

  /** Checks while the supplier types (prototype: a check shows as soon as the PAN, GSTIN, IFSC … is typed; Mitesh 21-Nov).
   *  Nothing is saved: the typed values are laid over the saved draft and the same supplier checks run. */
  const previewBody = z.object({ d: regBody.shape.d, gst: regBody.shape.gst, account: regBody.shape.account });
  app.post('/api/supplier/preview', { preHandler: requireUser('SUPPLIER', 'AP_FINANCE') }, async (req, reply) => {
    const c = await ownCase(req);
    const p = previewBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Not a valid form' });
    const f = (await loadForm(pool, Number(c.id)))!;
    const allowed = new Set(Object.values(KEYS).flat());
    const d: Reg = { ...f.d };
    for (const [k, v] of Object.entries(p.data.d)) if (allowed.has(k)) d[k] = typeof v === 'string' ? (UPPER.has(k) ? v.trim().toUpperCase() : v.trim()) : v;
    if (c.kind === 'EXISTING') { d.legalName = f.d.legalName ?? c.legal_name; if (f.d.pan) d.pan = f.d.pan; }
    if (c.contact_email) d.cemail = c.contact_email;   // v48d (4.18 point 5, Mitesh "5 locked")
    const gst: GstRow[] = p.data.gst ? p.data.gst.map(g => ({ id: g.id, regType: g.regType, gstin: (g.gstin ?? '').toUpperCase() || null, stateCode: g.stateCode ?? null,
      addressLine1: g.addressLine1 ?? null, city: g.city ?? null, province: g.province ?? null, pin: g.pin ?? null, oracleKnown: f.gst.find(x => x.id === g.id)?.oracleKnown,
      bank: f.gst.find(x => x.id === g.id)?.bank ?? null })) : f.gst;
    const ifsc = String(d.ifsc ?? '').toUpperCase();
    const br = /^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc) ? await branchKnown(ifsc) : { known: null };
    const F = await onboardingFields(pool);
    const acct = p.data.account?.acct ? p.data.account : undefined;
    return { checks: supplierSafeChecks(formChecks(d, gst, F, f.docs, f.bank ? { ifsc, holder: d.bankName } : null, br.known, acct)) };   // v48d 4b
  });

  /** Saves one step (the draft saves on every Next / Back / step click) and returns its errors and checks. */
  app.put('/api/supplier/registration/:step', { preHandler: requireUser('SUPPLIER', 'AP_FINANCE') }, async (req, reply) => {
    const stepNo = Number((req.params as { step: string }).step);
    if (!(stepNo >= 0 && stepNo <= 6)) return reply.code(400).send({ error: 'Unknown step' });
    const c = await ownCase(req);
    if (!EDITABLE.includes(c.status)) return reply.code(400).send({ error: 'The registration is with Dorf Ketal and cannot be changed now' });
    const p = regBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const id = Number(c.id);
    const old = (c.data ?? {}) as Reg;
    const d: Reg = { ...old };
    for (const k of KEYS[stepNo]) if (k in p.data.d) {
      const v = p.data.d[k];
      d[k] = typeof v === 'string' ? (UPPER.has(k) ? v.trim().toUpperCase() : v.trim()) : v;
      if (d[k] === '') delete d[k];
    }
    if (c.kind === 'EXISTING') { d.legalName = old.legalName ?? c.legal_name; if (old.pan) d.pan = old.pan; }
    if (c.contact_email) d.cemail = c.contact_email;   // v48d (4.18 point 5, Mitesh "5 locked"): Email 1 = the invited e-mail
    if (d.constitution && !CONSTITUTIONS[d.constitution]) return reply.code(400).send({ error: 'Pick a constitution from the list' });
    await tx(async x => {
      if (stepNo === 2 && p.data.gst) {
        const rows = p.data.gst;
        const old = (await x.query('SELECT id, oracle_known FROM supplier_site WHERE case_id=$1', [id])).rows;
        const keep: number[] = [];
        for (const g of rows) {
          if (!REG_TYPES.includes(g.regType)) throw err(400, 'Pick the registration type');
          const vals = [g.regType, !['Unregistered', 'Importer'].includes(g.regType), ['Unregistered', 'Importer'].includes(g.regType) ? null : (g.gstin ?? '').toUpperCase() || null,
            g.stateCode || null, g.addressLine1 || null, g.addressLine2 || null, g.addressLine3 || null, g.addressLine4 || null, g.city || null, g.pin || null, isImport(d) ? d.country ?? 'XX' : 'IN', isImport(d) ? oracleProvince(d.country, g.province) : null];
          const mine = g.id && old.find(o => Number(o.id) === g.id);
          if (mine) {
            if (mine.oracle_known) { keep.push(g.id!); continue; }            // a site Oracle already has stays as it is
            await x.query(`UPDATE supplier_site SET reg_type=$2, gst_registered=$3, gstin=$4, state_code=$5, address_line1=$6, address_line2=$7, address_line3=$8, address_line4=$9, city=$10, pin=$11, country=$12, province=$13 WHERE id=$1`, [g.id, ...vals]);
            keep.push(g.id!);
          } else keep.push(Number((await x.query(`INSERT INTO supplier_site(case_id, reg_type, gst_registered, gstin, state_code, address_line1, address_line2, address_line3, address_line4, city, pin, country, province)
                                                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`, [id, ...vals])).rows[0].id));
        }
        const drop = old.filter(o => !keep.includes(Number(o.id)) && !o.oracle_known).map(o => Number(o.id));
        if (drop.length) { await x.query(`DELETE FROM supplier_doc WHERE case_id=$1 AND kind IN ('GST','GST_DECL') AND ref_id = ANY($2)`, [id, drop]);
                           await x.query(`DELETE FROM supplier_site WHERE id = ANY($1)`, [drop]); }
      }
      if (stepNo === 4 && p.data.account?.acct) {
        const a = p.data.account.acct.replace(/\s/g, '').toUpperCase();
        if (a === (p.data.account.acct2 ?? '').replace(/\s/g, '').toUpperCase() && (isImport(d) ? /^[A-Z0-9]{5,34}$/.test(a) : /^[0-9]{9,18}$/.test(a))) {
          const br = await branchKnown(d.ifsc);
          const vals = [isImport(d) ? null : d.ifsc ?? null, d.bankName ?? '', d.acctType ?? 'Current', a.slice(-4), accountHash(a), encrypt(a),
            isImport(d) ? d.bank ?? null : br.bank ?? null, isImport(d) ? d.branch ?? null : br.branch ?? null, d.swift ?? null, d.iban ?? null,
            isImport(d) ? d.bankAddr ?? null : br.address ?? null, d.adCode ?? null, d.currency ?? 'INR'];
          const b = (await x.query('SELECT id FROM supplier_bank b WHERE case_id=$1 AND NOT EXISTS (SELECT 1 FROM supplier_site s WHERE s.bank_id=b.id) ORDER BY id LIMIT 1', [id])).rows[0];
          if (b) await x.query(`UPDATE supplier_bank SET ifsc=$2, holder_name=$3, account_type=$4, account_last4=$5, account_hash=$6, account_enc=$7, bank_name=$8, branch_name=$9, swift=$10, iban=$11, bank_address=$12, ad_code=$13, currency=$14 WHERE id=$1`, [b.id, ...vals]);
          else await x.query(`INSERT INTO supplier_bank(case_id, ifsc, holder_name, account_type, account_last4, account_hash, account_enc, bank_name, branch_name, swift, iban, bank_address, ad_code, currency)
                              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [id, ...vals]);
        }
      } else if (stepNo === 4) {
        const br = await branchKnown(d.ifsc);
        await x.query(`UPDATE supplier_bank SET ifsc=$2, holder_name=COALESCE($3, holder_name), account_type=COALESCE($4, account_type), bank_name=COALESCE($5, bank_name), branch_name=COALESCE($6, branch_name), swift=$7, iban=$8 WHERE case_id=$1 AND NOT EXISTS (SELECT 1 FROM supplier_site s WHERE s.bank_id=supplier_bank.id)`,
          [id, isImport(d) ? null : d.ifsc ?? null, d.bankName ?? null, d.acctType ?? null, isImport(d) ? d.bank ?? null : br.bank ?? null, isImport(d) ? d.branch ?? null : br.branch ?? null, d.swift ?? null, d.iban ?? null]);
      }
      if (stepNo === 4 && p.data.siteBanks) for (const sb of p.data.siteBanks) {
        const site = (await x.query('SELECT id, bank_id FROM supplier_site WHERE id=$1 AND case_id=$2', [sb.siteId, id])).rows[0];
        if (!site) continue;
        if (!sb.use) {
          if (site.bank_id) {
            await x.query('UPDATE supplier_site SET bank_id=NULL WHERE id=$1', [site.id]);
            await x.query('DELETE FROM supplier_bank WHERE id=$1', [site.bank_id]);
            await x.query(`DELETE FROM supplier_doc WHERE case_id=$1 AND kind='CHEQUE' AND ref_id=$2`, [id, site.id]);
          }
          continue;
        }
        const a = (sb.acct ?? '').replace(/\s/g, '');
        const fresh = a && a === (sb.acct2 ?? '').replace(/\s/g, '') && /^[0-9]{9,18}$/.test(a);
        if (!site.bank_id && !fresh) throw err(400, `Site: account number (9 to 18 digits, entered twice) is mandatory for its own account`);
        if (!sb.ifsc || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(sb.ifsc)) throw err(400, 'Site account: IFSC must be 4 letters, 0, then 6 characters');
        if (!sb.holder || sb.holder.length < 3) throw err(400, 'Site account: name on bank account is mandatory');
        const br = await branchKnown(sb.ifsc);
        if (site.bank_id) {
          await x.query(`UPDATE supplier_bank SET ifsc=$2, holder_name=$3, account_type=$4, bank_name=$5, branch_name=$6 WHERE id=$1`, [site.bank_id, sb.ifsc, sb.holder, sb.acctType ?? 'Current', br.bank ?? null, br.branch ?? null]);
          if (fresh) await x.query(`UPDATE supplier_bank SET account_last4=$2, account_hash=$3, account_enc=$4 WHERE id=$1`, [site.bank_id, a.slice(-4), accountHash(a), encrypt(a)]);
        } else {
          const b = await x.query(`INSERT INTO supplier_bank(case_id, ifsc, holder_name, account_type, account_last4, account_hash, account_enc, bank_name, branch_name, currency)
                                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [id, sb.ifsc, sb.holder, sb.acctType ?? 'Current', a.slice(-4), accountHash(a), encrypt(a), br.bank ?? null, br.branch ?? null, d.currency ?? 'INR']);
          await x.query('UPDATE supplier_site SET bank_id=$2 WHERE id=$1', [site.id, b.rows[0].id]);
        }
      }
      const reached = Math.max(Number(c.step ?? 0), p.data.goTo ?? stepNo);
      await x.query(`UPDATE supplier_case SET data=$2, pan=$3, legal_name=COALESCE($4, legal_name), status=CASE WHEN status='INVITED' THEN 'DRAFT' ELSE status END, step=$5, updated_at=now() WHERE id=$1`,
        [id, JSON.stringify(d), d.pan ?? c.pan ?? null, c.kind === 'NEW' ? d.legalName ?? null : null, reached]);
    });
    await audit(pool, { actorId: me(req), action: 'SUPPLIER_DRAFT_SAVED', entity: 'supplier_case', entityKey: String(id), newValue: { step: STEPS[stepNo] }, ip: req.ip });
    const f = (await loadForm(pool, id))!;
    const F = await onboardingFields(pool);
    const errors = stepErrors(stepNo, f.d, f.gst, F, f.docs, !!f.bank, stepNo === 4 ? p.data.account : undefined);
    return { ...(await supplierView(id)), errors };
  });

  const DOC_KINDS = ['PAN', 'GST', 'GST_DECL', 'CHEQUE', 'UDYAM', 'MSME_DECL', 'LDC', 'INCORPORATION', 'TRC', 'QUALITY', 'FORM10F'] as const;
  const docBody = z.object({ kind: z.enum(DOC_KINDS), refId: z.number().int().optional(), validTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),
                             fileName: z.string().trim().min(1).max(200), mime: z.enum(['application/pdf', 'image/jpeg', 'image/png']), base64: z.string().min(10) });
  async function saveDoc(req: FastifyRequest, caseId: number, body: unknown) {
    const p = docBody.safeParse(body);
    if (!p.success) throw err(400, 'Upload a PDF, JPG or PNG file');
    const buf = Buffer.from(p.data.base64, 'base64');
    const max = await settingNum(pool, 'supplier_doc_max_mb');
    if (buf.length > max * 1024 * 1024) throw err(400, `The file is larger than ${max} MB`);
    const magic = buf.subarray(0, 4).toString('hex');
    const okType = p.data.mime === 'application/pdf' ? magic === '25504446' : p.data.mime === 'image/png' ? magic === '89504e47' : magic.startsWith('ffd8ff');
    if (!okType) throw err(400, 'The file content is not a real PDF / JPG / PNG');
    if (['GST', 'GST_DECL'].includes(p.data.kind)) {
      if (!p.data.refId || !(await pool.query(`SELECT 1 FROM supplier_site WHERE id=$1 AND case_id=$2`, [p.data.refId, caseId])).rowCount) throw err(400, 'Save the GST site first, then upload');
    }
    // one current document per kind (and per GST site); the old one is replaced
    await pool.query(`DELETE FROM supplier_doc WHERE case_id=$1 AND kind=$2 AND ref_id IS NOT DISTINCT FROM $3`, [caseId, p.data.kind, p.data.refId ?? null]);
    const r = await pool.query(`INSERT INTO supplier_doc(case_id, kind, ref_id, file_name, mime, size_bytes, sha256, content, uploaded_by, valid_to)
                                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [caseId, p.data.kind, p.data.refId ?? null, p.data.fileName, p.data.mime, buf.length, createHash('sha256').update(buf).digest('hex'), buf, me(req), p.data.validTo || null]);
    await audit(pool, { actorId: me(req), action: 'SUPPLIER_DOC_ADDED', entity: 'supplier_case', entityKey: String(caseId),
                        newValue: { kind: p.data.kind, fileName: p.data.fileName, bytes: buf.length }, ip: req.ip });
    return Number(r.rows[0].id);
  }
  app.post('/api/supplier/docs', { preHandler: requireUser('SUPPLIER', 'AP_FINANCE'), bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const c = await ownCase(req);
    // an active supplier adding a GST site uploads its certificate to the new (saved, not yet sent) site (Mitesh 24-Nov)
    const b = req.body as { kind?: string; refId?: number };
    const newSite = c.status === 'ACTIVE' && ['GST', 'GST_DECL'].includes(String(b?.kind)) && b?.refId != null && (await pool.query(
      `SELECT 1 FROM supplier_site s WHERE s.id=$1 AND s.case_id=$2 AND NOT s.oracle_known AND NOT EXISTS (SELECT 1 FROM supplier_oracle_site o WHERE o.gst_site_id=s.id)`, [Number(b.refId), c.id])).rowCount;
    const expKinds: string[] = (await pool.query(`SELECT value FROM setting WHERE key='doc_expiry_kinds'`)).rows[0]?.value ?? [];
    const renewal = c.status === 'ACTIVE' && expKinds.includes(String(b?.kind)) && !!(req.body as any)?.validTo;   // P5: a renewed certificate
    if (!EDITABLE.includes(c.status) && !c.change_kind && !newSite && !renewal) return reply.code(400).send({ error: 'The registration cannot be changed now' });
    const id = await saveDoc(req, Number(c.id), req.body);
    return { ...(await supplierView(Number(c.id))), docId: id };
  });
  app.delete('/api/supplier/docs/:docId', { preHandler: requireUser('SUPPLIER') }, async (req, reply) => {
    const c = await ownCase(req);
    if (!EDITABLE.includes(c.status)) return reply.code(400).send({ error: 'The registration cannot be changed now' });
    const r = await pool.query('DELETE FROM supplier_doc WHERE id=$1 AND case_id=$2 RETURNING file_name', [Number((req.params as { docId: string }).docId), c.id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Not found' });
    await audit(pool, { actorId: me(req), action: 'SUPPLIER_DOC_REMOVED', entity: 'supplier_case', entityKey: String(c.id), oldValue: { fileName: r.rows[0].file_name }, ip: req.ip });
    return supplierView(Number(c.id));
  });

  app.post('/api/supplier/submit', { preHandler: requireUser('SUPPLIER', 'AP_FINANCE') }, async (req, reply) => {
    const c = await ownCase(req);
    if (!['DRAFT', 'RETURNED'].includes(c.status)) return reply.code(400).send({ error: c.status === 'INVITED' ? 'Fill in the registration first' : 'Already submitted' });
    const f = (await loadForm(pool, Number(c.id)))!;
    if (f.d.decl !== true) return reply.code(400).send({ error: 'Tick the declaration' });
    const F = await onboardingFields(pool);
    const errors = allErrors(f.d, f.gst, F, f.docs, !!f.bank);
    if (Object.keys(errors).length) return reply.code(400).send({ error: `Please complete: ${[...new Set(Object.values(errors))].join(' | ')}`, errors });
    await screenCase(pool, Number(c.id), `Onboarding ${c.portal_ref}`);
    const checks = await runChecks(pool, Number(c.id));
    const mine = checks.filter(x => x.result === 'FAIL' && x.owner === 'Supplier');
    if (mine.length) return reply.code(400).send({ error: `${mine.length} check(s) failed. Fix them before submitting.`, checks: supplierSafeChecks(mine) });
    await tx(async x => {
      await x.query(`UPDATE supplier_case SET status='SUBMITTED', submitted_at=now(), updated_at=now(), validate_count=0 WHERE id=$1`, [c.id]);   // v48d: 2 new validations after a return
      await audit(x, { actorId: me(req), action: 'SUPPLIER_SUBMITTED', entity: 'supplier_case', entityKey: String(c.id),
                       newValue: { fails: checks.filter(k => k.result === 'FAIL').length, warns: checks.filter(k => k.result === 'WARN').length }, ip: req.ip });
      const inv = (await x.query('SELECT login_id FROM app_user WHERE id=$1', [c.invited_by])).rows[0];
      for (const to of [inv?.login_id, ...(c.cc_emails ?? [])].filter(Boolean))
        await sendMail(x, to, `Supplier registration submitted: ${f.d.legalName}`, `${f.d.legalName} has submitted its supplier registration (${c.portal_ref}). Kindly review the registration and take necessary action in the AP Portal (Vendor › Vendor onboarding).`);   // v48d (4.19 E08)
    });
    // v44 item 4: the paid checks run once now (re-submission after a return: only the changed items)
    try { await verifySubmission(pool, Number(c.id), c.status === 'RETURNED' ? 'RESUBMIT' : 'SUBMIT', me(req)); } catch { /* AP sees "verify manually" */ }
    return { ok: true, status: 'SUBMITTED' };
  });

  // v48d (4.21 point 4): "Validate my details" before submitting (at most supplier_validate.maxTries, then only Submit)
  app.get('/api/supplier/validate', { preHandler: requireUser('SUPPLIER', 'AP_FINANCE') }, async (req) => supplierValidation(pool, Number((await ownCase(req)).id)));
  app.post('/api/supplier/validate', { preHandler: requireUser('SUPPLIER', 'AP_FINANCE') }, async (req, reply) => {
    const c = await ownCase(req);
    if (!['DRAFT', 'RETURNED'].includes(c.status)) return reply.code(400).send({ error: 'The registration is with Dorf Ketal and cannot be validated now' });
    const r = await supplierValidate(pool, Number(c.id), me(req));
    await audit(pool, { actorId: me(req), action: 'SUPPLIER_VALIDATED', entity: 'supplier_case', entityKey: String(c.id), newValue: { used: r.used, items: r.items.map(i => `${i.type} ${i.status}`) }, ip: req.ip });
    return r;
  });

  // v44 item 4: verification results (screenshot 3) - AP runs one again or records a manual check
  app.get('/api/suppliers/cases/:id/verifications', { preHandler: requireUser('AP_FINANCE', 'MASTER_DATA', 'CFO') }, async (req) =>
    ({ items: await verifications(pool, Number((req.params as any).id)), provider: ((await pool.query(`SELECT value FROM setting WHERE key='kyc_provider'`)).rows[0]?.value ?? {}) }));
  app.post('/api/suppliers/cases/:id/verifications', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ type: z.enum(['PAN', 'GSTIN', 'UDYAM', 'BANK']), hash: z.string().length(64), action: z.enum(['RERUN', 'MANUAL']),
      ok: z.boolean().optional(), note: z.string().trim().max(300).optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Invalid request' });
    if (b.data.action === 'MANUAL' && (!b.data.note || b.data.ok === undefined)) return reply.code(400).send({ error: 'Say what you checked and the result' });
    if (b.data.action === 'RERUN') await rerun(pool, id, b.data.type, b.data.hash, me(req));
    else await manual(pool, id, b.data.type, b.data.hash, me(req), !!b.data.ok, b.data.note!);
    await audit(pool, { actorId: me(req), action: `KYC_${b.data.action}`, entity: 'supplier_case', entityKey: String(id), newValue: { type: b.data.type, ok: b.data.ok }, ip: req.ip });
    return { items: await verifications(pool, id) };
  });

  // ------------------------------------------------------------ Supplier, registered: "Add a GST site" (comes back to Finance)
  // ---- P5 document expiry (Mitesh 24-Nov)
  app.get('/api/doc-expiry', { preHandler: requireUser('AP_FINANCE', 'CFO') }, async (req) => {
    const days = Number((req.query as any)?.days ?? 60);
    return (await pool.query(`SELECT d.id, d.kind, d.file_name, d.valid_to::text AS valid_to, d.alerted, (d.valid_to - CURRENT_DATE) AS days_left,
                                     c.id AS case_id, c.portal_ref, c.legal_name, c.supplier_number, c.contact_email
                                FROM supplier_doc d JOIN supplier_case c ON c.id=d.case_id
                               WHERE d.valid_to IS NOT NULL AND d.valid_to <= CURRENT_DATE + $1::int AND c.status NOT IN ('REJECTED','CANCELLED')
                               ORDER BY d.valid_to`, [days])).rows.map(r => ({ ...r, id: Number(r.id), caseId: Number(r.case_id), daysLeft: Number(r.days_left) }));
  });
  app.put('/api/suppliers/docs/:id/valid-to', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const v = String((req.body as any)?.validTo ?? '');
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return reply.code(400).send({ error: 'Date as YYYY-MM-DD' });
    const r = await pool.query(`UPDATE supplier_doc SET valid_to=$2, alerted=NULL WHERE id=$1 RETURNING case_id, kind`, [Number((req.params as any).id), v || null]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Not found' });
    await audit(pool, { actorId: me(req), action: 'SUPPLIER_DOC_VALIDITY', entity: 'supplier_case', entityKey: String(r.rows[0].case_id), newValue: { kind: r.rows[0].kind, validTo: v || null }, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/supplier/add-site', { preHandler: requireUser('SUPPLIER') }, async (req, reply) => {
    const c = await ownCase(req);
    if (c.status !== 'ACTIVE') return reply.code(400).send({ error: c.change_kind ? 'A request is already with Dorf Ketal' : 'Available after your registration is active' });
    const p = z.object({ gst: regBody.shape.gst.unwrap().length(1), submit: z.boolean().default(false) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Enter one GST site' });
    const g = p.data.gst[0];
    const f = (await loadForm(pool, Number(c.id)))!;
    let siteId = g.id;
    if (siteId && !f.gst.some(x => x.id === siteId && !x.oracleKnown)) return reply.code(400).send({ error: 'Unknown site' });
    const vals = [g.regType, !['Unregistered', 'Importer'].includes(g.regType), ['Unregistered', 'Importer'].includes(g.regType) ? null : (g.gstin ?? '').toUpperCase() || null,
      g.stateCode || null, g.addressLine1 || null, g.addressLine2 || null, g.addressLine3 || null, g.addressLine4 || null, g.city || null, g.pin || null];
    if (siteId) await pool.query(`UPDATE supplier_site SET reg_type=$2, gst_registered=$3, gstin=$4, state_code=$5, address_line1=$6, address_line2=$7, address_line3=$8, address_line4=$9, city=$10, pin=$11 WHERE id=$1`, [siteId, ...vals]);
    else {
      const placed = (await pool.query(`SELECT 1 FROM supplier_site s WHERE s.case_id=$1 AND NOT s.oracle_known AND NOT EXISTS (SELECT 1 FROM supplier_oracle_site o WHERE o.gst_site_id=s.id)`, [c.id])).rowCount;
      if (placed) return reply.code(400).send({ error: 'A new GST site is already being entered' });
      siteId = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gst_registered, gstin, state_code, address_line1, address_line2, address_line3, address_line4, city, pin)
                                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [c.id, ...vals])).rows[0].id);
    }
    const f2 = (await loadForm(pool, Number(c.id)))!;
    const n = f2.gst.findIndex(x => x.id === siteId);
    const errors = Object.fromEntries(Object.entries(stepErrors(2, f2.d, [f2.gst[n]], await onboardingFields(pool), f2.docs, true)).map(([k, v]) => [k.replace(/^gst\.0\./, 'new.'), v]));
    const checks = formChecks(f2.d, f2.gst, {}, f2.docs, null, null).filter(x => x.area === `GST site ${n + 1}`);
    if (p.data.submit) {
      if (Object.keys(errors).length) return reply.code(400).send({ error: `Please complete: ${Object.values(errors).join(' | ')}`, errors, siteId });
      if (checks.some(x => x.result === 'FAIL')) return reply.code(400).send({ error: checks.filter(x => x.result === 'FAIL').map(x => x.message).join(' | '), siteId });
      await tx(async x => {
        await x.query(`UPDATE supplier_case SET status='SUBMITTED', change_kind='ADD_SITE', submitted_at=now(), approved_by=NULL, master_by=NULL, review_note=NULL, updated_at=now() WHERE id=$1`, [c.id]);
        await audit(x, { actorId: me(req), action: 'SUPPLIER_SITE_REQUESTED', entity: 'supplier_case', entityKey: String(c.id), newValue: { gstin: maskGstin(vals[2] as string), state: g.stateCode }, ip: req.ip });
      });
      await runChecks(pool, Number(c.id));
      return { ok: true, status: 'SUBMITTED' };
    }
    return { siteId, errors, checks: supplierSafeChecks(checks) };
  });
}

/** P5: alert the supplier and AP Finance when a document is about to expire (setting doc_expiry_alert_days) and when it has expired. */
export async function docExpiryAlerts(): Promise<number> {
  const days = await settingNum(pool, 'doc_expiry_alert_days').catch(() => 30);
  const rows = (await pool.query(`SELECT d.id, d.kind, d.valid_to::text AS valid_to, d.alerted, c.legal_name, c.contact_email, c.portal_ref,
                                         CASE WHEN d.valid_to < CURRENT_DATE THEN 'EXPIRED' ELSE 'SOON' END AS stage
                                    FROM supplier_doc d JOIN supplier_case c ON c.id=d.case_id
                                   WHERE d.valid_to IS NOT NULL AND d.valid_to <= CURRENT_DATE + $1::int AND c.status='ACTIVE' AND NOT c.oracle_only
                                     AND d.alerted IS DISTINCT FROM (CASE WHEN d.valid_to < CURRENT_DATE THEN 'EXPIRED' ELSE 'SOON' END)`, [days])).rows;
  const ap = (await pool.query(`SELECT DISTINCT u.login_id FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code='AP_FINANCE' WHERE u.status='ACTIVE'`)).rows.map(r => r.login_id);
  const NAME: Record<string, string> = { LDC: 'lower deduction certificate', TRC: 'tax residency certificate', FORM10F: 'Form 10F', QUALITY: 'quality certificate', MSME_DECL: 'MSME declaration', UDYAM: 'Udyam certificate' };
  for (const r of rows) {
    const what = NAME[r.kind] ?? r.kind;
    const text = r.stage === 'EXPIRED' ? `Your ${what} expired on ${r.valid_to}. Upload the renewed one under Registration on the Dorf Ketal supplier portal; until then the expired one is not used (for example, TDS at the normal rate).`
      : `Your ${what} expires on ${r.valid_to}. Upload the renewed one under Registration on the Dorf Ketal supplier portal before that date.`;
    await tx(async c => {
      if (r.contact_email) await sendMail(c, r.contact_email, `Dorf Ketal: ${what} ${r.stage === 'EXPIRED' ? 'expired' : 'expiring'} (${r.portal_ref})`, text);
      for (const a of ap) await sendMail(c, a, `Supplier document ${r.stage === 'EXPIRED' ? 'expired' : 'expiring'}: ${r.legal_name}`, `${r.legal_name} (${r.portal_ref}): ${what} ${r.stage === 'EXPIRED' ? 'expired' : 'expires'} on ${r.valid_to}. Vendor › Document expiry.`);
      await c.query(`UPDATE supplier_doc SET alerted=$2 WHERE id=$1`, [r.id, r.stage]);
    });
  }
  return rows.length;
}

/** Reminder e-mails on day 3 and day 6 of an invitation; the link expires on day 7 (prototype onboarding note). */
export async function inviteReminders(): Promise<number> {
  const rows = (await pool.query(
    `SELECT c.id, c.contact_email, c.legal_name, c.portal_ref, c.invited_at, c.invite_expires_at FROM supplier_case c
      WHERE c.status IN ('INVITED','DRAFT') AND c.invite_expires_at > now()
        AND floor(extract(epoch FROM now() - c.invited_at) / 86400) IN (3, 6)
        AND NOT EXISTS (SELECT 1 FROM mail_outbox m WHERE m.to_address = c.contact_email AND m.subject LIKE 'Reminder:%' AND m.created_at > now() - interval '20 hours')`)).rows;
  for (const r of rows) await sendMail(pool, r.contact_email, `Reminder: complete your Dorf Ketal supplier registration${r.portal_ref ? ` (${r.portal_ref})` : ''}`,
    `Your registration with Dorf Ketal${r.portal_ref ? ` (${r.portal_ref})` : ''} is not submitted yet. The link to set your password expires on ${new Date(r.invite_expires_at).toISOString().slice(0, 10)}; after you sign in, your draft is kept.`);
  return rows.length;
}
