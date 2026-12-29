// v48h employee expenses, stage 2: claims, approvals, travel requests and advances (design §4, §5a, §5c, §5d; build plan stage 2).
//  * one claim per employee and month, opened by itself; a bill that comes after the month's claim was submitted goes into the next month's
//    claim (4.48). Own claims only for an international trip (one per trip), the mobile handset and goods shifting (P10).
//  * route: reporting manager -> HOD only when a line has an exception (P3) -> AP Finance audit. Mobile / goods shifting: their two named
//    approvers (P13) -> AP Finance. Nobody approves or audits their own claim; the auditor never approved an earlier step; delegates from Out
//    of office (never for one's own claim). Recall until the first approval; send back at every step. Every step in exp_log and the audit.
//  * an exception the HOD does not approve is paid only up to the limit (P2).
import type { Q } from '../../db.js';
import { audit } from '../audit.js';
import { hodOf, reportingManager } from '../work.js';
import { expCfg, levelOfGrade, levelRow, orgOfEmployee, today } from './master.js';
import { checkLine, claimChecks, type Check, type LineIn } from './policy.js';

const r2 = (n: number) => Math.round(n * 100) / 100;
const ds = (d: any) => d == null ? null : d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);
export const err = (m: string, status = 400) => Object.assign(new Error(m), { status });
export const nextPeriod = (p: string) => { const [y, m] = p.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };

export async function expLog(db: Q, e: { claimId?: number | null; travelId?: number | null; advanceId?: number | null; actorId?: number | null; step: string; status: string; message?: string | null; detail?: unknown }) {
  await db.query(`INSERT INTO exp_log(claim_id, travel_id, advance_id, actor_id, step, status, message, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [e.claimId ?? null, e.travelId ?? null, e.advanceId ?? null, e.actorId ?? null, e.step, e.status, e.message?.slice(0, 2000) ?? null, e.detail === undefined ? null : JSON.stringify(e.detail)]);
}

/** The employee behind a signed-in user, with level, unit and the checks that stop any claim. */
export async function me(db: Q, userId: number) {
  const e = (await db.query(`SELECT e.*, u.id AS user_id, u.full_name AS user_name FROM app_user u JOIN employee e ON e.code=u.employee_code WHERE u.id=$1`, [userId])).rows[0];
  if (!e) throw err('Your sign-in is not linked to the employee master – ask the Admin (Users and roles)', 403);
  if (e.status !== 'ACTIVE') throw err('You are not an active employee in the employee master', 403);
  const level = await levelOfGrade(db, e.grade_code);
  const lv = await levelRow(db, level);
  return { ...e, user_id: Number(e.user_id), level, limits: lv ? !!lv.limits : true, claims: lv ? !!lv.claims : !!level, org_id: orgOfEmployee(e) };
}

// ------------------------------------------------------------------ claims
export async function monthClaim(db: Q, emp: any, period: string): Promise<any> {
  if (!emp.claims) throw err('No expense claims for your grade', 403);
  if (!emp.org_id) throw err('Your unit (company segment) is not one of the 5 India units in the employee master', 403);
  let p = period;
  for (let i = 0; i < 24; i++) {
    const c = (await db.query(`SELECT * FROM exp_claim WHERE employee_code=$1 AND kind='MONTHLY' AND period=$2 AND status <> 'CANCELLED'`, [emp.code, p])).rows[0];
    if (!c) {
      const id = Number((await db.query(`INSERT INTO exp_claim(employee_code, app_user_id, kind, period, org_id, level, title) VALUES ($1,$2,'MONTHLY',$3,$4,$5,$6) RETURNING id`,
        [emp.code, emp.user_id, p, emp.org_id, emp.level, `Expenses ${p}`])).rows[0].id);
      await expLog(db, { claimId: id, actorId: emp.user_id, step: 'OPENED', status: 'OK', message: `Monthly claim ${p} opened` });
      return (await db.query(`SELECT * FROM exp_claim WHERE id=$1`, [id])).rows[0];
    }
    if (['OPEN', 'RETURNED'].includes(c.status)) return c;
    p = nextPeriod(p);                                         // month already submitted: the bill goes into the next month's claim (4.48)
  }
  throw err('No open monthly claim found');
}

export async function specialClaim(db: Q, emp: any, kind: 'INTERNATIONAL' | 'MOBILE' | 'GOODS_SHIFTING', travelId?: number | null): Promise<any> {
  if (!emp.claims) throw err('No expense claims for your grade', 403);
  if (kind === 'INTERNATIONAL') {
    const t = travelId ? (await db.query(`SELECT * FROM exp_travel WHERE id=$1`, [travelId])).rows[0] : null;
    if (!t || t.employee_code !== emp.code || t.kind !== 'INTERNATIONAL' || !['APPROVED', 'BOOKED', 'CLOSED'].includes(t.status)) throw err('An international claim belongs to your approved international travel request');
    const ex = (await db.query(`SELECT * FROM exp_claim WHERE travel_id=$1 AND status <> 'CANCELLED'`, [travelId])).rows[0];
    if (ex) return ex;
  } else {
    const ex = (await db.query(`SELECT * FROM exp_claim WHERE employee_code=$1 AND kind=$2 AND status IN ('OPEN','RETURNED')`, [emp.code, kind])).rows[0];
    if (ex) return ex;
  }
  const title = kind === 'INTERNATIONAL' ? `International trip` : kind === 'MOBILE' ? 'Mobile handset' : 'Household goods shifting';
  const id = Number((await db.query(`INSERT INTO exp_claim(employee_code, app_user_id, kind, travel_id, org_id, level, title) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [emp.code, emp.user_id, kind, travelId ?? null, emp.org_id, emp.level, title])).rows[0].id);
  await expLog(db, { claimId: id, actorId: emp.user_id, step: 'OPENED', status: 'OK', message: `${title} claim opened` });
  return (await db.query(`SELECT * FROM exp_claim WHERE id=$1`, [id])).rows[0];
}

