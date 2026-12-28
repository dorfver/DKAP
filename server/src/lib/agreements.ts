// Agreements & rate contracts (v43, prototype contracts / contractDetail, D31, D35; coverage s.4 A1-A9 and C3).
// - fromReading: the AI reading of an agreement file (doc_reading purpose AGREEMENT) -> a draft agreement for Finance to confirm.
// - usage: bills booked against an agreement: portal bills linked to it, plus Oracle invoices of the same supplier and OU dated in the
//   agreement period, shown as "matched by period" (decision 10a: no contract reference in Oracle).
// - months: the prototype's "Billing by period" grid for monthly agreements.
// - lineChecks: the invoice-vs-agreement check (C3): rate, validity, fixed quantity, period billed twice, charges not in the agreement (10d).
import type { Q } from '../db.js';

export const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const num = (v: unknown) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const txt = (v: unknown, max = 300) => (v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim().slice(0, max));
const r2 = (n: number) => Math.round(n * 100) / 100;

export type AgreementCharge = { charge: string; basis?: string | null; fee?: number | null; pct?: number | null; atActual?: boolean; rateText?: string | null;
  quantity?: number | null; quantityUom?: string | null; currency?: string | null; validFrom?: string | null; validTo?: string | null;
  hsnSac?: string | null; gstRate?: number | null; remarks?: string | null };
export type AgreementRateRow = { item: string; make?: string | null; from?: string | null; to?: string | null; vehicleType?: string | null; uom?: string | null;
  rate: number; currency?: string | null; gstRate?: number | null; hsnSac?: string | null; remarks?: string | null; source?: string | null };

const FREQ: Record<string, string> = { monthly: 'Monthly', 'per month': 'Monthly', quarterly: 'Quarterly', yearly: 'Yearly', annual: 'Yearly',
  'per transaction': 'Per transaction', 'per booking': 'Per transaction', 'per ticket': 'Per transaction', 'per order': 'Per order', 'one-time': 'One-time', 'one time': 'One-time' };
export const normFrequency = (v: unknown) => { const t = String(v ?? '').trim().toLowerCase(); return t ? (FREQ[t] ?? String(v).trim()) : null; };

/** Draft header, charges and rates from an AI reading result (agreement.ts AGREEMENT_TOOL); Finance edits before confirming. */
export function fromReading(r: Record<string, any>, fileName: string) {
  const charges: AgreementCharge[] = (Array.isArray(r.charges) ? r.charges : []).filter((c: any) => txt(c?.charge)).map((c: any) => ({
    charge: txt(c.charge, 200)!, basis: txt(c.basis, 200), fee: num(c.fee), pct: num(c.pct), atActual: !!c.at_actual, rateText: txt(c.rate_text, 300),
    quantity: num(c.quantity), quantityUom: txt(c.quantity_uom, 30), currency: txt(c.currency, 3)?.toUpperCase() ?? null,
    validFrom: isDate(c.valid_from) ? c.valid_from : null, validTo: isDate(c.valid_to) ? c.valid_to : null,
    hsnSac: txt(c.hsn_sac, 8), gstRate: num(c.gst_rate_percent), remarks: txt(c.remarks, 300) }));
  const rates: AgreementRateRow[] = (Array.isArray(r.rates) ? r.rates : []).filter((x: any) => txt(x?.item ?? x?.from) && num(x?.rate) !== null).map((x: any) => ({
    item: txt(x.item, 200) ?? [x.from, x.to].filter(Boolean).join(' → '), make: txt(x.make, 100), from: txt(x.from, 100), to: txt(x.to, 100),
    vehicleType: txt(x.vehicle_type ?? x.size, 60), uom: txt(x.uom, 30), rate: Number(x.rate), currency: txt(x.currency, 3)?.toUpperCase() ?? null,
    gstRate: num(x.gst_rate_percent), hsnSac: txt(x.hsn_sac, 8), remarks: txt(x.remarks ?? x.cargo, 300), source: txt(x.source, 60) }));
  const kind = txt(r.contract_type, 60) ?? (rates.length > charges.length ? 'Rate contract' : 'Service agreement');
  return {
    header: {
      documentKind: txt(r.document_kind, 40), agreementNo: txt(r.agreement_no, 40), title: txt(r.title, 200) ?? fileName.replace(/\.[^.]+$/, ''),
      parentRef: [txt(r.parent_agreement_no, 60), txt(r.parent_agreement_date, 30), r.addendum_no ? `addendum ${r.addendum_no}` : null].filter(Boolean).join(' · ') || null,
      executedOn: isDate(r.executed_on) ? r.executed_on : null, validFrom: isDate(r.valid_from) ? r.valid_from : null, validTo: isDate(r.valid_to) ? r.valid_to : null,
      openEnded: !!r.open_ended, supplierNameRead: txt(r.supplier_name, 200), supplierGstin: txt(r.supplier_gstin, 15), contractType: kind,
      billingBasis: txt(r.billing_basis, 300), billingFrequency: normFrequency(r.billing_frequency), rateCurrency: (txt(r.rate_currency, 3) ?? 'INR').toUpperCase(),
      billingCurrency: (txt(r.billing_currency, 3) ?? txt(r.rate_currency, 3) ?? 'INR').toUpperCase(), exchangeRateRule: txt(r.exchange_rate_rule, 300),
      gstTreatment: txt(r.gst_treatment, 200), valueCap: num(r.value_cap), monthlyAmount: num(r.monthly_amount), escalationPct: num(r.escalation_pct),
      paymentTerms: txt(r.payment_terms, 300), paymentTermsDays: num(r.payment_terms_days), minimumBilling: txt(r.minimum_billing, 300), lockIn: txt(r.lock_in, 300),
      renewalNotice: txt(r.renewal_notice, 200), terminationNotice: txt(r.termination_notice, 200), ldClause: txt(r.ld_clause, 300),
      securityDeposit: txt(r.security_deposit, 200), note: txt([r.escalation_note, r.notes].filter(Boolean).join(' · '), 300),
      documentsWithBill: Array.isArray(r.documents_with_bill) ? r.documents_with_bill.map(String).slice(0, 30) : [],
      billingRules: Array.isArray(r.billing_rules) ? r.billing_rules.map(String).slice(0, 30) : [],
    },
    charges, rates,
  };
}

