// v43 Agreements & rate contracts (prototype contracts / contractDetail; D31, D35; coverage s.4 A1-A9).
// New agreement from its file: the AI reads it (POST /api/reading purpose AGREEMENT), an AP Finance user checks and confirms the draft
// (maker), a second AP Finance user approves it (checker); only then it is used for bills. Amend = new version (DRAFT, same flow);
// the approved new version supersedes the old one, which is kept with its bills. Nothing here writes to Oracle.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool, tx, type Q } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';
import { cvrErrors, zeroSegmentErrors } from '../lib/gl.js';
import { oracle, oracleConfigured } from '../lib/oracle.js';
import { agreementMonths, displayMonths, fromReading, monthCells, normFrequency, usage, versionIds } from '../lib/agreements.js';

const me = (req: FastifyRequest) => Number((req.user as any).id);
const FIN = ['AP_FINANCE'] as const;
const VIEW = ['AP_FINANCE', 'CFO', 'ADMIN'] as const;
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const optStr = (max: number) => z.string().trim().max(max).nullable().optional().transform(v => (v ? v : null));
const optNum = z.coerce.number().nullable().optional().transform(v => (v === undefined || v === null || Number.isNaN(v) ? null : v));
const optDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD').nullable().optional().or(z.literal('').transform(() => null));

const chargeSchema = z.object({ charge: z.string().trim().min(2).max(200), basis: optStr(200), fee: optNum, pct: optNum, atActual: z.boolean().optional().default(false),
  rateText: optStr(300), quantity: optNum, quantityUom: optStr(30), currency: optStr(3), validFrom: optDate, validTo: optDate, hsnSac: optStr(8), gstRate: optNum, remarks: optStr(300), glAccount: optStr(60) });
const rateSchema = z.object({ item: z.string().trim().min(1).max(200), make: optStr(100), from: optStr(100), to: optStr(100), vehicleType: optStr(60), uom: optStr(30),
  rate: z.coerce.number(), currency: optStr(3), gstRate: optNum, hsnSac: optStr(8), remarks: optStr(300), source: optStr(60) });
const headerSchema = z.object({
  supplierNumber: z.string().trim().regex(/^\d{3,10}$/, 'Pick the Oracle supplier'), orgId: z.coerce.number().int(),
  agreementNo: z.string().trim().min(1, 'Agreement number').max(40), title: z.string().trim().min(3).max(200), contractType: z.string().trim().min(3).max(60),
  documentKind: optStr(40), parentRef: optStr(200), executedOn: optDate, validFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Valid from (YYYY-MM-DD)'),
  validTo: optDate, openEnded: z.boolean().optional().default(false), billingBasis: optStr(300), billingFrequency: optStr(40),
  rateCurrency: z.string().trim().length(3).default('INR'), billingCurrency: z.string().trim().length(3).default('INR'), exchangeRateRule: optStr(300),
  gstTreatment: optStr(200), valueCap: optNum, monthlyAmount: optNum, escalationPct: optNum, paymentTerms: optStr(300), paymentTermsDays: optNum,
  minimumBilling: optStr(300), lockIn: optStr(300), renewalNotice: optStr(200), renewalAlertDays: z.coerce.number().int().min(0).max(730).default(90),
  terminationNotice: optStr(200), ldClause: optStr(300), securityDeposit: optStr(200), ownerName: optStr(120), glAccount: optStr(60), note: optStr(300),
  documentsWithBill: z.array(z.string().max(200)).max(30).default([]), billingRules: z.array(z.string().max(300)).max(30).default([]),
});
const draftSchema = z.object({ header: headerSchema, charges: z.array(chargeSchema).max(200).default([]), rates: z.array(rateSchema).max(20000).default([]) });

/** Oracle invoices of the supplier in the OU dated in the period (V01, read-only); null when Oracle is not set up here. */
async function oracleHistory(vendorId: number, orgId: number, from: string, to: string | null) {
  if (!oracleConfigured()) return null;
  return (await oracle()).select(`SELECT invoice_id, invoice_num, TO_CHAR(invoice_date,'YYYY-MM-DD') AS invoice_date, invoice_type_lookup_code, source, invoice_amount,
                                         payment_status_flag, validation_status, TO_CHAR(cancelled_date,'YYYY-MM-DD') AS cancelled_date
                                    FROM apps.xxdk_ap_portal_inv_v
                                   WHERE vendor_id = :v AND org_id = :o AND invoice_date >= TO_DATE(:f,'YYYY-MM-DD')
                                     AND invoice_date <= NVL(TO_DATE(:t,'YYYY-MM-DD'), SYSDATE) AND ROWNUM <= 500`,
    { v: vendorId, o: orgId, f: from, t: to });
}