export type LineBody = Omit<LineIn, 'amount_inr'> & { amount: number; currency?: string; fx_rate?: number | null; split?: any[] };
const LINE_COLS = ['type_code', 'expense_date', 'purpose', 'merchant', 'merchant_gstin', 'bill_number', 'city', 'amount', 'currency', 'fx_rate', 'amount_inr', 'taxable', 'cgst', 'sgst', 'igst',
  'dk_gstin', 'nights', 'days', 'km', 'vehicle', 'from_place', 'to_place', 'attendees', 'no_bill', 'declaration', 'payee', 'payment_proof_receipt_id', 'receipt_id', 'personal', 'split'] as const;

/** Adds or changes a line of the employee's own open claim, then checks the whole claim again. */
export async function saveLine(db: Q, emp: any, claimId: number, lineId: number | null, b: LineBody): Promise<number> {
  const c = (await db.query(`SELECT * FROM exp_claim WHERE id=$1 FOR UPDATE`, [claimId])).rows[0];
  if (!c || c.employee_code !== emp.code) throw err('Not your claim', 403);
  if (!['OPEN', 'RETURNED'].includes(c.status)) throw err('The claim is with the approvers – recall it first, or the bill goes into next month\'s claim');
  for (const id of [b.receipt_id, b.payment_proof_receipt_id].filter(Boolean))
    if (!(await db.query(`SELECT 1 FROM exp_receipt WHERE id=$1 AND employee_code=$2`, [id, emp.code])).rowCount) throw err('That bill file is not yours', 403);
  if (b.split?.length) {
    if (b.split.length > 10) throw err('Up to 10 split rows');
    const pct = r2(b.split.reduce((s, x) => s + Number(x.pct ?? 0), 0));
    if (Math.abs(pct - 100) > 0.001) throw err(`Split percentages total ${pct}, not 100`);
  }
  const amountInr = r2(b.currency && b.currency !== 'INR' ? Number(b.amount) * Number(b.fx_rate ?? 0) : Number(b.amount));
  if (b.currency && b.currency !== 'INR' && !(Number(b.fx_rate) > 0)) throw err('Give the exchange rate of a foreign currency bill');
  const vals: Record<string, any> = { ...b, currency: b.currency ?? 'INR', amount_inr: amountInr, attendees: JSON.stringify(b.attendees ?? []), split: JSON.stringify(b.split ?? []),
    no_bill: !!b.no_bill, personal: !!b.personal, merchant_gstin: b.merchant_gstin ? String(b.merchant_gstin).toUpperCase().trim() : null, dk_gstin: b.dk_gstin ? String(b.dk_gstin).toUpperCase().trim() : null };
  const cols = LINE_COLS.filter(k => k in vals);
  let id = lineId;
  if (lineId) {
    const ex = (await db.query(`SELECT id FROM exp_line WHERE id=$1 AND claim_id=$2`, [lineId, claimId])).rows[0];
    if (!ex) throw err('Line not found', 404);
    await db.query(`UPDATE exp_line SET ${cols.map((k, i) => `${k}=$${i + 2}`).join(', ')} WHERE id=$1`, [lineId, ...cols.map(k => vals[k] ?? null)]);
  } else {
    const no = Number((await db.query(`SELECT COALESCE(max(line_no),0)+1 AS n FROM exp_line WHERE claim_id=$1`, [claimId])).rows[0].n);
    id = Number((await db.query(`INSERT INTO exp_line(claim_id, line_no, ${cols.join(',')}) VALUES ($1,$2,${cols.map((_, i) => `$${i + 3}`).join(',')}) RETURNING id`,
      [claimId, no, ...cols.map(k => vals[k] ?? null)])).rows[0].id);
  }
  if (b.receipt_id) await db.query(`UPDATE exp_receipt SET used=true WHERE id=$1`, [b.receipt_id]);
  await recheck(db, claimId);
  return id!;
}

