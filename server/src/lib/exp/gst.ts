// v48h employee expenses, stage 4 - GST credit (G4, agreed by Mitesh 17-Dec 13:28 "perfect"; TAX TEAM REVIEW OPEN - nothing here is final):
//  1. the claim goes to Oracle with the full amount as expense (no tax line on the employee's invoice);
//  2. expense lines with our GSTIN are matched with the uploaded GSTR-2B: merchant GSTIN + our GSTIN + bill number (also its last digits) +
//     GST amount; not found after gstWaitMonths -> stays cost; ITC not available in 2B -> cost;
//  3. once a month AP Finance prepares the list of matched bills whose claim is in Oracle, the Tax team approves it (never the preparer);
//  4. the portal makes ONE GL journal per unit through the standard Journal Import (package load_provision + submit_journal_import, as TC-GL-02):
//     debit input GST (per unit and tax, Masters › Expense GST accounts), credit the same expense account;
//  5. the approved list (Excel) goes to the GSTR-3B working - these credits are not in the OFI tax tables.
import ExcelJS from 'exceljs';
import type { Q } from '../../db.js';
import type { OracleSource } from '../oracle.js';
import { audit } from '../audit.js';
import { ouName } from '../ou.js';
import { normDocNum } from '../gstr2b.js';
import { accountFor, expCfg } from './master.js';
import { err } from './claims.js';

const r2 = (n: number) => Math.round(n * 100) / 100;
const ds = (d: any) => d == null ? null : d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);

/** Matches waiting expense lines (claims approved or later) with GSTR-2B rows. Returns how many changed. */
export async function matchGst(db: Q, now = new Date()): Promise<{ matched: number; noItc: number; cost: number }> {
  const cfg = await expCfg(db);
  const tol = Number((await db.query(`SELECT value FROM setting WHERE key='gstr2b'`)).rows[0]?.value?.amountTolerance ?? 1);
  const lines = (await db.query(`SELECT l.* FROM exp_line l JOIN exp_claim c ON c.id=l.claim_id WHERE l.gst_status='WAITING' AND c.status IN ('APPROVED','POSTING','IN_ORACLE','PAID')`)).rows;
  const res = { matched: 0, noItc: 0, cost: 0 };
  for (const l of lines) {
    const bn = normDocNum(l.bill_number ?? '');
    const tax = r2(Number(l.cgst ?? 0) + Number(l.sgst ?? 0) + Number(l.igst ?? 0));
    const cands = bn ? (await db.query(`SELECT * FROM gstr2b_row r WHERE upper(r.supplier_gstin)=upper($1) AND upper(r.dk_gstin)=upper($2) AND r.doc_type='INVOICE' AND r.amended_by IS NULL
                                           AND NOT EXISTS (SELECT 1 FROM exp_line x WHERE x.gst_row_id=r.id AND x.id<>$3)`, [l.merchant_gstin, l.dk_gstin, l.id])).rows : [];
    // exact number first, then the last digits (Krishna Continental "CO/2627/2262" is "2262" in 2B - 5c test)
    const exact = cands.find(r => r.doc_num_norm === bn);
    const tail = !exact ? cands.find(r => r.doc_num_norm.length >= 3 && (bn.endsWith(r.doc_num_norm) || r.doc_num_norm.endsWith(bn))) : null;
    const hit = exact ?? tail;
    const t2b = hit ? r2(Number(hit.igst) + Number(hit.cgst) + Number(hit.sgst)) : 0;
    if (hit && Math.abs(t2b - tax) <= Math.max(tol, 0.01)) {
      const st = hit.itc_available ? 'MATCHED' : 'NO_ITC';
      await db.query(`UPDATE exp_line SET gst_status=$2, gst_row_id=$3, gst_amount=$4 WHERE id=$1`, [l.id, st, hit.id, st === 'MATCHED' ? t2b : 0]);
      if (st === 'MATCHED') res.matched++; else res.noItc++;
      continue;
    }
    const limit = new Date(now); limit.setUTCMonth(limit.getUTCMonth() - cfg.gstWaitMonths);
    if (ds(l.expense_date)! < limit.toISOString().slice(0, 10)) { await db.query(`UPDATE exp_line SET gst_status='COST' WHERE id=$1`, [l.id]); res.cost++; }
  }
  return res;
}

