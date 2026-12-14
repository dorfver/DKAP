// v44 item 4 (Mitesh 26-Nov): the paid checks (PAN, GSTIN, Udyam, bank penny-drop) run once when the registration is submitted -
// not while the supplier types (format / check-digit checks do that) - and again only for an item changed after a return,
// when AP runs one again, or on a bank change. Every result is kept with its reference, time and who asked (screenshot 3).
// The service itself is not chosen yet (T6): until kyc_provider.enabled, each item is recorded as "verify manually".
import type { Q } from '../db.js';
import { sha256 } from './auth.js';
import { maskAcct, maskGstin, maskPan } from './kyc.js';

export type VerifyType = 'PAN' | 'GSTIN' | 'UDYAM' | 'BANK';
export type Subject = { type: VerifyType; masked: string; hash: string; value: Record<string, unknown> };
export type ProviderResult = { status: 'PASS' | 'FAIL' | 'ERROR'; message: string; reference?: string; result?: unknown };
export type Provider = { name: string; verify(s: Subject): Promise<ProviderResult> };

let provider: Provider | null = null;
/** The service adapter (tests and, later, the chosen provider). */
export const setProvider = (p: Provider | null) => { provider = p; };

export async function subjectsOf(db: Q, caseId: number): Promise<Subject[]> {
  const c = (await db.query('SELECT pan, data FROM supplier_case WHERE id=$1', [caseId])).rows[0];
  if (!c) return [];
  const out: Subject[] = [];
  const d = c.data ?? {};
  // foreign suppliers (item 3): no PAN, GSTIN, Udyam or Indian penny-drop - the Indian services do not apply
  if (d.domestic === 'Import') return out;
  if (c.pan) out.push({ type: 'PAN', masked: maskPan(c.pan), hash: sha256('PAN:' + String(c.pan).toUpperCase()), value: { pan: c.pan, name: d.legalName } });
  for (const g of (await db.query(`SELECT DISTINCT upper(gstin) g FROM supplier_site WHERE case_id=$1 AND gstin IS NOT NULL`, [caseId])).rows)
    out.push({ type: 'GSTIN', masked: maskGstin(g.g), hash: sha256('GSTIN:' + g.g), value: { gstin: g.g, name: d.legalName } });
  if (d.msme === 'Yes' && d.udyam) out.push({ type: 'UDYAM', masked: String(d.udyam), hash: sha256('UDYAM:' + String(d.udyam).toUpperCase()), value: { udyam: d.udyam, enterprise: d.enterprise } });
  for (const b of (await db.query('SELECT ifsc, holder_name, account_last4, account_hash FROM supplier_bank WHERE case_id=$1', [caseId])).rows)
    out.push({ type: 'BANK', masked: `${b.ifsc} · ${maskAcct(b.account_last4)}`, hash: sha256('BANK:' + b.ifsc + ':' + b.account_hash), value: { ifsc: b.ifsc, holder: b.holder_name, accountHash: b.account_hash } });
  return out;
}

async function settingObj(db: Q) {
  return ((await db.query(`SELECT value FROM setting WHERE key='kyc_provider'`)).rows[0]?.value ?? { enabled: false, maxCallsPerCheck: 3 }) as { enabled: boolean; name?: string; maxCallsPerCheck?: number };
}

