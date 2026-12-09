// Rest of the non-PO scope (Mitesh 22-Nov): recurring bills (point 15) and the month-end provision (I26).
import { ouName, ouNames } from '../lib/ou.js';
import { zeroSegmentErrors } from './gl.js';
import { pool, type Q } from '../db.js';
import { audit } from './audit.js';
import { sendMail } from './mail.js';
import { oracle, oracleConfigured } from './oracle.js';
import { versionIds } from './agreements.js';

const r2 = (n: number) => Math.round(n * 100) / 100;
const ym = (d: Date) => d.toISOString().slice(0, 7);

/** Recurring bills: on the set day of each month a bill is prepared from the schedule and goes to AP review; AP sends it to Oracle. */
export async function recurringTick(today = new Date()): Promise<number> {
  const ist = new Date(today.getTime() + 330 * 60_000);   // the portal runs on India time
  const period = ym(ist); const day = ist.getUTCDate(); const iso = ist.toISOString().slice(0, 10);
  const due = (await pool.query(`SELECT s.*, c.id AS case_id, c.legal_name FROM recurring_schedule s
                                   LEFT JOIN supplier_case c ON c.supplier_number = s.supplier_number AND c.status='ACTIVE'
                                  WHERE s.status='ACTIVE' AND s.valid_from <= $1 AND s.valid_to >= $1 AND s.day_of_month <= $2
                                    AND (s.last_period IS NULL OR s.last_period < $3)`, [iso, day, period])).rows;
  let n = 0;
  for (const s of due) {
    if (!s.case_id) { await audit(pool, { actorId: null, action: 'RECURRING_SKIPPED', entity: 'recurring_schedule', entityKey: String(s.id), newValue: { note: `Supplier ${s.supplier_number} is not on the portal` } }); continue; }
    const exists = (await pool.query(`SELECT 1 FROM invoice WHERE schedule_id=$1 AND period=$2 AND status NOT IN ('REJECTED','CANCELLED')`, [s.id, period])).rowCount;
    if (!exists) await makeRecurringBill(pool, s, period, `${period}-${String(s.day_of_month).padStart(2, '0')}`);
    await pool.query('UPDATE recurring_schedule SET last_period=$2 WHERE id=$1', [s.id, period]);
    n++;
  }
  return n;
}

export async function makeRecurringBill(db: Q, s: any, period: string, billDate: string) {
  const taxable = r2(Number(s.amount));
  const gst = s.reverse_charge || s.gst_type === 'NONE' ? 0 : r2(taxable * Number(s.gst_rate) / 100);
  const ref = String((await db.query(`SELECT next_ref('IN') AS r`)).rows[0].r);   // v45: IN + 8 digits
  const id = Number((await db.query(`INSERT INTO invoice(portal_ref, case_id, kind, doc_type, invoice_num, invoice_date, ou_location_id, org_id, reverse_charge, description,
        taxable_total, gst_total, invoice_total, status, vendor_site_id, schedule_id, period, agreement_id, checks, approval_chain)
      VALUES ($1,$2,'RECURRING',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'AP_REVIEW',$13,$14,$15,$16,$17,'[]') RETURNING id`,
    [ref, s.case_id, gst ? 'Tax Invoice' : 'Bill of Supply', `RB${s.id}-${period.replace('-', '')}`, billDate, s.ou_location_id, s.org_id, s.reverse_charge,
     `${s.description} ${period}`, taxable, gst, r2(taxable + gst), s.vendor_site_id, s.id, period, s.agreement_id,
     JSON.stringify([{ area: 'Recurring', check: 'Prepared from the schedule', result: 'PASS', message: `${s.description}, ${period}${s.reverse_charge ? ' (reverse charge: Dorf Ketal pays the GST)' : ''}`, owner: 'Finance' }])])).rows[0].id);
  await db.query(`INSERT INTO invoice_line(invoice_id, line_no, description, hsn_sac, qty, rate, taxable, gst_type, gst_rate, gst_amount, gl_account)
                  VALUES ($1,1,$2,$3,1,$4,$4,$5,$6,$7,$8)`,
    [id, `${s.description} ${period}`, s.hsn_sac, taxable, s.reverse_charge ? 'NONE' : s.gst_type, Number(s.gst_rate) || (s.reverse_charge ? 18 : 0), gst, s.gl_account]);
  await audit(db, { actorId: null, action: 'RECURRING_BILL_MADE', entity: 'invoice', entityKey: String(id), newValue: { schedule: s.id, period, amount: taxable } });
  const ap = (await db.query(`SELECT DISTINCT u.login_id FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code='AP_FINANCE'
                               WHERE u.status='ACTIVE' AND (g.org_id IS NULL OR g.org_id=$1)`, [s.org_id])).rows;
  for (const u of ap) await sendMail(db, u.login_id, `Recurring bill ready: ${s.description} ${period}`, `Recurring bill ${ref} (${s.legal_name ?? s.supplier_number}, ₹${(taxable + gst).toFixed(2)}) is in the AP review queue. Check it and send it to Oracle.`);
  return id;
}

