// v48f BRS - Oracle side. Reads through READ-ONLY views V60 - V64 (views v1.40); writes only through XXDK_AP_PORTAL_PKG v4.0:
// brs_load_statement (CE_STATEMENT_HEADERS_INT / CE_STATEMENT_LINES_INTERFACE), brs_submit (ARPLABIR / ARPLABRC), brs_create_misc
// (AR_RECEIPT_API_PUB.Create_misc), brs_set_line_number (CE_STAT_LINES_DML_PKG, open lines only, 5.11), brs_cashflow_number
// (CE_CASHFLOWS_PKG, 5.19 / 5.20), brs_clear_import (CE_AUTO_BANK_CLEAR1.RECONCILE_TRX + UPDATE_LINE_STATUS, 5.25 / 5.26).
import type { OracleSource } from '../oracle.js';
import type { BrsOracle, OraCashflow, OraEntry, OraPayment, OraStatementPayload } from './engine.js';

const PKG = 'apps.xxdk_ap_portal_pkg';
const day = (d: any) => d ? (d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10)) : null;

export function brsOracle(ora: OracleSource): BrsOracle {
  const call = async (proc: string, binds: Record<string, unknown>, outs: string[]) => {
    if (!ora.call) throw new Error('Oracle connection cannot run the package');
    const args = Object.keys(binds).map(k => `p_${k} => :${k}`).concat(outs.map(o => `p_${o} => :${o}`)).join(', ');
    return ora.call(`BEGIN ${PKG}.${proc}(${args}); END;`, binds, outs);
  };
  return {
    async openEntries(acct, amount, from, to) {
      const rows = await ora.select(`SELECT kind, entry_id, entry_number, org_id, amount, entry_date, party, comments FROM apps.xxdk_ap_portal_brs_open_v
                                      WHERE bank_account_id = :a AND amount = :m AND entry_date BETWEEN TO_DATE(:f,'YYYY-MM-DD') AND TO_DATE(:t,'YYYY-MM-DD')`, { a: acct, m: amount, f: from, t: to });
      return rows.map(r => ({ kind: r.kind, id: Number(r.entry_id), number: String(r.entry_number), orgId: Number(r.org_id), amount: Number(r.amount), date: day(r.entry_date)!, party: r.party ?? null, comments: r.comments ?? null } as OraEntry));
    },
    async importPayments(acct, from, to) {
      const rows = await ora.select(`SELECT check_id, check_number, org_id, amount, base_amount, currency_code, check_date, future_pay_due_date, vendor_name, segment1, status_lookup_code, doc_sequence_value, created_by_name
                                       FROM apps.xxdk_ap_portal_brs_pay_v WHERE bank_account_id = :a AND currency_code <> 'INR' AND cleared_date IS NULL
                                        AND NVL(future_pay_due_date, check_date) BETWEEN TO_DATE(:f,'YYYY-MM-DD') AND TO_DATE(:t,'YYYY-MM-DD')`, { a: acct, f: from, t: to });
      return rows.map(r => ({ checkId: Number(r.check_id), checkNumber: String(r.check_number), orgId: Number(r.org_id), amount: Number(r.amount), baseAmount: r.base_amount != null ? Number(r.base_amount) : null,
        currency: r.currency_code, date: day(r.check_date)!, dueDate: day(r.future_pay_due_date), vendor: r.vendor_name, vendorNumber: r.segment1 ?? null, status: r.status_lookup_code, voucher: r.doc_sequence_value ?? null, createdBy: r.created_by_name ?? null } as OraPayment & { createdBy: string | null }));
    },
    async unitByPaymentRef(ref) {
      return (await ora.select(`SELECT DISTINCT org_id FROM apps.xxdk_ap_portal_brs_ref_v WHERE source = 'PAYMENT' AND bank_ref = :r AND amount <> 0`, { r: ref })).map(r => Number(r.org_id));
    },
    async unitByReceiptRef(ref) {
      return (await ora.select(`SELECT DISTINCT org_id FROM apps.xxdk_ap_portal_brs_ref_v WHERE source = 'RECEIPT' AND bank_ref = :r AND NVL(status,'X') <> 'REV'`, { r: ref })).map(r => Number(r.org_id));
    },
    async unitByGuarantee(ref) {
      const rows = await ora.select(`SELECT org_id FROM apps.xxdk_ap_portal_brs_bg_v WHERE bg_number = :r`, { r: ref });
      return rows.length ? rows.filter(r => r.org_id != null).map(r => Number(r.org_id)) : null;
    },
    async cashflows(acct, direction, amount, from, to) {
      const rows = await ora.select(`SELECT cashflow_id, cashflow_direction, cashflow_amount, cashflow_date, bank_trxn_number, counterparty_account_num, cashflow_status_code
                                       FROM apps.xxdk_ap_portal_brs_cf_v WHERE bank_account_id = :a AND cashflow_direction = :d AND cashflow_amount = :m
                                        AND cashflow_date BETWEEN TO_DATE(:f,'YYYY-MM-DD') AND TO_DATE(:t,'YYYY-MM-DD') AND cashflow_status_code <> 'RECONCILED'`, { a: acct, d: direction, m: amount, f: from, t: to });
      return rows.map(r => ({ cashflowId: Number(r.cashflow_id), direction: r.cashflow_direction, amount: Number(r.cashflow_amount), date: day(r.cashflow_date)!, bankTrxNumber: r.bank_trxn_number ?? null,
        counterpartyAccount: r.counterparty_account_num ?? null, status: r.cashflow_status_code } as OraCashflow));
    },
    async createMisc(p) {
      const r = await call('brs_create_misc', { org_id: p.orgId, amount: p.amount, receipt_number: p.receiptNumber, receipt_date: p.date, activity_id: p.activityId, method_id: p.methodId, comments: p.comments.slice(0, 240) },
        ['receipt_id', 'status', 'message']);
      if (r.status !== 'S' || !r.receipt_id) throw new Error(String(r.message ?? 'Receipt not created'));
      return { receiptId: Number(r.receipt_id) };
    },
    async loadStatement(p: OraStatementPayload) {
      const r = await call('brs_load_statement', { payload: JSON.stringify(p) }, ['status', 'message']);
      return { status: String(r.status), message: String(r.message ?? '') };
    },
    async submit(option, p) {
      const r = await call('brs_submit', { option: option, bank_branch_id: p.bankBranchId, bank_account_id: p.bankAccountId, stmt_from: p.from, stmt_to: p.to, gl_date: p.glDate }, ['request_id', 'status', 'message']);
      if (r.status !== 'S' || !Number(r.request_id)) throw new Error(String(r.message ?? 'Not submitted'));
      return Number(r.request_id);
    },
    async requestDone(id) {
      const r = await ora.call!(`BEGIN ${PKG}.request_status(p_request_id => :r, p_phase => :ph, p_status => :st, p_completion_text => :tx); END;`, { r: id }, ['ph', 'st', 'tx']);
      return { done: r.ph === 'C' || r.ph === 'X', ok: r.ph === 'C' && ['C', 'G'].includes(String(r.st)), text: `${r.ph}/${r.st} ${r.tx ?? ''}`.trim() };
    },
    async statementLines(acct, number) {
      const rows = await ora.select(`SELECT statement_header_id, statement_line_id, line_number, status, matched_to FROM apps.xxdk_ap_portal_brs_line_v WHERE bank_account_id = :a AND statement_number = :n ORDER BY line_number`, { a: acct, n: number });
      return { headerId: rows.length ? Number(rows[0].statement_header_id) : null, lines: rows.map(r => ({ lineId: Number(r.statement_line_id), lineNo: Number(r.line_number), status: String(r.status), matchedTo: r.matched_to ?? null })) };
    },
    async setLineNumber(lineId, number, code) {
      const r = await call('brs_set_line_number', { statement_line_id: lineId, bank_trx_number: number, trx_code: code }, ['status', 'message']);
      return { status: String(r.status), message: String(r.message ?? '') };
    },
    async setCashflowNumber(id, number) {
      const r = await call('brs_cashflow_number', { cashflow_id: id, bank_trxn_number: number }, ['status', 'message']);
      return { status: String(r.status), message: String(r.message ?? '') };
    },
    async clearImport(p) {
      const r = await call('brs_clear_import', { statement_line_id: p.lineId, check_id: p.checkId, org_id: p.orgId, currency: p.currency, original_amount: p.originalAmount, rate: p.rate, rate_date: p.rateDate }, ['status', 'message']);
      return { status: String(r.status), message: String(r.message ?? '') };
    },
  };
}
