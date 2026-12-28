// Release 2 part 1: what the portal reads from Oracle and keeps as copies (TSD s.7).
// All Oracle access is SELECT on the XXDK_AP_PORTAL_* views (Queries\DK_AP_Portal_Oracle_Views_v1.24.sql).
import { ouName, ouNames } from '../lib/ou.js';
import { pool, settingNum, tx } from '../db.js';
import { audit } from './audit.js';
import { oracle, type Row } from './oracle.js';
import { applyProductAllowed, loadCvr } from './gl.js';

export type JobName = 'LOV' | 'STATUS' | 'UTR';
export type JobResult = { rowsRead: number; detail: Record<string, unknown> };

// ---------------------------------------------------------------- job runner

/** Runs one job, records it in ora_sync_run, never runs the same job twice at once. */
export async function runJob(job: JobName, startedBy: number | null = null, at?: Date): Promise<{ id: number; status: string; error?: string } & Partial<JobResult>> {
  const running = await pool.query(
    `SELECT id FROM ora_sync_run WHERE job=$1 AND status='RUNNING' AND started_at > now() - interval '30 minutes'`, [job]);
  if (running.rowCount) return { id: Number(running.rows[0].id), status: 'ALREADY_RUNNING' };
  const id = Number((await pool.query(
    `INSERT INTO ora_sync_run(job, started_by, started_at) VALUES ($1,$2,COALESCE($3::timestamptz, now())) RETURNING id`,
    [job, startedBy, at ?? null])).rows[0].id);   // the scheduler records its own clock, so "already ran today" uses one clock
  try {
    const r = job === 'LOV' ? await refreshLov() : job === 'UTR' ? await syncUtr() : await syncStatus();
    await pool.query(`UPDATE ora_sync_run SET status='OK', finished_at=now(), rows_read=$2, detail=$3 WHERE id=$1`,
      [id, r.rowsRead, JSON.stringify(r.detail)]);
    if (startedBy) await audit(pool, { actorId: startedBy, action: 'ORACLE_SYNC_RUN', entity: 'ora_sync_run', entityKey: String(id), newValue: { job, ...r } });
    return { id, status: 'OK', ...r };
  } catch (e) {
    const msg = String((e as Error).message ?? e).slice(0, 1000);
    await pool.query(`UPDATE ora_sync_run SET status='FAILED', finished_at=now(), error=$2 WHERE id=$1`, [id, msg]);
    return { id, status: 'FAILED', error: msg };
  }
}

/** Called every minute by the server: starts the jobs that are due. */
export async function runDueJobs(now = new Date()): Promise<JobName[]> {
  const started: JobName[] = [];
  const last = async (job: JobName) => (await pool.query(
    `SELECT max(started_at) AS t FROM ora_sync_run WHERE job=$1`, [job])).rows[0].t as Date | null;
  const every = await settingNum(pool, 'oracle_status_minutes');
  const ls = await last('STATUS');
  if (!ls || now.getTime() - ls.getTime() >= every * 60_000) { started.push('STATUS'); await runJob('STATUS', null, now); }
  const hour = await settingNum(pool, 'oracle_lov_hour');
  const ll = await last('LOV');
  const today = new Date(now); today.setHours(hour, 0, 0, 0);
  if (now >= today && (!ll || ll < today)) { started.push('LOV'); await runJob('LOV', null, now); }
  // UTR once a day, after the morning bank statement load and reconciliation (Mitesh 19-Nov)
  const uh = await settingNum(pool, 'oracle_utr_hour');
  const lu = await last('UTR');
  const utrTime = new Date(now); utrTime.setHours(uh, 0, 0, 0);
  if (now >= utrTime && (!lu || lu < utrTime)) { started.push('UTR'); await runJob('UTR', null, now); }
  return started;
}

// ---------------------------------------------------------------- lists of values (nightly)

// DKCI Ledger value sets -> portal list codes (same codes as the G1 seed, so masters keep working)
export const GL_SETS: Record<string, string> = {
  DK_COMPANY: 'gl_company', DK_ACCOUNT: 'gl_account', DK_PRODUCT: 'gl_product', DK_CLIENT: 'gl_client',
  DK_COST_CENTER: 'gl_cost_centre', DK_LOCATION: 'gl_location', DK_INTERCOMPANY: 'gl_intercompany',
  DK_FUTURE1: 'gl_future1', DK_FUTURE2: 'gl_future2',
};
const listCode = (name: string) => 'ora_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