/** Months from the agreement start to its end (open-ended / long: up to the current month + 3), YYYY-MM. */
export function agreementMonths(from: string, to: string | null, today: string): string[] {
  const out: string[] = [];
  const cap = (() => { const d = new Date(today.slice(0, 7) + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 3); return d.toISOString().slice(0, 7); })();
  const end = (to ?? '9999-12').slice(0, 7) < cap ? (to as string).slice(0, 7) : cap;
  const d = new Date(from.slice(0, 7) + '-01T00:00:00Z');
  while (d.toISOString().slice(0, 7) <= end && out.length < 120) { out.push(d.toISOString().slice(0, 7)); d.setUTCMonth(d.getUTCMonth() + 1); }
  return out;
}

/** The months shown in "Billing by period" (Mitesh 24-Nov): the last 12 months, the current one and 3 ahead, inside the agreement period. */
export function displayMonths(from: string, to: string | null, today: string): string[] {
  const d = new Date(today.slice(0, 7) + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 12);
  const start = d.toISOString().slice(0, 7);
  return agreementMonths(from, to, today).filter(m => m >= start);
}

export type UsageRow = { period: string; invoiceNum: string; date: string; amount: number; status: string; voucher: string | null; invoiceId: number | null; source: 'PORTAL' | 'ORACLE' };

/** Prototype "Billing by period" cells: Booked / In process / Billed twice / Not received (after the chase day) / Due / Future. */
export function monthCells(months: string[], rows: UsageRow[], today: string, chaseDay: number) {
  const now = today.slice(0, 7);
  const chaseFrom = (m: string) => { const d = new Date(m + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 1); return `${d.toISOString().slice(0, 7)}-${String(chaseDay).padStart(2, '0')}`; };
  return months.map(m => {
    const r = rows.filter(x => x.period === m);
    const state = r.length > 1 ? 'DUP' : r.length ? (['Paid', 'Partly paid', 'Validated', 'IN_ORACLE', 'PAID'].includes(r[0].status) ? 'BOOKED' : 'IN_PROCESS')
      : m > now ? 'FUTURE' : today > chaseFrom(m) ? 'MISSING' : 'DUE';
    return { period: m, state, invoices: r.map(x => x.invoiceNum) };
  });
}

