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
              amount: number | null; setup: string; upTo?: number | null } | null;
  status: string | null; message: string;
  /** v48f (tracker row 30): the one line the TDS card shows, from Oracle's set-up of the site */
  line?: string | null;
};
const crore = (n: number) => n >= 1e7 ? `₹ ${+(n / 1e7).toFixed(2)} crore` : n >= 1e5 ? `₹ ${+(n / 1e5).toFixed(2)} lakh` : `₹ ${n.toLocaleString('en-IN')}`;
const dmy = (d: string | null | undefined) => { if (!d) return ''; const [y, m, dd] = d.slice(0, 10).split('-'); return `${dd}-${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(m) - 1]}-${y}`; };
export function tdsLine(e: NonNullable<TdsReview['expected']>): string {
  return `${e.section} at ${e.rate}%${e.amount != null ? ` = ₹ ${e.amount.toFixed(2)}` : ''}${e.lowerDeduction ? ` (lower certificate ${e.certificate ?? '—'}${e.upTo ? `, up to ${crore(e.upTo)}` : ''}${e.certificateTo ? `, valid to ${dmy(e.certificateTo)}` : ''})` : ''}`;
}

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
          amount: Math.round(o.taxable * r.expected.rate) / 100, upTo: r.expected.upTo ?? null };
      } else message = 'Oracle did not answer in 8 seconds: the TDS set-up of the site is not shown now';
    } catch (e) { message = `TDS set-up not read from Oracle: ${(e as Error).message.slice(0, 80)}`; }
  }
  return { siteSection: o.siteSection, hint, mismatch, expected, status, message, line: expected ? tdsLine(expected) : null };
}