export async function refreshLov(): Promise<JobResult> {
  const ora = await oracle();
  const sets = new Map<string, { code: string; meaning: string; attrs: Record<string, unknown>; parent?: string | null }[]>();
  const add = (set: string, code: string, meaning: string, attrs: Record<string, unknown> = {}, parent: string | null = null) => {
    if (!sets.has(set)) sets.set(set, []);
    sets.get(set)!.push({ code, meaning: meaning || code, attrs, parent });
  };

  // V14 GL segment values: enabled, not a parent (summary), posting allowed, in date
  const gl = await ora.select(
    `SELECT value_set, value, description, summary_flag, compiled_value_attributes
       FROM apps.xxdk_ap_portal_gl_v
      WHERE enabled_flag = 'Y'
        AND TRUNC(SYSDATE) BETWEEN NVL(start_date_active, TRUNC(SYSDATE)) AND NVL(end_date_active, TRUNC(SYSDATE))`);
  for (const r of gl) {
    const set = GL_SETS[r.value_set];
    if (!set || r.summary_flag === 'Y') continue;
    const posting = String(r.compiled_value_attributes ?? '').split(/\r?\n/)[1];
    if (posting === 'N') continue;
    add(set, String(r.value), r.description ?? '');
  }

  // V20 Oracle lists (vendor type, pay group, terms, payment methods, currencies, hold codes, MSME lists ...)
  const lk = await ora.select(
    `SELECT list_name, code, meaning, description
       FROM apps.xxdk_ap_portal_lookup_v
      WHERE enabled_flag = 'Y'
        AND TRUNC(SYSDATE) BETWEEN NVL(start_date_active, TRUNC(SYSDATE)) AND NVL(end_date_active, TRUNC(SYSDATE))`);
  for (const r of lk) add(listCode(r.list_name), String(r.code), r.meaning ?? '', r.description ? { description: r.description } : {});

  // V18 TDS taxes -> the DK-only "TDS section" list (prototype: "nature → tax", filtered by the constitution's
  // vendor type in the tax name). Blocked taxes 21688 / 23038 and ended taxes are left out (D15, D23).
  const tds = await ora.select(
    `SELECT tax_name, MAX(section_code) AS section_code, MAX(tax_descr) AS tax_descr, MAX(tax_rate) AS tax_rate
       FROM apps.xxdk_ap_portal_tds_v
      WHERE blocked_flag = 'N' AND (end_date IS NULL OR end_date > SYSDATE) GROUP BY tax_name`);
  for (const r of tds) {
    const type = /-(Company|Individual|Hindu Undivided Family|Other Persons|No PAN)\b/i.exec(String(r.tax_name))?.[1] ?? 'All';
    add('ora_tds', String(r.tax_name), String(r.tax_name), { section: r.section_code, nature: r.tax_descr ?? r.section_code, rate: r.tax_rate, type });
  }

  // V25 India cities by state (views v1.25; Mitesh 21-Nov): parent = GST state code. Until V25 exists the
  // city list keeps its previous values (the City field is free text when a state has no list).
  let cities: Record<string, any>[] = [];
  const detail: Record<string, unknown> = {};
  try {
    cities = await ora.select(`SELECT state_name, city_name, city_geography_id FROM apps.xxdk_ap_portal_city_v`);
    for (const r of cities) {
      const st = gstStateOf(String(r.state_name));
      if (st) add('city', String(r.city_geography_id), String(r.city_name), { state: r.state_name }, st);
    }
  } catch (e) { detail.city_list = `not read: ${(e as Error).message.slice(0, 120)}`; }
  // V16 purchase GST rates per OU for portal invoices (Release 3; INV_PRECHECK IV7 / IV7b): code = org:tax_rate_id
  let gst: Record<string, any>[] = [];
  try {
    gst = await ora.select(
      `SELECT DISTINCT org_id, tax_type_code, NVL(self_assessed_flag, 'N') AS self_assessed_flag, tax_rate_id, tax_rate_code, tax_rate_percentage
         FROM apps.xxdk_ap_portal_tax_v
        WHERE regime_code = 'GST India' AND tax_rate_percentage IS NOT NULL AND tax_rate_code LIKE 'P %'
          AND REPLACE(tax_type_code, 'RCM ', '') IN ('CGST', 'SGST', 'UTGST', 'IGST')
          AND NVL(rate_to, SYSDATE + 1) > SYSDATE`);
    for (const r of gst) {
      const type = String(r.tax_type_code).replace(/^RCM /, '');
      add('gst_rate', `${r.org_id}:${r.tax_rate_id}`, String(r.tax_rate_code),
        { orgId: Number(r.org_id), taxRateId: Number(r.tax_rate_id), type, pct: Number(r.tax_rate_percentage), rcm: r.self_assessed_flag === 'Y' }, String(r.org_id));
    }
  } catch (e) { detail.gst_rates = `not read: ${(e as Error).message.slice(0, 120)}`; }
  // V28 cross-validation rules of the chart of accounts (views v1.27): the portal checks every account against them
  try {
    const cvr = await ora.select(`SELECT rule_name, error_message, include_exclude, segments_low, segments_high, start_date_active, end_date_active
                                    FROM apps.xxdk_ap_portal_cvr_v`);
    if (cvr.length) await tx(async db => {
      await db.query(`DELETE FROM gl_cvr`);
      for (const r of cvr) await db.query(`INSERT INTO gl_cvr(rule_name, message, ie, low, high, start_date, end_date, source) VALUES ($1,$2,$3,$4,$5,$6,$7,'ORACLE')`,
        [r.rule_name, r.error_message, r.include_exclude, r.segments_low, r.segments_high, r.start_date_active ?? null, r.end_date_active ?? null]);
    });
    await loadCvr(pool, true);
    detail.cvr_lines = cvr.length;
  } catch (e) { detail.cvr = `not read (seed kept): ${(e as Error).message.slice(0, 120)}`; }
  // V11 suppliers and their sites (Mitesh 23-Nov: matrix / agreements / recurring pick the supplier, never typed)
  let sup: Record<string, any>[] = [];
  try {
    sup = await ora.select(
      `SELECT DISTINCT supplier_number, vendor_name, vendor_id, vendor_site_id, vendor_site_code, org_id, tds_section, hold_all_payments_flag, enabled_flag,
              TO_CHAR(end_date_active, 'YYYY-MM-DD') AS end_date_active
         FROM apps.xxdk_ap_portal_sup_v
        WHERE (inactive_date IS NULL OR inactive_date > SYSDATE) AND org_id IN (722, 102, 1193, 1499, 1801)`);
    for (const r of sup) {
      // v48f (tracker row 8): supplier inactive (enabled / end date) and site "Hold all payments" kept for the blocked-supplier pop-up
      add('oracle_supplier', String(r.supplier_number), String(r.vendor_name), { vendorId: Number(r.vendor_id), enabled: r.enabled_flag ?? 'Y', endDate: r.end_date_active ?? null });
      add('oracle_site', String(r.vendor_site_id), `${r.vendor_site_code} · ${ouName(r.org_id)}`,
        { orgId: Number(r.org_id), siteCode: r.vendor_site_code, tds: r.tds_section ?? null, supplierNumber: String(r.supplier_number), vendorSiteId: Number(r.vendor_site_id),
          holdAll: r.hold_all_payments_flag === 'Y' ? 'Y' : 'N' }, String(r.supplier_number));
    }
    // supplier-level "Hold all payments" (views v1.40, V61); skipped until the view exists
    try {
      const held = await ora.select(`SELECT supplier_number FROM apps.xxdk_ap_portal_sup_hold_v WHERE hold_all_payments_flag = 'Y' OR NVL(enabled_flag,'Y') = 'N' OR end_date_active <= SYSDATE`);
      const set = new Set(held.map(h => String(h.supplier_number)));
      for (const row of sets.get('oracle_supplier') ?? []) if (set.has(row.code)) row.attrs = { ...(row.attrs ?? {}), holdAll: 'Y' };
      detail.held_suppliers = held.length;
    } catch (e) { detail.held_suppliers = `views v1.40 not run: ${(e as Error).message.slice(0, 80)}`; }
  } catch (e) { detail.suppliers = `not read: ${(e as Error).message.slice(0, 120)}`; }
  // v46i (3.41 pt 5, 3.42 pt 4): PIN code and town of each Dorf Ketal location (V49, views v1.34) - the reader matches the bill-to address
  try {
    const locIds = (await pool.query(`SELECT DISTINCT location_id FROM ou_location WHERE location_id IS NOT NULL`)).rows.map(x => Number(x.location_id));
    if (locIds.length) {
      const addr = await ora.select(`SELECT location_id, address_line_1, address_line_2, town_or_city, postal_code FROM apps.xxdk_ap_portal_location_v
                                      WHERE location_id IN (${locIds.map((_, i) => `:l${i}`).join(',')})`, Object.fromEntries(locIds.map((v, i) => [`l${i}`, v])));
      for (const a of addr) await pool.query(`UPDATE ou_location SET postal_code=$2, town=$3, address=$4 WHERE location_id=$1`,
        [Number(a.location_id), a.postal_code ? String(a.postal_code).replace(/\s/g, '') : null, a.town_or_city ?? null, [a.address_line_1, a.address_line_2].filter(Boolean).join(', ') || null]);
      detail.location_addresses = addr.length;
    }
  } catch (e) { detail.location_addresses = `not read: ${(e as Error).message.slice(0, 120)}`; }
  const kept: string[] = [];
  for (const [set, rows] of sets) {
    const unique = [...new Map(rows.map(r => [r.code, r])).values()];
    const source = GL_SETS_VALUES.has(set) ? 'Oracle EBS XXDK_AP_PORTAL_GL_V (nightly)' : 'Oracle EBS XXDK_AP_PORTAL_LOOKUP_V (nightly)';
    await tx(async c => {
      await c.query('DELETE FROM lov_value WHERE set_code=$1', [set]);
      await c.query(`INSERT INTO lov_value(set_code, code, meaning, parent, attrs, source)
                     SELECT $1, x.code, x.meaning, x.parent, COALESCE(x.attrs,'{}'::jsonb), $2
                       FROM jsonb_to_recordset($3::jsonb) AS x(code text, meaning text, attrs jsonb, parent text)`,
        [set, source, JSON.stringify(unique)]);
    });
    detail[set] = unique.length;
  }
  // Product list limited to the products in use (setting gl_product_allowed, Mitesh 24-Nov); others stay loaded, disabled
  await applyProductAllowed(pool);
  // a list Oracle returned nothing for keeps its previous values (never empty a list by accident)
  for (const set of Object.values(GL_SETS)) if (!sets.has(set)) kept.push(set);
  if (kept.length) detail.kept_previous_values = kept;
  return { rowsRead: gl.length + lk.length + tds.length + cities.length + gst.length + sup.length, detail };
}
const GL_SETS_VALUES = new Set(Object.values(GL_SETS));

