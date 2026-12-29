// v48h employee expenses, stage 3: approved claim -> Payables Open Interface through XXDK_AP_PORTAL_PKG.load_invoice (package v4.2 accepts
// type EXPENSE REPORT; proved usable by the 1,248 Concur-file invoices of 3c), on the employee's supplier and pay site in the claim's unit,
// one line per expense (or per split row), account = natural account of the type + the employee's segments, invoice number = claim ref
// (unique - a second load is refused by Oracle and by the package). Employee advances go the same way as PREPAYMENT on 436201 (P15).
// The claim goes to Oracle in FULL; AP applies an open travel advance in the Invoice Workbench (5.99zzzl, as 3.60). No base-table writes.
import type { Q } from '../../db.js';
import type { OracleSource } from '../oracle.js';
import { ouName } from '../ou.js';
import { accountFor, expCfg, today } from './master.js';
import { advanceHint, expLog } from './claims.js';

const PKG = 'apps.xxdk_ap_portal_pkg';
const r2 = (n: number) => Math.round(n * 100) / 100;
const fail = (m: string) => Object.assign(new Error(m), { status: 400 });

/** Employee supplier and its OFFICE pay site in the unit (view V78, views v1.45 READ-ONLY). v48i (5.99zzzq, Mitesh 29-Dec 11:50):
 *  expense claims and advances always go to the OFFICE site - never to HOME / PROVISIONAL or another site. No active OFFICE pay site
 *  -> null with the sites found, so the document stops for AP / Master Data (no fallback). */
export const EXP_SITE = 'OFFICE';
export async function employeeSupplier(ora: OracleSource, code: string, orgId: number): Promise<{ vendorId: number; vendorSiteId: number; vendorNumber: string; siteCode: string } | null> {
  const r = await employeeSites(ora, code, orgId);
  return r.office;
}
export async function employeeSites(ora: OracleSource, code: string, orgId: number) {
  const rows = await ora.select(`SELECT vendor_id, vendor_site_id, segment1, vendor_site_code FROM apps.xxdk_ap_portal_emp_supplier_v
                                  WHERE employee_number = :code AND org_id = :o AND pay_site_flag = 'Y' AND NVL(site_inactive_date, SYSDATE + 1) > SYSDATE
                                    AND NVL(vendor_end_date, SYSDATE + 1) > SYSDATE ORDER BY vendor_site_id`, { code, o: orgId });
  const office = rows.filter(r => String(r.vendor_site_code ?? '').trim().toUpperCase() === EXP_SITE);
  const pick = office[0];
  return {
    office: pick ? { vendorId: Number(pick.vendor_id), vendorSiteId: Number(pick.vendor_site_id), vendorNumber: String(pick.segment1 ?? ''), siteCode: String(pick.vendor_site_code ?? '') } : null,
    others: rows.filter(r => !office.includes(r)).map(r => String(r.vendor_site_code ?? '').trim()),
    officeCount: office.length,
  };
}

/** Oracle lines of a claim: the paid (allowed) amount per expense line; a split line becomes one line per split row, rounding on the last. */
export async function claimLines(db: Q, claimId: number) {
  const c = (await db.query(`SELECT * FROM exp_claim WHERE id=$1`, [claimId])).rows[0];
  const emp = (await db.query(`SELECT * FROM employee WHERE code=$1`, [c.employee_code])).rows[0];
  const lines = (await db.query(`SELECT l.*, t.account AS natural, t.name AS type_name FROM exp_line l JOIN exp_type t ON t.code=l.type_code WHERE l.claim_id=$1 AND l.allowed_amount > 0 ORDER BY l.line_no`, [claimId])).rows;
  const out: { no: number; amount: number; account: string; description: string; lineId: number }[] = [];
  for (const l of lines) {
    const amt = r2(Number(l.allowed_amount));
    const desc = `${l.type_name} ${String(l.expense_date instanceof Date ? l.expense_date.toISOString().slice(0, 10) : l.expense_date).slice(0, 10)} ${l.merchant ?? l.purpose ?? ''} ${l.bill_number ? `bill ${l.bill_number}` : ''}`.replace(/\s+/g, ' ').trim().slice(0, 230);
    const split: any[] = Array.isArray(l.split) ? l.split : [];
    if (split.length < 2) { const acct = accountFor(emp, l.natural, split[0] ?? null); out.push({ no: out.length + 1, amount: amt, account: acct, description: desc, lineId: Number(l.id) }); continue; }
    let given = 0;
    split.forEach((s, k) => {
      const a = k === split.length - 1 ? r2(amt - given) : r2(amt * Number(s.pct) / 100); given = r2(given + a);
      out.push({ no: out.length + 1, amount: a, account: accountFor(emp, l.natural, s), description: `${desc} (${s.pct}%)`.slice(0, 240), lineId: Number(l.id) });
    });
  }
  return { claim: c, emp, lines: out };
}