export async function deleteLine(db: Q, emp: any, claimId: number, lineId: number) {
  const c = (await db.query(`SELECT * FROM exp_claim WHERE id=$1 FOR UPDATE`, [claimId])).rows[0];
  if (!c || c.employee_code !== emp.code) throw err('Not your claim', 403);
  if (!['OPEN', 'RETURNED'].includes(c.status)) throw err('Only lines of an open claim can be removed');
  await db.query(`DELETE FROM exp_line WHERE id=$1 AND claim_id=$2`, [lineId, claimId]);
  await recheck(db, claimId);
}

const lineIn = (l: any): LineIn => ({ ...l, id: Number(l.id), expense_date: ds(l.expense_date)!, amount_inr: Number(l.amount_inr), taxable: l.taxable == null ? null : Number(l.taxable),
  cgst: l.cgst == null ? null : Number(l.cgst), sgst: l.sgst == null ? null : Number(l.sgst), igst: l.igst == null ? null : Number(l.igst), km: l.km == null ? null : Number(l.km) });

/** Runs the policy checks of every line again (a change to one line can change another's day limit) and the claim total. */
export async function recheck(db: Q, claimId: number): Promise<void> {
  const c = (await db.query(`SELECT c.*, t.to_date AS travel_to FROM exp_claim c LEFT JOIN exp_travel t ON t.id=c.travel_id WHERE c.id=$1`, [claimId])).rows[0];
  const lines = (await db.query(`SELECT * FROM exp_line WHERE claim_id=$1 ORDER BY line_no`, [claimId])).rows.map(lineIn);
  const lv = await levelRow(db, c.level);
  let total = 0;
  for (const l of lines) {
    const r = await checkLine(db, l, { claim: c, level: c.level, levelLimits: lv ? !!lv.limits : true, employeeCode: c.employee_code, others: lines });
    await db.query(`UPDATE exp_line SET checks=$2, hod_needed=$3, limit_amount=$4, city_class=$5, allowed_amount=$6, gst_status=CASE WHEN gst_status IN ('MATCHED','IN_LIST','JOURNALED') THEN gst_status ELSE $7 END WHERE id=$1`,
      [l.id, JSON.stringify(r.checks), r.hod, r.limit, r.cityClass, l.personal ? 0 : l.amount_inr, r.gst === 'NA' ? 'NA' : r.gst === 'COST' ? 'COST' : 'WAITING']);
    total += l.amount_inr;
  }
  await db.query(`UPDATE exp_claim SET total=$2, updated_at=now() WHERE id=$1`, [claimId, r2(total)]);
}

// ------------------------------------------------------------------ approval chain
export type Step = { step: 'MANAGER' | 'HOD' | 'SPECIAL1' | 'SPECIAL2' | 'AUDIT'; label: string; userId: number | null; role?: string | null; name: string; status: 'WAITING' | 'PENDING' | 'APPROVED' | 'SKIPPED';
  by?: number | null; byName?: string | null; at?: string | null; note?: string | null; why?: string | null };

const userByLogin = async (db: Q, login: string | null | undefined) => login ? (await db.query(`SELECT id, full_name FROM app_user WHERE lower(login_id)=lower($1) AND status='ACTIVE'`, [login])).rows[0] ?? null : null;
const userByCode = async (db: Q, code: string | null | undefined) => code ? (await db.query(`SELECT id, full_name FROM app_user WHERE employee_code=$1 AND status='ACTIVE'`, [code])).rows[0] ?? null : null;

/** HOD of the claimant (cost centre HOD, then department HOD) as a portal user. */
async function hodUser(db: Q, claimantUserId: number) {
  const h = await hodOf(db, claimantUserId);
  const u = h ? await userByLogin(db, h.email) : null;
  return u ? { id: Number(u.id), name: u.full_name } : null;
}