/** Oracle geography state name -> GST state code (names as in HZ_GEOGRAPHIES on EBS_TEST, 21-Nov). */
const GEO_STATE: Record<string, string> = {
  'JAMMU AND KASHMIR': '01', 'HIMACHAL PRADESH': '02', 'PUNJAB': '03', 'CHANDIGARH': '04', 'UTTARAKHAND': '05', 'UTTARANCHAL': '05', 'HARYANA': '06',
  'DELHI': '07', 'RAJASTHAN': '08', 'UTTAR PRADESH': '09', 'BIHAR': '10', 'SIKKIM': '11', 'ARUNACHAL PRADESH': '12', 'NAGALAND': '13', 'MANIPUR': '14',
  'MIZORAM': '15', 'TRIPURA': '16', 'MEGHALAYA': '17', 'ASSAM': '18', 'WEST BENGAL': '19', 'JHARKHAND': '20', 'ORISSA': '21', 'ODISHA': '21',
  'CHHATTISGARH': '22', 'MADHYA PRADESH': '23', 'GUJARAT': '24', 'DAMAN AND DIU': '26', 'DADRA AND NAGAR HAVELI': '26',
  'DADRA AND NAGAR HAVELI AND DAMAN AND DIU': '26', 'MAHARASHTRA': '27', 'KARNATAKA': '29', 'GOA': '30', 'LAKSHADWEEP': '31', 'KERALA': '32',
  'TAMIL NADU': '33', 'PONDICHERRY (PUDUCHERRY)': '34', 'PONDICHERRY': '34', 'PUDUCHERRY': '34', 'ANDAMAN & NICOBAR ISLANDS': '35',
  'ANDAMAN AND NICOBAR ISLANDS': '35', 'TELANGANA': '36', 'ANDHRA PRADESH': '37', 'LADAKH': '38',
};
export const gstStateOf = (name: string) => GEO_STATE[name.toUpperCase().replace(/\s+/g, ' ').trim()] ?? null;

