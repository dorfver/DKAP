// v47i (Decision Log 3.78 / 3.79 point 9): what TDS the picked Oracle supplier site will deduct, before the bill is sent.
// Source: view V23 XXDK_AP_PORTAL_TDS_SITE_V (views v1.23, on EBS_TEST): section, rate, lower-deduction certificate and dates,
// setup status - read through checkTds / evaluateTds (D15). No Oracle change. Tax treatment: for tax team review.
import type { Q } from '../db.js';
import { oracleConfigured } from './oracle.js';
import { checkTds } from './oracleSync.js';

const memo = new Map<string, { at: number; r: any }>();
const norm = (s: unknown) => String(s ?? '').toUpperCase().replace(/[\s.()]/g, '');

/** Sections the line descriptions point to (setting tds_keywords, point 13 of 17-Nov). */
export async function tdsHintOf(db: Q, descriptions: string[]): Promise<string[]> {
  const kw = (await db.query(`SELECT value FROM setting WHERE key='tds_keywords'`)).rows[0]?.value ?? {};
  const text = descriptions.map(d => String(d ?? '').toLowerCase()).join(' ');
  return Object.entries(kw as Record<string, string[]>).filter(([, words]) => words.some(w => text.includes(String(w).toLowerCase()))).map(([sec]) => sec);
}

export type TdsReview = {
  siteSection: string | null; hint: string[]; mismatch: boolean;
  expected: { section: string; rate: number; lowerDeduction: boolean; certificate: string | null; certificateFrom: string | null; certificateTo: string | null;
              amount: number | null; setup: string } | null;
  status: string | null; message: string;
};

export async function tdsReview(db: Q, o: { vendorSiteId: number | null; siteSection: string | null; descriptions: string[]; taxable: number; invoiceDate: string }): Promise<TdsReview> {
  const hint = await tdsHintOf(db, o.descriptions);
  const mismatch = !!(hint.length && o.siteSection && !hint.some(h => norm(o.siteSection).includes(norm(h))));
  let expected: TdsReview['expected'] = null; let status: string | null = null; let message = '';
  if (o.vendorSiteId && oracleConfigured()) {
    try {
      // kept 10 minutes per site and date, so opening a bill again does not wait for Oracle
      const key = `${o.vendorSiteId}|${o.invoiceDate}`; const hit = memo.get(key);
      const r: any = hit && Date.now() - hit.at < 600_000 ? hit.r
        : await Promise.race([checkTds(o.vendorSiteId, { invoiceDate: o.invoiceDate }), new Promise(res => setTimeout(() => res(null), 8000))]);
      if (r && r !== hit?.r) { if (memo.size > 500) memo.clear(); memo.set(key, { at: Date.now(), r }); }
      if (r) {
        status = r.status; message = r.message;
        if (r.expected) expected = { section: r.expected.section, rate: r.expected.rate, lowerDeduction: r.expected.lowerDeduction, certificate: r.expected.certificate,
          certificateFrom: r.expected.certificateFrom ?? null, certificateTo: r.expected.certificateTo ?? null, setup: r.expected.setup,
          amount: Math.round(o.taxable * r.expected.rate) / 100 };
      } else message = 'Oracle did not answer in 8 seconds: the TDS set-up of the site is not shown now';
    } catch (e) { message = `TDS set-up not read from Oracle: ${(e as Error).message.slice(0, 80)}`; }
  }
  return { siteSection: o.siteSection, hint, mismatch, expected, status, message };
}