const supplierName = async (db: Q, n: string) => (await db.query(
  `SELECT COALESCE((SELECT meaning FROM lov_value WHERE set_code='oracle_supplier' AND code=$1),
                   (SELECT legal_name FROM supplier_case WHERE supplier_number=$1 ORDER BY id DESC LIMIT 1), $1) AS n`, [n])).rows[0].n as string;

function headerView(a: any) {
  return {
    id: Number(a.id), supplierNumber: a.supplier_number, supplierName: a.supplier_name ?? null, orgId: Number(a.org_id), ouName: a.ou_name ?? null,
    ref: a.ref, agreementNo: a.agreement_no, title: a.title, contractType: a.contract_type, documentKind: a.document_kind, parentRef: a.parent_ref, executedOn: a.executed_on,
    validFrom: a.valid_from, validTo: a.valid_to, openEnded: a.open_ended, billingBasis: a.billing_basis, billingFrequency: a.billing_frequency,
    rateCurrency: a.rate_currency, billingCurrency: a.billing_currency, exchangeRateRule: a.exchange_rate_rule, gstTreatment: a.gst_treatment,
    valueCap: a.value_cap != null ? Number(a.value_cap) : null, monthlyAmount: a.monthly_amount != null ? Number(a.monthly_amount) : null,
    escalationPct: a.escalation_pct != null ? Number(a.escalation_pct) : null, paymentTerms: a.payment_terms, paymentTermsDays: a.payment_terms_days,
    minimumBilling: a.minimum_billing, lockIn: a.lock_in, renewalNotice: a.renewal_notice, renewalAlertDays: a.renewal_alert_days, terminationNotice: a.termination_notice,
    ldClause: a.ld_clause, securityDeposit: a.security_deposit, ownerName: a.owner_name, glAccount: a.gl_account, note: a.note,
    documentsWithBill: a.documents_with_bill ?? [], billingRules: a.billing_rules ?? [], readingWarnings: a.reading_warnings ?? [],
    status: a.status, versionNo: a.version_no, previousId: a.previous_id, readingId: a.reading_id != null ? Number(a.reading_id) : null, extraFiles: (a.extra_reading_ids ?? []).length,
    fileName: a.file_name ?? null, createdBy: a.created_by_name ?? null, confirmedBy: a.confirmed_by_name ?? null, confirmedAt: a.confirmed_at,
    approvedBy: a.approved_by_name ?? null, approvedAt: a.approved_at, reviewNote: a.review_note, createdById: a.created_by != null ? Number(a.created_by) : null,
    confirmedById: a.confirmed_by != null ? Number(a.confirmed_by) : null,
  };
}
const SELECT = `SELECT a.*, a.valid_from::text AS valid_from, a.valid_to::text AS valid_to, a.executed_on::text AS executed_on,
                       COALESCE(s.meaning, k.legal_name, a.supplier_number) AS supplier_name, o.meaning AS ou_name, r.file_name,
                       u1.full_name AS created_by_name, u2.full_name AS confirmed_by_name, u3.full_name AS approved_by_name
                  FROM agreement a
                  LEFT JOIN lov_value s ON s.set_code='oracle_supplier' AND s.code=a.supplier_number
                  LEFT JOIN LATERAL (SELECT legal_name FROM supplier_case c WHERE c.supplier_number=a.supplier_number ORDER BY c.id DESC LIMIT 1) k ON true
                  LEFT JOIN lov_value o ON o.set_code='ou' AND o.code=a.org_id::text
                  LEFT JOIN doc_reading r ON r.id=a.reading_id
                  LEFT JOIN app_user u1 ON u1.id=a.created_by LEFT JOIN app_user u2 ON u2.id=a.confirmed_by LEFT JOIN app_user u3 ON u3.id=a.approved_by`;

async function lines(db: Q, id: number) {
  const charges = (await db.query(`SELECT *, valid_from::text AS valid_from, valid_to::text AS valid_to FROM agreement_charge WHERE agreement_id=$1 ORDER BY seq, id`, [id])).rows
    .map(c => ({ id: c.id, charge: c.charge, basis: c.basis, fee: c.fee != null ? Number(c.fee) : null, pct: c.pct != null ? Number(c.pct) : null, atActual: c.at_actual,
      rateText: c.rate_text, quantity: c.quantity != null ? Number(c.quantity) : null, quantityUom: c.quantity_uom, currency: c.currency, validFrom: c.valid_from,
      validTo: c.valid_to, hsnSac: c.hsn_sac, gstRate: c.gst_rate != null ? Number(c.gst_rate) : null, remarks: c.remarks, glAccount: c.gl_account }));
  const rateCount = Number((await db.query(`SELECT count(*) n FROM agreement_rate WHERE agreement_id=$1 AND status='ACTIVE'`, [id])).rows[0].n);
  return { charges, rateCount };
}