// ---------------------------------------------------------------- status (every 30 minutes)

async function since(key: string): Promise<Date> {
  const r = await pool.query('SELECT watermark FROM ora_sync_state WHERE key=$1', [key]);
  if (r.rowCount) return new Date(new Date(r.rows[0].watermark).getTime() - 10 * 60_000);   // 10 minutes overlap
  const days = await settingNum(pool, 'oracle_first_load_days');
  return new Date(Date.now() - days * 86_400_000);
}
async function setWatermark(key: string, rows: Row[], col: string, fallback?: Date) {
  const max = rows.reduce<Date | null>((m, r) => r[col] && (!m || new Date(r[col]) > m) ? new Date(r[col]) : m, null) ?? fallback;
  if (!max) return;
  await pool.query(`INSERT INTO ora_sync_state(key, watermark) VALUES ($1,$2)
                    ON CONFLICT (key) DO UPDATE SET watermark = GREATEST(ora_sync_state.watermark, EXCLUDED.watermark), updated_at = now()`, [key, max]);
}
const day = (d: unknown) => d ? new Date(d as string).toISOString().slice(0, 10) : null;
const ts = (d: unknown) => d ? new Date(d as string).toISOString() : null;

async function upsert(table: string, key: string, cols: string[], rows: Record<string, unknown>[]) {
  for (let i = 0; i < rows.length; i += 1000) {
    const part = rows.slice(i, i + 1000);
    await pool.query(
      `INSERT INTO ${table}(${cols.join(',')}, synced_at)
       SELECT ${cols.map(c => 'x.' + c).join(',')}, now() FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb) x
       ON CONFLICT (${key}) DO UPDATE SET ${cols.filter(c => c !== key).map(c => `${c}=EXCLUDED.${c}`).join(',')}, synced_at=now()`,
      [JSON.stringify(part)]);
  }
}

