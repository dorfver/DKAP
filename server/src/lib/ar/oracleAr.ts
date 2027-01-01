// v48g AR receipt automation - Oracle side (G7, G8, G10, G13). Reads through the READ-ONLY views of views v1.41 (V70 - V77); writes
// only through XXDK_AP_PORTAL_PKG v4.1: ar_post (AR_RECEIPT_API_PUB.CREATE_CASH / CREATE_MISC / APPLY / APPLY_ON_ACCOUNT and
// AR_ADJUST_PUB.CREATE_ADJUSTMENT with the account built by FND_FLEX_EXT for KPI / LD - one unit of work, all or nothing),
// ar_move (UNAPPLY_ON_ACCOUNT + APPLY), ar_reverse (AR_RECEIPT_API_PUB.REVERSE) and ar_clear_multi (CE_AUTO_BANK_CLEAR1.RECONCILE_TRX +
// CE_AUTO_BANK_CLEAR.UPDATE_LINE_STATUS after CEP_STANDARD.INIT_SECURITY, receipts only, 5.26 / 5.99zq conditions).
import type { OracleSource } from '../oracle.js';
import type { InvAttr } from './salesRules.js';

export type ArInvoice = { customerTrxId: number; paymentScheduleId: number; trxNumber: string; trxDate: string; dueDate: string | null; orgId: number;
  customerId: number; customerNumber: string; customerName: string; siteUseId: number | null; currency: string; original: number; balance: number;
  exchangeRate: number | null; blDate: string | null; customerPo: string | null; salesrep: string | null; docSequence: string | null; className: string };
export type ArCustomer = { customerId: number; customerNumber: string; customerName: string; orgId: number | null; siteUseId: number | null; intercompany: boolean };
export type ArActivity = { activityId: number; orgId: number; name: string; account: string | null; endDate: string | null };
export type ArOnAccount = { cashReceiptId: number; receiptNumber: string; orgId: number; receiptDate: string; currency: string; customerId: number; customerName: string; onAccount: number };
export type ArPostAdj = { key: string; customerTrxId: number; paymentScheduleId: number; type: 'LINE' | 'INVOICE'; amount: number; activityId: number; costCentre: string | null; comments: string };
export type ArPostPayload = {
  orgId: number; kind: 'CASH' | 'MISC'; receiptNumber: string; currency: string; amount: number; rateType: string | null; rate: number | null; rateDate: string | null;
  receiptDate: string; glDate: string; methodId: number; customerId: number | null; siteUseId: number | null; comments: string;
  misc?: { activityId: number; ccid: number | null } | null; onAccount: number;
  applications: { key: string; customerTrxId: number; paymentScheduleId: number; amount: number; amountFrom: number | null }[];
  adjustments: ArPostAdj[];
};
export type ArPostResult = { status: 'S' | 'E'; message: string; cashReceiptId: number | null; existed: boolean;
  applications: { key: string; raId: number }[]; adjustments: { key: string; id: number; number: string; ccid: number | null }[] };
export type RealisationRow = { orgId: number; trxNumber: string; trxDate: string; blDate: string | null; customerName: string; currency: string; original: number; balance: number; customerTrxId: number };
export type OutstandingRow = { orgId: number; customerName: string; location: string | null; itemDescription: string | null; trxNumber: string; trxDate: string; dueDate: string | null;
  customerPo: string | null; commercialInvoice: string | null; currency: string; original: number; balance: number; salesrep: string | null; customerTrxId: number };