export async function buildChain(db: Q, c: any, hodNeeded: boolean): Promise<Step[]> {
  const claimant = Number(c.app_user_id);
  const steps: Step[] = [];
  if (['MOBILE', 'GOODS_SHIFTING'].includes(c.kind)) {
    for (const n of [1, 2] as const) {
      const a = (await db.query(`SELECT * FROM exp_special_approver WHERE special=$1 AND step=$2 AND status='ACTIVE'`, [c.kind, n])).rows[0];
      const u = await userByLogin(db, a?.login_id);
      if (!u) throw err(`${c.kind === 'MOBILE' ? 'Mobile' : 'Goods shifting'} approver ${n} is not set (Masters › Expense special approvers) or has no portal login`);
      if (Number(u.id) === claimant) { steps.push({ step: n === 1 ? 'SPECIAL1' : 'SPECIAL2', label: `Approver ${n}`, userId: null, name: '—', status: 'SKIPPED', why: 'The approver is the claimant' }); continue; }
      steps.push({ step: n === 1 ? 'SPECIAL1' : 'SPECIAL2', label: `${c.kind === 'MOBILE' ? 'Mobile' : 'Goods shifting'} approver ${n}`, userId: Number(u.id), name: u.full_name, status: 'WAITING' });
    }
  } else {
    const rm = await reportingManager(db, claimant);
    let mgr = rm?.userId && rm.userId !== claimant ? { id: rm.userId, name: rm.name } : null;
    const why = !rm ? 'Reporting manager not in the employee master (or has left)' : rm.userId === claimant ? 'Own reporting manager' : !rm.userId ? `Reporting manager ${rm.name} has no portal login` : null;
    const hod = await hodUser(db, claimant);
    const hodOk = hod && hod.id !== claimant ? hod : null;
    if (mgr) steps.push({ step: 'MANAGER', label: 'Reporting manager', userId: mgr.id, name: mgr.name, status: 'WAITING' });
    else if (hodOk) steps.push({ step: 'MANAGER', label: 'Reporting manager (HOD stands in)', userId: hodOk.id, name: hodOk.name, status: 'WAITING', why });
    else steps.push({ step: 'MANAGER', label: 'Reporting manager (AP Manager stands in)', userId: null, role: 'AP_MANAGER', name: 'AP Manager of the unit', status: 'WAITING', why: `${why ?? ''}; no HOD found`.replace(/^; /, '') });
    if (hodNeeded) {
      if (hodOk && hodOk.id !== steps[0].userId) steps.push({ step: 'HOD', label: 'HOD (exceptions)', userId: hodOk.id, name: hodOk.name, status: 'WAITING' });
      else if (!hodOk) steps.push({ step: 'HOD', label: 'HOD (exceptions) – AP Manager stands in', userId: null, role: 'AP_MANAGER', name: 'AP Manager of the unit', status: 'WAITING', why: 'No HOD for the department / cost centre (Masters)' });
      else steps[0].label += ' and HOD (exceptions)';                      // the same person: one approval covers both (logged)
    }
  }
  steps.push({ step: 'AUDIT', label: 'AP Finance audit', userId: null, role: 'AP_FINANCE', name: 'AP Finance of the unit', status: 'WAITING' });
  const first = steps.find(s => s.status === 'WAITING'); if (first) first.status = 'PENDING';
  return steps;
}

export const pendingStep = (c: any): Step | null => ((c.chain ?? []) as Step[]).find(s => s.status === 'PENDING') ?? null;

/** May this user act on the pending step: the named approver, their delegate from Out of office, or a holder of the role in the unit.
 *  Never the claimant; the auditor never approved an earlier step of the same claim. */
export async function mayAct(db: Q, c: any, userId: number): Promise<{ ok: boolean; why?: string; delegateOf?: number }> {
  const s = pendingStep(c);
  if (!s) return { ok: false, why: 'Nothing waiting for approval' };
  if (Number(c.app_user_id) === userId) return { ok: false, why: 'You cannot approve or audit your own claim' };
  const approvedBefore = ((c.chain ?? []) as Step[]).some(x => x.status === 'APPROVED' && Number(x.by) === userId);
  if (s.step === 'AUDIT' && approvedBefore) return { ok: false, why: 'You approved this claim earlier: another AP Finance user audits it' };
  if (s.userId && s.userId === userId) return { ok: true };
  if (s.userId) {
    const d = (await db.query(`SELECT 1 FROM delegation WHERE user_id=$1 AND delegate_id=$2 AND status='ACTIVE' AND $3::date BETWEEN from_date AND to_date`, [s.userId, userId, today()])).rowCount;
    if (d) return { ok: true, delegateOf: s.userId };
    return { ok: false, why: `Waiting for ${s.name}` };
  }
  if (s.role) {
    const has = (await db.query(`SELECT 1 FROM role_grant WHERE app_user_id=$1 AND role_code=$2 AND status='ACTIVE' AND (org_id IS NULL OR org_id=$3)`, [userId, s.role, c.org_id])).rowCount;
    return has ? { ok: true } : { ok: false, why: `Waiting for ${s.name}` };
  }
  return { ok: false, why: 'Not yours' };
}

