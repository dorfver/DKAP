// v48h employee expenses, stage 2: the policy checks of Travel Policy v2.0 and the Concur rules kept (design §3, §3b, §5a, §5c, §5d).
// Results per line: STOP (cannot be submitted), HOD (exception: the HOD approves, or the amount is cut to the limit - P2), WARN (shown to the
// approvers), INFO. Trainees (ACTUALS) have no limit checks, but bills, duplicates, dates and stops still apply (E2).
import type { Q } from '../../db.js';
import { normDocNum } from '../gstr2b.js';
import { cityClass, expCfg, limitOf, mileageRate } from './master.js';

export type Check = { code: string; level: 'STOP' | 'HOD' | 'WARN' | 'INFO'; message: string };
const r2 = (n: number) => Math.round(n * 100) / 100;
const ds = (d: any) => d == null ? null : d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);
const days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const stateOf = (gstin: string | null | undefined) => String(gstin ?? '').slice(0, 2);

export type LineIn = { id?: number; type_code: string; expense_date: string; amount_inr: number; taxable?: number | null; cgst?: number | null; sgst?: number | null; igst?: number | null;
  merchant?: string | null; merchant_gstin?: string | null; bill_number?: string | null; city?: string | null; nights?: number | null; days?: number | null; km?: number | null; vehicle?: string | null;
  attendees?: any[]; no_bill?: boolean; declaration?: string | null; payee?: string | null; payment_proof_receipt_id?: number | null; receipt_id?: number | null; personal?: boolean; dk_gstin?: string | null; purpose?: string | null };

/** Checks one line against the policy and the other lines of its claim. Returns the checks, whether the HOD must approve, the limit and the
 *  amount paid when the HOD does not approve the exception (P2: cut to the limit). */
