// v48g AR receipt automation engine (tracker rows 40 - 54 = G1 - G15; design note signed off 25-Dec 12:48, Decision Log 5.99zzb).
// Flow: a customer credit on a bank statement (BRS item T22) becomes a receipt item; the portal suggests the payer, the AR team confirms the
// customer, uploads / reads the advice, picks invoices and deductions; deduction owners approve KPI / LD; the AR approver (or the AR Head
// above her limit) approves; only then the portal posts in Oracle (one unit of work per unit) and AutoReconciliation closes the line.
import { config } from '../../config.js';
import type { Q } from '../../db.js';
import { audit } from '../audit.js';
import { ouName } from '../ou.js';
import type { ArInvoice, ArOracle, ArPostPayload } from './oracleAr.js';
import { readAdvice, type Advice } from './advice.js';

export type ArCfg = { enabled: boolean; retryMinutes: number; respName: string; fcRateType: string; waterPrefix: string; realisationMonths: number; eximMailDay: number;
  statementDay: number; autoReconcile: boolean; aiAdvice: boolean; go_live: string | null };
export async function arCfg(db: Q): Promise<ArCfg> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='ar_receipts'`)).rows[0]?.value ?? {};
  return { enabled: false, retryMinutes: 60, respName: 'DKCIPL AR User', fcRateType: '1001', waterPrefix: '2627', realisationMonths: 9, eximMailDay: 1, statementDay: 1,
    autoReconcile: true, aiAdvice: true, go_live: null, ...v };
}
const r2 = (n: number) => Math.round(n * 100) / 100;
const ds = (d: any) => d == null ? null : d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);
export async function arLog(db: Q, e: { itemId?: number | null; moveId?: number | null; step: string; status: string; message?: string | null; detail?: unknown }) {
  await db.query(`INSERT INTO ar_log(item_id, move_id, step, status, message, detail) VALUES ($1,$2,$3,$4,$5,$6)`,
    [e.itemId ?? null, e.moveId ?? null, e.step, e.status, e.message?.slice(0, 2000) ?? null, e.detail === undefined ? null : JSON.stringify(e.detail)]);
}

// ------------------------------------------------------------------ G1: the receipt number written on the bank line
export type UtrRule = { bank_code: string; source: string; pattern: string; strip_zeros: boolean; priority: number };
export function utrOf(line: { text?: string | null; utr?: string | null; bank_ref?: string | null; bank_number?: string | null; customer_ref?: string | null },
                      bankCode: string, rules: UtrRule[]): { number: string; rule: string } | null {
  const mine = rules.filter(r => r.bank_code === bankCode || r.bank_code === 'ANY').sort((a, b) => (a.bank_code === 'ANY' ? 1 : 0) - (b.bank_code === 'ANY' ? 1 : 0) || a.priority - b.priority);
  for (const r of mine) {
    const src = ({ TEXT: line.text, UTR: line.utr, BANK_REF: line.bank_ref, BANK_NUMBER: line.bank_number, CUSTOMER_REF: line.customer_ref } as Record<string, string | null | undefined>)[r.source];
    if (!src) continue;
    let re: RegExp; try { re = new RegExp(r.pattern, 'i'); } catch { continue; }
    const m = re.exec(String(src).trim());
    if (!m) continue;
    let v = (m[1] ?? m[0]).toUpperCase().replace(/\s+/g, '');
    if (r.strip_zeros) v = v.replace(/^0+/, '');
    if (v.length >= 6) return { number: v.slice(0, 30), rule: `${r.bank_code} ${r.source}: ${r.pattern}` };
  }
  return null;
}
/** Payer name from the bank text: the words left once codes, references and the UTR are taken out. */
export function payerOf(text: string | null | undefined): string | null {
  const t = String(text ?? '').toUpperCase()
    .replace(/\b(NEFT|RTGS|IMPS|IFT|UPI|INB|CR|CREDIT|TRF|TRANSFER|FROM|BY|INWARD|REMITTANCE|PAYMENT|PMT|REF|UTR|NO|A\/C|AC|BANK|LTD\.?|LIMITED|PVT\.?|PRIVATE)\b/g, ' ')
    .replace(/[A-Z]{4}0[A-Z0-9]{6}/g, ' ')                 // IFSC
    .replace(/\b[A-Z0-9]*\d[A-Z0-9]*\b/g, ' ')              // tokens with digits (UTRs, accounts, dates)
    .replace(/[^A-Z&. ]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length >= 3 ? t.slice(0, 120) : null;
}
export const payerKey = (s: string | null | undefined) => String(s ?? '').toUpperCase().replace(/\b(LTD|LIMITED|PVT|PRIVATE|THE|AND|CO|COMPANY|INDIA)\b/g, ' ').replace(/[^A-Z0-9]/g, '');

// ------------------------------------------------------------------ G2: BRS T22 lines become receipt items
export async function takeT22(db: Q): Promise<number> {
  const cfg = await arCfg(db);
  const rows = (await db.query(`SELECT l.*, s.account_id, a.currency, a.org_id AS acct_org
                                  FROM brs_line l JOIN brs_statement s ON s.id=l.statement_id JOIN brs_account a ON a.id=s.account_id
                                 WHERE l.item_type='T22' AND l.dc='C' AND l.status <> 'RECONCILED' AND a.active
                                   AND ($1::date IS NULL OR l.trx_date >= $1::date)
                                   AND NOT EXISTS (SELECT 1 FROM ar_item i WHERE i.line_id=l.id) ORDER BY l.trx_date, l.id LIMIT 500`, [cfg.go_live])).rows;
  const misc = (await db.query(`SELECT * FROM ar_misc_rule WHERE status='ACTIVE' AND words IS NOT NULL`)).rows;
  let n = 0;
  const { linkLine } = await import('./alerts.js');
  for (const l of rows) {
    const text = String(l.text ?? '');
    // v48h (row 55): a credit already known from a bank alert gets its statement line, not a second receipt item
    if (await linkLine(db, { id: Number(l.id), account_id: Number(l.account_id), amount: Number(l.amount), number_written: l.number_written, text, utr: l.utr })) continue;
    let number: string | null = l.number_written ?? null;
    if (!number) number = `P${l.id}`;
    // unique per bank account (design note: a second receipt for the same line is refused before Oracle)
    if ((await db.query(`SELECT 1 FROM ar_item WHERE account_id=$1 AND receipt_number=$2`, [l.account_id, number])).rowCount) number = `P${l.id}`;
    const rule = misc.find(m => String(m.words).toUpperCase().split(/\s*\+\s*/).every((w: string) => text.toUpperCase().includes(w.trim())));
    const id = Number((await db.query(`INSERT INTO ar_item(line_id, account_id, trx_date, amount, currency, bank_text, receipt_number, payer_text, kind, misc_rule_id, gl_date, status)
                                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$3,'NEW') ON CONFLICT (line_id) DO NOTHING RETURNING id`,
      [l.id, l.account_id, l.trx_date, l.amount, l.currency, text, number, payerOf(text), rule ? rule.kind === 'WATER' ? 'WATER' : 'MISC' : 'CUSTOMER', rule?.id ?? null])).rows[0]?.id ?? 0);
    if (!id) continue;
    await arLog(db, { itemId: id, step: 'TAKEN', status: 'OK', message: `Bank credit ${r2(Number(l.amount))} ${l.currency} of ${ds(l.trx_date)}, receipt number ${number}${rule ? `, rule ${rule.name}` : ''}` });
    n++;
  }
  return n;
}

// ------------------------------------------------------------------ G3: payer suggestion (never a receipt without a confirmed customer)
export type Suggestion = { customerId: number; customerNumber: string; customerName: string; orgId: number | null; why: string; score: number };
export async function suggest(db: Q, ora: ArOracle | null, itemId: number): Promise<Suggestion[]> {
  const it = (await db.query(`SELECT * FROM ar_item WHERE id=$1`, [itemId])).rows[0];
  if (!it) return [];
  const out = new Map<number, Suggestion>();
  const key = payerKey(it.payer_text);
  if (key.length >= 3) for (const m of (await db.query(`SELECT * FROM ar_payer_map WHERE payer_key=$1 ORDER BY hits DESC LIMIT 5`, [key])).rows)
    out.set(Number(m.customer_id), { customerId: Number(m.customer_id), customerNumber: m.customer_number, customerName: m.customer_name, orgId: m.org_id, why: `Confirmed ${m.hits} time(s) for this payer text`, score: 100 + Number(m.hits) });
  // the advice: customers of the invoices it names
  for (const a of (await db.query(`SELECT result FROM ar_advice WHERE item_id=$1 AND result IS NOT NULL`, [itemId])).rows) {
    const nums = ((a.result?.lines ?? []) as { invoice: string }[]).map(l => l.invoice);
    if (ora && nums.length) for (const i of await ora.invoicesByNumber(nums).catch(() => [] as ArInvoice[]))
      if (!out.has(i.customerId)) out.set(i.customerId, { customerId: i.customerId, customerNumber: i.customerNumber, customerName: i.customerName, orgId: i.orgId, why: `Invoice ${i.trxNumber} in the advice`, score: 90 });
  }
  if (ora && it.payer_text) {
    const words = String(it.payer_text).split(' ').filter((w: string) => w.length >= 4).slice(0, 3);
    for (const w of words) for (const c of await ora.customers(w).catch(() => []))
      if (!out.has(c.customerId)) {
        const hit = words.filter((x: string) => c.customerName.toUpperCase().includes(x)).length;
        out.set(c.customerId, { customerId: c.customerId, customerNumber: c.customerNumber, customerName: c.customerName, orgId: c.orgId, why: `Name matches ${hit} word(s) of the bank text`, score: 10 * hit });
      }
  }
  const list = [...out.values()].sort((a, b) => b.score - a.score).slice(0, 8);
  await db.query(`UPDATE ar_item SET suggestion=$2, tries=tries+1, last_try_at=now(), updated_at=now() WHERE id=$1`, [itemId, JSON.stringify(list)]);
  return list;
}

export async function confirmCustomer(db: Q, ora: ArOracle | null, itemId: number, c: { customerId: number; customerNumber: string; customerName: string; siteUseId?: number | null; orgId?: number | null; intercompany?: boolean },
                                      by: number, ip?: string): Promise<void> {
  const it = (await db.query(`SELECT * FROM ar_item WHERE id=$1`, [itemId])).rows[0];
  if (!it || !['NEW', 'TO_PREPARE', 'RETURNED'].includes(it.status)) throw new Error('Only a receipt item still being prepared can change its customer');
  await db.query(`UPDATE ar_item SET customer_id=$2, customer_number=$3, customer_name=$4, site_use_id=$5, intercompany=$6, status=CASE WHEN status='NEW' THEN 'TO_PREPARE' ELSE status END, updated_at=now() WHERE id=$1`,
    [itemId, c.customerId, c.customerNumber, c.customerName, c.siteUseId ?? null, !!c.intercompany]);
  const key = payerKey(it.payer_text);
  if (key.length >= 3) await db.query(`INSERT INTO ar_payer_map(payer_key, customer_id, customer_number, customer_name, org_id, last_by) VALUES ($1,$2,$3,$4,$5,$6)
                                         ON CONFLICT (payer_key, customer_id) DO UPDATE SET hits=ar_payer_map.hits+1, last_at=now(), last_by=$6`, [key, c.customerId, c.customerNumber, c.customerName, c.orgId ?? null, by]);
  await audit(db, { actorId: by, action: 'AR_CUSTOMER_CONFIRMED', entity: 'ar_item', entityKey: String(itemId), oldValue: it.customer_id ? { customer: it.customer_number } : undefined, newValue: { customer: c.customerNumber, name: c.customerName }, ip });
  if (ora && (await db.query(`SELECT 1 FROM ar_advice WHERE item_id=$1 AND result IS NOT NULL`, [itemId])).rowCount && !(await db.query(`SELECT 1 FROM ar_line WHERE item_id=$1`, [itemId])).rowCount)
    await prefill(db, ora, itemId);
}

// ------------------------------------------------------------------ G4 / G5: advice, prefill
export async function addAdvice(db: Q, ora: ArOracle | null, itemId: number, f: { name: string; mime: string; buf: Buffer; sha: string }, by: number,
                                ai: ((text: string, buf: Buffer, mime: string) => Promise<Advice | null>) | null): Promise<{ adviceId: number; status: string; notFound: string[] }> {
  const dup = (await db.query(`SELECT id, item_id FROM ar_advice WHERE sha256=$1`, [f.sha])).rows[0];
  if (dup) throw new Error(dup.item_id && Number(dup.item_id) !== itemId ? 'This advice is already attached to another receipt item' : 'This advice is already attached');
  const r = await readAdvice(f.buf, f.name, f.mime, ai);
  const id = Number((await db.query(`INSERT INTO ar_advice(item_id, file_name, mime, sha256, content, read_status, read_by, result, error, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [itemId, f.name, f.mime, f.sha, f.buf, r.status, r.by, r.advice ? JSON.stringify(r.advice) : null, r.error ?? null, by])).rows[0].id);
  await arLog(db, { itemId, step: 'ADVICE', status: r.status, message: `${f.name}: ${r.status === 'NOT_READ' ? r.error : `${r.advice?.lines.length ?? 0} invoice line(s) read by ${r.by}`}` });
  await audit(db, { actorId: by, action: 'AR_ADVICE_UPLOADED', entity: 'ar_item', entityKey: String(itemId), newValue: { file: f.name, read: r.status, by: r.by } });
  let notFound: string[] = [];
  if (r.advice && ora) {
    if (r.advice.firc) await db.query(`UPDATE ar_item SET firc_ref=COALESCE(firc_ref,$2) WHERE id=$1`, [itemId, r.advice.firc]);
    const it = (await db.query(`SELECT status FROM ar_item WHERE id=$1`, [itemId])).rows[0];
    if (['NEW', 'TO_PREPARE', 'RETURNED'].includes(it.status)) notFound = (await prefill(db, ora, itemId)).notFound;
  }
  return { adviceId: id, status: r.status, notFound };
}