/** Provision lines for a cut-off (prototype "Month-end provision"): non-PO bills of the month not booked in Oracle, plus months
 *  not billed on monthly agreements. Provision = taxable value (O24). The account is AP's coding, else the approval matrix row. */
export async function provisionLines(db: Q, cutOff: string) {
  const out: any[] = [];
  // Bills: only the accounts saved on the bill, line by line and part by part (Mitesh 24-Nov 11:16 – the provision never works
  // an account out itself). FINAL = finalised by AP; PROPOSED = the portal's proposal (used for now, 11:24); PENDING = no account.
  const bills = (await db.query(`SELECT i.*, c.supplier_number, c.legal_name FROM invoice i JOIN supplier_case c ON c.id=i.case_id
                                  WHERE i.kind IN ('NONPO','RECURRING') AND i.invoice_date <= $1 AND i.status NOT IN ('IN_ORACLE','REJECTED','CANCELLED')
                                  ORDER BY i.id`, [cutOff])).rows;
  for (const b of bills) {
    const sign = b.doc_type === 'Credit Note' ? -1 : 1;
    const lines = (await db.query('SELECT * FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no', [b.id])).rows;
    const common = { invoice_id: b.id, org_id: b.org_id, supplier_number: b.supplier_number, supplier_name: b.legal_name, document: b.invoice_num, doc_date: b.invoice_date, stage: b.status };
    for (const l of lines) {
      const dists = (await db.query('SELECT dist_no, amount, gl_account FROM invoice_line_dist WHERE line_id=$1 ORDER BY dist_no', [l.id])).rows;
      const status = l.gl_account ? l.acct_status : 'PENDING';
      if (dists.length > 1) for (const d of dists)
        out.push({ ...common, line_ref: `line ${l.line_no} part ${d.dist_no}`, account: d.gl_account, acct_status: status, amount: sign * Number(d.amount) });
      else out.push({ ...common, line_ref: `line ${l.line_no}`, account: l.gl_account ?? null, acct_status: status, amount: sign * Number(l.taxable) });
    }
  }
  // monthly agreements: months in the 3 before the cut-off with no bill of that agreement (prototype O27)
  const agrs = (await db.query(`SELECT a.*, a.valid_from::text AS vf, a.valid_to::text AS vt, c.legal_name FROM agreement a LEFT JOIN supplier_case c ON c.supplier_number=a.supplier_number
                                 WHERE a.status='ACTIVE' AND a.monthly_amount IS NOT NULL AND a.valid_from <= $1`, [cutOff])).rows;
  for (const a of agrs) {
    const m = (await db.query(`SELECT natural_account, product, client, cost_centre, location FROM approval_matrix WHERE status='ACTIVE' AND org_id=$1 AND supplier_number=$2 ORDER BY id LIMIT 1`, [a.org_id, a.supplier_number])).rows[0];
    const o = (await db.query(`SELECT company_segment, location_segment FROM ou_location WHERE org_id=$1 AND active ORDER BY id LIMIT 1`, [a.org_id])).rows[0];
    // months billed directly in Oracle (before go-live, or outside the portal) are not provisioned (Mitesh 24-Nov 15:47):
    // Oracle invoices of the supplier in the OU dated in the month (V01, read-only), as on the agreement page
    const ora = await oracleBilledMonths(db, a, cutOff);
    for (let k = 0; k < 3; k++) {
      const d = new Date(cutOff + 'T00:00:00Z'); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - k);
      const p = ym(d);
      if (p < a.vf.slice(0, 7) || (a.vt && p > a.vt.slice(0, 7))) continue;
      const billed = (await db.query(`SELECT 1 FROM invoice WHERE agreement_id=ANY($1::int[]) AND (period=$2 OR to_char(invoice_date,'YYYY-MM')=$2) AND status NOT IN ('REJECTED','CANCELLED')`, [await versionIds(db, Number(a.id)), p])).rowCount;
      if (billed || ora.months?.has(p)) continue;
      out.push({ agreement_id: a.id, period: p, org_id: a.org_id, supplier_number: a.supplier_number, supplier_name: a.legal_name ?? a.supplier_number,
        document: `Expected, not received (${a.agreement_no})`, doc_date: `${p}-01`, stage: ora.note ? `No invoice – ${ora.note}` : 'No invoice',
        // v43: the agreement's own account; else the supplier's matrix row as it is – no defaults filled in; incomplete = exception
        account: ((x: string | null) => x && zeroSegmentErrors(x).length === 0 ? x : null)(a.gl_account ? a.gl_account
          : m && o && m.product && m.product !== 'BY_PRODUCT' && m.client && m.cost_centre && m.location
          ? [o.company_segment, m.natural_account, m.product, m.client, m.cost_centre, m.location, '00', '0000', '000'].join('.') : null),
        acct_status: 'AGREEMENT', line_ref: 'monthly amount',
        amount: Number(a.monthly_amount) });
    }
  }
  return out;
}