/** Lines ready for the monthly list: matched, ITC available, claim already booked in Oracle. */
export async function readyLines(db: Q) {
  return (await db.query(`SELECT l.id, l.claim_id, c.ref AS claim_ref, c.org_id, c.employee_code, e.name AS employee_name, l.line_no, l.expense_date::text AS expense_date, l.merchant, l.merchant_gstin,
                                 l.bill_number, l.dk_gstin, l.taxable, l.cgst, l.sgst, l.igst, l.gst_amount, r.period AS period_2b, r.doc_num AS doc_2b, r.doc_date::text AS date_2b,
                                 r.igst AS igst_2b, r.cgst AS cgst_2b, r.sgst AS sgst_2b, t.account AS natural, l.split
                            FROM exp_line l JOIN exp_claim c ON c.id=l.claim_id JOIN employee e ON e.code=c.employee_code JOIN exp_type t ON t.code=l.type_code
                            LEFT JOIN gstr2b_row r ON r.id=l.gst_row_id
                           WHERE l.gst_status='MATCHED' AND l.gst_batch_id IS NULL AND c.status IN ('IN_ORACLE','PAID') ORDER BY c.org_id, c.ref, l.line_no`)).rows;
}

const hasRole = async (db: Q, userId: number, role: string) => (await db.query(`SELECT 1 FROM role_grant WHERE app_user_id=$1 AND role_code=$2 AND status='ACTIVE'`, [userId, role])).rowCount! > 0;

export async function prepareBatch(db: Q, period: string, by: number): Promise<number> {
  const cfg = await expCfg(db);
  if (!/^\d{4}-\d{2}$/.test(period)) throw err('Month as YYYY-MM');
  if (!(await hasRole(db, by, cfg.gstPrepareRole))) throw err('AP Finance prepares the monthly GST credit list', 403);
  if ((await db.query(`SELECT 1 FROM exp_gst_batch WHERE period=$1 AND status <> 'REJECTED'`, [period])).rowCount) throw err(`The list of ${period} exists already`);
  const ls = await readyLines(db);
  if (!ls.length) throw err('No matched bills waiting');
  const total = r2(ls.reduce((s, l) => s + Number(l.gst_amount ?? 0), 0));
  const id = Number((await db.query(`INSERT INTO exp_gst_batch(period, lines, total_gst, prepared_by) VALUES ($1,$2,$3,$4) RETURNING id`, [period, ls.length, total, by])).rows[0].id);
  await db.query(`UPDATE exp_line SET gst_status='IN_LIST', gst_batch_id=$2 WHERE id = ANY($1)`, [ls.map(l => Number(l.id)), id]);
  await audit(db, { actorId: by, action: 'EXP_GST_LIST_PREPARED', entity: 'exp_gst_batch', entityKey: String(id), newValue: { period, lines: ls.length, total } });
  return id;
}

export async function decideBatch(db: Q, id: number, by: number, ok: boolean, note: string): Promise<void> {
  const cfg = await expCfg(db);
  const b = (await db.query(`SELECT * FROM exp_gst_batch WHERE id=$1 FOR UPDATE`, [id])).rows[0];
  if (!b || b.status !== 'PREPARED') throw err('Nothing waiting');
  if (Number(b.prepared_by) === by) throw err('The preparer cannot approve the list', 403);
  if (!(await hasRole(db, by, cfg.gstApproveRole))) throw err('The Tax team approves the GST credit list', 403);
  if (!ok && String(note ?? '').trim().length < 3) throw err('Give the reason');
  await db.query(`UPDATE exp_gst_batch SET status=$2, approved_by=$3, approved_at=now(), decision_note=$4 WHERE id=$1`, [id, ok ? 'APPROVED' : 'REJECTED', by, note || null]);
  if (!ok) await db.query(`UPDATE exp_line SET gst_status='MATCHED', gst_batch_id=NULL WHERE gst_batch_id=$1`, [id]);
  await audit(db, { actorId: by, action: ok ? 'EXP_GST_LIST_APPROVED' : 'EXP_GST_LIST_REJECTED', entity: 'exp_gst_batch', entityKey: String(id), newValue: { note } });
}