/** Portal bills of the agreement, and (when Oracle is connected) Oracle invoices of the supplier in the OU dated in the period. */
export async function usage(db: Q, a: any, oracleRows: (vendorId: number, orgId: number, from: string, to: string | null) => Promise<any[] | null>) {
  const portal = (await db.query(
    `SELECT i.id, i.invoice_num, i.invoice_date, i.status, i.doc_type, i.taxable_total, i.oracle_invoice_id,
            COALESCE((SELECT min(l.period) FROM invoice_line l WHERE l.invoice_id = i.id AND l.period IS NOT NULL), to_char(i.invoice_date, 'YYYY-MM')) AS period
       FROM invoice i WHERE i.agreement_id = ANY($1::int[]) AND i.status NOT IN ('REJECTED','CANCELLED') ORDER BY i.invoice_date`,
    [await versionIds(db, a.id)])).rows;
  const rows: UsageRow[] = portal.map(p => ({ period: p.period, invoiceNum: p.invoice_num, date: p.invoice_date, status: p.status,
    amount: Number(p.taxable_total) * (p.doc_type === 'Credit Note' ? -1 : 1), voucher: null, invoiceId: Number(p.id), source: 'PORTAL' as const }));
  let oracleNote: string | null = null;
  const vendorId = Number((await db.query(`SELECT attrs->>'vendorId' v FROM lov_value WHERE set_code='oracle_supplier' AND code=$1`, [a.supplier_number])).rows[0]?.v ?? 0);
  if (!vendorId) oracleNote = 'Supplier not in the Oracle supplier list: Oracle history not shown';
  else {
    try {
      const ora = await oracleRows(vendorId, Number(a.org_id), a.valid_from, a.valid_to);
      if (ora === null) oracleNote = 'Oracle connection not set up on this server: only portal bills are shown';
      else {
        const linked = new Set(portal.map(p => Number(p.oracle_invoice_id)).filter(Boolean));
        for (const o of ora) {
          if (linked.has(Number(o.invoice_id)) || o.source === 'DK_AP_PORTAL' || o.cancelled_date) continue;
          const credit = ['CREDIT', 'DEBIT'].includes(String(o.invoice_type_lookup_code));
          rows.push({ period: String(o.invoice_date).slice(0, 7), invoiceNum: String(o.invoice_num), date: String(o.invoice_date).slice(0, 10),
            amount: Number(o.invoice_amount) * (credit && Number(o.invoice_amount) > 0 ? -1 : 1), status: o.payment_status_flag === 'Y' ? 'Paid' : o.payment_status_flag === 'P' ? 'Partly paid' : o.validation_status === 'APPROVED' ? 'Validated' : o.validation_status === 'NEEDS REAPPROVAL' ? 'Needs revalidation' : 'In Oracle',
            voucher: o.doc_sequence_value ? String(o.doc_sequence_value) : null, invoiceId: null, source: 'ORACLE' });
        }
      }
    } catch (e) { oracleNote = `Oracle history not read: ${(e as Error).message.slice(0, 120)}`; }
  }
  rows.sort((x, y) => x.date.localeCompare(y.date));
  const total = r2(rows.reduce((s, x) => s + x.amount, 0));
  const cap = Number(a.value_cap) || 0;
  return { rows, total, pct: cap ? Math.round(total / cap * 100) : null, oracleNote };
}

/** Ids of every version of an agreement (bills stay linked to the version in force when they were submitted). */
export async function versionIds(db: Q, id: number): Promise<number[]> {
  return (await db.query(`WITH RECURSIVE up AS (SELECT id, previous_id FROM agreement WHERE id=$1
                            UNION SELECT a.id, a.previous_id FROM agreement a JOIN up ON a.id = up.previous_id),
                          down AS (SELECT id FROM agreement WHERE id=$1 UNION SELECT a.id FROM agreement a JOIN down ON a.previous_id = down.id)
                          SELECT id FROM up UNION SELECT id FROM down`, [id])).rows.map(r => Number(r.id));
}

// ---------------------------------------------------------------- invoice-vs-agreement check (C3)
const STOP = new Set(['charge', 'charges', 'per', 'the', 'for', 'and', 'with', 'from', 'month', 'months', 'monthly', 'rate', 'rates', 'fee', 'fees', 'towards', 'being', 'of', 'to', 'on', 'at', 'in', 'a', 'an', 'bill', 'billing', 'amount', 'cost', 'inr', 'rs', 'total', 'gst']);
export const words = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length >= 3 && !STOP.has(w))
  .map(w => w.replace(/(ies)$/, 'y').replace(/([^s])s$/, '$1'));