export async function syncStatus(): Promise<JobResult> {
  const ora = await oracle();
  const started = new Date();

  // V01 invoices changed since the last read
  const invSince = await since('invoice');
  // DOC_SEQUENCE_VALUE comes with views v1.29; until V01 is re-created the read goes on without it
  const invSql = (voucher: boolean) => `SELECT invoice_id, org_id, invoice_num, invoice_date, invoice_type_lookup_code, vendor_id, vendor_site_id, source,
            invoice_currency_code, invoice_amount, amount_paid, amount_remaining, first_due_date, validation_status,
            payment_status_flag, schedule_hold_flag, cancelled_date, gl_date, creation_date, last_update_date${voucher ? ', doc_sequence_value' : ''}
       FROM apps.xxdk_ap_portal_inv_v
      WHERE last_update_date >= :since`;
  const inv = await ora.select(invSql(true), { since: invSince }).catch(e => /DOC_SEQUENCE_VALUE|ORA-00904/i.test(String(e?.message)) ? ora.select(invSql(false), { since: invSince }) : Promise.reject(e));
  await upsert('ora_invoice', 'invoice_id',
    ['invoice_id', 'org_id', 'invoice_num', 'invoice_date', 'invoice_type', 'vendor_id', 'vendor_site_id', 'source', 'currency',
     'invoice_amount', 'amount_paid', 'amount_remaining', 'first_due_date', 'validation_status', 'payment_status_flag',
     'schedule_hold_flag', 'cancelled_date', 'gl_date', 'ora_created', 'ora_updated', 'doc_sequence_value'],
    inv.map(r => ({
      invoice_id: r.invoice_id, org_id: r.org_id, invoice_num: r.invoice_num, invoice_date: day(r.invoice_date),
      invoice_type: r.invoice_type_lookup_code, vendor_id: r.vendor_id, vendor_site_id: r.vendor_site_id, source: r.source,
      currency: r.invoice_currency_code, invoice_amount: r.invoice_amount, amount_paid: r.amount_paid,
      amount_remaining: r.amount_remaining, first_due_date: day(r.first_due_date), validation_status: r.validation_status,
      payment_status_flag: r.payment_status_flag, schedule_hold_flag: r.schedule_hold_flag, cancelled_date: day(r.cancelled_date),
      gl_date: day(r.gl_date), ora_created: ts(r.creation_date), ora_updated: ts(r.last_update_date),
      doc_sequence_value: r.doc_sequence_value == null ? null : String(r.doc_sequence_value),
    })));
  await setWatermark('invoice', inv, 'last_update_date');

  // V02 holds changed since the last read
  const holdSince = await since('hold');
  const holds = await ora.select(
    `SELECT hold_id, invoice_id, org_id, hold_lookup_code, hold_reason, hold_date, release_lookup_code, release_reason,
            status_flag, last_update_date
       FROM apps.xxdk_ap_portal_hold_v
      WHERE last_update_date >= :since`, { since: holdSince });
  await upsert('ora_hold', 'hold_id',
    ['hold_id', 'invoice_id', 'org_id', 'hold_code', 'hold_reason', 'hold_date', 'release_code', 'release_reason', 'status_flag', 'ora_updated'],
    holds.map(r => ({
      hold_id: r.hold_id, invoice_id: r.invoice_id, org_id: r.org_id, hold_code: r.hold_lookup_code, hold_reason: r.hold_reason,
      hold_date: day(r.hold_date), release_code: r.release_lookup_code, release_reason: r.release_reason,
      status_flag: r.status_flag, ora_updated: ts(r.last_update_date),
    })));
  await setWatermark('hold', holds, 'last_update_date');

  // V03 payments made, accounted or voided since the last read (the view has no last-update date)
  const paySince = await since('payment');
  const pays = await ora.select(
    `SELECT invoice_payment_id, invoice_id, org_id, amount_paid, accounting_date, reversal_flag, check_id, check_number,
            payment_voucher, check_date, payment_method_code, status_lookup_code, void_date
       FROM apps.xxdk_ap_portal_pay_v
      WHERE check_date >= :since OR accounting_date >= :since OR void_date >= :since`, { since: paySince });
  await upsert('ora_payment', 'invoice_payment_id',
    ['invoice_payment_id', 'invoice_id', 'org_id', 'amount_paid', 'check_id', 'check_number', 'payment_voucher', 'check_date',
     'payment_method', 'status', 'void_date', 'reversal_flag'],
    pays.map(r => ({
      invoice_payment_id: r.invoice_payment_id, invoice_id: r.invoice_id, org_id: r.org_id, amount_paid: r.amount_paid,
      check_id: r.check_id, check_number: r.check_number == null ? null : String(r.check_number),
      payment_voucher: r.payment_voucher == null ? null : String(r.payment_voucher), check_date: day(r.check_date),
      payment_method: r.payment_method_code, status: r.status_lookup_code, void_date: day(r.void_date), reversal_flag: r.reversal_flag,
    })));
  await setWatermark('payment', [], 'x', started);

  // v47 (views v1.37): payment schedules (GST hold A1), prepayment applications and open prepayments (advances).
  // Until v1.37 is run in Oracle these reads are skipped and the job carries on.
  const v47 = await syncV47(ora).catch(e => ({ rows: 0, detail: { v47: `not read: ${String((e as Error).message).slice(0, 160)}` } as Record<string, unknown> }));

  return {
    rowsRead: inv.length + holds.length + pays.length + v47.rows,
    detail: { invoices: inv.length, holds: holds.length, payments: pays.length, ...v47.detail },
  };
}