/** Fills customer, invoices and deductions from the advices of the item (replaces lines that came from an advice; the AR team reviews). */
export async function prefill(db: Q, ora: ArOracle, itemId: number): Promise<{ lines: number; notFound: string[]; water: boolean }> {
  const cfg = await arCfg(db);
  const it = (await db.query(`SELECT * FROM ar_item WHERE id=$1`, [itemId])).rows[0];
  const adv = (await db.query(`SELECT result FROM ar_advice WHERE item_id=$1 AND result IS NOT NULL ORDER BY id`, [itemId])).rows.flatMap(r => (r.result?.lines ?? []) as Advice['lines']);
  if (!adv.length) return { lines: 0, notFound: [], water: false };
  const found = await ora.invoicesByNumber(adv.map(l => l.invoice));
  const norm = (s: string) => s.toUpperCase().replace(/\s+/g, '');
  const byNo = (n: string) => found.filter(f => [f.trxNumber, f.docSequence].filter(Boolean).map(x => norm(String(x))).includes(norm(n)));
  const notFound: string[] = []; let water = false;
  await db.query(`DELETE FROM ar_line WHERE item_id=$1 AND source='ADVICE'`, [itemId]);
  let n = 0; const customers = new Set<number>();
  for (const l of adv) {
    let cands = byNo(l.invoice);
    if (it.customer_id && cands.some(c => c.customerId === Number(it.customer_id))) cands = cands.filter(c => c.customerId === Number(it.customer_id));   // 11 parties have several accounts: the confirmed one wins
    if (cands.length !== 1) { notFound.push(l.invoice); if (String(l.invoice).startsWith(cfg.waterPrefix)) water = true; continue; }
    const i = cands[0]; customers.add(i.customerId);
    const paid = Math.min(Math.max(Number(l.paid ?? 0), 0), Math.abs(i.balance));
    const lid = Number((await db.query(`INSERT INTO ar_line(item_id, org_id, kind, customer_trx_id, payment_schedule_id, trx_number, trx_date, customer_id, site_use_id, invoice_currency, balance_before, amount_applied, bl_date, source)
                                         VALUES ($1,$2,'INVOICE',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'ADVICE') RETURNING id`,
      [itemId, i.orgId, i.customerTrxId, i.paymentScheduleId, i.trxNumber, i.trxDate, i.customerId, i.siteUseId, i.currency, i.balance, r2(paid), i.blDate])).rows[0].id);
    for (const d of l.deductions) await db.query(`INSERT INTO ar_deduction(item_id, line_id, code, amount, fy, owner_status) VALUES ($1,$2,$3,$4,$5,$6)`,
      [itemId, lid, d.code, d.amount, d.code === 'TDS' ? fyOf(i.trxDate) : null, ['KPI', 'LD'].includes(d.code) ? 'PENDING' : 'NOT_NEEDED']);
    n++;
  }
  if (!it.customer_id && customers.size === 1) {
    const c = found.find(f => customers.has(f.customerId))!;
    await db.query(`UPDATE ar_item SET customer_id=$2, customer_number=$3, customer_name=$4, site_use_id=$5, status=CASE WHEN status='NEW' THEN 'TO_PREPARE' ELSE status END WHERE id=$1`,
      [itemId, c.customerId, c.customerNumber, c.customerName, c.siteUseId]);
  }
  if (water && !n) {
    const w = (await db.query(`SELECT id FROM ar_misc_rule WHERE kind='WATER' AND status='ACTIVE' ORDER BY id LIMIT 1`)).rows[0];
    if (w) await db.query(`UPDATE ar_item SET note=COALESCE(note,'') || $2 WHERE id=$1`, [itemId, ` Possible Water Division (invoices ${notFound.filter(x => x.startsWith(cfg.waterPrefix)).join(', ')} not in Oracle) – confirm before booking.`]);
  }
  await arLog(db, { itemId, step: 'PREFILL', status: 'OK', message: `${n} invoice(s) filled from the advice${notFound.length ? `; not found: ${notFound.join(', ')}` : ''}` });
  return { lines: n, notFound, water };
}
/** Financial year (April - March) of a date: 2026-27. */
export function fyOf(date: string | null | undefined): string | null {
  if (!date) return null;
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  const s = m >= 4 ? y : y - 1;
  return `${s}-${String((s + 1) % 100).padStart(2, '0')}`;
}

