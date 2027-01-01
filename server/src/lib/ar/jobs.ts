// v48g AR jobs: take new T22 lines (G2), hourly payer retry (G2 / G3, 5.99zg), post approved receipts (G7), reconcile several-unit lines
// (G10), AutoReconciliation after posting, read back reconciled lines, monthly realisation report to EXIM (G14) and month-start
// outstanding statements for the AR team to review (G15).
import type { Q } from '../../db.js';
import { assignAll, type Assignment } from './salesRules.js';
import { oracle, oracleConfigured } from '../oracle.js';
import { brsOracle } from '../brs/oracleBrs.js';
import type { BrsOracle } from '../brs/engine.js';
import { sendMail } from '../mail.js';
import { REGARDS, dear, dmy, xlsxAttachment } from '../mailText.js';
import { roleUsers } from '../work.js';
import { arOracle, type ArOracle, type OutstandingRow } from './oracleAr.js';
import { arCfg, arLog, clearMulti, post, reconciled, suggest, takeT22 } from './engine.js';

let testAr: ArOracle | null = null; let testBrs: BrsOracle | null = null;
export function setArOracle(a: ArOracle | null, b: BrsOracle | null = null) { testAr = a; testBrs = b; }
export async function arOra(): Promise<ArOracle | null> { return testAr ?? (oracleConfigured() ? arOracle(await oracle()) : null); }
async function brsOra(): Promise<BrsOracle | null> { return testBrs ?? (oracleConfigured() ? brsOracle(await oracle()) : null); }
const ist = (d = new Date()) => new Date(d.getTime() + 330 * 60_000);

export async function arTick(db: Q, info: (m: string) => void = () => {}, now = new Date()): Promise<void> {
  const cfg = await arCfg(db);
  if (!cfg.enabled) return;
  const ora = await arOra();
  // v48h (row 55): bank credit-alert mails first (items wait for the AR team's confirmation; nothing posts on an alert alone)
  const { alertCfg, readAlertMails, returnedByStatement } = await import('./alerts.js');
  if ((await alertCfg(db)).enabled) {
    const r = await readAlertMails(db, ora).catch(e => { info(`AR alerts: ${(e as Error).message}`); return null; });
    if (r?.items) info(`AR: ${r.items} receipt item(s) from bank credit alerts`);
  }
  const took = await takeT22(db);
  await returnedByStatement(db).catch(e => info(`AR alerts returned check: ${(e as Error).message}`));
  if (took) info(`AR: ${took} new bank credit(s) to identify`);
  // hourly: customers still unknown get a new suggestion (payer map, new advices); never a receipt without the AR team's confirmation
  for (const it of (await db.query(`SELECT id FROM ar_item WHERE status='NEW' AND (last_try_at IS NULL OR last_try_at < now() - make_interval(mins => $1)) ORDER BY id LIMIT 200`, [cfg.retryMinutes])).rows)
    await suggest(db, ora, Number(it.id)).catch(() => undefined);
  if (!ora) return;
  const posted = new Set<number>();
  for (const it of (await db.query(`SELECT id, account_id FROM ar_item WHERE status IN ('APPROVED','POSTING') ORDER BY approved_at LIMIT 50`)).rows) {
    const st = await post(db, ora, Number(it.id)).catch(async e => { await arLog(db, { itemId: Number(it.id), step: 'POST', status: 'ERROR', message: (e as Error).message }); await db.query(`UPDATE ar_item SET status='ERROR', error=$2 WHERE id=$1`, [it.id, (e as Error).message]); return 'ERROR'; });
    if (st === 'POSTED') posted.add(Number(it.id));
  }
  for (const it of (await db.query(`SELECT i.id FROM ar_item i WHERE i.status='POSTED' AND (SELECT count(*) FROM ar_receipt r WHERE r.item_id=i.id) > 1
                                      AND (i.error IS NULL OR i.updated_at < now() - interval '1 hour') LIMIT 50`)).rows)
    await clearMulti(db, ora, Number(it.id)).catch(e => info(`AR multi-unit ${it.id}: ${(e as Error).message}`));
  // v48h (row 55): alert receipts posted before their statement line arrived - reconcile once the line is in Oracle
  for (const r of (await db.query(`SELECT id FROM ar_item WHERE source='ALERT' AND status='POSTED' AND line_id IS NOT NULL`)).rows) posted.add(Number(r.id));
  // AutoReconciliation once per statement that has newly posted single-unit receipts (the receipt number = the line's number)
  if (cfg.autoReconcile && posted.size) {
    const b = await brsOra();
    if (b) for (const s of (await db.query(`SELECT DISTINCT s.id, s.statement_number, s.statement_date, a.bank_branch_id, a.bank_account_id FROM ar_item i JOIN brs_line l ON l.id=i.line_id
                                              JOIN brs_statement s ON s.id=l.statement_id JOIN brs_account a ON a.id=s.account_id
                                             WHERE i.id = ANY($1) AND l.oracle_line_id IS NOT NULL AND s.status IN ('IMPORTED') AND s.recon_req IS NULL
                                               AND (SELECT count(*) FROM ar_receipt r WHERE r.item_id=i.id) = 1`, [[...posted]])).rows) {
      try {
        const day = s.statement_date instanceof Date ? ist(s.statement_date).toISOString().slice(0, 10) : String(s.statement_date).slice(0, 10);
        const req = await b.submit('RECON', { bankBranchId: Number(s.bank_branch_id), bankAccountId: Number(s.bank_account_id), from: s.statement_number, to: s.statement_number, glDate: day });
        await db.query(`UPDATE brs_statement SET recon_req=$2, updated_at=now() WHERE id=$1`, [s.id, req]);
        await db.query(`INSERT INTO brs_log(statement_id, step, status, message, request_id) VALUES ($1,'AR_RECON','OK','AutoReconciliation after AR receipts were posted',$2)`, [s.id, req]);
      } catch (e) { info(`AR AutoReconciliation ${s.statement_number}: ${(e as Error).message}`); }
    }
  }
  const n = await reconciled(db);
  if (n) info(`AR: ${n} receipt item(s) reconciled`);
  const d = ist(now);
  if (d.getUTCDate() === cfg.eximMailDay && d.getUTCHours() >= 9) await realisationMail(db, ora, now).catch(e => info(`AR realisation report: ${(e as Error).message}`));
  if (d.getUTCDate() === cfg.statementDay && d.getUTCHours() >= 8) await monthStatements(db, ora, now).catch(e => info(`AR statements: ${(e as Error).message}`));
}

