// v43g read-only Oracle checks (coverage s.6 V17 / V19 / V24, Mitesh 24-Nov "do it now"). All through the portal's views;
// nothing is written to Oracle. A view that cannot be read gives a note, never a silent pass.
import { oracle, oracleConfigured } from './oracle.js';

const within = <T,>(p: Promise<T>, ms: number, fallback: T) => Promise.race([p, new Promise<T>(r => setTimeout(() => r(fallback), ms))]);

/** V19: the GL date must be in an open Payables (200) and General Ledger (101) period of ledger 2042. */
export async function periodIssues(glDate: string): Promise<{ issues: string[]; note: string | null }> {
  if (!oracleConfigured()) return { issues: [], note: 'V19 not checked: Oracle not connected' };
  try {
    const rows = await within((await oracle()).select(`SELECT module, period_name, closing_status FROM apps.xxdk_ap_portal_period_v
                                                        WHERE TO_DATE(:d,'YYYY-MM-DD') BETWEEN start_date AND end_date AND NVL(adjustment_period_flag,'N') = 'N'`, { d: glDate }), 10_000, null as any);
    if (!rows) return { issues: [], note: 'V19 not checked: Oracle did not answer in 10 s' };
    if (!rows.length) return { issues: [], note: `V19: no period rows for ${glDate} (view empty or not granted)` };
    const out: string[] = [];
    for (const m of ['AP', 'GL']) {
      const r = rows.find((x: any) => x.module === m);
      if (!r) out.push(`GL date ${glDate}: no ${m} period in Oracle`);
      else if (!['O', 'F'].includes(String(r.closing_status))) out.push(`GL date ${glDate}: ${m} period ${r.period_name} is not open (status ${r.closing_status})`);
    }
    return { issues: out, note: null };
  } catch (e) { return { issues: [], note: `V19 not read: ${(e as Error).message.slice(0, 100)}` }; }
}

/** V17: GST accounts (recovery / liability) set up for the inventory org and location the bill is booked to. */
export async function gstAccountIssues(orgId: number, invOrgId: number, locationId: number, rcm: boolean): Promise<{ issues: string[]; note: string | null }> {
  if (!oracleConfigured()) return { issues: [], note: 'V17 not checked: Oracle not connected' };
  try {
    const rows = await within((await oracle()).select(`SELECT recovery_account, interim_recovery_account, liability_account FROM apps.xxdk_ap_portal_tax_acct_v
                                                        WHERE org_id = :o AND organization_id = :g AND location_id = :l`, { o: orgId, g: invOrgId, l: locationId }), 10_000, null as any);
    if (!rows) return { issues: [], note: 'V17 not checked: Oracle did not answer in 10 s' };
    if (!rows.length) return { issues: [], note: `V17: no GST tax account rows for inventory org ${invOrgId} / location ${locationId} (view empty or not granted)` };
    if (!rows.some((r: any) => r.recovery_account || r.interim_recovery_account)) return { issues: [`GST recovery account missing for inventory org ${invOrgId} / location ${locationId}`], note: null };
    if (rcm && !rows.some((r: any) => r.liability_account)) return { issues: [`Reverse charge: GST liability account missing for inventory org ${invOrgId} / location ${locationId}`], note: null };
    return { issues: [], note: null };
  } catch (e) { return { issues: [], note: `V17 not read: ${(e as Error).message.slice(0, 100)}` }; }
}

/** V24: TDS Oracle applied on an invoice after validation (section, tax amount), to compare with what AP expected. */
export async function tdsApplied(oracleInvoiceId: number) {
  if (!oracleConfigured()) return null;
  try {
    const rows = await within((await oracle()).select(`SELECT actual_section_code, default_section_code, SUM(tax_amount) AS tax_amount, SUM(base_amount) AS base_amount, MAX(process_status) AS status
                                                        FROM apps.xxdk_ap_portal_tds_inv_v WHERE invoice_id = :i
                                                       GROUP BY actual_section_code, default_section_code`, { i: oracleInvoiceId }), 8000, null as any);
    return rows ? rows.map((r: any) => ({ section: r.actual_section_code ?? r.default_section_code, defaultSection: r.default_section_code, tax: Number(r.tax_amount ?? 0),
      base: Number(r.base_amount ?? 0), status: r.status })) : null;
  } catch { return null; }
}

/** RCM import of services (decision 10n, for Tax team review): the supplier site's India tax category has a self-assessed tax
 *  (view V30, v1.29). Returns null when it cannot be read. */
export async function rcmImportFlag(vendorSiteId: number): Promise<{ rcm: boolean; category: string | null } | null> {
  if (!oracleConfigured()) return null;
  try {
    const rows = await within((await oracle()).select(`SELECT rcm_flag, tax_category_name FROM apps.xxdk_ap_portal_sup_rcm_v WHERE vendor_site_id = :s`, { s: vendorSiteId }), 8000, null as any);
    if (!rows) return null;
    return { rcm: rows.some((r: any) => r.rcm_flag === 'Y'), category: rows[0]?.tax_category_name ?? null };
  } catch { return null; }
}