// ------------------------------------------------------------------ plan (what the AR team prepares)
export type PlanLine = { id?: number; kind: 'INVOICE' | 'ON_ACCOUNT'; orgId: number; customerTrxId?: number | null; paymentScheduleId?: number | null; trxNumber?: string | null; trxDate?: string | null;
  invoiceCurrency?: string; balanceBefore?: number | null; amountApplied: number; amountAppliedFrom?: number | null; blDate?: string | null; customerId?: number | null; siteUseId?: number | null;
  deductions?: { code: string; amount: number; fy?: string | null; note?: string | null }[] };
export type Plan = { kind: 'CUSTOMER' | 'ADVANCE' | 'WATER' | 'MISC'; miscRuleId?: number | null; receiptCurrency?: string | null; receiptAmount?: number | null; rate?: number | null; glDate?: string | null; firc?: string | null; note?: string | null; lines: PlanLine[] };

export async function savePlan(db: Q, itemId: number, p: Plan, by: number, ip?: string) {
  const it = (await db.query(`SELECT * FROM ar_item WHERE id=$1 FOR UPDATE`, [itemId])).rows[0];
  if (!it || !['NEW', 'TO_PREPARE', 'RETURNED'].includes(it.status)) throw new Error('Only a receipt item being prepared can be changed');
  if (['CUSTOMER', 'ADVANCE'].includes(p.kind) && !it.customer_id) throw new Error('Confirm the customer first');
  const old = await planOf(db, itemId);
  await db.query(`DELETE FROM ar_line WHERE item_id=$1`, [itemId]);
  for (const l of p.kind === 'CUSTOMER' || p.kind === 'ADVANCE' ? p.lines : []) {
    const lid = Number((await db.query(`INSERT INTO ar_line(item_id, org_id, kind, customer_trx_id, payment_schedule_id, trx_number, trx_date, customer_id, site_use_id, invoice_currency, balance_before, amount_applied, amount_applied_from, bl_date, source)
                                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'USER') RETURNING id`,
      [itemId, l.orgId, l.kind, l.customerTrxId ?? null, l.paymentScheduleId ?? null, l.trxNumber ?? null, l.trxDate ?? null, l.customerId ?? it.customer_id, l.siteUseId ?? it.site_use_id,
       l.invoiceCurrency ?? (p.receiptCurrency || it.currency), l.balanceBefore ?? null, r2(l.amountApplied), l.amountAppliedFrom != null ? r2(l.amountAppliedFrom) : null, l.blDate ?? null])).rows[0].id);
    for (const d of l.kind === 'INVOICE' ? l.deductions ?? [] : []) if (d.amount > 0)
      await db.query(`INSERT INTO ar_deduction(item_id, line_id, code, amount, fy, note, owner_status) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [itemId, lid, d.code, r2(d.amount), d.code === 'TDS' ? d.fy ?? fyOf(l.trxDate ?? null) : null, d.note ?? null, ['KPI', 'LD'].includes(d.code) ? 'PENDING' : 'NOT_NEEDED']);
  }
  const rateType = p.receiptCurrency && p.receiptCurrency !== it.currency ? 'User' : it.currency !== 'INR' ? (await arCfg(db)).fcRateType : null;
  await db.query(`UPDATE ar_item SET kind=$2, misc_rule_id=$3, receipt_currency=$4, receipt_amount=$5, rate=$6, rate_type=$7, rate_date=CASE WHEN $7::text IS NULL THEN NULL ELSE trx_date END,
                         gl_date=COALESCE($8::date, gl_date, trx_date), firc_ref=COALESCE($9, firc_ref), note=COALESCE($10, note), updated_at=now() WHERE id=$1`,
    [itemId, p.kind, p.miscRuleId ?? null, p.receiptCurrency ?? null, p.receiptAmount ?? null, p.receiptCurrency && p.receiptCurrency !== it.currency && p.receiptAmount ? Number(it.amount) / Number(p.receiptAmount) : null,
     rateType, p.glDate ?? null, p.firc ?? null, p.note ?? null]);
  await audit(db, { actorId: by, action: 'AR_RECEIPT_PREPARED_CHANGED', entity: 'ar_item', entityKey: String(itemId), oldValue: old, newValue: p, ip });
}

export async function planOf(db: Q, itemId: number) {
  const lines = (await db.query(`SELECT * FROM ar_line WHERE item_id=$1 ORDER BY id`, [itemId])).rows;
  const ded = (await db.query(`SELECT d.*, c.label, c.owner, u.full_name AS owner_name FROM ar_deduction d JOIN ar_deduction_code c ON c.code=d.code LEFT JOIN app_user u ON u.id=d.owner_by WHERE d.item_id=$1 ORDER BY d.id`, [itemId])).rows;
  return lines.map(l => ({ ...l, id: Number(l.id), amount_applied: Number(l.amount_applied), amount_applied_from: l.amount_applied_from != null ? Number(l.amount_applied_from) : null,
    balance_before: l.balance_before != null ? Number(l.balance_before) : null, trx_date: ds(l.trx_date), bl_date: ds(l.bl_date),
    deductions: ded.filter(d => Number(d.line_id) === Number(l.id)).map(d => ({ ...d, id: Number(d.id), amount: Number(d.amount) })) }));
}

/** Receipt currency, amount and rate of the item by the FC rules (G9, design note §6). */
export function receiptTerms(it: any, cfg: ArCfg): { currency: string; amount: number; rateType: string | null; rate: number | null; rateDate: string | null } {
  const acct = String(it.currency);
  if (it.receipt_currency && it.receipt_currency !== acct) {   // FC invoice into an INR account: invoice currency at the bank's rate (net amount = INR / rate)
    return { currency: it.receipt_currency, amount: r2(Number(it.receipt_amount)), rateType: 'User', rate: Number(it.amount) / Number(it.receipt_amount), rateDate: ds(it.trx_date) };
  }
  if (acct !== 'INR') return { currency: acct, amount: r2(Number(it.amount)), rateType: cfg.fcRateType, rate: null, rateDate: ds(it.trx_date) };   // FC account: account currency at 1001
  return { currency: 'INR', amount: r2(Number(it.amount)), rateType: null, rate: null, rateDate: null };
}

/** LINE for every deduction, INVOICE for the last one when it closes the invoice (5.93, decided 5.99). */
export function adjTypes(balanceBefore: number, applied: number, deductions: number[]): ('LINE' | 'INVOICE')[] {
  const after = r2(balanceBefore - applied - deductions.reduce((s, d) => s + d, 0));
  return deductions.map((_, i) => Math.abs(after) < 0.005 && i === deductions.length - 1 ? 'INVOICE' : 'LINE');
}

// ------------------------------------------------------------------ checks before submit / approve / post
export async function checks(db: Q, ora: ArOracle | null, itemId: number): Promise<string[]> {
  const cfg = await arCfg(db);
  const it = (await db.query(`SELECT i.*, a.account_num FROM ar_item i JOIN brs_account a ON a.id=i.account_id WHERE i.id=$1`, [itemId])).rows[0];
  const lines = await planOf(db, itemId);
  const out: string[] = [];
  const t = receiptTerms(it, cfg);
  if (['CUSTOMER', 'ADVANCE'].includes(it.kind)) {
    if (!it.customer_id) out.push('The customer is not confirmed');
    if (!lines.length) out.push(it.kind === 'ADVANCE' ? 'Put the amount On Account' : 'Pick the invoices paid (or put the amount On Account as an advance)');
    if (it.kind === 'ADVANCE' && lines.some(l => l.kind !== 'ON_ACCOUNT')) out.push('An advance has only an On Account line');
    const cross = lines.some(l => l.kind === 'INVOICE' && l.invoice_currency !== t.currency);
    const sum = r2(lines.reduce((s, l) => s + (cross && l.kind === 'INVOICE' && l.invoice_currency !== t.currency ? Number(l.amount_applied_from ?? NaN) : Number(l.amount_applied)), 0));
    if (Number.isNaN(sum)) out.push('Cross currency: give for every invoice the amount taken from the receipt');
    else if (Math.abs(sum - t.amount) > 0.005) out.push(`Applied ${sum.toFixed(2)} + On Account must equal the receipt ${t.amount.toFixed(2)} ${t.currency} – explain the difference by a deduction`);
    if (it.receipt_currency && it.receipt_currency !== it.currency && !(Number(it.receipt_amount) > 0)) out.push('FC credited to an INR account: give the net amount in the invoice currency (INR credited ÷ bank rate)');
    for (const l of lines.filter(x => x.kind === 'INVOICE')) {
      const d = l.deductions.reduce((s: number, x: any) => s + Number(x.amount), 0);
      if (l.balance_before != null && r2(Number(l.amount_applied) + d) - Math.abs(Number(l.balance_before)) > 0.005) out.push(`${l.trx_number}: applied + deductions ${r2(Number(l.amount_applied) + d)} exceed the open balance ${l.balance_before}`);
      if (Number(l.amount_applied) < 0) out.push(`${l.trx_number}: negative application`);
      if (l.invoice_currency !== t.currency && t.currency === it.currency && it.currency === 'INR') out.push(`${l.trx_number} is in ${l.invoice_currency}: the receipt must be in the invoice currency at the bank's rate (5.99v)`);
    }
    const orgs = [...new Set(lines.map(l => Number(l.org_id)))];
    for (const o of orgs) {
      if (!(await methodOf(db, it.account_num, o))) out.push(`No receipt method for account ${it.account_num} in ${ouName(o)} (Masters › AR receipt methods)`);
      for (const d of lines.filter(l => Number(l.org_id) === o).flatMap(l => l.deductions)) {
        if (!(await activityOf(db, d.code, o, d.fy))) out.push(`No activity for ${d.code}${d.fy ? ` FY ${d.fy}` : ''} in ${ouName(o)} (Masters › AR deduction activities)`);
      }
    }
  } else {
    const rule = it.misc_rule_id ? (await db.query(`SELECT * FROM ar_misc_rule WHERE id=$1`, [it.misc_rule_id])).rows[0] : null;
    if (!rule) out.push('Pick the miscellaneous rule (Water Division or another rule)');
    else if (!(await methodOf(db, it.account_num, Number(rule.org_id)))) out.push(`No receipt method for account ${it.account_num} in ${ouName(rule.org_id)}`);
  }
  if (!it.receipt_number) out.push('No receipt number (UTR) on the bank line');
  // v48h (row 55, 5.99zzz): nothing is posted on an e-mail alone - the AR team confirms the credit from the statement / online banking
  if (it.source === 'ALERT' && !it.credit_confirmed_at) out.push('Credit alert: confirm the credit from the bank statement or online banking first');
  if (it.source === 'ALERT' && it.returned_note) out.push(`Credit alert: ${it.returned_note}`);
  if (ora) {
    const orgs = it.kind === 'WATER' || it.kind === 'MISC' ? [Number((await db.query(`SELECT org_id FROM ar_misc_rule WHERE id=$1`, [it.misc_rule_id])).rows[0]?.org_id ?? 0)] : [...new Set(lines.map(l => Number(l.org_id)))];
    for (const o of orgs.filter(Boolean)) if (!(await ora.periodOpen(o, ds(it.gl_date ?? it.trx_date)!).catch(() => true))) out.push(`GL period of ${ds(it.gl_date ?? it.trx_date)} is not open in ${ouName(o)} – change the GL date`);
  }
  return out;
}
export async function methodOf(db: Q, accountNum: string, orgId: number): Promise<number | null> {
  const r = (await db.query(`SELECT receipt_method_id FROM ar_receipt_method WHERE status='ACTIVE' AND account_num=$1 AND org_id=$2`, [accountNum, orgId])).rows[0];
  return r ? Number(r.receipt_method_id) : null;
}
export async function activityOf(db: Q, code: string, orgId: number, fy?: string | null): Promise<number | null> {
  const r = (await db.query(`SELECT receivables_trx_id FROM ar_activity_map WHERE status='ACTIVE' AND code=$1 AND org_id=$2 AND ($3::text IS NULL OR fy=$3 OR fy IS NULL) ORDER BY (fy=$3) DESC NULLS LAST LIMIT 1`, [code, orgId, fy ?? null])).rows[0];
  if (r) return Number(r.receivables_trx_id);
  if (fy) {   // design note: where the invoice year has no activity (FY 2025-26 closed), the current year's activity is used
    const c = (await db.query(`SELECT receivables_trx_id FROM ar_activity_map WHERE status='ACTIVE' AND code=$1 AND org_id=$2 ORDER BY fy DESC NULLS LAST LIMIT 1`, [code, orgId])).rows[0];
    return c ? Number(c.receivables_trx_id) : null;
  }
  return null;
}