/** v47: V54 payment schedules, V55 prepayment applications (changed since the last read), V56 open prepayments (all, small). */
export async function syncV47(ora: Awaited<ReturnType<typeof oracle>>): Promise<{ rows: number; detail: Record<string, unknown> }> {
  const detail: Record<string, unknown> = {}; let rows = 0;
  try {
    const s = await since('pay_sched');
    const ps = await ora.select(`SELECT invoice_id, payment_num, org_id, gross_amount, amount_remaining, hold_flag, due_date, payment_status_flag, last_update_date
                                   FROM apps.xxdk_ap_portal_pay_sched_v WHERE last_update_date >= :since`, { since: s });
    await upsert('ora_pay_sched', 'invoice_id, payment_num', ['invoice_id', 'payment_num', 'org_id', 'gross_amount', 'amount_remaining', 'hold_flag', 'due_date', 'payment_status_flag', 'ora_updated'],
      ps.map(r => ({ invoice_id: r.invoice_id, payment_num: r.payment_num, org_id: r.org_id, gross_amount: r.gross_amount, amount_remaining: r.amount_remaining,
        hold_flag: r.hold_flag, due_date: day(r.due_date), payment_status_flag: r.payment_status_flag, ora_updated: ts(r.last_update_date) })));
    await setWatermark('pay_sched', ps, 'last_update_date');
    detail.pay_schedules = ps.length; rows += ps.length;
  } catch (e) { detail.pay_schedules = `not read (views v1.37): ${String((e as Error).message).slice(0, 120)}`; }
  try {
    const s = await since('prepay_appl');
    const pa = await ora.select(`SELECT invoice_id, line_number, org_id, prepay_invoice_id, amount, cancelled_flag, creation_date, last_update_date
                                   FROM apps.xxdk_ap_portal_prepay_appl_v WHERE last_update_date >= :since`, { since: s });
    await upsert('ora_prepay_appl', 'invoice_id, line_number', ['invoice_id', 'line_number', 'org_id', 'prepay_invoice_id', 'amount', 'cancelled_flag', 'ora_created'],
      pa.map(r => ({ invoice_id: r.invoice_id, line_number: r.line_number, org_id: r.org_id, prepay_invoice_id: r.prepay_invoice_id, amount: r.amount,
        cancelled_flag: r.cancelled_flag, ora_created: ts(r.creation_date) })));
    await setWatermark('prepay_appl', pa, 'last_update_date');
    detail.prepay_applications = pa.length; rows += pa.length;
  } catch (e) { detail.prepay_applications = `not read (views v1.37): ${String((e as Error).message).slice(0, 120)}`; }
  // v47b (Decision Log 3.64): V56 is read in full (1 min 25 s on EBS_TEST), so at most every oracle_open_prepay_minutes (default 60)
  const opEvery = await settingNum(pool, 'oracle_open_prepay_minutes').catch(() => 60) || 60;
  const opLast = (await pool.query(`SELECT updated_at FROM ora_sync_state WHERE key='open_prepay'`)).rows[0]?.updated_at as Date | undefined;
  if (opLast && Date.now() - new Date(opLast).getTime() < opEvery * 60_000 - 60_000) detail.open_prepayments = `not due (every ${opEvery} minutes)`;
  else try {
    const op = await ora.select(`SELECT invoice_id, org_id, invoice_num, vendor_id, vendor_site_id, invoice_amount, amount_paid, gl_date, amount_left_to_apply, source
                                   FROM apps.xxdk_ap_portal_open_prepay_v WHERE org_id IN (722, 102, 1193, 1499, 1801)`);
    await tx(async c => {
      await c.query(`DELETE FROM ora_open_prepay`);
      if (op.length) await c.query(`INSERT INTO ora_open_prepay(invoice_id, org_id, invoice_num, vendor_id, vendor_site_id, invoice_amount, amount_paid, gl_date, left_to_apply, source)
        SELECT x.invoice_id, x.org_id, x.invoice_num, x.vendor_id, x.vendor_site_id, x.invoice_amount, x.amount_paid, x.gl_date, x.left_to_apply, x.source
          FROM jsonb_populate_recordset(NULL::ora_open_prepay, $1::jsonb) x`,
        [JSON.stringify(op.map(r => ({ invoice_id: r.invoice_id, org_id: r.org_id, invoice_num: String(r.invoice_num), vendor_id: r.vendor_id, vendor_site_id: r.vendor_site_id,
          invoice_amount: r.invoice_amount, amount_paid: r.amount_paid, gl_date: day(r.gl_date), left_to_apply: r.amount_left_to_apply, source: r.source })))]);
    });
    detail.open_prepayments = op.length; rows += op.length;
    await pool.query(`INSERT INTO ora_sync_state(key, watermark) VALUES ('open_prepay', now()) ON CONFLICT (key) DO UPDATE SET watermark = now(), updated_at = now()`);
  } catch (e) { detail.open_prepayments = `not read (views v1.37): ${String((e as Error).message).slice(0, 120)}`; }
  return { rows, detail };
}