export async function checkLine(db: Q, l: LineIn, ctx: { claim: any; level: string | null; levelLimits: boolean; employeeCode: string; others: LineIn[]; now?: Date }):
  Promise<{ checks: Check[]; hod: boolean; limit: number | null; cityClass: 'A' | 'B' | null; amountIfCut: number; gst: 'NA' | 'WAITING' | 'COST' }> {
  const cfg = await expCfg(db);
  const out: Check[] = [];
  const t = (await db.query(`SELECT * FROM exp_type WHERE code=$1`, [l.type_code])).rows[0];
  if (!t || t.status !== 'ACTIVE') return { checks: [{ code: 'TYPE', level: 'STOP', message: 'Pick an expense type' }], hod: false, limit: null, cityClass: null, amountIfCut: l.amount_inr, gst: 'NA' };
  const on = l.expense_date; const today = ds(ctx.now ?? new Date())!;
  const cls = await cityClass(db, l.city);
  let limit: number | null = null;
  const add = (code: string, level: Check['level'], message: string) => out.push({ code, level, message });

  // ---- always
  if (t.rule === 'STOP') add('NOT_ALLOWED', 'STOP', `${t.name}: not reimbursed under the travel policy`);
  if (t.rule === 'HOD') add('HOD_TYPE', 'HOD', `${t.name}: needs the HOD's approval`);
  if (on > today) add('FUTURE', 'STOP', 'The expense date is in the future');
  if (!(l.amount_inr > 0)) add('AMOUNT', 'STOP', 'Give the amount');
  if (l.personal) add('PERSONAL', 'INFO', 'Marked personal: not reimbursed');
  // own claim for mobile handset and goods shifting (P10 / P13); and nothing else in such a claim
  if (t.special && ctx.claim.kind !== t.special) add('OWN_CLAIM', 'STOP', `${t.name} goes in a claim of its own (other approvers) – start a ${t.special === 'MOBILE' ? 'mobile' : 'goods shifting'} claim`);
  if (['MOBILE', 'GOODS_SHIFTING'].includes(ctx.claim.kind) && t.special !== ctx.claim.kind) add('OWN_CLAIM', 'STOP', `Only ${ctx.claim.kind === 'MOBILE' ? 'the mobile handset' : 'goods shifting'} lines in this claim`);
  if (ctx.claim.kind === 'INTERNATIONAL' && t.grp !== 'Foreign' && !['VISA', 'AIRLINE', 'TAXI', 'HOTEL'].includes(t.code)) add('INTL', 'INFO', 'Domestic type in an international claim');

  // ---- bills (P7, S1): small named items with a declaration; any other expense without a bill -> payee, reason, payment proof, always HOD
  if (t.bill_rule === 'BILL') {
    if (l.no_bill) {
      if (!l.payee?.trim() || !l.declaration?.trim()) add('NO_BILL', 'STOP', 'Without a bill: name the payee and the reason');
      if (!l.payment_proof_receipt_id) add('NO_BILL_PROOF', 'STOP', 'Without a bill: attach the payment proof (screenshot, bank SMS)');
      add('NO_BILL_HOD', 'HOD', 'No bill: the HOD approves (policy)');
    } else if (!l.receipt_id) add('BILL', 'STOP', 'Attach the bill');
  } else if (t.bill_rule === 'DECLARATION') {
    if (!l.receipt_id && !l.declaration?.trim()) add('DECLARE', 'STOP', 'No bill: add the declaration (what, where)');
    if (t.code === 'NO_BILL' && (!l.payee?.trim() || !l.payment_proof_receipt_id)) add('NO_BILL', 'STOP', 'Payment without a bill: payee and payment proof are needed');
  } else if (t.bill_rule === 'SELF_DECLARED') {
    if (t.limit_kind !== 'MILEAGE' && t.code !== 'TRIP_ALLOWANCE' && !l.receipt_id && !l.declaration?.trim()) add('DECLARE', 'STOP', 'Add the self-declaration');
  }
  if (t.attendees && (l.attendees ?? []).filter((a: any) => String(a?.name ?? a ?? '').trim()).length < 2) add('ATTENDEES', 'STOP', 'Name at least 2 attendees (guests / staff)');

  // ---- limits by level and city class (not for trainees: at actuals)
  if (ctx.levelLimits && ctx.level) {
    if (t.limit_kind === 'LODGING') {
      if (!l.city) add('CITY', 'STOP', 'Name the city of the hotel');
      const n = Math.max(1, Number(l.nights ?? 1));
      const per = await limitOf(db, ctx.level, 'LODGING', cls, on);
      if (per != null) {
        limit = r2(per * n);
        const base = Number(l.taxable ?? 0) > 0 ? Number(l.taxable) : l.amount_inr;   // room base rate without tax
        if (base - limit > 0.005) add('LIMIT', 'HOD', `Hotel ₹${base.toFixed(2)} for ${n} night(s) is over the limit ₹${limit.toFixed(2)} (₹${per} a night, class ${cls ?? 'B'})`);
      }
    } else if (t.limit_kind === 'FOOD') {
      const per = await limitOf(db, ctx.level, 'FOOD_DAY', cls, on);
      if (per != null) {
        const sameDay = ctx.others.filter(o => o.expense_date === on && o.id !== l.id && FOOD.has(o.type_code)).reduce((s, o) => s + Number(o.amount_inr), 0);
        const room = Math.max(0, per - sameDay); limit = r2(room);
        if (l.amount_inr - room > 0.005) add('LIMIT', 'HOD', `Food on ${on}: ₹${(sameDay + l.amount_inr).toFixed(2)} is over the day limit ₹${per} (class ${cls ?? 'B'})`);
      }
    } else if (t.limit_kind === 'TRIP_ALLOWANCE') {
      const d = Math.max(1, Number(l.days ?? 1));
      const per = await limitOf(db, ctx.level, 'TRIP_ALLOWANCE', cls, on);
      if (per != null) { limit = r2(per * d); if (l.amount_inr - limit > 0.005) add('LIMIT', 'HOD', `Trip allowance over ₹${per} a day × ${d} (class ${cls ?? 'B'})`); }
      if (ctx.others.some(o => o.id !== l.id && o.type_code === 'HOTEL' && o.expense_date === on)) add('TA_LODGING', 'STOP', 'Trip allowance is not paid for a stay with a hotel claimed (own stay arrangement only)');
      if (ctx.others.some(o => o.id !== l.id && o.type_code === 'TRIP_ALLOWANCE' && String(o.city ?? '').toUpperCase() === String(l.city ?? '').toUpperCase() && o.expense_date === on))
        add('TA_TWICE', 'STOP', 'Trip allowance once per destination');
    } else if (t.limit_kind === 'LAUNDRY') {
      const d = Number(l.days ?? 0);
      if (d <= 7) { add('LAUNDRY_DAYS', 'HOD', 'Laundry is paid only on trips of 8 days or more'); limit = 0; }
      else {
        const per = await limitOf(db, ctx.level, d <= 10 ? 'LAUNDRY_8_10' : d <= 15 ? 'LAUNDRY_11_15' : 'LAUNDRY_16', null, on);
        if (per != null) { limit = per; if (l.amount_inr - per > 0.005) add('LIMIT', 'HOD', `Laundry over ₹${per} for a trip of ${d} days`); }
      }
    }
    // air for levels whose travel mode is not air (L3 - L5): approval evidence -> HOD
    if (t.code === 'AIRLINE' && ['L3', 'L4', 'L5'].includes(ctx.level)) add('AIR_LEVEL', 'HOD', `Air travel is not the travel mode of ${ctx.level}: HOD approval`);
  }
  // ---- own vehicle (rate per km; within city limits; no fuel bills; claim within 30 days)
  if (t.limit_kind === 'MILEAGE') {
    const v = String(l.vehicle ?? '');
    if (!v || (t.code === 'MILEAGE_CAR') !== v.startsWith('CAR')) add('VEHICLE', 'STOP', `Pick the ${t.code === 'MILEAGE_CAR' ? 'car' : 'bike'} fuel type`);
    else if (!(Number(l.km) > 0)) add('KM', 'STOP', 'Give the kilometres');
    else {
      const rate = await mileageRate(db, v, on);
      if (rate == null) add('RATE', 'STOP', `No mileage rate for ${v} on ${on}`);
      else { limit = r2(rate * Number(l.km)); if (Math.abs(l.amount_inr - limit) > 0.005) add('MILEAGE', 'STOP', `Amount must be ${Number(l.km)} km × ₹${rate} = ₹${limit.toFixed(2)}`); }
    }
    if (days(on, today) > cfg.mileageDays) add('LATE_MILEAGE', 'WARN', `Own-vehicle claim more than ${cfg.mileageDays} days after the travel`);
  }
  // ---- mobile handset: ₹10,000, once in 4 years (P13)
  if (t.special === 'MOBILE') {
    if (l.amount_inr > cfg.mobileMax) add('MOBILE_MAX', 'STOP', `Mobile handset above ₹${cfg.mobileMax}`);
    const last = (await db.query(`SELECT last_mobile_claim FROM employee WHERE code=$1`, [ctx.employeeCode])).rows[0]?.last_mobile_claim;
    const lastInPortal = (await db.query(`SELECT max(l.expense_date) AS d FROM exp_line l JOIN exp_claim c ON c.id=l.claim_id WHERE c.employee_code=$1 AND l.type_code='MOBILE'
                                            AND c.status NOT IN ('CANCELLED','REJECTED','OPEN','RETURNED') AND c.id<>$2`, [ctx.employeeCode, ctx.claim.id ?? 0])).rows[0]?.d;
    const prev = [ds(last), ds(lastInPortal)].filter(Boolean).sort().pop();
    if (prev && days(prev, on) < cfg.mobileYears * 365.25) add('MOBILE_AGAIN', 'STOP', `Mobile handset already reimbursed on ${prev} (once in ${cfg.mobileYears} years)`);
  }
  // ---- duplicates: the same bill in this claim, in another claim, for another employee, or billed by a supplier
  const bn = l.bill_number ? normDocNum(l.bill_number) : '';
  if (bn && l.merchant_gstin) {
    const others = (await db.query(`SELECT c.ref, c.employee_code, l.id FROM exp_line l JOIN exp_claim c ON c.id=l.claim_id
                                     WHERE upper(l.merchant_gstin)=upper($1) AND c.status NOT IN ('CANCELLED','REJECTED') AND l.id <> $2 AND l.bill_number IS NOT NULL`, [l.merchant_gstin, l.id ?? 0])).rows

    for (const o of others) {
      const ob = (await db.query(`SELECT bill_number FROM exp_line WHERE id=$1`, [o.id])).rows[0]?.bill_number;
      if (normDocNum(ob) !== bn) continue;
      if (o.ref === ctx.claim.ref) add('DUP_CLAIM', 'STOP', `Bill ${l.bill_number} is already a line of this claim`);
      else add('DUP', 'HOD', `Bill ${l.bill_number} is already in claim ${o.ref}${o.employee_code !== ctx.employeeCode ? ` of employee ${o.employee_code}` : ''}`);
      break;
    }
    const sup = (await db.query(`SELECT i.portal_ref FROM invoice i JOIN supplier_site s ON s.case_id=i.case_id AND upper(s.gstin)=upper($1)
                                  WHERE i.status NOT IN ('REJECTED','CANCELLED','DRAFT') AND ltrim(regexp_replace(upper(i.invoice_num),'[^A-Z0-9]','','g'),'0') = $2 LIMIT 1`, [l.merchant_gstin, bn])).rows[0];
    if (sup) add('DUP_SUPPLIER', 'HOD', `The supplier billed ${l.bill_number} to Dorf Ketal on the AP portal (${sup.portal_ref})`);
  } else if (!bn && ctx.others.some(o => o.id !== l.id && o.type_code === l.type_code && o.expense_date === on && Math.abs(Number(o.amount_inr) - l.amount_inr) < 0.005 && o.type_code !== 'TAXI'))
    add('DUP_SAME', 'WARN', 'Same type, date and amount as another line – a duplicate?');
  if (l.receipt_id) {
    const sha = (await db.query(`SELECT sha256 FROM exp_receipt WHERE id=$1`, [l.receipt_id])).rows[0]?.sha256;
    if (sha) {
      const twice = (await db.query(`SELECT c.ref, c.employee_code FROM exp_line x JOIN exp_receipt r ON r.id=x.receipt_id JOIN exp_claim c ON c.id=x.claim_id
                                      WHERE r.sha256=$1 AND r.parent_id IS NULL AND x.id <> $2 AND c.status NOT IN ('CANCELLED','REJECTED') AND x.receipt_id <> $3 LIMIT 1`, [sha, l.id ?? 0, l.receipt_id])).rows[0];
      if (twice) add('DUP_FILE', twice.employee_code === ctx.employeeCode ? 'STOP' : 'HOD', `The same bill file is in claim ${twice.ref}${twice.employee_code !== ctx.employeeCode ? ` of employee ${twice.employee_code}` : ''}`);
    }
    // AI flags on the bill: alcohol in the items, bill made out to another company
    const rr = (await db.query(`SELECT read_result FROM exp_receipt WHERE id=$1`, [l.receipt_id])).rows[0]?.read_result;
    const flags: string[] = (rr?.bills?.[0]?.flags ?? rr?.flags ?? []).map((x: string) => String(x).toUpperCase());
    if (flags.includes('ALCOHOL') && t.code !== 'ALCOHOL') add('ALCOHOL', 'HOD', 'The bill lists alcohol: HOD approval');
    if (flags.includes('OTHER_COMPANY')) add('BILLED_TO', 'WARN', 'The bill is made out to another company');
    if (flags.includes('FUEL') && t.code !== 'FUEL') add('FUEL_BILL', 'HOD', 'Fuel bill: the policy pays own vehicle by km, not fuel');
  }
  // ---- Travel Desk booked it already (double claim)
  if (['HOTEL', 'AIRLINE', 'TRAIN', 'CAR_RENTAL'].includes(t.code)) {
    const b = (await db.query(`SELECT ref, bookings FROM exp_travel WHERE employee_code=$1 AND status IN ('BOOKED','APPROVED','CLOSED') AND $2::date BETWEEN from_date - 1 AND to_date + 1`, [ctx.employeeCode, on])).rows;
    for (const tr of b) for (const bk of (tr.bookings ?? []) as any[]) {
      const same = (bk.kind ?? '').toUpperCase() === ({ HOTEL: 'HOTEL', AIRLINE: 'FLIGHT', TRAIN: 'TRAIN', CAR_RENTAL: 'CAR' } as any)[t.code];
      if (same && Number(bk.cost ?? 0) > 0) { add('TRAVEL_DESK', 'HOD', `Travel Desk booked a ${String(bk.kind).toLowerCase()} for ${tr.ref} (${bk.reference ?? ''}): paid by the employee needs a reason and the HOD`); break; }
    }
  }
  // ---- late bill (bills of an earlier month in a monthly claim: warning per bill, not only per claim - 3c)
  if (ctx.claim.kind === 'MONTHLY' && ctx.claim.period && on.slice(0, 7) < ctx.claim.period) add('LATE_BILL', 'WARN', `Bill of ${on.slice(0, 7)} in the claim of ${ctx.claim.period}`);

  // ---- GST (G1 - G4): our GSTIN on a bill of a type that can carry credit -> waits for GSTR-2B; another state's CGST + SGST is a cost (G2)
  let gst: 'NA' | 'WAITING' | 'COST' = 'NA';
  const tax = Number(l.cgst ?? 0) + Number(l.sgst ?? 0) + Number(l.igst ?? 0);
  if (l.dk_gstin && t.gst_possible && l.merchant_gstin && tax > 0) {
    if (Number(l.cgst ?? 0) + Number(l.sgst ?? 0) > 0 && stateOf(l.merchant_gstin) !== stateOf(l.dk_gstin)) { gst = 'COST'; add('GST_COST', 'INFO', 'CGST + SGST of another state on our GSTIN: no credit, it is a cost (G2)'); }
    else { gst = 'WAITING'; add('GST', 'INFO', 'Our GSTIN on the bill: GST credit is checked against GSTR-2B (tax team)'); }
  }
  const hod = out.some(c => c.level === 'HOD');
  const amountIfCut = l.personal ? 0 : out.some(c => c.code === 'LIMIT' || c.code === 'LAUNDRY_DAYS') && limit != null ? Math.min(l.amount_inr, limit)
    : hod ? 0 : l.amount_inr;
  return { checks: out, hod, limit, cityClass: cls, amountIfCut: r2(amountIfCut), gst };
}
const FOOD = new Set(['MEAL', 'SNACKS']);