// ------------------------------------------------------------------ G6: submit, owners, approve, return
export async function submit(db: Q, ora: ArOracle | null, itemId: number, by: number, ip?: string): Promise<string[]> {
  const it = (await db.query(`SELECT * FROM ar_item WHERE id=$1 FOR UPDATE`, [itemId])).rows[0];
  if (!it || !['TO_PREPARE', 'RETURNED', 'NEW'].includes(it.status)) return ['Only a receipt item being prepared can be sent for approval'];
  const p = await checks(db, ora, itemId);
  if (p.length) return p;
  await db.query(`UPDATE ar_deduction SET owner_status='PENDING' WHERE item_id=$1 AND code IN (SELECT code FROM ar_deduction_code WHERE owner<>'AR') AND owner_status IN ('REJECTED','NOT_NEEDED')`, [itemId]);
  const level = await levelOf(db, itemId, null);
  await db.query(`UPDATE ar_item SET status='PREPARED', prepared_by=$2, prepared_at=now(), approver_level=$3, return_note=NULL, updated_at=now() WHERE id=$1`, [itemId, by, level]);
  await audit(db, { actorId: by, action: 'AR_RECEIPT_SUBMITTED', entity: 'ar_item', entityKey: String(itemId), newValue: { level }, ip });
  await arLog(db, { itemId, step: 'SUBMITTED', status: 'OK', message: `Sent for approval (${level === 'HEAD' ? 'AR Head – above the AR approver\'s limit' : 'AR approver'})` });
  return [];
}
/** APPROVER when one AR approver's limit in every currency covers the deductions; HEAD otherwise. With a login: whether that approver's limit covers. */
export async function levelOf(db: Q, itemId: number, login: string | null): Promise<'APPROVER' | 'HEAD'> {
  const sums = (await db.query(`SELECT l.invoice_currency AS cur, sum(d.amount) AS s FROM ar_deduction d JOIN ar_line l ON l.id=d.line_id WHERE d.item_id=$1 GROUP BY l.invoice_currency`, [itemId])).rows;
  if (!sums.length) return 'APPROVER';
  const lim = (await arLimits(db)).filter(l => !login || l.login === login.toLowerCase());
  const logins = [...new Set(lim.map(l => l.login))];
  // a deduction is a negative adjustment of -s: Oracle allows it when AMOUNT_FROM <= -s <= AMOUNT_TO (empty = no bound)
  const covers = (l: ArLimit, s: number) => (l.from == null || l.from <= -s) && (l.to == null || l.to >= -s);
  const ok = logins.some(u => sums.every(s => lim.some(l => l.login === u && l.currency === s.cur && covers(l, Number(s.s)))));
  return ok ? 'APPROVER' : 'HEAD';
}
export type ArLimit = { login: string; name: string | null; currency: string; from: number | null; to: number | null; oracleUser: string | null; source: 'ORACLE' | 'PORTAL' };
/** v48k (Q1, Mitesh 30-Dec 17:53): AR approval limits come from Oracle's Receivables approval limits (views v1.46 V82, adjustments),
 *  read-only on the portal. Each AR approver's portal login is matched to the Oracle user by employee number (employee master),
 *  else by e-mail. Until V82 is loaded the portal's old table is used. The AR Head approves above any limit. */