/** V04 UTR, once a day: bank statements are loaded and reconciled in Oracle every morning
 *  (Mitesh 19-Nov), so payments of the last 60 days without a UTR are looked up after that. */
export async function syncUtr(): Promise<JobResult> {
  const ora = await oracle();
  const open = (await pool.query(
    `SELECT DISTINCT check_id FROM ora_payment WHERE utr IS NULL AND void_date IS NULL AND check_date >= current_date - 60`)).rows
    .map(r => Number(r.check_id));
  let utrFound = 0;
  for (let i = 0; i < open.length; i += 500) {
    const ids = open.slice(i, i + 500);
    const binds: Record<string, number> = {};
    ids.forEach((id, n) => { binds['c' + n] = id; });
    const utr = await ora.select(
      `SELECT check_id, utr, bank_value_date FROM apps.xxdk_ap_portal_utr_v
        WHERE utr IS NOT NULL AND check_id IN (${ids.map((_, n) => ':c' + n).join(',')})`, binds);
    for (const u of utr) {
      const r = await pool.query(`UPDATE ora_payment SET utr=$2, bank_value_date=$3 WHERE check_id=$1 AND utr IS NULL`,
        [u.check_id, u.utr, day(u.bank_value_date)]);
      utrFound += r.rowCount ?? 0;
    }
  }

  return { rowsRead: utrFound, detail: { payments_checked_for_utr: open.length, utr_found: utrFound } };
}

// ---------------------------------------------------------------- TDS match rule (D15, Decision Log 2.51-2.56)

export type TdsCheck = {
  status: 'OK' | 'MISMATCH' | 'NO_TDS_SECTION' | 'NO_VENDOR_TYPE' | 'NO_SETUP_FOR_VENDOR_TYPE' | 'NO_RATE_IN_FORCE' | 'AMBIGUOUS';
  canLoad: boolean;
  message: string;
  expected?: { section: string; rate: number; vendorType: string; setup: string; lowerDeduction: boolean; certificate: string | null; certificateFrom?: string | null; certificateTo?: string | null; upTo?: number | null };
};

const normSection = (s: unknown) => String(s ?? '').toUpperCase().replace(/[\s.]/g, '');