function overlap(a: string[], b: string[]) {
  if (!a.length || !b.length) return 0;
  // share of the words of the longer of the two that match, minus a little for each charge word not on the line
  // ("Skilled worker" matches "Skilled worker billing rate" before "Semi-skilled worker"; "Overtime unskilled" does not match "Unskilled worker")
  const B = new Set(b); const hit = a.filter(w => B.has(w) || [...B].some(x => x.length >= 4 && w.length >= 4 && (x.startsWith(w) || w.startsWith(x)))).length;
  return hit / Math.max(a.length, b.length) - 0.01 * (b.length - hit);
}

export type CheckLine = { lineNo: number; description: string; hsnSac?: string | null; qty: number; uom?: string | null; rate: number; taxable?: number;
  gstRate?: number; period?: string | null; reimbursement?: boolean;
  laneFrom?: string | null; laneTo?: string | null; vehicleType?: string | null; carrier?: string | null; hazardous?: boolean | null; trips?: number | null };

// v46i (Decision Log 3.42 pt 8): lane rates of transport bills. A line with a lane (From, To) is compared only with the rate-card
// rows of that lane: same vehicle / container type when given, HAZ / non-HAZ when given, and the carrier named on the LR /
// invoice (option a, Mitesh 02-Dec). Places and types are compared without case, spaces and punctuation.
const norm = (x: unknown) => String(x ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const placeHit = (rateText: unknown, line: unknown) => { const a = norm(rateText), b = norm(line); return !!a && !!b && (a === b || a.includes(b) || b.includes(a)); };
const vehHit = (rate: any, v: unknown) => { const b = norm(v); if (!b) return true; return [rate.vehicle_type, rate.make, rate.item].some(x => norm(x).includes(b)); };
const hazOf = (rate: any): boolean | null => { const t = ` ${String([rate.item, rate.vehicle_type, rate.remarks].filter(Boolean).join(' ')).toUpperCase()} `;
  return /\bNON[\s-]*HAZ/.test(t) ? false : /\bHAZ/.test(t) ? true : null; };
/** The rate-card rows for a line's lane; why = what is missing when none fit. */
export function laneRates(rates: any[], l: CheckLine): { rows: any[]; carrierRows: any[]; why?: string } {
  const lane = rates.filter(r => placeHit(r.from_place, l.laneFrom) && placeHit(r.to_place, l.laneTo));
  if (!lane.length) return { rows: [], carrierRows: [], why: `lane ${l.laneFrom} → ${l.laneTo} is not in the rate card` };
  const veh = lane.filter(r => vehHit(r, l.vehicleType));
  if (!veh.length) return { rows: [], carrierRows: [], why: `lane ${l.laneFrom} → ${l.laneTo} has no rate for ${l.vehicleType}` };
  const haz = l.hazardous == null ? veh : veh.filter(r => hazOf(r) == null || hazOf(r) === l.hazardous);
  if (!haz.length) return { rows: [], carrierRows: [], why: `lane ${l.laneFrom} → ${l.laneTo} has no ${l.hazardous ? 'HAZ' : 'non-HAZ'} rate` };
  const car = l.carrier ? haz.filter(r => placeHit(r.make, l.carrier)) : [];
  return { rows: haz, carrierRows: car };
}
export type AgrCheck = { area: string; check: string; result: 'PASS' | 'WARN' | 'FAIL' | 'INFO'; message: string };

/** Matches each line to an agreed charge or a rate-card row and compares; lines that match nothing are flagged (decision 10d). */
export function lineChecks(a: any, charges: any[], rates: any[], lines: CheckLine[], o: { invoiceDate: string; currency?: string | null; tolerancePct: number;
  billedPeriods?: Map<string, string[]>; variance?: { mode: string; blockAbovePct: number } }): AgrCheck[] {
  const out: AgrCheck[] = []; const add = (check: string, result: AgrCheck['result'], message: string) => out.push({ area: 'Agreement', check, result, message });
  // v44 (item 13): above the agreed rate -> WARN; with setting agreement_variance mode BLOCK, more than blockAbovePct % above -> FAIL
  const over = (billed: number, agreed: number): AgrCheck['result'] =>
    o.variance?.mode === 'BLOCK' && agreed > 0 && (billed - agreed) / agreed * 100 > Number(o.variance.blockAbovePct ?? 5) ? 'FAIL' : 'WARN';
  const pctOver = (billed: number, agreed: number) => agreed > 0 ? ` (${r2((billed - agreed) / agreed * 100)}% above)` : '';
  const tol = (x: number) => Math.max(0.01, Math.abs(x) * o.tolerancePct / 100);
  const cur = (o.currency || 'INR').toUpperCase(); const rc = String(a.rate_currency || 'INR').toUpperCase();
  const fx = cur !== rc;
  for (const l of lines) {
    if (l.reimbursement) continue;   // pass-through (airfare at actual): not an agreed charge
    // v46i (3.42 pt 8): a transport line with its lane is compared with the lane rates only
    if (l.laneFrom && l.laneTo && rates.length) {
      const m = laneRates(rates, l);
      const what = `${l.laneFrom} → ${l.laneTo}${l.vehicleType ? ` (${l.vehicleType})` : ''}`;
      if (m.why) { add(`Line ${l.lineNo} lane rate`, 'WARN', `${m.why[0].toUpperCase()}${m.why.slice(1)}: Finance checks the rate`); continue; }
      const pick = m.carrierRows.length ? m.carrierRows : m.rows;
      if (!m.carrierRows.length && new Set(m.rows.map(r => norm(r.make))).size > 1) {
        add(`Line ${l.lineNo} lane rate`, 'WARN', `${what}: ${l.carrier ? `carrier "${l.carrier}" not in the rate card for this lane` : 'no carrier named on the line'}; rates ${[...new Set(m.rows.map(r => `${r.make ?? '—'} ${r.currency ?? rc} ${Number(r.rate)}`))].join(', ')} – Finance picks the carrier`);
        continue;
      }
      const r = pick[0]; const agreed = Number(r.rate); const trips = Number(l.trips || l.qty || 1);
      if (String(r.currency || rc).toUpperCase() !== cur) { add(`Line ${l.lineNo} lane rate`, 'INFO', `${what}, ${r.make ?? ''}: agreed ${agreed} ${r.currency || rc} per trip; invoice in ${cur}: compare at the exchange rate (${a.exchange_rate_rule || 'rate on the invoice'})`); continue; }
      const perTrip = trips > 0 ? Number(l.taxable ?? Number(l.rate) * Number(l.qty || 1)) / trips : Number(l.rate);
      const ok = perTrip <= agreed + tol(agreed);
      add(`Line ${l.lineNo} lane rate`, ok ? 'PASS' : over(perTrip, agreed), ok ? `${what}, ${r.make ?? 'carrier'}: ${r2(perTrip)} per trip within the agreed ${agreed}`
        : `${what}, ${r.make ?? 'carrier'}: billed ${r2(perTrip)} per trip, agreed ${agreed}; over by ${r2((perTrip - agreed) * trips)}${pctOver(perTrip, agreed)}`);
      continue;
    }
    const lw = words(l.description); const when = l.period ? `${l.period}-01` : o.invoiceDate;
    const inForce = (c: any) => (!c.valid_from || when >= c.valid_from) && (!c.valid_to || when <= c.valid_to);
    const scored = charges.map(c => ({ c, s: overlap(lw, words(c.charge)) + (c.hsn_sac && l.hsnSac && c.hsn_sac === l.hsnSac ? 0.25 : 0) }))
      .filter(x => x.s >= 0.5).sort((x, y) => (Number(inForce(y.c)) - Number(inForce(x.c))) || y.s - x.s);
    const rateHit = rates.map(r => ({ r, s: overlap(lw, words([r.item, r.make, r.from_place, r.to_place].filter(Boolean).join(' '))) }))
      .filter(x => x.s >= 0.6).sort((x, y) => y.s - x.s)[0];
    if (!scored.length && !rateHit) {
      add(`Line ${l.lineNo} in the agreement`, 'WARN', `"${l.description}" is not an agreed charge in ${a.agreement_no}; Finance checks it (not added to the agreement)`);
      continue;
    }
    if (rateHit && (!scored.length || rateHit.s > scored[0].s)) {
      const r = rateHit.r; const agreed = Number(r.rate);
      if (fx && String(r.currency || rc).toUpperCase() !== cur) { add(`Line ${l.lineNo} rate`, 'INFO', `Agreed ${r.item} ${agreed} ${r.currency || rc}; invoice in ${cur}: compare at the exchange rate (${a.exchange_rate_rule || 'rate on the invoice'})`); continue; }
      const ok = Number(l.rate) <= agreed + tol(agreed);
      add(`Line ${l.lineNo} rate`, ok ? 'PASS' : over(Number(l.rate), agreed), ok ? `${r.item}: ${l.rate} within the agreed ${agreed}${r.uom ? '/' + r.uom : ''}`
        : `${r.item}: billed ${l.rate}, agreed ${agreed}${r.uom ? '/' + r.uom : ''}; over by ${r2((Number(l.rate) - agreed) * Number(l.qty || 1))}${pctOver(Number(l.rate), agreed)}`);
      if (r.gst_rate != null && l.gstRate != null && Number(r.gst_rate) !== Number(l.gstRate))
        add(`Line ${l.lineNo} GST rate`, 'WARN', `${r.item}: GST ${l.gstRate}% billed, ${r.gst_rate}% in the rate card (for the Tax team)`);
      continue;
    }
    const c = scored[0].c;
    if (!inForce(c)) add(`Line ${l.lineNo} charge period`, 'WARN', `"${c.charge}" is agreed ${c.valid_from ?? '…'} to ${c.valid_to ?? '…'}; the bill is for ${l.period ?? o.invoiceDate}`);
    if (c.at_actual || (c.fee == null && c.pct == null)) {
      add(`Line ${l.lineNo} charge`, 'PASS', `"${c.charge}" is in the agreement${c.at_actual ? ' at actual' : c.rate_text ? `: ${c.rate_text}` : ''}`);
      continue;
    }
    if (c.pct != null) { add(`Line ${l.lineNo} charge`, 'INFO', `"${c.charge}" is agreed at ${Number(c.pct)}%: Finance checks the base`); continue; }
    const fee = Number(c.fee);
    if (fx && String(c.currency || rc).toUpperCase() !== cur) {
      add(`Line ${l.lineNo} rate`, 'INFO', `"${c.charge}" agreed ${fee} ${c.currency || rc} ${c.basis ?? ''}; invoice in ${cur}: converted by ${a.exchange_rate_rule || 'the rate on the invoice (decision 10c)'}`);
      continue;
    }
    if (c.quantity != null && Number(l.qty) === 1 && Math.abs(Number(l.rate) - fee) > tol(fee)) {
      // fixed quantity x rate billed as one amount (Adani tank: 1,533.105 KL x 280)
      const exp = r2(Number(c.quantity) * fee); const billed = r2(Number(l.taxable ?? l.rate));
      const ok = Math.abs(billed - exp) <= tol(exp);
      add(`Line ${l.lineNo} amount`, ok ? 'PASS' : billed > exp ? over(billed, exp) : 'WARN', ok ? `"${c.charge}": ${Number(c.quantity)} ${c.quantity_uom ?? ''} × ${fee} = ${exp}`
        : `"${c.charge}": expected ${Number(c.quantity)} ${c.quantity_uom ?? ''} × ${fee} = ${exp}, billed ${billed} (difference ${r2(billed - exp)})`);
      continue;
    }
    const ok = Number(l.rate) <= fee + tol(fee);
    add(`Line ${l.lineNo} rate`, ok ? 'PASS' : over(Number(l.rate), fee), ok ? `"${c.charge}": ${l.rate} within the agreed ${fee}${c.basis ? ' ' + c.basis : ''}`
      : `"${c.charge}": billed ${l.rate}, agreed ${fee}${c.basis ? ' ' + c.basis : ''}; over by ${r2((Number(l.rate) - fee) * Number(l.qty || 1))}${pctOver(Number(l.rate), fee)}`);
  }
  // one bill per month on monthly agreements (prototype "Billed twice", C2 same agreement period)
  if (a.billing_frequency === 'Monthly' && o.billedPeriods) {
    const periods = [...new Set(lines.map(l => l.period).filter(Boolean) as string[])];
    for (const p of periods.length ? periods : [o.invoiceDate.slice(0, 7)]) {
      const prev = o.billedPeriods.get(p) ?? [];
      add(`Period ${p}`, prev.length ? 'WARN' : 'PASS', prev.length ? `${p} already billed on ${prev.join(', ')}: billed twice?` : `${p} not billed before`);
    }
  }
  return out;
}

/** Agreement in force on a date (open-ended = no end date). */
/** The account of the agreed charge a bill line is for (Mitesh 24-Nov: account per charge); null when no charge matches well or it has no account. */
export function chargeAccount(charges: any[], description: string): string | null {
  const w = words(description); let best: any = null; let score = 0;
  for (const c of charges) { const s = overlap(w, words(c.charge)); if (s > score) { score = s; best = c; } }
  return best && score >= 0.5 && best.gl_account ? String(best.gl_account) : null;
}

export const inForceOn = (a: any, date: string) => date >= String(a.valid_from) && (a.valid_to == null || date <= String(a.valid_to));

// ---------------------------------------------------------------- v48f (tracker row 37): agreement expiry notices
/** Daily: the agreement owner, AP Finance of the unit and the supplier are e-mailed at the agreement's renewal alert days
 *  (default 90), then 30 and 7 days before it ends; owner and AP Finance also get a My work item (AGREEMENT_EXPIRY).
 *  Each notice goes once (agreement_notice). The lock on bills dated after the end date is unchanged. */
export async function agreementExpiryTick(db: Q, now = new Date()): Promise<number> {
  const { sendMail } = await import('./mail.js');
  const { roleUsers } = await import('./work.js');
  const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  const rows = (await db.query(`SELECT a.id, a.agreement_no, a.org_id, a.supplier_number, a.valid_to::text AS vt, COALESCE(a.renewal_alert_days, 90) AS alert,
                                       a.owner_name, a.created_by, (a.valid_to - $1::date) AS left
                                  FROM agreement a WHERE a.status='ACTIVE' AND a.valid_to IS NOT NULL AND a.valid_to >= $1::date
                                   AND (a.valid_to - $1::date) <= GREATEST(COALESCE(a.renewal_alert_days, 90), 30)`, [today])).rows;
  let n = 0;
  for (const a of rows) {
    const left = Number(a.left);
    const stage = left <= 7 ? 7 : left <= 30 ? 30 : Number(a.alert);
    if (left > stage) continue;
    if (!(await db.query(`INSERT INTO agreement_notice(agreement_id, stage) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1`, [a.id, stage])).rowCount) continue;
    const owner = (await db.query(`SELECT login_id, full_name FROM app_user WHERE status='ACTIVE' AND (lower(full_name)=lower($1) OR id=$2) ORDER BY (lower(full_name)=lower($1)) DESC LIMIT 1`,
      [a.owner_name ?? '', a.created_by ?? 0])).rows[0];
    const ap = await roleUsers(db, ['AP_FINANCE'], Number(a.org_id));
    const sup = (await db.query(`SELECT c.legal_name, u.login_id FROM supplier_case c LEFT JOIN app_user u ON u.id=c.app_user_id WHERE c.supplier_number=$1 AND c.status='ACTIVE' LIMIT 1`, [a.supplier_number])).rows[0];
    const dmy = `${a.vt.slice(8, 10)}-${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(a.vt.slice(5, 7)) - 1]}-${a.vt.slice(0, 4)}`;
    const subj = `Agreement ${a.agreement_no} ends on ${dmy} (${left} days)`;
    const body = `Agreement ${a.agreement_no}${sup?.legal_name ? ` with ${sup.legal_name}` : ''} ends on ${dmy}, in ${left} days.\n\nBills dated after the end date cannot be submitted against it. Please renew or extend it in time (Agreements & rate contracts).`;
    for (const to of [...new Set([owner?.login_id, ...ap.map(u => u.login_id)].filter(Boolean))]) await sendMail(db, to, subj, body);
    if (sup?.login_id) await sendMail(db, sup.login_id, `Dorf Ketal agreement ${a.agreement_no} ends on ${dmy}`, `Your agreement ${a.agreement_no} with Dorf Ketal ends on ${dmy}, in ${left} days. Invoices dated after that date cannot be submitted against it. Please contact your Dorf Ketal contact to renew it.`);
    n++;
  }
  return n;
}