async function record(db: Q, caseId: number, s: Subject, trigger: string, by: number | null, r: { status: string; message: string; reference?: string | null; result?: unknown; provider?: string | null }) {
  await db.query(`INSERT INTO kyc_verification(case_id, check_type, subject, subject_hash, trigger, status, message, reference, result, provider, requested_by)
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [caseId, s.type, s.masked, s.hash, trigger, r.status, r.message, r.reference ?? null, r.result == null ? null : JSON.stringify(r.result), r.provider ?? null, by]);
}

async function callOne(db: Q, caseId: number, s: Subject, trigger: string, by: number | null) {
  const cfg = await settingObj(db);
  if (!cfg.enabled || !provider) return record(db, caseId, s, trigger, by, { status: 'MANUAL', message: 'No verification service connected yet: AP verifies this manually and records the result' });
  const used = Number((await db.query(`SELECT count(*) n FROM kyc_verification WHERE case_id=$1 AND check_type=$2 AND provider IS NOT NULL`, [caseId, s.type])).rows[0].n);
  if (used >= Number(cfg.maxCallsPerCheck ?? 3))
    return record(db, caseId, s, trigger, by, { status: 'NOT_RUN', message: `Limit of ${cfg.maxCallsPerCheck ?? 3} paid checks for ${s.type} on this registration reached: verify manually` });
  try {
    const r = await provider.verify(s);
    return record(db, caseId, s, trigger, by, { ...r, provider: provider.name });
  } catch (e: any) {
    return record(db, caseId, s, trigger, by, { status: 'ERROR', message: `The verification service did not answer: ${String(e.message).slice(0, 120)}`, provider: provider.name });
  }
}

/** At submission (SUBMIT) or re-submission after a return (RESUBMIT): only items never verified with this value are checked. */
export async function verifySubmission(db: Q, caseId: number, trigger: 'SUBMIT' | 'RESUBMIT' | 'BANK_CHANGE', by: number | null) {
  // v48d (4.21 point 4): a result the supplier already got from "Validate my details" for the same value is reused (no second paid
  // check); a validation that could not run online (MANUAL / ERROR) is not a result, so it is checked now
  const done = new Set((await db.query(`SELECT DISTINCT subject_hash FROM kyc_verification WHERE case_id=$1 AND status <> 'NOT_RUN'
                                         AND NOT (trigger = 'SUPPLIER_VALIDATE' AND status IN ('MANUAL','ERROR'))`, [caseId])).rows.map(r => r.subject_hash));
  let n = 0;
  for (const s of await subjectsOf(db, caseId)) {
    if (trigger === 'BANK_CHANGE' && s.type !== 'BANK') continue;
    if (done.has(s.hash)) continue;
    await callOne(db, caseId, s, trigger, by); n++;
  }
  return n;
}

/** AP: run one item again (counts towards the limit). */
export async function rerun(db: Q, caseId: number, type: VerifyType, hash: string, by: number) {
  const s = (await subjectsOf(db, caseId)).find(x => x.type === type && x.hash === hash);
  if (!s) throw Object.assign(new Error('That item is no longer on the registration'), { statusCode: 400 });
  await callOne(db, caseId, s, 'AP_RERUN', by);
}

/** AP records a manual verification (e.g. checked on the GST portal) while no service is connected. */
export async function manual(db: Q, caseId: number, type: VerifyType, hash: string, by: number, ok: boolean, note: string) {
  const s = (await subjectsOf(db, caseId)).find(x => x.type === type && x.hash === hash);
  if (!s) throw Object.assign(new Error('That item is no longer on the registration'), { statusCode: 400 });
  await record(db, caseId, s, 'MANUAL', by, { status: ok ? 'PASS' : 'FAIL', message: `Checked manually: ${note}` });
}

/** Latest result per item, with its history. */
export async function verifications(db: Q, caseId: number) {
  const rows = (await db.query(`SELECT v.*, u.full_name AS by_name FROM kyc_verification v LEFT JOIN app_user u ON u.id=v.requested_by
                                 WHERE v.case_id=$1 ORDER BY v.requested_at DESC, v.id DESC`, [caseId])).rows;
  const current = new Set((await subjectsOf(db, caseId)).map(s => s.hash));
  const latest = new Map<string, any>();
  for (const r of rows) if (!latest.has(r.subject_hash)) latest.set(r.subject_hash, r);
  return [...latest.values()].map(r => ({ ref: r.ref, type: r.check_type, subject: r.subject, hash: r.subject_hash, status: r.status, message: r.message, reference: r.reference,
    provider: r.provider, trigger: r.trigger, at: r.requested_at, by: r.by_name, current: current.has(r.subject_hash),
    history: rows.filter(x => x.subject_hash === r.subject_hash).map(x => ({ status: x.status, message: x.message, at: x.requested_at, by: x.by_name, trigger: x.trigger, reference: x.reference })) }));
}

// ------------------------------------------------------------------ v48d (Decision Log 4.21 point 4, Mitesh 14-Dec "yes")
// "Validate my details": before submitting, the supplier may run the online checks (GSTIN, PAN, MSME / Udyam, bank penny-drop)
// on what it has saved, see what the services return, and correct it – at most supplier_validate.maxTries (2) times per
// submission round; then only Submit is left. A value already validated is not checked again (its last result is shown and
// reused at submission). Until the KYC service is connected (kyc_provider.enabled, cutover item 22) nothing runs and no try is used.
const LABEL: Record<VerifyType, string> = { PAN: 'PAN', GSTIN: 'GSTIN', UDYAM: 'MSME (Udyam)', BANK: 'Bank account (penny-drop)' };
export async function validateCfg(db: Q) {
  const v = (await db.query(`SELECT value FROM setting WHERE key='supplier_validate'`)).rows[0]?.value ?? {};
  const max = Number(v.maxTries ?? 2); return { maxTries: Number.isFinite(max) && max >= 0 ? Math.floor(max) : 2 };
}
/** What the supplier sees: per item the latest result for the value now on the form (no service names, no Oracle). */
export async function supplierValidation(db: Q, caseId: number) {
  const cfg = await settingObj(db); const { maxTries } = await validateCfg(db);
  const used = Number((await db.query('SELECT validate_count FROM supplier_case WHERE id=$1', [caseId])).rows[0]?.validate_count ?? 0);
  const subs = await subjectsOf(db, caseId);
  const rows = subs.length ? (await db.query(`SELECT DISTINCT ON (subject_hash) subject_hash, status, message, result, requested_at FROM kyc_verification
                                               WHERE case_id=$1 AND subject_hash = ANY($2) AND status IN ('PASS','FAIL','ERROR') ORDER BY subject_hash, requested_at DESC, id DESC`,
    [caseId, subs.map(s => s.hash)])).rows : [];
  const plain = (x: unknown) => x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x as Record<string, unknown>).filter(([, v]) => v == null || ['string', 'number', 'boolean'].includes(typeof v)).slice(0, 12)) : null;
  return {
    connected: !!(cfg.enabled && provider), maxTries, used, left: Math.max(0, maxTries - used),
    items: subs.map(s => { const r = rows.find(x => x.subject_hash === s.hash);
      return { type: s.type, label: LABEL[s.type], subject: s.masked, status: r?.status ?? 'NOT_CHECKED', message: r ? String(r.message ?? '').replace(/\boracle\b/gi, 'Dorf Ketal') : null,
               details: r ? plain(r.result) : null, at: r?.requested_at ?? null }; }),
  };
}
/** Runs one validation for the supplier: items not yet checked with their current value. Throws when no try is left. */
export async function supplierValidate(db: Q, caseId: number, by: number) {
  const cfg = await settingObj(db); const { maxTries } = await validateCfg(db);
  if (!cfg.enabled || !provider) throw Object.assign(new Error('Online validation is not connected yet: Dorf Ketal checks these details after you submit'), { statusCode: 400 });
  const used = Number((await db.query('SELECT validate_count FROM supplier_case WHERE id=$1', [caseId])).rows[0]?.validate_count ?? 0);
  if (used >= maxTries) throw Object.assign(new Error(`You have used ${maxTries === 1 ? 'the validation' : `all ${maxTries} validations`}: please submit; Dorf Ketal checks the details again`), { statusCode: 400 });
  const done = new Set((await db.query(`SELECT DISTINCT subject_hash FROM kyc_verification WHERE case_id=$1 AND status IN ('PASS','FAIL')`, [caseId])).rows.map(r => r.subject_hash));
  const subs = (await subjectsOf(db, caseId)).filter(s => !done.has(s.hash));
  if (!subs.length) throw Object.assign(new Error('Nothing changed since the last validation: the results below still apply'), { statusCode: 400 });
  for (const s of subs) await callOne(db, caseId, s, 'SUPPLIER_VALIDATE', by);
  await db.query('UPDATE supplier_case SET validate_count = validate_count + 1, validated_at = now() WHERE id=$1', [caseId]);
  return supplierValidation(db, caseId);
}