/** Header checks before confirming / approving (FAIL blocks). */
async function draftProblems(db: Q, h: z.infer<typeof headerSchema>, charges: unknown[], rateCount: number): Promise<string[]> {
  const p: string[] = [];
  if (!h.openEnded && !h.validTo) p.push('Give the end date, or tick "open-ended"');
  if (h.validTo && h.validTo < h.validFrom) p.push('Valid to is before valid from');
  if (!charges.length && !rateCount) p.push('Add at least one agreed charge or rate');
  if (!(await db.query(`SELECT 1 FROM lov_value WHERE set_code='ou' AND code=$1`, [String(h.orgId)])).rowCount) p.push('Operating unit not in the list');
  if (h.glAccount) {
    const seg = h.glAccount.split('.');
    if (seg.length !== 9 || seg.some(x => !x)) p.push('Agreement account: all nine segments');
    else p.push(...zeroSegmentErrors(h.glAccount).map(e => `Agreement account: ${e}`), ...cvrErrors(h.glAccount).map(e => `Agreement account: ${e}`));
  }
  for (const c of charges as any[]) if (c.glAccount) {
    const seg = String(c.glAccount).split('.');
    if (seg.length === 9 && seg.every(Boolean)) p.push(...zeroSegmentErrors(c.glAccount).map(e => `${c.charge}: ${e}`), ...cvrErrors(c.glAccount).map(e => `${c.charge}: ${e}`));
  }
  return p;
}