export async function claimPayload(db: Q, claimId: number, sup: { vendorId: number; vendorSiteId: number }) {
  const { claim: c, emp, lines } = await claimLines(db, claimId);
  if (!lines.length) throw fail('Nothing to pay on this claim');
  const total = r2(lines.reduce((s, l) => s + l.amount, 0));
  const who = async (id: unknown) => id ? (await db.query(`SELECT full_name FROM app_user WHERE id=$1`, [id])).rows[0]?.full_name ?? null : null;
  const appr = ((c.chain ?? []) as any[]).filter(s => s.status === 'APPROVED' && s.step !== 'AUDIT').map(s => s.byName).filter(Boolean).join(', ');
  const ref = [`Portal ${c.ref}`, `employee ${emp.name} (${emp.code})`, appr && `approved by ${appr}`, c.audited_by && `audited by ${await who(c.audited_by)}`].filter(Boolean).join('; ');
  const pm = (await db.query(`SELECT value FROM setting WHERE key='invoice_payment_method'`)).rows[0]?.value ?? null;
  return { orgId: Number(c.org_id), type: 'EXPENSE REPORT', invoiceNum: c.ref, invoiceDate: today(), glDate: today(), vendorId: sup.vendorId, vendorSiteId: sup.vendorSiteId,
    currency: 'INR', amount: total, description: `${c.ref} ${c.title ?? ''} ${emp.name}`.slice(0, 240), paymentMethod: pm, origInvoiceNum: null, origInvoiceDate: null,
    lines: lines.map(l => ({ no: l.no, amount: l.amount, account: l.account, description: l.description, organizationId: null, locationId: null, hsn: null, sac: null, blocked: 'N', taxes: [] })),
    externalDocRef: ref.slice(0, 240) };
}