/** Journal lines per unit: Dr input CGST / SGST / IGST (2B amounts), Cr the expense account of the line (the same account the claim debited). */
export async function journalLines(db: Q, batchId: number) {
  const lines = (await db.query(`SELECT l.*, c.ref AS claim_ref, c.org_id, c.employee_code, t.account AS natural, r.igst AS igst_2b, r.cgst AS cgst_2b, r.sgst AS sgst_2b
                                   FROM exp_line l JOIN exp_claim c ON c.id=l.claim_id JOIN exp_type t ON t.code=l.type_code LEFT JOIN gstr2b_row r ON r.id=l.gst_row_id
                                  WHERE l.gst_batch_id=$1 ORDER BY c.org_id, l.id`, [batchId])).rows;
  const accts = (await db.query(`SELECT org_id, tax, account FROM exp_gst_account WHERE status='ACTIVE'`)).rows;
  const byOrg = new Map<number, any[]>(); const missing = new Set<string>();
  for (const l of lines) {
    const emp = (await db.query(`SELECT * FROM employee WHERE code=$1`, [l.employee_code])).rows[0];
    const split: any[] = Array.isArray(l.split) ? l.split : [];
    const credit = accountFor(emp, l.natural, split[0] ?? null);
    const org = Number(l.org_id); const arr = byOrg.get(org) ?? [];
    const desc = `${l.claim_ref} ${l.merchant ?? ''} ${l.bill_number ?? ''}`.trim().slice(0, 240);
    for (const [tax, amt] of [['CGST', Number(l.cgst_2b ?? l.cgst ?? 0)], ['SGST', Number(l.sgst_2b ?? l.sgst ?? 0)], ['IGST', Number(l.igst_2b ?? l.igst ?? 0)]] as const) {
      if (!(amt > 0)) continue;
      const a = accts.find(x => Number(x.org_id) === org && x.tax === tax)?.account;
      if (!a) { missing.add(`${tax} input account of ${ouName(org)}`); continue; }
      arr.push({ account: a, dr: r2(amt), cr: null, description: desc, supplierNumber: l.employee_code, ref: `${l.claim_ref}-${l.line_no}` });
      arr.push({ account: credit, dr: null, cr: r2(amt), description: desc, supplierNumber: l.employee_code, ref: `${l.claim_ref}-${l.line_no}` });
    }
    byOrg.set(org, arr);
  }
  return { byOrg, missing: [...missing] };
}