export async function submitClaim(db: Q, emp: any, claimId: number, ip?: string): Promise<{ problems: Check[]; warnings: Check[] }> {
  const c = (await db.query(`SELECT c.*, t.to_date AS travel_to FROM exp_claim c LEFT JOIN exp_travel t ON t.id=c.travel_id WHERE c.id=$1 FOR UPDATE OF c`, [claimId])).rows[0];
  if (!c || c.employee_code !== emp.code) throw err('Not your claim', 403);
  if (!['OPEN', 'RETURNED'].includes(c.status)) throw err('The claim is already with the approvers');
  await recheck(db, claimId);
  const lines = (await db.query(`SELECT * FROM exp_line WHERE claim_id=$1 ORDER BY line_no`, [claimId])).rows;
  const cc = await claimChecks(db, c, emp.level);
  const all: (Check & { line?: number })[] = [...cc, ...lines.flatMap(l => (l.checks as Check[]).map(x => ({ ...x, line: l.line_no })))];
  if (!lines.length) all.push({ code: 'EMPTY', level: 'STOP', message: 'The claim has no lines' });
  const problems = all.filter(x => x.level === 'STOP'); const warnings = all.filter(x => x.level === 'WARN');
  if (problems.length) return { problems, warnings };
  const hod = lines.some(l => l.hod_needed);
  const chain = await buildChain(db, c, hod);
  const late = cc.find(x => x.code === 'LATE')?.message ?? null;
  await db.query(`UPDATE exp_claim SET status='SUBMITTED', chain=$2, submitted_at=now(), late_note=$3, return_note=NULL, updated_at=now() WHERE id=$1`, [claimId, JSON.stringify(chain), late]);
  await expLog(db, { claimId, actorId: emp.user_id, step: 'SUBMITTED', status: 'OK', message: `Submitted, total ₹${Number(c.total).toFixed(2)}; route: ${chain.filter(s => s.status !== 'SKIPPED').map(s => s.name).join(' → ')}${late ? `; ${late}` : ''}`, detail: { chain } });
  await audit(db, { actorId: emp.user_id, action: 'EXP_CLAIM_SUBMITTED', entity: 'exp_claim', entityKey: c.ref, newValue: { total: Number(c.total), hod, warnings: warnings.length }, ip });
  return { problems: [], warnings };
}

/** Approve / send back / reject the pending step. hodCuts: for the HOD step, lines whose exception is NOT approved (paid up to the limit). */
export async function decide(db: Q, claimId: number, user: { id: number; name: string }, action: 'APPROVE' | 'RETURN' | 'REJECT', note: string, hodCuts: number[] = [], ip?: string): Promise<string> {
  const c = (await db.query(`SELECT * FROM exp_claim WHERE id=$1 FOR UPDATE`, [claimId])).rows[0];
  if (!c || !['SUBMITTED', 'AUDIT'].includes(c.status)) throw err('Nothing waiting for approval on this claim');
  const may = await mayAct(db, c, user.id);
  if (!may.ok) throw err(may.why ?? 'Not yours', 403);
  const chain = c.chain as Step[]; const i = chain.findIndex(s => s.status === 'PENDING'); const s = chain[i];
  if (action !== 'APPROVE' && String(note ?? '').trim().length < 3) throw err('Give the reason');
  if (action === 'RETURN' || action === 'REJECT') {
    await db.query(`UPDATE exp_claim SET status=$2, return_note=$3, chain='[]', updated_at=now() WHERE id=$1`, [claimId, action === 'RETURN' ? 'RETURNED' : 'REJECTED', note]);
    await expLog(db, { claimId, actorId: user.id, step: s.step, status: action, message: `${s.label}: ${action === 'RETURN' ? 'sent back' : 'rejected'} – ${note}`, detail: { delegateOf: may.delegateOf ?? null } });
    await audit(db, { actorId: user.id, action: action === 'RETURN' ? 'EXP_CLAIM_RETURNED' : 'EXP_CLAIM_REJECTED', entity: 'exp_claim', entityKey: c.ref, newValue: { step: s.step, note }, ip });
    return action === 'RETURN' ? 'RETURNED' : 'REJECTED';
  }
  // HOD exceptions: approved lines are paid in full; the others up to the limit (P2)
  const coversHod = s.step === 'HOD' || (s.step === 'MANAGER' && s.label.includes('and HOD'));
  if (coversHod) {
    for (const l of (await db.query(`SELECT * FROM exp_line WHERE claim_id=$1 AND hod_needed`, [claimId])).rows) {
      const cut = hodCuts.includes(Number(l.id));
      const r = await checkLine(db, lineIn(l), { claim: c, level: c.level, levelLimits: true, employeeCode: c.employee_code, others: [] });
      const pay = l.personal ? 0 : cut ? Math.min(Number(l.amount_inr), r.amountIfCut) : Number(l.amount_inr);
      await db.query(`UPDATE exp_line SET allowed_amount=$2 WHERE id=$1`, [l.id, r2(pay)]);
      await expLog(db, { claimId, actorId: user.id, step: 'HOD', status: cut ? 'CUT' : 'APPROVED', message: `Line ${l.line_no} ${cut ? `not approved – paid ₹${pay.toFixed(2)} of ₹${Number(l.amount_inr).toFixed(2)}` : 'exception approved'}` });
    }
  }
  chain[i] = { ...s, status: 'APPROVED', by: user.id, byName: user.name, at: new Date().toISOString(), note: note || null, ...(may.delegateOf ? { why: `${s.why ? `${s.why}; ` : ''}approved as delegate` } : {}) };
  const next = chain.findIndex((x, k) => k > i && x.status === 'WAITING');
  let status = c.status;
  if (next >= 0) { chain[next].status = 'PENDING'; status = chain[next].step === 'AUDIT' ? 'AUDIT' : 'SUBMITTED'; }
  else status = 'APPROVED';
  const approved = r2(Number((await db.query(`SELECT COALESCE(sum(allowed_amount),0) AS s FROM exp_line WHERE claim_id=$1`, [claimId])).rows[0].s));
  await db.query(`UPDATE exp_claim SET chain=$2, status=$3, approved_total=$4, audited_by=CASE WHEN $5 THEN $6::bigint ELSE audited_by END, audited_at=CASE WHEN $5 THEN now() ELSE audited_at END, updated_at=now() WHERE id=$1`,
    [claimId, JSON.stringify(chain), status, approved, s.step === 'AUDIT', user.id]);
  await expLog(db, { claimId, actorId: user.id, step: s.step, status: 'APPROVED', message: `${s.label}: approved by ${user.name}${may.delegateOf ? ' (delegate)' : ''}${status === 'APPROVED' ? `; ₹${approved.toFixed(2)} to pay – queued for Oracle` : ''}${note ? ` – ${note}` : ''}` });
  await audit(db, { actorId: user.id, action: s.step === 'AUDIT' ? 'EXP_CLAIM_AUDITED' : 'EXP_CLAIM_APPROVED', entity: 'exp_claim', entityKey: c.ref, newValue: { step: s.step, approved, delegateOf: may.delegateOf ?? null }, ip });
  if (status === 'APPROVED') {
    // the mobile rule reads the date of the last handset paid (once in 4 years)
    if (c.kind === 'MOBILE') await db.query(`UPDATE employee SET last_mobile_claim=(SELECT max(expense_date) FROM exp_line WHERE claim_id=$1 AND type_code='MOBILE') WHERE code=$2`, [claimId, c.employee_code]);
  }
  return status;
}