export interface ArOracle {
  invoicesByNumber(numbers: string[], orgIds?: number[]): Promise<ArInvoice[]>;
  openInvoices(customerId: number, orgIds?: number[]): Promise<ArInvoice[]>;
  customers(q: string): Promise<ArCustomer[]>;
  customer(customerId: number): Promise<ArCustomer | null>;
  activities(orgId: number): Promise<ArActivity[]>;
  slaSegments(customerTrxId: number): Promise<{ product: string; client: string } | null>;
  periodOpen(orgId: number, date: string): Promise<boolean>;
  onAccount(q: { customerId?: number | null; orgId?: number | null }): Promise<ArOnAccount[]>;
  post(p: ArPostPayload): Promise<ArPostResult>;
  move(p: { orgId: number; cashReceiptId: number; applications: { customerTrxId: number; paymentScheduleId: number; amount: number }[]; date: string; comments: string }): Promise<{ status: string; message: string }>;
  reverse(p: { orgId: number; cashReceiptId: number; reason: string; date: string }): Promise<{ status: string; message: string }>;
  clearMulti(p: { statementLineId: number; receipts: { cashReceiptId: number; orgId: number; amount: number }[] }): Promise<{ status: string; message: string }>;
  unrealised(blBefore: string): Promise<RealisationRow[]>;
  outstanding(salesrep: string | null, orgId: number | null): Promise<OutstandingRow[]>;
  /** v48l (row 64): what the AR sales person rules look at, per open invoice (views v1.47 V84) */
  invAttrs(): Promise<InvAttr[]>;
}

const PKG = 'apps.xxdk_ap_portal_pkg';
const day = (d: any) => d ? (d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10)) : null;
const ORGS = [722, 102, 1193, 1499, 1801];
const inv = (r: any): ArInvoice => ({ customerTrxId: Number(r.customer_trx_id), paymentScheduleId: Number(r.payment_schedule_id), trxNumber: String(r.trx_number), trxDate: day(r.trx_date)!,
  dueDate: day(r.due_date), orgId: Number(r.org_id), customerId: Number(r.cust_account_id), customerNumber: String(r.account_number ?? ''), customerName: String(r.party_name ?? ''),
  siteUseId: r.bill_to_site_use_id != null ? Number(r.bill_to_site_use_id) : null, currency: String(r.invoice_currency_code ?? 'INR'), original: Number(r.amount_due_original ?? 0),
  balance: Number(r.amount_due_remaining ?? 0), exchangeRate: r.exchange_rate != null ? Number(r.exchange_rate) : null, blDate: day(r.bl_date), customerPo: r.customer_po ?? null,
  salesrep: r.salesrep_name ?? null, docSequence: r.doc_sequence_value != null ? String(r.doc_sequence_value) : null, className: String(r.class ?? 'INV') });
const INV_COLS = `customer_trx_id, payment_schedule_id, trx_number, trx_date, due_date, org_id, cust_account_id, account_number, party_name, bill_to_site_use_id,
  invoice_currency_code, amount_due_original, amount_due_remaining, exchange_rate, bl_date, customer_po, salesrep_name, doc_sequence_value, class`;