/** Sends the finalised provision to GL_INTERFACE per OU (package v2.6 load_provision): Dr expense / Cr provision liability per line. */
export async function sendProvision(runId: number) {
  const run = (await pool.query('SELECT *, cut_off::text AS cut FROM provision_run WHERE id=$1', [runId])).rows[0];
  const lines = (await pool.query('SELECT * FROM provision_line WHERE run_id=$1 AND NOT removed ORDER BY org_id, id', [runId])).rows;
  const liab = (await pool.query(`SELECT value FROM setting WHERE key='provision_liability_account'`)).rows[0]?.value ?? {};
  const ledger = Number((await pool.query(`SELECT value FROM setting WHERE key='provision_ledger_id'`)).rows[0]?.value ?? 2042);
  const orgs = [...new Set(lines.map(l => l.org_id))];
  const missing = [...orgs.filter(o => !liab[String(o)]).map(o => `provision liability account for ${ouName(o)} (setting provision_liability_account)`),
                   ...lines.filter(l => !l.account).map(l => `account for ${l.supplier_name} ${l.document}`)];
  if (missing.length) throw Object.assign(new Error(`Set first: ${missing.join('; ')}`), { statusCode: 400 });
  if (!oracleConfigured()) throw Object.assign(new Error('Oracle connection is not configured'), { statusCode: 400 });
  const ora = await oracle();
  if (!ora.call) throw Object.assign(new Error('Oracle connection cannot run the package'), { statusCode: 400 });
  const cut: string = run.cut;
  const mon = new Date(cut + 'T00:00:00Z').toLocaleString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' });
  const groups: Record<string, number> = { ...(run.gl_groups ?? {}) };
  // v45 ITGC A3: the journal names the run reference and who finalised / approved it
  const nm = async (id: unknown) => id ? (await pool.query('SELECT full_name FROM app_user WHERE id=$1', [id])).rows[0]?.full_name ?? '' : '';
  const prep = await nm(run.finalised_by ?? run.prepared_by ?? run.created_by), appr = await nm(run.approved_by);
  const people = [prep && ` · by ${prep}`, appr && ` · appr ${appr}`].filter(Boolean).join('');
  for (const org of orgs) {
    if (groups[String(org)]) continue;                       // already sent for this OU
    const ls = lines.filter(l => l.org_id === org);
    const payload = { ledgerId: ledger, accountingDate: cut, batchName: `AP portal provision ${run.ref} ${org} ${mon}`, journalName: `AP portal provision ${run.ref} ${org} for the month of ${mon}${people}`.slice(0, 100),
      lines: ls.flatMap(l => {
        const desc = `${l.supplier_name ?? ''} ${l.document}`.slice(0, 240); const amt = r2(Number(l.amount));
        const ref = l.invoice_id ? `PRV-${l.invoice_id}` : `PRV-A${l.agreement_id}-${l.period}`;
        // a negative line (credit note) reverses the sides
        return [{ account: l.account, dr: amt > 0 ? amt : null, cr: amt < 0 ? -amt : null, description: desc, supplierNumber: l.supplier_number, ref },
                { account: liab[String(org)], dr: amt < 0 ? -amt : null, cr: amt > 0 ? amt : null, description: desc, supplierNumber: l.supplier_number, ref }];
      }) };
    const r = await ora.call(`BEGIN apps.xxdk_ap_portal_pkg.load_provision(p_portal_ref => :portal_ref, p_payload => :payload, p_group_id => :group_id, p_status => :status, p_message => :message); END;`,
      { portal_ref: `PRV-${cut}-${org}`, payload: JSON.stringify(payload) }, ['group_id', 'status', 'message']);
    await pool.query(`UPDATE provision_run SET log = log || $2::jsonb WHERE id=$1`, [runId, JSON.stringify([{ at: new Date().toISOString(), org, status: r.status, message: r.message }])]);
    if (r.status !== 'S') throw Object.assign(new Error(`${ouName(org)}: ${r.message}`), { statusCode: 400 });
    groups[String(org)] = Number(r.group_id);
    await pool.query('UPDATE provision_run SET gl_groups=$2 WHERE id=$1', [runId, JSON.stringify(groups)]);
  }
  await runJournalImport(runId, ora);
  return groups;
}