export async function arLimits(db: Q): Promise<ArLimit[]> {
  const ora = (await db.query(`SELECT attrs FROM lov_value WHERE set_code='ora_ar_limit' AND enabled`)).rows.map(r => r.attrs);
  if (!ora.length) return (await db.query(`SELECT lower(login_id) AS login, full_name, currency, max_amount FROM ar_approval_limit WHERE status='ACTIVE'`)).rows
    .map(r => ({ login: r.login, name: r.full_name ?? null, currency: r.currency, from: -Number(r.max_amount), to: null, oracleUser: null, source: 'PORTAL' as const }));
  const users = (await db.query(`SELECT DISTINCT lower(u.login_id) AS login, u.full_name, u.employee_code FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE'
                                   AND g.role_code IN ('AR_APPROVER','AR_HEAD') WHERE u.status IN ('ACTIVE','INVITED')`)).rows;
  const out: ArLimit[] = [];
  for (const a of ora) {
    // an ended Oracle user has no limit in PROD; on EBS_TEST / UAT the clone ended every user (V146 VA97), so the limit still counts there
    if (a.ended && config.env === 'prod') continue;
    const u = users.find(x => (a.employeeNumber && x.employee_code && String(x.employee_code) === String(a.employeeNumber)) || (a.email && x.login === String(a.email).toLowerCase()));
    if (u) out.push({ login: u.login, name: u.full_name, currency: a.currency, from: a.from ?? null, to: a.to ?? null, oracleUser: a.userName, source: 'ORACLE' });
  }
  return out;
}
export async function ownerDecide(db: Q, dedId: number, by: number, roles: string[], ok: boolean, note: string, ip?: string) {
  const d = (await db.query(`SELECT d.*, c.owner, i.status AS item_status, i.prepared_by FROM ar_deduction d JOIN ar_deduction_code c ON c.code=d.code JOIN ar_item i ON i.id=d.item_id WHERE d.id=$1 FOR UPDATE OF d`, [dedId])).rows[0];
  if (!d || d.owner_status !== 'PENDING' || d.item_status !== 'PREPARED') throw new Error('Nothing waiting for your decision');
  const need = d.owner === 'KPI' ? 'SALES_HOD' : d.owner === 'LD' ? 'SUPPLY_CHAIN' : null;
  if (!need || !roles.includes(need)) throw Object.assign(new Error(`${d.owner === 'KPI' ? 'A Sales HOD' : 'Supply Chain'} decides this deduction`), { status: 403 });
  if (Number(d.prepared_by) === by) throw Object.assign(new Error('The preparer cannot approve the deduction'), { status: 403 });
  await db.query(`UPDATE ar_deduction SET owner_status=$2, owner_by=$3, owner_at=now(), owner_note=$4 WHERE id=$1`, [dedId, ok ? 'APPROVED' : 'REJECTED', by, note]);
  if (!ok) await db.query(`UPDATE ar_item SET status='RETURNED', return_note=$2, updated_at=now() WHERE id=$1`, [d.item_id, `${d.code} deduction rejected by its owner: ${note}`]);
  await audit(db, { actorId: by, action: ok ? 'AR_DEDUCTION_APPROVED' : 'AR_DEDUCTION_REJECTED', entity: 'ar_deduction', entityKey: String(dedId), newValue: { code: d.code, amount: Number(d.amount), note }, ip });
}
export async function approve(db: Q, ora: ArOracle | null, itemId: number, u: { id: number; login: string; roles: string[] }, ip?: string): Promise<void> {
  const it = (await db.query(`SELECT * FROM ar_item WHERE id=$1 FOR UPDATE`, [itemId])).rows[0];
  if (!it || it.status !== 'PREPARED') throw new Error('Only a prepared receipt can be approved');
  if (Number(it.prepared_by) === u.id) throw Object.assign(new Error('The person who prepared a receipt never approves it'), { status: 403 });
  if ((await db.query(`SELECT 1 FROM ar_deduction WHERE item_id=$1 AND owner_status IN ('PENDING','REJECTED')`, [itemId])).rowCount) throw new Error('KPI / LD deductions wait for their owners (Sales HOD / Supply Chain)');
  const head = u.roles.includes('AR_HEAD');
  if (!head) {
    if (!u.roles.includes('AR_APPROVER')) throw Object.assign(new Error('AR approver or AR Head approves'), { status: 403 });
    if ((await levelOf(db, itemId, u.login)) !== 'APPROVER') throw Object.assign(new Error('Above your approval limit: the AR Head approves this receipt'), { status: 403 });
  }
  const p = await checks(db, ora, itemId);
  if (p.length) throw new Error(`Cannot approve: ${p.join('; ')}`);
  await db.query(`UPDATE ar_item SET status='APPROVED', approved_by=$2, approved_at=now(), error=NULL, updated_at=now() WHERE id=$1`, [itemId, u.id]);
  await audit(db, { actorId: u.id, action: 'AR_RECEIPT_APPROVED', entity: 'ar_item', entityKey: String(itemId), newValue: { level: head ? 'HEAD' : 'APPROVER' }, ip });
}
export async function giveBack(db: Q, itemId: number, by: number, note: string, ip?: string) {
  const it = (await db.query(`SELECT status, prepared_by FROM ar_item WHERE id=$1`, [itemId])).rows[0];
  if (!it || !['PREPARED', 'HELD', 'ERROR'].includes(it.status)) throw new Error('Only a prepared, held or refused receipt can be returned');
  await db.query(`UPDATE ar_item SET status='RETURNED', return_note=$2, updated_at=now() WHERE id=$1`, [itemId, note]);
  await db.query(`DELETE FROM ar_receipt WHERE item_id=$1 AND status='TO_POST'`, [itemId]);
  await audit(db, { actorId: by, action: 'AR_RECEIPT_RETURNED', entity: 'ar_item', entityKey: String(itemId), newValue: { note }, ip });
}