/** Claim-level checks at submit: due date (P1, warning), empty claim, the level has claims at all (L0). */
export async function claimChecks(db: Q, claim: any, level: string | null, now = new Date()): Promise<Check[]> {
  const cfg = await expCfg(db);
  const out: Check[] = [];
  const lv = level ? (await db.query(`SELECT claims FROM exp_level WHERE level=$1`, [level])).rows[0] : null;
  if (!level) out.push({ code: 'GRADE', level: 'STOP', message: 'Your grade is not in the grade map – Finance must add it before you can claim' });
  else if (lv && !lv.claims) out.push({ code: 'NO_CLAIMS', level: 'STOP', message: 'No expense claims for this grade' });
  if (claim.kind === 'MONTHLY' && claim.period) {
    const [y, m] = claim.period.split('-').map(Number);
    const due = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, cfg.dueDay)).toISOString().slice(0, 10);
    const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
    if (today > due) out.push({ code: 'LATE', level: 'WARN', message: `Claim of ${claim.period} was due by ${due}` });
    if (today < `${claim.period}-01`) out.push({ code: 'EARLY', level: 'STOP', message: 'The month has not started' });
  }
  if (claim.kind === 'INTERNATIONAL' && claim.travel_to) {
    const late = days(ds(claim.travel_to)!, new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10));
    if (late > cfg.intlDays) out.push({ code: 'LATE', level: 'WARN', message: `International claim more than ${cfg.intlDays} days after return` });
  }
  return out;
}
