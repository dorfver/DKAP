// v48d (Decision Log 4.19, Mitesh's review of the e-mail drafts v2, 12-Dec; finalized 12-Dec 23:56): one house style for every
// portal e-mail – "Dear …" at the top and "Regards / Dorf Ketal" at the end; amounts in international grouping "₹ 999,999,999.00";
// dates DD-MMM-YYYY; suppliers read "Supplier Portal", Dorf Ketal users "AP Portal"; the AP contact is the unit's own AP address
// (setting ap_unit_contacts) or, for several / unknown units, "the Dorf Ketal AP team" with no address.
import type { Q } from '../db.js';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 14-Dec-2026 (India time for a timestamp; a plain YYYY-MM-DD date as it is) */
export function dmy(d: unknown): string {
  if (d == null || d === '') return '—';
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) { const [y, m, x] = d.split('-'); return `${x}-${MON[Number(m) - 1]}-${y}`; }
  const t = new Date(d as string | number | Date); if (isNaN(t.getTime())) return String(d);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'numeric', year: 'numeric' })
    .formatToParts(t).map(x => [x.type, x.value]));
  return `${p.day}-${MON[Number(p.month) - 1]}-${p.year}`;
}
/** 14-Dec-2026 10:00 (India time) */
export function dmyt(d: unknown): string {
  const t = new Date(d as string | number | Date); if (isNaN(t.getTime())) return String(d ?? '—');
  return `${dmy(t)} ${t.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })}`;
}
/** ₹ 53,500.00 – international grouping (Mitesh: "International style"); other currencies with their code */
export function money(n: unknown, currency = 'INR'): string {
  const v = Number(n ?? 0);
  const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${v < 0 ? '-' : ''}${currency === 'INR' ? '₹' : currency} ${s}`;
}
/** "Dear Mitesh Shah," / "Dear Sir / Madam," */
export const dear = (name?: string | null) => `Dear ${name && String(name).trim() ? String(name).trim() : 'Sir / Madam'},`;
export const REGARDS = 'Regards\nDorf Ketal';
/** The portal's name as the reader knows it */
export const portalName = (supplier: boolean) => supplier ? 'Supplier Portal' : 'AP Portal';
/** Wraps a body in the house style: greeting, text, sign-off. Already wrapped text is left alone. */
export function houseStyle(body: string, name?: string | null): string {
  const b = body.replace(/\s+$/, '');
  const head = /^Dear\b/.test(b) ? '' : `${dear(name)}\n\n`;
  const tail = /Regards\s*\n\s*Dorf Ketal\s*$/.test(b) ? '' : `\n\n${REGARDS}`;
  return `${head}${b}${tail}`;
}

/** v48d (4.19, Mitesh 12-Dec 23:54 "respective unit email. If it is multiple then no email just mention AP Team"):
 *  the AP contact for a mail about one unit (ORG_ID); several or unknown units -> "the Dorf Ketal AP team" with no address. */
export async function apContact(db: Q, orgIds: (number | null | undefined)[]): Promise<string> {
  const ids = [...new Set(orgIds.filter((x): x is number => x != null).map(Number))];
  if (ids.length === 1) {
    const v = (await db.query(`SELECT value FROM setting WHERE key='ap_unit_contacts'`)).rows[0]?.value ?? {};
    const e = String((v as Record<string, unknown>)[String(ids[0])] ?? '').trim();
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return `the Dorf Ketal AP team at ${e}`;
  }
  return 'the Dorf Ketal AP team';
}

/** A plain-text table for a mail body (Sr. No. first); long lists go as an Excel attachment instead (4.19). */
export function textTable(head: string[], rows: (string | number)[][]): string {
  const all = [['Sr. No.', ...head], ...rows.map((r, i) => [String(i + 1), ...r.map(String)])];
  const w = all[0].map((_, c) => Math.min(48, Math.max(...all.map(r => (r[c] ?? '').length))));
  const line = (r: string[]) => r.map((x, c) => (x ?? '').slice(0, 48).padEnd(w[c])).join(' | ').replace(/\s+$/, '');
  return [line(all[0]), w.map(n => '-'.repeat(n)).join('-+-'), ...all.slice(1).map(line)].join('\n');
}
/** more rows than this go to an Excel attachment (4.19: "Use excel report where transaction is more") */
export const MAX_ROWS_IN_BODY = 10;
export async function xlsxAttachment(name: string, sheet: string, head: string[], rows: (string | number | Date | null)[][]) {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet(sheet.slice(0, 31));
  ws.addRow(['Sr. No.', ...head]).font = { bold: true };
  rows.forEach((r, i) => ws.addRow([i + 1, ...r]));
  ws.columns.forEach(c => { c.width = 20; });
  return { filename: name, content: Buffer.from(await wb.xlsx.writeBuffer()), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
}

/** v48d (4.19 E28 – E32, E40 – E43): the bill table Mitesh drew – Sr. No. · Portal reference number · Invoice number · Invoice date ·
 *  Invoice amount · Supplier name (E40 also the currency). */
export async function billTable(db: Q, invoiceIds: number[], withCurrency = false): Promise<string> {
  if (!invoiceIds.length) return '';
  const rows = (await db.query(`SELECT i.id, i.portal_ref, i.invoice_num, i.invoice_date, i.invoice_total, COALESCE(i.currency, 'INR') AS currency, c.legal_name AS supplier
                                   FROM invoice i LEFT JOIN supplier_case c ON c.id=i.case_id WHERE i.id = ANY($1) ORDER BY i.id`, [invoiceIds])).rows;
  const head = ['Portal reference number', 'Invoice number', 'Invoice date', 'Invoice amount', ...(withCurrency ? ['Currency'] : []), 'Supplier name'];
  return textTable(head, rows.map(r => [r.portal_ref ?? '—', r.invoice_num ?? '—', dmy(r.invoice_date), money(r.invoice_total, withCurrency ? 'INR' : r.currency),
    ...(withCurrency ? [r.currency] : []), r.supplier ?? '—']));
}