/** The employee takes the claim back until the first approval (design §3d); after that only "send back" by an approver. */
export async function recall(db: Q, emp: any, claimId: number): Promise<void> {
  const c = (await db.query(`SELECT * FROM exp_claim WHERE id=$1 FOR UPDATE`, [claimId])).rows[0];
  if (!c || c.employee_code !== emp.code) throw err('Not your claim', 403);
  if (c.status !== 'SUBMITTED' || (c.chain as Step[]).some(s => s.status === 'APPROVED')) throw err('Only a claim nobody has approved yet can be recalled');
  await db.query(`UPDATE exp_claim SET status='OPEN', chain='[]', updated_at=now() WHERE id=$1`, [claimId]);
  await expLog(db, { claimId, actorId: emp.user_id, step: 'RECALLED', status: 'OK', message: 'Recalled by the employee before the first approval' });
  await audit(db, { actorId: emp.user_id, action: 'EXP_CLAIM_RECALLED', entity: 'exp_claim', entityKey: c.ref });
}

// ------------------------------------------------------------------ travel requests (P9) and the Travel Desk
export async function createTravel(db: Q, emp: any, b: { kind: 'DOMESTIC' | 'INTERNATIONAL'; from_date: string; to_date: string; purpose: string; why_in_person?: string | null; from_city: string; to_city: string;
  country?: string | null; budget?: number | null; currency?: string | null; services?: string[] }, ip?: string): Promise<number> {
  if (!emp.claims) throw err('No expense claims for your grade', 403);
  if (b.to_date < b.from_date) throw err('The return date is before the start');
  if (b.kind === 'INTERNATIONAL' && !(Number(b.budget) > 0)) throw err('An international trip needs the budget (P5)');
  const claimant = emp.user_id as number;
  // domestic: reporting manager; international: plan and budget approved by the HOD (policy: Functional Head = HOD, P3)
  let approver: { id: number; name: string } | null = null;
  if (b.kind === 'INTERNATIONAL') approver = await hodUser(db, claimant);
  else { const rm = await reportingManager(db, claimant); approver = rm?.userId && rm.userId !== claimant ? { id: rm.userId, name: rm.name } : await hodUser(db, claimant); }
  if (!approver || approver.id === claimant) throw err(b.kind === 'INTERNATIONAL' ? 'No HOD found for your department / cost centre (Masters)' : 'No reporting manager or HOD with a portal login found');
  const id = Number((await db.query(`INSERT INTO exp_travel(employee_code, app_user_id, kind, from_date, to_date, purpose, why_in_person, from_city, to_city, country, budget, currency, services, approver_id)
                                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [emp.code, claimant, b.kind, b.from_date, b.to_date, b.purpose, b.why_in_person ?? null, b.from_city, b.to_city, b.country ?? null, b.budget ?? null, b.currency ?? 'INR', JSON.stringify(b.services ?? []), approver.id])).rows[0].id);
  await expLog(db, { travelId: id, actorId: claimant, step: 'SUBMITTED', status: 'OK', message: `Travel request to ${b.to_city} ${b.from_date} – ${b.to_date}, approver ${approver.name}` });
  await audit(db, { actorId: claimant, action: 'EXP_TRAVEL_SUBMITTED', entity: 'exp_travel', entityKey: String(id), newValue: b, ip });
  return id;
}
export async function decideTravel(db: Q, id: number, user: { id: number; name: string }, ok: boolean, note: string): Promise<void> {
  const t = (await db.query(`SELECT * FROM exp_travel WHERE id=$1 FOR UPDATE`, [id])).rows[0];
  if (!t || t.status !== 'SUBMITTED') throw err('Nothing waiting');
  if (Number(t.app_user_id) === user.id) throw err('You cannot approve your own travel request', 403);
  const del = (await db.query(`SELECT 1 FROM delegation WHERE user_id=$1 AND delegate_id=$2 AND status='ACTIVE' AND $3::date BETWEEN from_date AND to_date`, [t.approver_id, user.id, today()])).rowCount;
  if (Number(t.approver_id) !== user.id && !del) throw err('Waiting for the approver named on the request', 403);
  if (!ok && String(note ?? '').trim().length < 3) throw err('Give the reason');
  await db.query(`UPDATE exp_travel SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4, updated_at=now() WHERE id=$1`, [id, ok ? 'APPROVED' : 'REJECTED', user.id, note || null]);
  await expLog(db, { travelId: id, actorId: user.id, step: 'DECIDED', status: ok ? 'APPROVED' : 'REJECTED', message: note || null });
  await audit(db, { actorId: user.id, action: ok ? 'EXP_TRAVEL_APPROVED' : 'EXP_TRAVEL_REJECTED', entity: 'exp_travel', entityKey: t.ref, newValue: { note } });
}
/** Travel Desk records a ticket / hotel and its cost (shown on the request, used to stop a double claim). */
export async function book(db: Q, id: number, user: { id: number; name: string }, b: { kind: 'FLIGHT' | 'TRAIN' | 'HOTEL' | 'CAR'; reference: string; vendor?: string | null; cost: number; date?: string | null }): Promise<void> {
  const t = (await db.query(`SELECT * FROM exp_travel WHERE id=$1 FOR UPDATE`, [id])).rows[0];
  if (!t || !['APPROVED', 'BOOKED'].includes(t.status)) throw err('Only an approved travel request can be booked');
  if (Number(t.app_user_id) === user.id) throw err('Travel Desk does not book its own travel request', 403);
  const list = [...(t.bookings ?? []), { ...b, by: user.name, at: new Date().toISOString() }];
  await db.query(`UPDATE exp_travel SET bookings=$2, status='BOOKED', booked_by=$3, booked_at=now(), updated_at=now() WHERE id=$1`, [id, JSON.stringify(list), user.id]);
  await expLog(db, { travelId: id, actorId: user.id, step: 'BOOKED', status: 'OK', message: `${b.kind} ${b.reference} ₹${Number(b.cost).toFixed(2)}` });
  await audit(db, { actorId: user.id, action: 'EXP_TRAVEL_BOOKED', entity: 'exp_travel', entityKey: t.ref, newValue: b });
}

// ------------------------------------------------------------------ advances on 436201 (P8 / P15): HOD approves, AP Finance sends to Oracle
export async function requestAdvance(db: Q, emp: any, b: { kind: 'TRAVEL' | 'ROTATING'; travel_id?: number | null; amount: number; purpose: string }, ip?: string): Promise<number> {
  if (!emp.claims) throw err('No expense claims for your grade', 403);
  if (!(Number(b.amount) > 0)) throw err('Give the amount');
  // domestic advance: none while an earlier one is open (policy); rotating advances stay open by design, one at a time
  const open = (await db.query(`SELECT ref FROM exp_advance WHERE employee_code=$1 AND kind=$2 AND status NOT IN ('REJECTED','CANCELLED','ERROR')
                                  AND NOT (status IN ('IN_ORACLE','PAID') AND $2='TRAVEL' AND EXISTS (SELECT 1 FROM exp_claim c WHERE c.employee_code=$1 AND c.status IN ('IN_ORACLE','PAID') AND c.updated_at > exp_advance.updated_at))`, [emp.code, b.kind])).rows[0];
  if (open) throw err(`Advance ${open.ref} is still open – no second ${b.kind === 'TRAVEL' ? 'travel' : 'rotating'} advance`);
  if (b.kind === 'TRAVEL' && b.travel_id) {
    const t = (await db.query(`SELECT * FROM exp_travel WHERE id=$1`, [b.travel_id])).rows[0];
    if (!t || t.employee_code !== emp.code || !['APPROVED', 'BOOKED'].includes(t.status)) throw err('A travel advance belongs to your approved travel request');
    if (t.kind === 'INTERNATIONAL' && t.budget != null && Number(b.amount) > Number(t.budget)) throw err('Above the approved travel budget');
  }
  const hod = await hodUser(db, emp.user_id);
  if (!hod || hod.id === emp.user_id) throw err('No HOD found for your department / cost centre (Masters) – the HOD approves advances');
  const id = Number((await db.query(`INSERT INTO exp_advance(employee_code, app_user_id, kind, travel_id, org_id, amount, purpose, hod_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [emp.code, emp.user_id, b.kind, b.travel_id ?? null, emp.org_id, r2(b.amount), b.purpose, hod.id])).rows[0].id);
  await expLog(db, { advanceId: id, actorId: emp.user_id, step: 'REQUESTED', status: 'OK', message: `${b.kind} advance ₹${Number(b.amount).toFixed(2)} – HOD ${hod.name}` });
  await audit(db, { actorId: emp.user_id, action: 'EXP_ADVANCE_REQUESTED', entity: 'exp_advance', entityKey: String(id), newValue: b, ip });
  return id;
}
export async function decideAdvance(db: Q, id: number, user: { id: number; name: string }, ok: boolean, note: string): Promise<void> {
  const a = (await db.query(`SELECT * FROM exp_advance WHERE id=$1 FOR UPDATE`, [id])).rows[0];
  if (!a || a.status !== 'REQUESTED') throw err('Nothing waiting');
  if (Number(a.app_user_id) === user.id) throw err('You cannot approve your own advance', 403);
  const del = (await db.query(`SELECT 1 FROM delegation WHERE user_id=$1 AND delegate_id=$2 AND status='ACTIVE' AND $3::date BETWEEN from_date AND to_date`, [a.hod_id, user.id, today()])).rowCount;
  if (Number(a.hod_id) !== user.id && !del) throw err('The HOD named on the advance decides', 403);
  if (!ok && String(note ?? '').trim().length < 3) throw err('Give the reason');
  await db.query(`UPDATE exp_advance SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4, updated_at=now() WHERE id=$1`, [id, ok ? 'HOD_APPROVED' : 'REJECTED', user.id, note || null]);
  await expLog(db, { advanceId: id, actorId: user.id, step: 'HOD', status: ok ? 'APPROVED' : 'REJECTED', message: note || null });
  await audit(db, { actorId: user.id, action: ok ? 'EXP_ADVANCE_APPROVED' : 'EXP_ADVANCE_REJECTED', entity: 'exp_advance', entityKey: a.ref, newValue: { note } });
}
/** AP Finance (never the employee or the HOD who approved) sends the advance to Oracle as a PREPAYMENT on the employee supplier. */
export async function releaseAdvance(db: Q, id: number, user: { id: number }): Promise<void> {
  const a = (await db.query(`SELECT * FROM exp_advance WHERE id=$1 FOR UPDATE`, [id])).rows[0];
  if (!a || a.status !== 'HOD_APPROVED') throw err('Only an advance approved by the HOD');
  if ([Number(a.app_user_id), Number(a.decided_by)].includes(user.id)) throw err('The employee or the HOD who approved cannot release the advance', 403);
  await db.query(`UPDATE exp_advance SET status='POSTING', oracle_step='LOAD', reviewed_by=$2, reviewed_at=now(), error=NULL, updated_at=now() WHERE id=$1`, [id, user.id]);
  await expLog(db, { advanceId: id, actorId: user.id, step: 'RELEASED', status: 'OK', message: 'Sent to Oracle by AP Finance' });
  await audit(db, { actorId: user.id, action: 'EXP_ADVANCE_RELEASED', entity: 'exp_advance', entityKey: a.ref });
}

/** Open employee advances AP should apply on this claim in the Invoice Workbench (5.99zzzl: the claim goes in full, AP applies). */
export async function advanceHint(db: Q, claim: any): Promise<any[]> {
  return (await db.query(`SELECT ref, kind, amount, invoice_num, oracle_invoice_id FROM exp_advance WHERE employee_code=$1 AND status IN ('IN_ORACLE','PAID') AND kind='TRAVEL'
                           AND ($2::bigint IS NULL OR travel_id IS NULL OR travel_id=$2) ORDER BY id`, [claim.employee_code, claim.travel_id ?? null])).rows
    .map(r => ({ ref: r.ref, kind: r.kind, amount: Number(r.amount), prepayment: r.invoice_num, prepayInvoiceId: r.oracle_invoice_id ? Number(r.oracle_invoice_id) : null }));
}

/** expenses.enabled must be on for anyone but the test / UAT team to use Expenses (switched off until UAT). */
export async function requireEnabled(db: Q) {
  if (!(await expCfg(db)).enabled) throw err('Expenses are not switched on yet (Masters › Settings › expenses)', 403);
}