/** Submits Journal Import (package v2.7) for every OU group that has none yet. A failed submit is logged and
 *  left for "Run Journal Import again"; the GL_INTERFACE rows stay. The journal comes in unposted (GL posts). */
export async function runJournalImport(runId: number, oraIn?: Awaited<ReturnType<typeof oracle>>) {
  const run = (await pool.query('SELECT gl_groups, gl_requests FROM provision_run WHERE id=$1', [runId])).rows[0];
  const ora = oraIn ?? await oracle();
  if (!ora.call) throw Object.assign(new Error('Oracle connection cannot run the package'), { statusCode: 400 });
  const reqs: Record<string, number> = { ...(run.gl_requests ?? {}) };
  const failed: string[] = [];
  for (const [org, g] of Object.entries(run.gl_groups ?? {}) as [string, number][]) {
    if (reqs[org]) continue;
    const r = await ora.call(`BEGIN apps.xxdk_ap_portal_pkg.submit_journal_import(p_group_id => :group_id, p_request_id => :request_id, p_status => :status, p_message => :message); END;`,
      { group_id: Number(g) }, ['request_id', 'status', 'message']);
    await pool.query(`UPDATE provision_run SET log = log || $2::jsonb WHERE id=$1`,
      [runId, JSON.stringify([{ at: new Date().toISOString(), org: Number(org), status: r.status === 'S' ? 'S' : 'E', message: r.message }])]);
    if (r.status === 'S' && Number(r.request_id) > 0) reqs[org] = Number(r.request_id); else failed.push(`${ouName(org)}: ${r.message}`);
  }
  await pool.query('UPDATE provision_run SET gl_requests=$2 WHERE id=$1', [runId, JSON.stringify(reqs)]);
  return { requests: reqs, failed };
}

/** Months (YYYY-MM) in which Oracle has an invoice of the agreement's supplier in its OU, over the 3 months before the cut-off.
 *  months = null with a note when Oracle could not be checked (the line is still provisioned, and says so). */
export async function oracleBilledMonths(db: Q, a: any, cutOff: string): Promise<{ months: Set<string> | null; note: string | null }> {
  if (!oracleConfigured()) return { months: null, note: 'Oracle not checked (no connection on this server)' };
  const vendorId = Number((await db.query(`SELECT attrs->>'vendorId' v FROM lov_value WHERE set_code='oracle_supplier' AND code=$1`, [a.supplier_number])).rows[0]?.v ?? 0);
  if (!vendorId) return { months: null, note: 'Oracle not checked (supplier not in the Oracle list)' };
  const from = new Date(cutOff + 'T00:00:00Z'); from.setUTCDate(1); from.setUTCMonth(from.getUTCMonth() - 2);
  try {
    const rows = await Promise.race([(await oracle()).select(
      `SELECT DISTINCT TO_CHAR(invoice_date,'YYYY-MM') AS ym FROM apps.xxdk_ap_portal_inv_v
        WHERE vendor_id = :v AND org_id = :o AND cancelled_date IS NULL AND invoice_type_lookup_code NOT IN ('CREDIT','DEBIT','PREPAYMENT')
          AND invoice_date >= TO_DATE(:f,'YYYY-MM-DD') AND invoice_date <= TO_DATE(:t,'YYYY-MM-DD')`,
      { v: vendorId, o: Number(a.org_id), f: from.toISOString().slice(0, 10), t: cutOff }), new Promise<null>(r => setTimeout(() => r(null), 15000))]);
    if (rows === null) return { months: null, note: 'Oracle not checked (no answer in 15 s)' };
    return { months: new Set(rows.map(r => String(r.ym))), note: null };
  } catch (e) { return { months: null, note: `Oracle not checked (${(e as Error).message.slice(0, 80)})` }; }
}