/** One journal per unit through Journal Import (load_provision with category / purpose - package v4.2; then submit_journal_import). */
export async function journal(db: Q, ora: OracleSource, batchId: number, glDate: string, by: number): Promise<any[]> {
  const cfg = await expCfg(db);
  const b = (await db.query(`SELECT * FROM exp_gst_batch WHERE id=$1 FOR UPDATE`, [batchId])).rows[0];
  if (!b || !['APPROVED', 'ERROR', 'JOURNALING'].includes(b.status)) throw err('Only an approved list goes to GL');
  if (!ora.call) throw err('Oracle connection cannot run the package');
  const { byOrg, missing } = await journalLines(db, batchId);
  if (missing.length) throw err(`Set first (Masters › Expense GST accounts): ${missing.join('; ')}`);
  const ledger = Number((await db.query(`SELECT value FROM setting WHERE key='provision_ledger_id'`)).rows[0]?.value ?? 2042);
  const done: any[] = Array.isArray(b.journals) ? b.journals : [];
  await db.query(`UPDATE exp_gst_batch SET status='JOURNALING', gl_date=$2 WHERE id=$1`, [batchId, glDate]);
  for (const [org, lines] of byOrg) {
    if (done.some(j => j.orgId === org && j.requestId)) continue;
    const payload = { ledgerId: ledger, accountingDate: glDate, batchName: `AP portal employee GST credit ${b.ref} ${org}`, journalName: `Employee claims GST credit ${b.period} ${b.ref} ${org}`.slice(0, 100),
      category: cfg.gstJournalCategory, purpose: `AP portal employee claims GST credit ${b.period}`, lines };
    let j: any = { orgId: org, debit: r2(lines.reduce((s, l) => s + Number(l.dr ?? 0), 0)), credit: r2(lines.reduce((s, l) => s + Number(l.cr ?? 0), 0)) };
    const r = await ora.call(`BEGIN ${'apps.xxdk_ap_portal_pkg'}.load_provision(p_portal_ref => :portal_ref, p_payload => :payload, p_group_id => :group_id, p_status => :status, p_message => :message); END;`,
      { portal_ref: `${b.ref}-${org}`, payload: JSON.stringify(payload) }, ['group_id', 'status', 'message']);
    j = { ...j, groupId: r.group_id ? Number(r.group_id) : null, status: r.status, message: r.message };
    if (r.status === 'S') {
      const s = await ora.call(`BEGIN apps.xxdk_ap_portal_pkg.submit_journal_import(p_group_id => :group_id, p_request_id => :request_id, p_status => :status, p_message => :message); END;`,
        { group_id: Number(r.group_id) }, ['request_id', 'status', 'message']);
      j = { ...j, requestId: s.status === 'S' ? Number(s.request_id) : null, importMessage: s.message, status: s.status };
    }
    const k = done.findIndex(x => x.orgId === org); if (k >= 0) done[k] = j; else done.push(j);
    await db.query(`UPDATE exp_gst_batch SET journals=$2 WHERE id=$1`, [batchId, JSON.stringify(done)]);
  }
  const ok = [...byOrg.keys()].every(o => done.some(j => j.orgId === o && j.requestId));
  await db.query(`UPDATE exp_gst_batch SET status=$2, error=$3 WHERE id=$1`, [batchId, ok ? 'JOURNALED' : 'ERROR', ok ? null : done.filter(j => !j.requestId).map(j => `${ouName(j.orgId)}: ${j.importMessage ?? j.message}`).join('; ')]);
  if (ok) await db.query(`UPDATE exp_line SET gst_status='JOURNALED' WHERE gst_batch_id=$1`, [batchId]);
  await audit(db, { actorId: by, action: 'EXP_GST_JOURNAL', entity: 'exp_gst_batch', entityKey: String(batchId), newValue: { glDate, journals: done } });
  return done;
}

/** The approved list for the GSTR-3B working (Excel). */
export async function batchXlsx(db: Q, batchId: number): Promise<Buffer> {
  const b = (await db.query(`SELECT * FROM exp_gst_batch WHERE id=$1`, [batchId])).rows[0];
  const rows = (await db.query(`SELECT c.ref, c.org_id, e.code, e.name, l.line_no, l.expense_date::text AS d, l.merchant, l.merchant_gstin, l.bill_number, l.dk_gstin, l.taxable,
                                       r.period, r.doc_num, r.igst, r.cgst, r.sgst, l.gst_amount
                                  FROM exp_line l JOIN exp_claim c ON c.id=l.claim_id JOIN employee e ON e.code=c.employee_code LEFT JOIN gstr2b_row r ON r.id=l.gst_row_id
                                 WHERE l.gst_batch_id=$1 ORDER BY c.org_id, c.ref, l.line_no`, [batchId])).rows;
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet(`GST credit ${b.period}`);
  ws.addRow([`Employee claims GST credit ${b.period} – ${b.ref} – ${b.status} (tax team review; credits not in the OFI tax tables)`]);
  ws.addRow(['Claim', 'Unit', 'Employee code', 'Employee', 'Line', 'Bill date', 'Merchant', 'Merchant GSTIN', 'Bill number', 'Our GSTIN', 'Taxable', 'GSTR-2B period', '2B document', 'IGST', 'CGST', 'SGST', 'Credit']);
  for (const r of rows) ws.addRow([r.ref, ouName(r.org_id), r.code, r.name, r.line_no, r.d, r.merchant, r.merchant_gstin, r.bill_number, r.dk_gstin, Number(r.taxable ?? 0), r.period, r.doc_num,
    Number(r.igst ?? 0), Number(r.cgst ?? 0), Number(r.sgst ?? 0), Number(r.gst_amount ?? 0)]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