async function saveLines(c: Q, id: number, charges: z.infer<typeof chargeSchema>[], rates: z.infer<typeof rateSchema>[] | null) {
  await c.query('DELETE FROM agreement_charge WHERE agreement_id=$1', [id]);
  let seq = 0;
  for (const x of charges)
    await c.query(`INSERT INTO agreement_charge(agreement_id, seq, charge, basis, fee, pct, at_actual, rate_text, quantity, quantity_uom, currency, valid_from, valid_to, hsn_sac, gst_rate, remarks, gl_account)
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [id, ++seq, x.charge, x.basis, x.fee, x.pct, x.atActual, x.rateText, x.quantity, x.quantityUom, (x.currency ?? 'INR').toUpperCase(), x.validFrom ?? null, x.validTo ?? null, x.hsnSac, x.gstRate, x.remarks,
       x.glAccount && x.glAccount.split('.').length === 9 && x.glAccount.split('.').every(Boolean) ? x.glAccount : null]);
  if (rates === null) return;
  await c.query('DELETE FROM agreement_rate WHERE agreement_id=$1', [id]);
  for (let i = 0; i < rates.length; i += 500) {
    const chunk = rates.slice(i, i + 500).map(r => ({ item: r.item, make: r.make, from_place: r.from, to_place: r.to, vehicle_type: r.vehicleType, uom: r.uom, rate: r.rate,
      currency: (r.currency ?? 'INR').toUpperCase(), gst_rate: r.gstRate, hsn_sac: r.hsnSac && /^\d{4,8}$/.test(r.hsnSac) ? r.hsnSac : null, remarks: r.remarks, source: r.source }));
    await c.query(`INSERT INTO agreement_rate(agreement_id, item, make, from_place, to_place, vehicle_type, uom, rate, currency, gst_rate, hsn_sac, remarks, source)
                   SELECT $1, x.item, x.make, x.from_place, x.to_place, x.vehicle_type, x.uom, x.rate, x.currency, x.gst_rate, x.hsn_sac, x.remarks, x.source
                     FROM jsonb_to_recordset($2::jsonb) AS x(item text, make text, from_place text, to_place text, vehicle_type text, uom text, rate numeric,
                          currency text, gst_rate numeric, hsn_sac text, remarks text, source text)`, [id, JSON.stringify(chunk)]);
  }
}

const H = (h: z.infer<typeof headerSchema>) => [h.supplierNumber, h.orgId, h.agreementNo, h.title, h.contractType, h.documentKind, h.parentRef, h.executedOn ?? null,
  h.validFrom, h.openEnded ? null : h.validTo ?? null, h.openEnded, h.billingBasis, normFrequency(h.billingFrequency), h.rateCurrency.toUpperCase(), h.billingCurrency.toUpperCase(),
  h.exchangeRateRule, h.gstTreatment, h.valueCap, h.monthlyAmount, h.escalationPct, h.paymentTerms, h.paymentTermsDays, h.minimumBilling, h.lockIn, h.renewalNotice,
  h.renewalAlertDays, h.terminationNotice, h.ldClause, h.securityDeposit, h.ownerName, h.glAccount, h.note, JSON.stringify(h.documentsWithBill), JSON.stringify(h.billingRules)];
const HCOLS = `supplier_number, org_id, agreement_no, title, contract_type, document_kind, parent_ref, executed_on, valid_from, valid_to, open_ended, billing_basis,
  billing_frequency, rate_currency, billing_currency, exchange_rate_rule, gst_treatment, value_cap, monthly_amount, escalation_pct, payment_terms, payment_terms_days,
  minimum_billing, lock_in, renewal_notice, renewal_alert_days, termination_notice, ld_clause, security_deposit, owner_name, gl_account, note, documents_with_bill, billing_rules`;

export default async function agreementRoutes(app: FastifyInstance) {
  // A1 list (prototype columns): contract, supplier, type / basis, OU, valid + renewal flag, booked to date, cap, used %, invoices
  app.get('/api/agreements', { preHandler: requireUser(...VIEW) }, async (req) => {
    const q = req.query as { status?: string; q?: string };
    const where: string[] = []; const p: unknown[] = [];
    if (q.status === 'OPEN') where.push(`a.status IN ('DRAFT','PENDING_APPROVAL')`);
    else if (q.status === 'ALL') where.push(`a.status <> 'SUPERSEDED'`);
    else where.push(`a.status = 'ACTIVE'`);
    if (q.q) { p.push(`%${q.q}%`); where.push(`(a.agreement_no ILIKE $${p.length} OR a.title ILIKE $${p.length} OR a.supplier_number ILIKE $${p.length} OR s.meaning ILIKE $${p.length} OR k.legal_name ILIKE $${p.length})`); }
    const rows = (await pool.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY a.status, supplier_name, a.agreement_no LIMIT 500`, p)).rows;
    const t = today();
    // booked to date as on the detail page: portal bills + Oracle invoices matched by period (read in parallel, 8 s at most each)
    const timed = <T,>(p: Promise<T>) => Promise.race([p, new Promise<null>(r => setTimeout(() => r(null), 8000))]);
    const out = await Promise.all(rows.map(async a => {
      const u = await usage(pool, a, (v, o, f, to) => timed(oracleHistory(v, o, f, to)));
      const daysLeft = a.valid_to ? Math.round((Date.parse(a.valid_to) - Date.parse(t)) / 86_400_000) : null;
      return { ...headerView(a), booked: u.total, invoices: u.rows.length, oracleNote: u.oracleNote,
        usedPct: a.value_cap ? Math.round(u.total / Number(a.value_cap) * 100) : null,
        validity: daysLeft === null ? 'OPEN_ENDED' : daysLeft < 0 ? 'EXPIRED' : daysLeft <= Number(a.renewal_alert_days ?? 90) ? 'RENEWAL_DUE' : 'OK', daysLeft };
    }));
    return out;
  });

  // A2-A5, A7, A8 detail: facts bar, billing by period, charges / rate card (first 200 rows), bills booked, versions
  app.get('/api/agreements/:id', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const a = (await pool.query(`${SELECT} WHERE a.id=$1`, [id])).rows[0];
    if (!a) return reply.code(404).send({ error: 'Not found' });
    const l = await lines(pool, id);
    const rates = (await pool.query(`SELECT id, item, make, from_place, to_place, vehicle_type, uom, rate, currency, gst_rate, hsn_sac, remarks, source
                                       FROM agreement_rate WHERE agreement_id=$1 AND status='ACTIVE' ORDER BY id LIMIT 200`, [id])).rows
      .map(r => ({ id: r.id, item: r.item, make: r.make, from: r.from_place, to: r.to_place, vehicleType: r.vehicle_type, uom: r.uom, rate: Number(r.rate),
        currency: r.currency, gstRate: r.gst_rate != null ? Number(r.gst_rate) : null, hsnSac: r.hsn_sac, remarks: r.remarks, source: r.source }));
    const u = await usage(pool, a, oracleHistory);
    const chaseDay = Number((await pool.query(`SELECT value FROM setting WHERE key='agreement_chase_day'`)).rows[0]?.value ?? 15);
    const grid = a.billing_frequency === 'Monthly' ? monthCells(displayMonths(a.valid_from, a.valid_to, today()), u.rows, today(), chaseDay) : null;
    const versions = (await pool.query(`SELECT id, version_no, status, document_kind, valid_from::text vf, valid_to::text vt, approved_at FROM agreement
                                         WHERE id = ANY($1::int[]) ORDER BY version_no`, [await versionIds(pool, id)])).rows
      .map(v => ({ id: Number(v.id), versionNo: v.version_no, status: v.status, documentKind: v.document_kind, validFrom: v.vf, validTo: v.vt, approvedAt: v.approved_at }));
    return { ...headerView(a), charges: l.charges, rates, rateCount: l.rateCount, usage: u, grid, chaseDay, versions,
      canConfirm: a.status === 'DRAFT', canApprove: a.status === 'PENDING_APPROVAL' && Number(a.confirmed_by) !== me(req) && Number(a.created_by) !== me(req),
      approveNote: a.status === 'PENDING_APPROVAL' && (Number(a.confirmed_by) === me(req) || Number(a.created_by) === me(req)) ? 'A second AP Finance user approves it' : null };
  });

  // all rate rows of a rate contract (Rego 445 items, Wowtruck lanes), searchable
  app.get('/api/agreements/:id/rates', { preHandler: requireUser(...VIEW) }, async (req) => {
    const id = Number((req.params as any).id); const q = String((req.query as any).q ?? '');
    return (await pool.query(`SELECT id, item, make, from_place AS "from", to_place AS "to", vehicle_type AS "vehicleType", uom, rate::float, currency, gst_rate::float AS "gstRate", source
                                FROM agreement_rate WHERE agreement_id=$1 AND status='ACTIVE' AND ($2 = '' OR concat_ws(' ', item, make, from_place, to_place, vehicle_type) ILIKE '%'||$2||'%')
                               ORDER BY id LIMIT 2000`, [id, q])).rows;
  });

  // A6 new agreement from its file: draft from the AI reading (Finance then picks the supplier / OU and corrects)
  app.get('/api/agreements/draft-from-reading/:readingId', { preHandler: requireUser(...FIN) }, async (req, reply) => {
    const r = (await pool.query(`SELECT id, purpose, status, file_name, result, checks FROM doc_reading WHERE id=$1`, [Number((req.params as any).readingId)])).rows[0];
    if (!r || r.purpose !== 'AGREEMENT') return reply.code(404).send({ error: 'Agreement reading not found' });
    if (r.status !== 'DONE') return reply.code(409).send({ error: r.status === 'FAILED' ? 'The file could not be read; enter the agreement by hand' : 'Still reading' });
    const d = fromReading(r.result ?? {}, r.file_name);
    // supplier suggestion: Oracle supplier list by GSTIN / name
    const res = r.result ?? {};
    const cands = (await pool.query(`SELECT code, meaning FROM lov_value WHERE set_code='oracle_supplier' AND enabled AND (meaning ILIKE $1 OR meaning ILIKE $2) LIMIT 8`,
      [`%${String(res.supplier_name ?? '').split(/\s+/).slice(0, 2).join(' ')}%`, `%${String(res.previous_supplier_name ?? '~~').split(/\s+/).slice(0, 2).join(' ')}%`])).rows;
    return { ...d, readingId: Number(r.id), fileName: r.file_name, warnings: (r.checks ?? []).map((c: any) => `${c.result}: ${c.message}`),
      supplierCandidates: cands.map(c => ({ code: c.code, name: c.meaning })) };
  });

  // several files of one agreement (e.g. Inward, Outward and Export rate sheets): one draft, header from the first file
  // (blanks filled from the others), all charges, every rate tagged with the file it came from (Mitesh 25-Nov)
  app.get('/api/agreements/draft-from-readings', { preHandler: requireUser(...FIN) }, async (req, reply) => {
    const ids = String((req.query as any)?.ids ?? '').split(',').map(Number).filter(n => n > 0).slice(0, 10);
    const rs = (await pool.query(`SELECT id, purpose, status, file_name, result, checks FROM doc_reading WHERE id = ANY($1) AND purpose='AGREEMENT'`, [ids])).rows
      .sort((a, b) => ids.indexOf(Number(a.id)) - ids.indexOf(Number(b.id)));
    if (rs.length !== ids.length || !ids.length) return reply.code(404).send({ error: 'Agreement reading not found' });
    const bad = rs.find(r => r.status !== 'DONE');
    if (bad) return reply.code(409).send({ error: `${bad.file_name}: ${bad.status === 'FAILED' ? 'could not be read' : 'still reading'}` });
    const parts = rs.map(r => ({ r, d: fromReading(r.result ?? {}, r.file_name) }));
    const header: any = { ...parts[0].d.header };
    for (const { d } of parts.slice(1)) for (const [k, v] of Object.entries(d.header)) if ((header[k] == null || header[k] === '' || (Array.isArray(header[k]) && !header[k].length)) && v != null) header[k] = v;
    const tag = (f: string) => f.replace(/\.[^.]+$/, '').replace(/^.*?(inward|outward|export|import|domestic)/i, '$1').slice(0, 60);
    const charges: any[] = []; const seen = new Set<string>();
    for (const { d } of parts) for (const c of d.charges) { const k = `${c.charge}|${c.fee}|${c.pct}`.toLowerCase(); if (!seen.has(k)) { seen.add(k); charges.push(c); } }
    const rates = parts.flatMap(({ r, d }) => d.rates.map(x => ({ ...x, source: x.source ?? tag(r.file_name) })));
    const res = rs[0].result ?? {};
    const cands = (await pool.query(`SELECT code, meaning FROM lov_value WHERE set_code='oracle_supplier' AND enabled AND meaning ILIKE $1 LIMIT 8`,
      [`%${String(res.supplier_name ?? '').split(/\s+/).slice(0, 2).join(' ')}%`])).rows;
    const warnings = rs.flatMap(r => (r.checks ?? []).map((c: any) => `${r.file_name} · ${c.result}: ${c.message}`));
    const heads = parts.slice(1).filter(({ d }) => d.header.validFrom && header.validFrom && d.header.validFrom !== header.validFrom).map(({ r }) => `${r.file_name}: a different start date – check the period`);
    return { header, charges, rates, readingId: Number(rs[0].id), extraReadingIds: rs.slice(1).map(r => Number(r.id)), fileName: rs.map(r => r.file_name).join(', '),
      warnings: [...heads, ...warnings], supplierCandidates: cands.map(c => ({ code: c.code, name: c.meaning })) };
  });

  // create (from a reading or by hand) – DRAFT
  app.post('/api/agreements', { preHandler: requireUser(...FIN), bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
    const p = draftSchema.extend({ readingId: z.coerce.number().int().nullable().optional(), extraReadingIds: z.array(z.coerce.number().int()).max(9).default([]), previousId: z.coerce.number().int().nullable().optional() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const d = p.data;
    const dup = (await pool.query(`SELECT id, status FROM agreement WHERE supplier_number=$1 AND org_id=$2 AND agreement_no=$3 AND status IN ('DRAFT','PENDING_APPROVAL','ACTIVE')
                                     AND ($4::int IS NULL OR id <> $4)`, [d.header.supplierNumber, d.header.orgId, d.header.agreementNo, d.previousId ?? null])).rows[0];
    if (dup) return reply.code(409).send({ error: `Agreement ${d.header.agreementNo} already exists for this supplier and OU (${dup.status}); amend it instead` });
    let version = 1;
    if (d.previousId) {
      const prev = (await pool.query(`SELECT status, version_no FROM agreement WHERE id=$1`, [d.previousId])).rows[0];
      if (!prev || prev.status !== 'ACTIVE') return reply.code(400).send({ error: 'Only an active agreement can be amended' });
      if ((await pool.query(`SELECT 1 FROM agreement WHERE previous_id=$1 AND status IN ('DRAFT','PENDING_APPROVAL')`, [d.previousId])).rowCount)
        return reply.code(409).send({ error: 'An amendment of this agreement is already in progress' });
      version = Number(prev.version_no) + 1;
    }
    const warnings = d.readingId ? ((await pool.query(`SELECT checks FROM doc_reading WHERE id=$1 AND purpose='AGREEMENT'`, [d.readingId])).rows[0]?.checks ?? []) : [];
    const id = await tx(async c => {
      const nid = Number((await c.query(`INSERT INTO agreement(${HCOLS}, status, version_no, previous_id, reading_id, reading_warnings, created_by)
                                         VALUES (${H(d.header).map((_, i) => `$${i + 1}`).join(',')}, 'DRAFT', $35, $36, $37, $38, $39) RETURNING id`,
        [...H(d.header), version, d.previousId ?? null, d.readingId ?? null, JSON.stringify(warnings.map((w: any) => w.message ?? String(w))), me(req)])).rows[0].id);
      await saveLines(c, nid, d.charges, d.rates);
      if (d.extraReadingIds.length) await c.query(`UPDATE agreement SET extra_reading_ids=$2 WHERE id=$1`, [nid, d.extraReadingIds]);
      await audit(c, { actorId: me(req), action: d.previousId ? 'AGREEMENT_AMEND_DRAFT' : 'AGREEMENT_DRAFT', entity: 'agreement', entityKey: String(nid),
        newValue: { agreementNo: d.header.agreementNo, supplier: d.header.supplierNumber, orgId: d.header.orgId, charges: d.charges.length, rates: d.rates.length, readingId: d.readingId ?? null }, ip: req.ip });
      return nid;
    });
    return { id };
  });

  // A7 amend: copy of the active version as a new DRAFT (optionally from a new reading, e.g. an addendum)
  app.post('/api/agreements/:id/amend', { preHandler: requireUser(...FIN) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const a = (await pool.query(`${SELECT} WHERE a.id=$1`, [id])).rows[0];
    if (!a || a.status !== 'ACTIVE') return reply.code(400).send({ error: 'Only an active agreement can be amended' });
    const open = (await pool.query(`SELECT id FROM agreement WHERE previous_id=$1 AND status IN ('DRAFT','PENDING_APPROVAL')`, [id])).rows[0];
    if (open) return { id: Number(open.id) };
    const nid = await tx(async c => {
      const n = Number((await c.query(`INSERT INTO agreement(${HCOLS}, status, version_no, previous_id, reading_id, extra_reading_ids, created_by)
                                       SELECT ${HCOLS}, 'DRAFT', version_no + 1, id, reading_id, extra_reading_ids, $2 FROM agreement WHERE id=$1 RETURNING id`, [id, me(req)])).rows[0].id);
      await c.query(`INSERT INTO agreement_charge(agreement_id, seq, charge, basis, fee, pct, at_actual, rate_text, quantity, quantity_uom, currency, valid_from, valid_to, hsn_sac, gst_rate, remarks, gl_account)
                     SELECT $2, seq, charge, basis, fee, pct, at_actual, rate_text, quantity, quantity_uom, currency, valid_from, valid_to, hsn_sac, gst_rate, remarks, gl_account FROM agreement_charge WHERE agreement_id=$1`, [id, n]);
      await c.query(`INSERT INTO agreement_rate(agreement_id, item, hsn_sac, uom, rate, make, from_place, to_place, vehicle_type, currency, gst_rate, remarks, source)
                     SELECT $2, item, hsn_sac, uom, rate, make, from_place, to_place, vehicle_type, currency, gst_rate, remarks, source FROM agreement_rate WHERE agreement_id=$1 AND status='ACTIVE'`, [id, n]);
      await audit(c, { actorId: me(req), action: 'AGREEMENT_AMEND_DRAFT', entity: 'agreement', entityKey: String(n), newValue: { from: id }, ip: req.ip });
      return n;
    });
    return { id: nid };
  });

  // edit a DRAFT (header + charges; rates only when sent)
  app.put('/api/agreements/:id', { preHandler: requireUser(...FIN), bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const p = draftSchema.extend({ rates: z.array(rateSchema).max(20000).nullable().optional() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: p.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const a = (await pool.query(`SELECT status FROM agreement WHERE id=$1`, [id])).rows[0];
    if (!a) return reply.code(404).send({ error: 'Not found' });
    if (a.status !== 'DRAFT') return reply.code(400).send({ error: 'Only a draft can be changed (send it back first)' });
    await tx(async c => {
      await c.query(`UPDATE agreement SET (${HCOLS}) = (${H(p.data.header).map((_, i) => `$${i + 2}`).join(',')}), updated_at=now() WHERE id=$1`, [id, ...H(p.data.header)]);
      await saveLines(c, id, p.data.charges, p.data.rates ?? null);
      await audit(c, { actorId: me(req), action: 'AGREEMENT_EDIT', entity: 'agreement', entityKey: String(id), newValue: { charges: p.data.charges.length, rates: p.data.rates?.length ?? 'kept' }, ip: req.ip });
    });
    return { ok: true };
  });

  // maker confirms: checks the draft, then it waits for a second AP Finance user
  app.post('/api/agreements/:id/confirm', { preHandler: requireUser(...FIN) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const a = (await pool.query(`${SELECT} WHERE a.id=$1`, [id])).rows[0];
    if (!a || a.status !== 'DRAFT') return reply.code(400).send({ error: 'Only a draft can be confirmed' });
    const h = headerSchema.parse({ ...headerView(a), validTo: a.valid_to, orgId: a.org_id });
    const l = await lines(pool, id);
    const probs = await draftProblems(pool, h, l.charges, l.rateCount);
    if (probs.length) return reply.code(400).send({ error: probs.join('; ') });
    await pool.query(`UPDATE agreement SET status='PENDING_APPROVAL', confirmed_by=$2, confirmed_at=now(), review_note=NULL, updated_at=now() WHERE id=$1`, [id, me(req)]);
    await audit(pool, { actorId: me(req), action: 'AGREEMENT_CONFIRMED', entity: 'agreement', entityKey: String(id), ip: req.ip });
    return { ok: true, status: 'PENDING_APPROVAL' };
  });

  // checker approves (not the maker): ACTIVE; an amendment supersedes the version it replaces
  app.post('/api/agreements/:id/approve', { preHandler: requireUser(...FIN) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const a = (await pool.query(`SELECT * FROM agreement WHERE id=$1`, [id])).rows[0];
    if (!a || a.status !== 'PENDING_APPROVAL') return reply.code(400).send({ error: 'Nothing to approve' });
    if ([Number(a.confirmed_by), Number(a.created_by)].includes(me(req))) return reply.code(403).send({ error: 'A second AP Finance user approves it (maker-checker)' });
    await tx(async c => {
      if (a.previous_id) await c.query(`UPDATE agreement SET status='SUPERSEDED', updated_at=now() WHERE id=$1 AND status='ACTIVE'`, [a.previous_id]);
      await c.query(`UPDATE agreement SET status='ACTIVE', approved_by=$2, approved_at=now(), updated_at=now() WHERE id=$1`, [id, me(req)]);
      if (a.previous_id) await c.query(`UPDATE recurring_schedule SET agreement_id=$2 WHERE agreement_id=$1 AND status='ACTIVE'`, [a.previous_id, id]);
      await audit(c, { actorId: me(req), action: 'AGREEMENT_APPROVED', entity: 'agreement', entityKey: String(id), newValue: { supersedes: a.previous_id ?? null }, ip: req.ip });
    });
    return { ok: true, status: 'ACTIVE' };
  });

  // checker sends it back with a reason (DRAFT again)
  app.post('/api/agreements/:id/send-back', { preHandler: requireUser(...FIN) }, async (req, reply) => {
    const id = Number((req.params as any).id); const note = String((req.body as any)?.note ?? '').trim();
    if (note.length < 3) return reply.code(400).send({ error: 'Say what to correct' });
    const a = (await pool.query(`SELECT status, confirmed_by FROM agreement WHERE id=$1`, [id])).rows[0];
    if (!a || a.status !== 'PENDING_APPROVAL') return reply.code(400).send({ error: 'Nothing to send back' });
    await pool.query(`UPDATE agreement SET status='DRAFT', review_note=$2, updated_at=now() WHERE id=$1`, [id, note.slice(0, 500)]);
    await audit(pool, { actorId: me(req), action: 'AGREEMENT_SENT_BACK', entity: 'agreement', entityKey: String(id), newValue: { note }, ip: req.ip });
    return { ok: true };
  });

  // discard a draft that was never approved
  app.post('/api/agreements/:id/discard', { preHandler: requireUser(...FIN) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const r = await pool.query(`UPDATE agreement SET status='REJECTED', updated_at=now() WHERE id=$1 AND status='DRAFT' RETURNING id`, [id]);
    if (!r.rowCount) return reply.code(400).send({ error: 'Only a draft can be discarded' });
    await audit(pool, { actorId: me(req), action: 'AGREEMENT_DISCARDED', entity: 'agreement', entityKey: String(id), ip: req.ip });
    return { ok: true };
  });

  // A8 view the agreement file
  app.get('/api/agreements/:id/file', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const n = Number((req.query as any)?.n ?? 0);   // 0 = the first file, 1.. = the other files of the agreement
    const r = (await pool.query(`SELECT r.file_name, r.mime, r.content FROM agreement a JOIN doc_reading r ON r.id = CASE WHEN $2::int = 0 THEN a.reading_id ELSE a.extra_reading_ids[$2::int] END WHERE a.id=$1`,
      [Number((req.params as any).id), n])).rows[0];
    if (!r) return reply.code(404).send({ error: 'No file kept for this agreement (entered by hand)' });
    return reply.header('content-type', r.mime).header('content-disposition', `inline; filename="${String(r.file_name).replace(/"/g, '')}"`).send(r.content);
  });

  // A9 pending invoices chase list: monthly agreements, months not received after the chase day
  app.get('/api/agreements-chase', { preHandler: requireUser(...VIEW) }, async () => {
    const chaseDay = Number((await pool.query(`SELECT value FROM setting WHERE key='agreement_chase_day'`)).rows[0]?.value ?? 15);
    const t = today(); const out = [];
    for (const a of (await pool.query(`${SELECT} WHERE a.status='ACTIVE' AND a.billing_frequency='Monthly' ORDER BY supplier_name`)).rows) {
      // portal bills + Oracle invoices matched by period (as the detail grid); Oracle read at most 8 s per agreement
      const u = await usage(pool, a, (v, o, f, to) => Promise.race([oracleHistory(v, o, f, to), new Promise<null>(r => setTimeout(() => r(null), 8000))]));
      const missing = monthCells(agreementMonths(a.valid_from, a.valid_to, t), u.rows, t, chaseDay).filter(c => c.state === 'MISSING');
      if (missing.length) out.push({ id: Number(a.id), agreementNo: a.agreement_no, title: a.title, supplierNumber: a.supplier_number, supplierName: a.supplier_name,
        ouName: a.ou_name, ownerName: a.owner_name, monthlyAmount: a.monthly_amount != null ? Number(a.monthly_amount) : null, months: missing.map(m => m.period) });
    }
    return { chaseDay, rows: out };
  });

  // supplier name for the form
  app.get('/api/agreements-supplier/:n', { preHandler: requireUser(...FIN) }, async (req) => ({ name: await supplierName(pool, String((req.params as any).n)) }));
}