export function arOracle(ora: OracleSource): ArOracle {
  const call = async (proc: string, binds: Record<string, unknown>, outs: string[]) => {
    if (!ora.call) throw new Error('Oracle connection cannot run the package');
    const args = Object.keys(binds).map(k => `p_${k} => :${k}`).concat(outs.map(o => `p_${o} => :${o}`)).join(', ');
    return ora.call(`BEGIN ${PKG}.${proc}(${args}); END;`, binds, outs);
  };
  const orgList = (o?: number[]) => (o?.length ? o : ORGS).filter(x => ORGS.includes(Number(x))).map(Number).join(', ');
  return {
    async invoicesByNumber(numbers, orgIds) {
      const ns = [...new Set(numbers.map(n => String(n).trim().toUpperCase()).filter(Boolean))].slice(0, 200);
      if (!ns.length) return [];
      const b: Record<string, unknown> = {}; ns.forEach((n, i) => { b['n' + i] = n; });
      const list = ns.map((_, i) => ':n' + i).join(', ');
      return (await ora.select(`SELECT ${INV_COLS} FROM apps.xxdk_ap_portal_ar_open_v WHERE org_id IN (${orgList(orgIds)})
                                  AND (UPPER(trx_number) IN (${list}) OR UPPER(doc_sequence_value) IN (${list}) OR UPPER(gst_invoice_number) IN (${list}))`, b)).map(inv);
    },
    async openInvoices(customerId, orgIds) {
      return (await ora.select(`SELECT ${INV_COLS} FROM apps.xxdk_ap_portal_ar_open_v WHERE cust_account_id = :c AND org_id IN (${orgList(orgIds)}) AND amount_due_remaining <> 0
                                  ORDER BY trx_date, trx_number`, { c: customerId })).map(inv);
    },
    async customers(q) {
      const s = q.trim().toUpperCase();
      if (s.length < 3) return [];
      return (await ora.select(`SELECT cust_account_id, account_number, party_name, org_id, bill_to_site_use_id, intercompany_flag FROM apps.xxdk_ap_portal_ar_cust_v
                                  WHERE (UPPER(party_name) LIKE '%' || :q || '%' OR account_number = :q) AND ROWNUM <= 50`, { q: s }))
        .map(r => ({ customerId: Number(r.cust_account_id), customerNumber: String(r.account_number), customerName: String(r.party_name), orgId: r.org_id != null ? Number(r.org_id) : null,
          siteUseId: r.bill_to_site_use_id != null ? Number(r.bill_to_site_use_id) : null, intercompany: r.intercompany_flag === 'Y' }));
    },
    async customer(id) {
      const r = (await ora.select(`SELECT cust_account_id, account_number, party_name, org_id, bill_to_site_use_id, intercompany_flag FROM apps.xxdk_ap_portal_ar_cust_v WHERE cust_account_id = :c AND ROWNUM = 1`, { c: id }))[0];
      return r ? { customerId: Number(r.cust_account_id), customerNumber: String(r.account_number), customerName: String(r.party_name), orgId: r.org_id != null ? Number(r.org_id) : null,
        siteUseId: r.bill_to_site_use_id != null ? Number(r.bill_to_site_use_id) : null, intercompany: r.intercompany_flag === 'Y' } : null;
    },
    async activities(orgId) {
      return (await ora.select(`SELECT receivables_trx_id, org_id, name, account, end_date_active FROM apps.xxdk_ap_portal_ar_activity_v WHERE org_id = :o`, { o: orgId }))
        .map(r => ({ activityId: Number(r.receivables_trx_id), orgId: Number(r.org_id), name: String(r.name), account: r.account ?? null, endDate: day(r.end_date_active) }));
    },
    async slaSegments(trx) {
      const r = (await ora.select(`SELECT product, client FROM apps.xxdk_ap_portal_ar_sla_v WHERE customer_trx_id = :t ORDER BY revenue DESC`, { t: trx }))[0];
      return r ? { product: String(r.product), client: String(r.client) } : null;
    },
    async periodOpen(orgId, date) {
      const r = (await ora.select(`SELECT closing_status FROM apps.xxdk_ap_portal_ar_period_v WHERE org_id = :o AND TO_DATE(:d,'YYYY-MM-DD') BETWEEN start_date AND end_date`, { o: orgId, d: date }))[0];
      return !!r && ['O', 'F'].includes(String(r.closing_status));
    },
    async onAccount(q) {
      return (await ora.select(`SELECT cash_receipt_id, receipt_number, org_id, receipt_date, currency_code, cust_account_id, party_name, on_account FROM apps.xxdk_ap_portal_ar_onacct_v
                                  WHERE (:c IS NULL OR cust_account_id = :c) AND (:o IS NULL OR org_id = :o) AND org_id IN (${orgList()}) AND on_account > 0 AND ROWNUM <= 500 ORDER BY receipt_date`,
        { c: q.customerId ?? null, o: q.orgId ?? null }))
        .map(r => ({ cashReceiptId: Number(r.cash_receipt_id), receiptNumber: String(r.receipt_number), orgId: Number(r.org_id), receiptDate: day(r.receipt_date)!, currency: String(r.currency_code),
          customerId: Number(r.cust_account_id), customerName: String(r.party_name), onAccount: Number(r.on_account) }));
    },
    async post(p) {
      const r = await call('ar_post', { payload: JSON.stringify(p) }, ['result', 'status', 'message']);
      let res: any = {};
      try { res = r.result ? JSON.parse(String(r.result)) : {}; } catch { res = {}; }
      return { status: r.status === 'S' ? 'S' : 'E', message: String(r.message ?? ''), cashReceiptId: res.cashReceiptId != null ? Number(res.cashReceiptId) : null, existed: !!res.existed,
        applications: (res.applications ?? []).map((a: any) => ({ key: String(a.key), raId: Number(a.raId) })),
        adjustments: (res.adjustments ?? []).map((a: any) => ({ key: String(a.key), id: Number(a.id), number: String(a.number ?? ''), ccid: a.ccid != null ? Number(a.ccid) : null })) };
    },
    async move(p) {
      const r = await call('ar_move', { payload: JSON.stringify(p) }, ['status', 'message']);
      return { status: String(r.status), message: String(r.message ?? '') };
    },
    async reverse(p) {
      const r = await call('ar_reverse', { org_id: p.orgId, cash_receipt_id: p.cashReceiptId, reason: p.reason.slice(0, 240), reversal_date: p.date }, ['status', 'message']);
      return { status: String(r.status), message: String(r.message ?? '') };
    },
    async clearMulti(p) {
      const r = await call('ar_clear_multi', { payload: JSON.stringify(p) }, ['status', 'message']);
      return { status: String(r.status), message: String(r.message ?? '') };
    },
    async unrealised(blBefore) {
      return (await ora.select(`SELECT org_id, trx_number, trx_date, bl_date, party_name, invoice_currency_code, amount_due_original, amount_due_remaining, customer_trx_id
                                  FROM apps.xxdk_ap_portal_ar_export_v WHERE amount_due_remaining > 0 AND bl_date <= TO_DATE(:d,'YYYY-MM-DD') ORDER BY bl_date`, { d: blBefore }))
        .map(r => ({ orgId: Number(r.org_id), trxNumber: String(r.trx_number), trxDate: day(r.trx_date)!, blDate: day(r.bl_date), customerName: String(r.party_name), currency: String(r.invoice_currency_code),
          original: Number(r.amount_due_original), balance: Number(r.amount_due_remaining), customerTrxId: Number(r.customer_trx_id) }));
    },
    async outstanding(salesrep, orgId) {
      return (await ora.select(`SELECT org_id, party_name, location, item_description, trx_number, trx_date, due_date, customer_po, commercial_invoice, invoice_currency_code,
                                       amount_due_original, amount_due_remaining, salesrep_name, customer_trx_id
                                  FROM apps.xxdk_ap_portal_ar_outstanding_v WHERE (:s IS NULL OR UPPER(salesrep_name) = UPPER(:s)) AND (:o IS NULL OR org_id = :o) AND amount_due_remaining <> 0
                                 ORDER BY party_name, trx_date`, { s: salesrep, o: orgId }))
        .map(r => ({ orgId: Number(r.org_id), customerName: String(r.party_name), location: r.location ?? null, itemDescription: r.item_description ?? null, trxNumber: String(r.trx_number),
          trxDate: day(r.trx_date)!, dueDate: day(r.due_date), customerPo: r.customer_po ?? null, commercialInvoice: r.commercial_invoice ?? null, currency: String(r.invoice_currency_code),
          original: Number(r.amount_due_original), balance: Number(r.amount_due_remaining), salesrep: r.salesrep_name ?? null, customerTrxId: Number(r.customer_trx_id) }));
    },
    async invAttrs() {
      return (await ora.select(`SELECT customer_trx_id, org_id, trx_number, customer_number, trx_type, bill_to_site, bill_to_city, ship_to_site, ship_to_city, item_descriptions, warehouse_codes
                                  FROM apps.xxdk_ap_portal_ar_inv_attr_v WHERE org_id IN (722, 102, 1193, 1499, 1801)`))
        .map(r => ({ customerTrxId: Number(r.customer_trx_id), orgId: Number(r.org_id), trxNumber: String(r.trx_number), customerNumber: String(r.customer_number ?? ''), trxType: r.trx_type ?? null,
          billToSite: r.bill_to_site ?? null, billToCity: r.bill_to_city ?? null, shipToSite: r.ship_to_site ?? null, shipToCity: r.ship_to_city ?? null, items: r.item_descriptions ?? null,
          warehouses: r.warehouse_codes ?? null }));
    },
  };
}