/** Pure rule: compares the invoice's TDS with what Oracle will apply for the site (V23 rows). */
export function evaluateTds(rows: Row[], inv: { section?: string | null; rate?: number | null; invoiceDate: string }): TdsCheck {
  if (!rows.length) {
    return inv.section
      ? { status: 'MISMATCH', canLoad: false, message: `The invoice has TDS ${inv.section}, but the Oracle supplier site has no TDS section. Book it to the supplier's site that carries this section, or ask Master Data to correct the site.` }
      : { status: 'NO_TDS_SECTION', canLoad: true, message: 'No TDS on this supplier site.' };
  }
  const st = rows[0].setup_status;
  if (st === 'NO_VENDOR_TYPE') return { status: st, canLoad: false, message: 'The supplier has no TDS vendor type in Oracle (Third Party Registrations, Reporting Codes). Master Data must set it before this invoice can be loaded.' };
  if (st === 'NO_SETUP_FOR_VENDOR_TYPE') return { status: st, canLoad: false, message: `Oracle has no TDS setup for ${rows[0].section_code} and vendor type ${rows[0].tds_vendor_type}. Tax / Master Data must correct the setup or the site.` };
  const d = inv.invoiceDate;
  const inForce = (r: Row) => (!r.certificate_from || day(r.certificate_from)! <= d) && (!r.certificate_to || day(r.certificate_to)! >= d);
  const lower = rows.filter(r => r.lower_deduction_flag === 'Y' && r.tds_rate != null && inForce(r));
  const chosen = lower.length ? lower : rows.filter(r => r.lower_deduction_flag !== 'Y' && r.tds_rate != null);
  if (!chosen.length) return { status: 'NO_RATE_IN_FORCE', canLoad: false, message: `Oracle's TDS setup for ${rows[0].section_code} has no rate in force. Tax / Master Data must correct the setup.` };
  const rates = [...new Set(chosen.map(r => Number(r.tds_rate)))];
  const c = chosen[0];
  const expected = {
    section: String(c.section_code), rate: rates[0], vendorType: String(c.tds_vendor_type), setup: String(c.threshold_setup_name),
    lowerDeduction: c.lower_deduction_flag === 'Y', certificate: c.certificate_number ?? null,
    certificateFrom: day(c.certificate_from) ?? null, certificateTo: day(c.certificate_to) ?? null,   // v47i (3.79 point 9)
    upTo: c.slab_to_amount != null ? Number(c.slab_to_amount) : null,   // v48f: cumulative limit of a lower-deduction certificate
  };
  if (rates.length > 1) return { status: 'AMBIGUOUS', canLoad: false, expected, message: `Oracle has more than one TDS rate in force for this site (${rates.join('%, ')}%). AP must check the setup before loading.` };
  if (inv.section == null && inv.rate == null) return { status: 'OK', canLoad: true, expected, message: `Oracle will apply ${expected.section} at ${expected.rate}%.` };
  const problems: string[] = [];
  if (normSection(inv.section) !== normSection(expected.section)) problems.push(`section ${inv.section ?? '(none)'} on the invoice, ${expected.section} on the Oracle site`);
  if (inv.rate == null || Math.abs(Number(inv.rate) - expected.rate) > 0.0001) problems.push(`rate ${inv.rate ?? '(none)'}% on the invoice, ${expected.rate}% in Oracle (${expected.setup})`);
  return problems.length
    ? { status: 'MISMATCH', canLoad: false, expected, message: `TDS does not match the Oracle supplier site: ${problems.join('; ')}. Correct the invoice, book it to the right site, or have Master Data correct the site.` }
    : { status: 'OK', canLoad: true, expected, message: `Matches Oracle: ${expected.section} at ${expected.rate}%.` };
}

export async function checkTds(vendorSiteId: number, inv: { section?: string | null; rate?: number | null; invoiceDate: string }): Promise<TdsCheck> {
  const ora = await oracle();
  const rows = await ora.select(
    `SELECT section_code, tds_vendor_type, setup_status, threshold_setup_name, lower_deduction_flag, certificate_number,
            certificate_from, certificate_to, threshold_type, slab_from_amount, tds_rate
       FROM apps.xxdk_ap_portal_tds_site_v
      WHERE vendor_site_id = :site`, { site: vendorSiteId });
  // v48f (tracker rows 30 / 31, views v1.40 V62): a lower-deduction set-up keeps its rate on the tax category of its cumulative
  // slab (JAI_AP_TDS_THHOLD_TYPES -> JAI_AP_TDS_THHOLD_TAXES -> JAI_TAX_CATEGORY_LINES -> tax rate), not on the slab table
  if (rows.some(r => r.lower_deduction_flag === 'Y' && r.tds_rate == null)) {
    try {
      const low = await ora.select(`SELECT section_code, threshold_hdr_id, certificate_number, certificate_from, certificate_to, threshold_type, slab_from_amount, slab_to_amount, tds_rate, tax_rate_code
                                      FROM apps.xxdk_ap_portal_tds_lower_v WHERE vendor_site_id = :site`, { site: vendorSiteId });
      for (const l of low) {
        const r = rows.find(x => x.lower_deduction_flag === 'Y' && x.tds_rate == null && (x.certificate_number ?? '') === (l.certificate_number ?? ''));
        if (r && l.tds_rate != null && (l.slab_from_amount == null || Number(l.slab_from_amount) <= 1)) Object.assign(r, { tds_rate: l.tds_rate, slab_to_amount: l.slab_to_amount, setup_status: 'OK', tax_rate_code: l.tax_rate_code });
      }
    } catch { /* views v1.40 not run yet: the company rate stays */ }
  }
  return evaluateTds(rows, inv);
}