// ------------------------------------------------------------------ G7 / G10: posting
export async function payloads(db: Q, itemId: number): Promise<ArPostPayload[]> {
  const cfg = await arCfg(db);
  const it = (await db.query(`SELECT i.*, a.account_num, s.statement_number FROM ar_item i JOIN brs_account a ON a.id=i.account_id LEFT JOIN brs_line l ON l.id=i.line_id LEFT JOIN brs_statement s ON s.id=l.statement_id WHERE i.id=$1`, [itemId])).rows[0];
  const t = receiptTerms(it, cfg);
  const date = ds(it.trx_date)!; const gl = ds(it.gl_date ?? it.trx_date)!;
  const comments = `Portal ${it.ref} statement ${it.statement_number ?? '-'} line ${it.line_id ?? '-'}`.slice(0, 240);
  if (it.kind === 'WATER' || it.kind === 'MISC') {
    const rule = (await db.query(`SELECT * FROM ar_misc_rule WHERE id=$1`, [it.misc_rule_id])).rows[0];
    return [{ orgId: Number(rule.org_id), kind: 'MISC', receiptNumber: it.receipt_number, currency: t.currency, amount: t.amount, rateType: t.rateType, rate: t.rate, rateDate: t.rateDate,
      receiptDate: date, glDate: gl, methodId: (await methodOf(db, it.account_num, Number(rule.org_id)))!, customerId: null, siteUseId: null, comments: `${comments} ${rule.name}`.slice(0, 240),
      misc: { activityId: Number(rule.activity_id), ccid: rule.ccid != null ? Number(rule.ccid) : null }, onAccount: 0, applications: [], adjustments: [] }];
  }
  const lines = await planOf(db, itemId);
  const out: ArPostPayload[] = [];
  for (const org of [...new Set(lines.map(l => Number(l.org_id)))]) {
    const ls = lines.filter(l => Number(l.org_id) === org);
    const apps = ls.filter(l => l.kind === 'INVOICE' && Number(l.amount_applied) > 0);
    const onAcct = r2(ls.filter(l => l.kind === 'ON_ACCOUNT').reduce((s, l) => s + Number(l.amount_applied), 0));
    const amount = r2(ls.reduce((s, l) => s + (l.kind === 'INVOICE' && l.invoice_currency !== t.currency ? Number(l.amount_applied_from) : Number(l.amount_applied)), 0));
    const adjustments: ArPostPayload['adjustments'] = [];
    for (const l of ls.filter(x => x.kind === 'INVOICE' && x.deductions.length)) {
      const types = adjTypes(Math.abs(Number(l.balance_before ?? 0)), Number(l.amount_applied), l.deductions.map((d: any) => Number(d.amount)));
      for (const [k, d] of l.deductions.entries()) {
        const code = (await db.query(`SELECT * FROM ar_deduction_code WHERE code=$1`, [d.code])).rows[0];
        adjustments.push({ key: String(d.id), customerTrxId: Number(l.customer_trx_id), paymentScheduleId: Number(l.payment_schedule_id), type: types[k], amount: -r2(Number(d.amount)),
          activityId: (await activityOf(db, d.code, org, d.fy))!, costCentre: code.account_rule === 'SLA_CC' ? code.cost_centre : null, comments: `Portal ${it.ref} ${d.code}${d.note ? `: ${d.note}` : ''}`.slice(0, 240) });
        await db.query(`UPDATE ar_deduction SET adj_type=$2 WHERE id=$1`, [d.id, types[k]]);
      }
    }
    out.push({ orgId: org, kind: 'CASH', receiptNumber: it.receipt_number, currency: t.currency, amount, rateType: t.rateType, rate: t.rate, rateDate: t.rateDate, receiptDate: date, glDate: gl,
      methodId: (await methodOf(db, it.account_num, org))!, customerId: Number(ls.find(l => l.customer_id)?.customer_id ?? it.customer_id), siteUseId: ls.find(l => l.site_use_id)?.site_use_id != null ? Number(ls.find(l => l.site_use_id)!.site_use_id) : (it.site_use_id != null ? Number(it.site_use_id) : null),
      comments, misc: null, onAccount: onAcct,
      applications: apps.map(l => ({ key: String(l.id), customerTrxId: Number(l.customer_trx_id), paymentScheduleId: Number(l.payment_schedule_id), amount: Number(l.amount_applied), amountFrom: l.invoice_currency !== t.currency ? Number(l.amount_applied_from) : null })),
      adjustments });
  }
  return out;
}