// ------------------------------------------------------------------ G14: export realisation (9 months after the BL date)
export async function realisation(db: Q, ora: ArOracle, now = new Date()) {
  const cfg = await arCfg(db);
  const cut = ist(now); cut.setUTCMonth(cut.getUTCMonth() - cfg.realisationMonths);
  const rows = await ora.unrealised(cut.toISOString().slice(0, 10));
  const firc = (await db.query(`SELECT l.customer_trx_id, string_agg(DISTINCT i.firc_ref, ', ') AS firc, sum(l.amount_applied) AS realised
                                  FROM ar_line l JOIN ar_item i ON i.id=l.item_id WHERE i.status IN ('POSTED','RECONCILED') AND l.customer_trx_id = ANY($1) GROUP BY l.customer_trx_id`,
    [rows.map(r => r.customerTrxId)])).rows;
  return { cutOff: cut.toISOString().slice(0, 10), rows: rows.map(r => { const f = firc.find(x => Number(x.customer_trx_id) === r.customerTrxId); return { ...r, firc: f?.firc ?? null, realisedByPortal: f ? Number(f.realised) : 0 }; }) };
}
export async function realisationMail(db: Q, ora: ArOracle, now = new Date()): Promise<number> {
  const period = ist(now).toISOString().slice(0, 7);
  if ((await db.query(`SELECT 1 FROM ar_report_run WHERE kind='REALISATION' AND period=$1`, [period])).rowCount) return 0;
  const r = await realisation(db, ora, now);
  await db.query(`INSERT INTO ar_report_run(kind, period, rows, detail) VALUES ('REALISATION',$1,$2,$3) ON CONFLICT DO NOTHING`, [period, r.rows.length, JSON.stringify({ cutOff: r.cutOff })]);
  const att = await xlsxAttachment(`Export_realisation_${period}.xlsx`, 'Not realised', ['Unit', 'Invoice', 'Invoice date', 'BL date', 'Customer', 'Currency', 'Invoice amount', 'Balance', 'FIRC / e-BRC'],
    r.rows.map(x => [String(x.orgId), x.trxNumber, x.trxDate, x.blDate, x.customerName, x.currency, x.original, x.balance, x.firc]));
  for (const u of await roleUsers(db, ['EXIM_TEAM']))
    await sendMail(db, u.login_id, `Export invoices not realised ${(await arCfg(db)).realisationMonths} months after the BL date – ${period}`,
      `${dear(u.full_name)}\n\n${r.rows.length} export invoice(s) with a BL date on or before ${dmy(r.cutOff)} are not fully realised. The list is attached (FIRC / e-BRC references where the AR team recorded them).\n\n${REGARDS}`, false, [att]);
  return r.rows.length;
}