/** Account of employee advances per unit (setting expense_advance_account, full 9-segment account of 436201 - filled from the pre-check at UAT). */
export async function advanceAccount(db: Q, orgId: number): Promise<string | null> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='expense_advance_account'`)).rows[0]?.value ?? {};
  return v[String(orgId)] ?? null;
}

async function call(ora: OracleSource, proc: string, binds: Record<string, unknown>, outs: string[]) {
  if (!ora.call) throw fail('Oracle connection cannot run the package');
  const args = [...Object.keys(binds), ...outs].map(k => `p_${k} => :${k}`).join(', ');
  return ora.call(`BEGIN ${PKG}.${proc}(${args}); END;`, binds, outs);
}
async function result(ora: OracleSource, ref: string) {
  if (!ora.call) throw fail('Oracle connection cannot run the package');
  const r = await ora.call(`BEGIN :res_clob := ${PKG}.invoice_result(p_portal_ref => :portal_ref); END;`, { portal_ref: ref }, ['res_clob']);
  return JSON.parse(r.res_clob || '{}') as { interfaceStatus?: string; rejections?: { level: string; line?: number; code: string }[]; invoiceId?: number; invoiceNum?: string; validationStatus?: string; openHolds?: { hold: string }[] };
}

type Doc = { table: 'exp_claim' | 'exp_advance'; id: number };
async function log(db: Q, d: Doc, step: string, status: string, message: string, requestId?: number | null) {
  await db.query(`UPDATE ${d.table} SET oracle_log = oracle_log || $2::jsonb, updated_at=now() WHERE id=$1`, [d.id, JSON.stringify([{ at: new Date().toISOString(), step, status, message: String(message).slice(0, 1500), requestId: requestId ?? null }])]);
  await expLog(db, { claimId: d.table === 'exp_claim' ? d.id : null, advanceId: d.table === 'exp_advance' ? d.id : null, step: `ORACLE ${step}`, status, message });
}

/** One step of the Oracle load of a claim or an advance (LOAD -> WAIT_IMPORT -> WAIT_VALIDATE -> IN_ORACLE). Errors stop with the reason
 *  on the document and a My work item (Retry after the fix). A missing employee supplier / site is a Master Data task. */
export async function stepDoc(db: Q, ora: OracleSource, d: Doc): Promise<string> {
  const x = (await db.query(`SELECT * FROM ${d.table} WHERE id=$1`, [d.id])).rows[0];
  if (!x || x.status !== 'POSTING') return x?.status;
  const step = x.oracle_step ?? 'LOAD';
  const go = (next: string, req: number | null = null) => db.query(`UPDATE ${d.table} SET oracle_step=$2, oracle_req=$3, updated_at=now() WHERE id=$1`, [d.id, next, req]);
  try {
    if (step === 'LOAD') {
      if (!(await db.query(`UPDATE ${d.table} SET oracle_step='LOADING' WHERE id=$1 AND status='POSTING' AND COALESCE(oracle_step,'LOAD')='LOAD' RETURNING id`, [d.id])).rowCount) return 'POSTING';
      const sites = await employeeSites(ora, x.employee_code, Number(x.org_id));
      const sup = sites.office;
      if (!sup) {
        await go('LOAD');
        const msg = sites.others.length
          ? `No OFFICE site – employee ${x.employee_code} has only pay site(s) ${sites.others.join(', ')} in ${ouName(x.org_id)}; expense payments go to the OFFICE site only – Master Data adds the OFFICE pay site in Oracle (My work), then Retry`
          : `No active employee supplier with an OFFICE pay site in ${ouName(x.org_id)} for employee ${x.employee_code} – Master Data creates it (My work), then Retry`;
        throw Object.assign(fail(msg), { supplier: true });
      }
      if (sites.officeCount > 1) await log(db, d, step, 'WARN', `${sites.officeCount} active OFFICE pay sites in Oracle – the first (site id ${sup.vendorSiteId}) is used`);
      await db.query(`UPDATE ${d.table} SET vendor_id=$2, vendor_site_id=$3, invoice_num=$4 WHERE id=$1`, [d.id, sup.vendorId, sup.vendorSiteId, x.ref]);
      let payload: any;
      if (d.table === 'exp_claim') payload = await claimPayload(db, d.id, sup);
      else {
        const acct = await advanceAccount(db, Number(x.org_id));
        if (!acct) { await go('LOAD'); throw fail(`Set the employee advance account of ${ouName(x.org_id)} (Masters › Settings › expense_advance_account, natural account ${(await expCfg(db)).advanceAccount})`); }
        payload = { orgId: Number(x.org_id), type: 'PREPAYMENT', invoiceNum: x.ref, invoiceDate: today(), glDate: today(), vendorId: sup.vendorId, vendorSiteId: sup.vendorSiteId, currency: 'INR',
          amount: Number(x.amount), description: `${x.ref} ${x.kind === 'ROTATING' ? 'Rotating' : 'Travel'} advance ${x.purpose}`.slice(0, 240), paymentMethod: null, origInvoiceNum: null, origInvoiceDate: null,
          lines: [{ no: 1, amount: Number(x.amount), account: acct, description: `${x.kind} advance ${x.purpose}`.slice(0, 240), organizationId: null, locationId: null, hsn: null, sac: null, blocked: 'N', taxes: [] }],
          externalDocRef: `Portal ${x.ref}; employee ${x.employee_code}; HOD approved; released by AP`.slice(0, 240) };
      }
      const r = await call(ora, 'load_invoice', { portal_ref: x.ref, payload: JSON.stringify(payload) }, ['request_id', 'status', 'message']);
      if (r.status !== 'S') { await go('LOAD'); throw fail(`load_invoice: ${r.message ?? 'failed'}`); }
      await log(db, d, step, 'OK', r.message, Number(r.request_id));
      await go('WAIT_IMPORT', Number(r.request_id));
    } else if (step === 'WAIT_IMPORT' || step === 'WAIT_VALIDATE') {
      const st = await call(ora, 'request_status', { request_id: Number(x.oracle_req) }, ['phase', 'status', 'completion_text']);
      if (st.phase !== 'C') return 'POSTING';
      if (!['C', 'G'].includes(st.status)) throw fail(`The Oracle request ended with status ${st.status}: ${st.completion_text ?? ''}`);
      const res = await result(ora, x.ref);
      if (step === 'WAIT_IMPORT') {
        if (res.interfaceStatus !== 'PROCESSED' || !res.invoiceId) {
          await go('LOAD');
          throw fail(`Payables import: ${res.interfaceStatus ?? 'no row'} (${(res.rejections ?? []).map(z => `${z.level === 'LINE' ? `line ${z.line}: ` : ''}${z.code}`).join(', ')})`);
        }
        await db.query(`UPDATE ${d.table} SET oracle_invoice_id=$2 WHERE id=$1`, [d.id, res.invoiceId]);
        await log(db, d, step, 'OK', `Invoice ${res.invoiceNum} created in Oracle`, Number(x.oracle_req));
        const v = await call(ora, 'submit_invoice_validation', { portal_ref: x.ref }, ['request_id', 'status', 'message']);
        if (v.status !== 'S') throw fail(`Validation not submitted: ${v.message}`);
        await log(db, d, 'VALIDATE', 'OK', v.message, Number(v.request_id));
        await go('WAIT_VALIDATE', Number(v.request_id));
      } else {
        const holds = (res.openHolds ?? []).map(h => h.hold).join(', ');
        await db.query(`UPDATE ${d.table} SET status='IN_ORACLE', oracle_step='DONE', error=$2, updated_at=now() WHERE id=$1`, [d.id, holds ? `In Oracle with holds: ${holds}` : null]);
        await log(db, d, step, holds ? 'WARN' : 'OK', `Validated${holds ? ` – holds: ${holds}` : ''}`);
        if (d.table === 'exp_claim') {
          const hint = await advanceHint(db, x);
          if (hint.length) await db.query(`UPDATE exp_claim SET advance_hint=$2 WHERE id=$1`, [d.id, JSON.stringify(hint)]);
        }
        return 'IN_ORACLE';
      }
    }
    return 'POSTING';
  } catch (e) {
    const m = (e as Error).message;
    await db.query(`UPDATE ${d.table} SET status='ERROR', error=$2, updated_at=now() WHERE id=$1`, [d.id, m.slice(0, 2000)]);
    await log(db, d, step, 'ERROR', m);
    return 'ERROR';
  }
}

/** Retry after the fix (AP Finance): back to the step that failed (LOAD unless the invoice exists). */
export async function retry(db: Q, d: Doc, by: number): Promise<void> {
  const x = (await db.query(`SELECT * FROM ${d.table} WHERE id=$1 FOR UPDATE`, [d.id])).rows[0];
  if (!x || x.status !== 'ERROR') throw fail('Only a document Oracle refused can be sent again');
  await db.query(`UPDATE ${d.table} SET status='POSTING', oracle_step=CASE WHEN oracle_invoice_id IS NOT NULL THEN 'WAIT_VALIDATE' ELSE 'LOAD' END, error=NULL, updated_at=now() WHERE id=$1`, [d.id]);
  await log(db, d, 'RETRY', 'OK', 'Sent again by AP Finance');
  void by;
}

/** Paid status and UTR from the Oracle copy (ora_invoice / ora_payment). */
export async function paidReadBack(db: Q): Promise<number> {
  let n = 0;
  for (const t of ['exp_claim', 'exp_advance'] as const) {
    const rows = (await db.query(`SELECT d.id, p.check_date, p.payment_voucher, p.check_number, p.utr, i.amount_paid, i.payment_status_flag
                                    FROM ${t} d JOIN ora_invoice i ON i.invoice_id=d.oracle_invoice_id
                                    LEFT JOIN LATERAL (SELECT * FROM ora_payment p WHERE p.invoice_id=i.invoice_id AND p.void_date IS NULL ORDER BY p.check_date DESC LIMIT 1) p ON true
                                   WHERE d.status='IN_ORACLE' AND i.payment_status_flag='Y'`)).rows;
    for (const r of rows) {
      if (t === 'exp_claim') await db.query(`UPDATE exp_claim SET status='PAID', paid_at=$2, payment_ref=$3, utr=$4, paid_amount=$5, updated_at=now() WHERE id=$1`, [r.id, r.check_date, r.payment_voucher ?? r.check_number, r.utr, r.amount_paid]);
      else await db.query(`UPDATE exp_advance SET status='PAID', updated_at=now() WHERE id=$1`, [r.id]);
      await expLog(db, { claimId: t === 'exp_claim' ? Number(r.id) : null, advanceId: t === 'exp_advance' ? Number(r.id) : null, step: 'PAID', status: 'OK', message: `Paid ${r.check_date ? String(r.check_date).slice(0, 10) : ''} ${r.utr ? `UTR ${r.utr}` : ''}`.trim() });
      n++;
    }
  }
  return n;
}