export async function post(db: Q, ora: ArOracle, itemId: number): Promise<string> {
  const it = (await db.query(`SELECT * FROM ar_item WHERE id=$1`, [itemId])).rows[0];
  if (!it || !['APPROVED', 'POSTING'].includes(it.status)) return it?.status ?? 'NONE';
  const p0 = await checks(db, ora, itemId);
  const periodProblems = p0.filter(x => /GL period/.test(x));
  if (periodProblems.length) {
    await db.query(`UPDATE ar_item SET status='HELD', error=$2, updated_at=now() WHERE id=$1`, [itemId, periodProblems.join('; ')]);
    await arLog(db, { itemId, step: 'PERIOD', status: 'HELD', message: periodProblems.join('; ') });
    return 'HELD';
  }
  await db.query(`UPDATE ar_item SET status='POSTING', updated_at=now() WHERE id=$1`, [itemId]);
  const ps = await payloads(db, itemId);
  for (const p of ps) await db.query(`INSERT INTO ar_receipt(item_id, org_id, amount, currency, receipt_number) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (item_id, org_id) DO NOTHING`, [itemId, p.orgId, p.amount, p.currency, p.receiptNumber]);
  for (const p of ps) {
    const rec = (await db.query(`SELECT * FROM ar_receipt WHERE item_id=$1 AND org_id=$2`, [itemId, p.orgId])).rows[0];
    if (rec.status === 'POSTED') continue;
    let r;
    try { r = await ora.post(p); } catch (e) { r = { status: 'E' as const, message: (e as Error).message, cashReceiptId: null, existed: false, applications: [], adjustments: [] }; }
    await arLog(db, { itemId, step: `POST ${ouName(p.orgId)}`, status: r.status === 'S' ? 'OK' : 'ERROR', message: r.message, detail: { payload: p, result: r } });
    if (r.status !== 'S' || !r.cashReceiptId) {
      // the whole unit was rolled back by the package; units already posted stay (their receipts exist) - the item shows which
      await db.query(`UPDATE ar_item SET status='ERROR', error=$2, updated_at=now() WHERE id=$1`, [itemId, `${ouName(p.orgId)}: ${r.message}`.slice(0, 2000)]);
      return 'ERROR';
    }
    await db.query(`UPDATE ar_receipt SET status='POSTED', cash_receipt_id=$3, result=$4, posted_at=now() WHERE item_id=$1 AND org_id=$2`, [itemId, p.orgId, r.cashReceiptId, JSON.stringify(r)]);
    for (const a of r.applications) await db.query(`UPDATE ar_line SET receivable_application_id=$2 WHERE id=$1`, [Number(a.key), a.raId]);
    for (const a of r.adjustments) await db.query(`UPDATE ar_deduction SET adjustment_id=$2, adjustment_number=$3, ccid=$4 WHERE id=$1`, [Number(a.key), a.id, a.number, a.ccid]);
  }
  await db.query(`UPDATE ar_item SET status='POSTED', posted_at=now(), error=NULL, updated_at=now() WHERE id=$1`, [itemId]);
  await audit(db, { actorId: null, action: 'AR_RECEIPT_POSTED', entity: 'ar_item', entityKey: String(itemId), newValue: { units: ps.map(p => p.orgId), receipt: it.receipt_number } });
  return 'POSTED';
}