// ------------------------------------------------------------------ G15: outstanding statements to sales persons (AR reviews, then sends)
export const SALES_COLS = ['Customer name', 'Region', 'Location', 'Item description', 'AR invoice no.', 'Invoice date', 'Due date', 'Invoice age', 'Delay', 'Customer PO no.', 'Commercial invoice no.', 'Currency', 'Invoice amount', 'Balance', 'Remark', 'Comment', 'BG number'];
export function salesRows(rows: OutstandingRow[], asOf: string, remarks: Record<string, { remark?: string; comment?: string; bg?: string }> = {}) {
  const days = (a: string | null) => a ? Math.floor((Date.parse(asOf) - Date.parse(a)) / 86_400_000) : null;
  return rows.map(r => { const k = String(r.customerTrxId); const d = days(r.dueDate);
    return [r.customerName, (r as OutstandingRow & { region?: string | null }).region ?? '', r.location, r.itemDescription, r.trxNumber, r.trxDate, r.dueDate, days(r.trxDate), d != null && d > 0 ? d : 0, r.customerPo, r.commercialInvoice, r.currency, r.original, r.balance,
      remarks[k]?.remark ?? '', remarks[k]?.comment ?? '', remarks[k]?.bg ?? ''] as (string | number | null)[]; });
}
/** v48l (row 64): the outstanding invoices with their sales persons by the AR sales person rules (views v1.47 V84) */
export async function outstandingBySales(db: Q, ora: ArOracle): Promise<{ rows: OutstandingRow[]; by: Map<number, Assignment> }> {
  const rows = await ora.outstanding(null, null);
  const by = await assignAll(db, await ora.invAttrs());
  return { rows, by };
}
export async function makeStatement(db: Q, ora: ArOracle, salesPersonId: number, by: number | null, now = new Date(), data?: { rows: OutstandingRow[]; by: Map<number, Assignment> }): Promise<number> {
  const sp = (await db.query(`SELECT * FROM ar_sales_person WHERE id=$1 AND status='ACTIVE'`, [salesPersonId])).rows[0];
  if (!sp) throw new Error('Sales person not found');
  const d = data ?? await outstandingBySales(db, ora);
  const mine = d.rows.filter(r => { const a = d.by.get(r.customerTrxId); return !!a && !a.noStatement && a.salesPersonIds.includes(salesPersonId); })
    .map(r => ({ ...r, salesrep: sp.salesrep, region: d.by.get(r.customerTrxId)?.region ?? null }));
  return Number((await db.query(`INSERT INTO ar_statement(sales_person_id, as_of, rows, created_by) VALUES ($1,$2,$3,$4) RETURNING id`, [salesPersonId, ist(now).toISOString().slice(0, 10), JSON.stringify(mine), by])).rows[0].id);
}
export async function monthStatements(db: Q, ora: ArOracle, now = new Date()): Promise<number> {
  const period = ist(now).toISOString().slice(0, 7);
  if ((await db.query(`SELECT 1 FROM ar_report_run WHERE kind='STATEMENTS' AND period=$1`, [period])).rowCount) return 0;
  await db.query(`INSERT INTO ar_report_run(kind, period) VALUES ('STATEMENTS',$1) ON CONFLICT DO NOTHING`, [period]);
  const d = await outstandingBySales(db, ora);
  const persons = new Set<number>(); for (const a of d.by.values()) if (!a.noStatement) for (const p of a.salesPersonIds) persons.add(p);
  const active = (await db.query(`SELECT id FROM ar_sales_person WHERE status='ACTIVE' AND id = ANY($1::bigint[])`, [[...persons]])).rows.map(r => Number(r.id));
  let n = 0;
  for (const id of active) { await makeStatement(db, ora, id, null, now, d); n++; }
  await db.query(`UPDATE ar_report_run SET rows=$2 WHERE kind='STATEMENTS' AND period=$1`, [period, n]);
  return n;
}
export async function sendStatement(db: Q, id: number, by: number): Promise<void> {
  const s = (await db.query(`SELECT s.*, p.salesrep, p.email FROM ar_statement s JOIN ar_sales_person p ON p.id=s.sales_person_id WHERE s.id=$1`, [id])).rows[0];
  if (!s || s.status !== 'DRAFT') throw new Error('Only a draft statement can be sent');
  const rows = salesRows(s.rows, String(s.as_of instanceof Date ? ist(s.as_of).toISOString().slice(0, 10) : s.as_of).slice(0, 10), s.remarks ?? {});
  const att = await xlsxAttachment(`Outstanding_${String(s.salesrep).replace(/[^A-Za-z0-9]+/g, '_')}_${s.ref}.xlsx`, 'Outstanding', SALES_COLS, rows);
  await sendMail(db, s.email, `Outstanding statement of your customers (${s.ref})`, `${dear(s.salesrep)}\n\nThe outstanding invoices of your customers as of ${dmy(s.as_of)} are attached (${rows.length} invoice(s)). Please follow up the overdue ones and send the AR team any remarks.\n\n${REGARDS}`, false, [att]);
  await db.query(`UPDATE ar_statement SET status='SENT', sent_by=$2, sent_at=now() WHERE id=$1`, [id, by]);
}