/** G10: a line paying several units - once every receipt is in Oracle and the line imported, the portal reconciles the line to all of them. */
export async function clearMulti(db: Q, ora: ArOracle, itemId: number): Promise<string | null> {
  const recs = (await db.query(`SELECT * FROM ar_receipt WHERE item_id=$1`, [itemId])).rows;
  if (recs.length < 2 || recs.some(r => r.status !== 'POSTED')) return null;
  const l = (await db.query(`SELECT l.oracle_line_id, l.status FROM ar_item i JOIN brs_line l ON l.id=i.line_id WHERE i.id=$1`, [itemId])).rows[0];
  if (!l?.oracle_line_id) return 'waiting for the statement line in Oracle';
  if (l.status === 'RECONCILED') return 'already reconciled';
  const r = await ora.clearMulti({ statementLineId: Number(l.oracle_line_id), receipts: recs.map(x => ({ cashReceiptId: Number(x.cash_receipt_id), orgId: Number(x.org_id), amount: Number(x.amount) })) });
  await arLog(db, { itemId, step: 'CLEAR_MULTI', status: r.status === 'S' ? 'OK' : 'ERROR', message: r.message });
  if (r.status === 'S') {
    await db.query(`UPDATE brs_line SET status='RECONCILED', oracle_status='RECONCILED', matched_to=$2, updated_at=now() WHERE id=(SELECT line_id FROM ar_item WHERE id=$1)`, [itemId, recs.map(x => `RECEIPT ${x.cash_receipt_id}`).join(', ')]);
    await db.query(`UPDATE ar_item SET status='RECONCILED', updated_at=now() WHERE id=$1`, [itemId]);
  } else await db.query(`UPDATE ar_item SET error=$2, updated_at=now() WHERE id=$1`, [itemId, `Reconciliation of the line to the ${recs.length} receipts refused: ${r.message}`]);
  return r.message;
}

/** Posted items whose bank line Oracle reconciled become RECONCILED; after 3 hours without, the AR team is told (Oracle's reason in BRS). */
export async function reconciled(db: Q): Promise<number> {
  const r = await db.query(`UPDATE ar_item i SET status='RECONCILED', error=NULL, updated_at=now() FROM brs_line l WHERE l.id=i.line_id AND i.status='POSTED' AND l.status='RECONCILED'`);
  await db.query(`UPDATE ar_item i SET error='Posted, but AutoReconciliation has not matched the bank line yet – see the BRS statement line (CE reconciliation errors)', updated_at=now()
                   WHERE i.status='POSTED' AND i.error IS NULL AND i.posted_at < now() - interval '3 hours'`);
  return r.rowCount ?? 0;
}

// ------------------------------------------------------------------ G8: advance moved to invoices
export async function prepareMove(db: Q, m: { itemId?: number | null; orgId: number; cashReceiptId: number; receiptNumber: string; customerName: string; onAccount: number; currency: string;
  lines: { customerTrxId: number; paymentScheduleId: number; trxNumber: string; amount: number }[] }, by: number): Promise<number> {
  if (!m.lines.length) throw new Error('Pick the invoices the advance pays');
  const sum = r2(m.lines.reduce((s, l) => s + l.amount, 0));
  if (sum - m.onAccount > 0.005) throw new Error(`Invoices ${sum} exceed the amount on account ${m.onAccount}`);
  if ((await db.query(`SELECT 1 FROM ar_move WHERE cash_receipt_id=$1 AND status IN ('PREPARED','APPROVED')`, [m.cashReceiptId])).rowCount) throw new Error('A move of this receipt already waits');
  const id = Number((await db.query(`INSERT INTO ar_move(item_id, org_id, cash_receipt_id, receipt_number, customer_name, on_account, currency, lines, prepared_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [m.itemId ?? null, m.orgId, m.cashReceiptId, m.receiptNumber, m.customerName, m.onAccount, m.currency, JSON.stringify(m.lines), by])).rows[0].id);
  await audit(db, { actorId: by, action: 'AR_MOVE_PREPARED', entity: 'ar_move', entityKey: String(id), newValue: m });
  return id;
}
export async function approveMove(db: Q, ora: ArOracle | null, moveId: number, u: { id: number; roles: string[] }): Promise<string> {
  const m = (await db.query(`SELECT * FROM ar_move WHERE id=$1 FOR UPDATE`, [moveId])).rows[0];
  if (!m || m.status !== 'PREPARED') throw new Error('Nothing waiting');
  if (Number(m.prepared_by) === u.id) throw Object.assign(new Error('The preparer never approves'), { status: 403 });
  if (!u.roles.some(r => ['AR_APPROVER', 'AR_HEAD'].includes(r))) throw Object.assign(new Error('AR approver or AR Head approves'), { status: 403 });
  await db.query(`UPDATE ar_move SET status='APPROVED', approved_by=$2, approved_at=now() WHERE id=$1`, [moveId, u.id]);
  await audit(db, { actorId: u.id, action: 'AR_MOVE_APPROVED', entity: 'ar_move', entityKey: String(moveId) });
  if (!ora) return 'APPROVED';
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const r = await ora.move({ orgId: Number(m.org_id), cashReceiptId: Number(m.cash_receipt_id), applications: m.lines, date: today, comments: `Portal ${m.ref}: advance applied` }).catch(e => ({ status: 'E', message: (e as Error).message }));
  await arLog(db, { moveId, itemId: m.item_id, step: 'MOVE', status: r.status === 'S' ? 'OK' : 'ERROR', message: r.message });
  await db.query(`UPDATE ar_move SET status=$2, error=$3, result=$4 WHERE id=$1`, [moveId, r.status === 'S' ? 'POSTED' : 'ERROR', r.status === 'S' ? null : r.message, JSON.stringify(r)]);
  return r.status === 'S' ? 'POSTED' : 'ERROR';
}

// ------------------------------------------------------------------ G11 / daily control
export async function dailyControl(db: Q, from: string, to: string) {
  return (await db.query(`SELECT a.bank_name, a.account_num, a.currency, l.trx_date::text AS date,
                                 count(*)::int AS credits, sum(l.amount) AS credit_amount,
                                 count(*) FILTER (WHERE i.status IN ('POSTED','RECONCILED'))::int AS receipts, sum(l.amount) FILTER (WHERE i.status IN ('POSTED','RECONCILED')) AS receipt_amount,
                                 count(*) FILTER (WHERE i.status IS NULL OR i.status NOT IN ('POSTED','RECONCILED','NOT_RECEIPT'))::int AS waiting, sum(l.amount) FILTER (WHERE i.status IS NULL OR i.status NOT IN ('POSTED','RECONCILED','NOT_RECEIPT')) AS waiting_amount,
                                 count(*) FILTER (WHERE i.status='NOT_RECEIPT')::int AS not_receipts
                            FROM brs_line l JOIN brs_statement s ON s.id=l.statement_id JOIN brs_account a ON a.id=s.account_id LEFT JOIN ar_item i ON i.line_id=l.id
                           WHERE l.item_type='T22' AND l.trx_date BETWEEN $1 AND $2 GROUP BY a.bank_name, a.account_num, a.currency, l.trx_date ORDER BY l.trx_date DESC, a.account_num`, [from, to])).rows
    .map(r => ({ ...r, credit_amount: Number(r.credit_amount ?? 0), receipt_amount: Number(r.receipt_amount ?? 0), waiting_amount: Number(r.waiting_amount ?? 0), ties: r.credits === r.receipts + r.waiting + r.not_receipts }));
}
