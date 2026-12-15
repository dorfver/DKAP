// v47 GSTR-2B (D19, Decision Log 3.54 / 3.56 / 3.58).
//  * The Tax team uploads the GSTR-2B Excel downloaded from the GST portal, one file per Dorf Ketal GSTIN and month (on the 14th;
//    a daily reminder from the 15th until each GSTIN has the month). Rows (B2B invoices, B2B credit / debit notes) are kept once per
//    document key: DK GSTIN + supplier GSTIN + document type + number + date.
//  * Every bill with GST input (PO, non-PO, recurring; credit / debit notes; not RCM, not imports / BOE, not without GST) is matched:
//    MATCHED, AMOUNT_DIFFERS (taxable or tax more than Rs 1 apart, or the date differs), NOT_IN_2B, ITC_NOT_AVAILABLE.
//  * Option A1: a bill due for payment and not in 2B gets a My work task for the AP user who sent it - split the GST into a held
//    instalment in the Invoice Workbench, or decide not to with the reason. The read-back (V54) checks the held instalment and, once
//    the bill is in 2B, the release. Paid in full while not in 2B: alert to that AP user, the reporting manager and the AP Manager.
//    After N months not in 2B: task for AP / Tax. Suppliers see GST held / released and get a monthly list. MSME bills are held too
//    (current practice; Sec 43B(h) for the tax team to review). Oracle has no API to split / hold an instalment (3.55).
import ExcelJS from 'exceljs';
import type { Q } from '../db.js';
import { audit } from './audit.js';
import { sendMail } from './mail.js';
import { MAX_ROWS_IN_BODY, REGARDS, billTable, dear, textTable, xlsxAttachment } from './mailText.js';
import { reportingManager, roleUsers } from './work.js';
import { oracleInvoicesOf, todayIst } from './advances.js';
// v47e (Decision Log 3.68, Mitesh 07-Dec 18:29): the consolidated GSTR-2B report (all DK GSTINs and months in one sheet, Return
// Period + Recipient GSTIN on every row, Invoice Key "TYPE|DK GSTIN|supplier GSTIN|date|number") is read too. A document is kept
// once per key (doc_key = the report's Invoice Key, built the same way for the GST portal file); the same key again with other
// amounts updates the row; an amendment (B2BA / CDNA) replaces the document it amends (Original Document Number / Date); credit
// notes keep their sign and never match an invoice of the same number; a document without GST (SEWOP, nil tax) is matched for
// presence only and never held. The ISD GSTIN gets GSTR-6A, not 2B: off the 2B upload, its bills not matched (6A: v48).
// For the tax team to review: SEZ without payment (SEWOP) not held; credit notes in 2B reduce ITC.

export type Gstr2bCfg = { uploadDay: number; holdDaysBeforeDue: number; amountTolerance: number; notIn2bMonths: number; supplierReminderDay: number; excludeGstins: string[] };
export async function gstCfg(db: Q): Promise<Gstr2bCfg> {
  const v = ((await db.query(`SELECT value FROM setting WHERE key='gstr2b'`)).rows[0]?.value ?? {}) as Record<string, any>;
  return { uploadDay: Number(v.uploadDay ?? 14), holdDaysBeforeDue: Number(v.holdDaysBeforeDue ?? 5), amountTolerance: Number(v.amountTolerance ?? 1),
    notIn2bMonths: Number(v.notIn2bMonths ?? 3), supplierReminderDay: Number(v.supplierReminderDay ?? 16),
    excludeGstins: (Array.isArray(v.excludeGstins) ? v.excludeGstins : ['27AAACD3819P3Z9']).map((g: string) => String(g).toUpperCase()) };
}
/** v47e: the Dorf Ketal GSTINs that take GSTR-2B - every active GSTIN of the location master except the ISD one(s) (GSTR-6A). */
export async function gstins2b(db: Q): Promise<{ gstin: string; locations: string; org_id: number }[]> {
  const cfg = await gstCfg(db);
  return (await db.query(`SELECT upper(dk_gstin) AS gstin, string_agg(DISTINCT dashboard_location, ', ') AS locations, min(org_id) AS org_id
                            FROM ou_location WHERE active AND dk_gstin IS NOT NULL GROUP BY upper(dk_gstin)
                          HAVING NOT bool_or(isd) AND NOT (upper(dk_gstin) = ANY($1)) ORDER BY 1`, [cfg.excludeGstins])).rows;
}
export async function isdGstins(db: Q): Promise<string[]> {
  const cfg = await gstCfg(db);
  return [...new Set([...cfg.excludeGstins, ...(await db.query(`SELECT DISTINCT upper(dk_gstin) g FROM ou_location WHERE isd AND dk_gstin IS NOT NULL`)).rows.map(r => r.g)])];
}
const inr = (n: unknown) => '₹' + Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const iso = (d: unknown) => d == null ? null : d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);

/** Invoice / note number as both sides write it: capitals, letters and digits only, no leading zeros; the portal's own
 *  suffixes for a re-submitted bill (-RE, -DM, -A, -B) are left out. */
export const normDocNum = (n: string) => String(n ?? '').toUpperCase().replace(/-(RE|DM|A|B)$/, '').replace(/[^A-Z0-9]/g, '').replace(/^0+/, '');

export type Row2b = { supplierGstin: string; supplierName: string | null; docType: 'INVOICE' | 'CREDIT_NOTE' | 'DEBIT_NOTE'; docNum: string; docDate: string | null;
  docValue: number | null; taxable: number | null; igst: number; cgst: number; sgst: number; cess: number; rcm: boolean; itcAvailable: boolean; itcReason: string | null; filingDate: string | null;
  // v47e: the consolidated report carries these on every row; the portal file gets them from the upload / its sheet
  dkGstin?: string; period?: string; docKey?: string; uniqueId?: string | null; tableType?: string | null; supplyType?: string | null;
  origDocNum?: string | null; origDocDate?: string | null; irn?: string | null; imsAction?: string | null; genDate?: string | null };

/** v47e: the document key - the consolidated report's Invoice Key, or built the same way: TYPE|DK GSTIN|supplier GSTIN|date|number
 *  (INV / CR / DR; an amendment RNV / RCR / RDR). */
export const docKeyOf = (dk: string, r: Row2b) => r.docKey ? String(r.docKey).trim().toUpperCase()
  : `${/A$/.test(String(r.tableType ?? '')) ? 'R' : ''}${r.docType === 'CREDIT_NOTE' ? 'CR' : r.docType === 'DEBIT_NOTE' ? 'DR' : /A$/.test(String(r.tableType ?? '')) ? 'NV' : 'INV'}|${dk.toUpperCase()}|${r.supplierGstin.toUpperCase()}|${r.docDate ?? ''}|${r.docNum.trim().toUpperCase()}`;

const GSTIN_RE = /^\d{2}[A-Z0-9]{10}[A-Z0-9]Z[A-Z0-9]$/;
const text = (v: unknown): string => {
  if (v == null) return '';
  if (typeof v === 'object') {
    const o = v as any;
    if (o.richText) return o.richText.map((x: any) => x.text).join('');
    if (o.text != null) return String(o.text);
    if (o.result != null) return String(o.result);
    if (v instanceof Date) return iso(v)!;
  }
  return String(v);
};
const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v;
  const t = text(v).replace(/[,₹\s]/g, ''); if (!t) return null;
  const n = Number(t); return Number.isFinite(n) ? n : null;
};
/** dd-mm-yyyy, dd/mm/yyyy, yyyy-mm-dd or an Excel date. */
export const parseDate = (v: unknown): string | null => {
  if (v instanceof Date) return iso(v);
  if (typeof v === 'number' && v > 20000 && v < 80000) { const d = new Date(Date.UTC(1899, 11, 30) + v * 86_400_000); return d.toISOString().slice(0, 10); }
  const t = text(v).trim(); let m;
  if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(t))) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = /^(\d{1,2})[-\s]([A-Za-z]{3})[-\s](\d{4})$/.exec(t))) {
    const mon = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2].toLowerCase());
    if (mon >= 0) return `${m[3]}-${String(mon + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  return null;
};

type Field = keyof Row2b | 'noteType';
const PATTERNS: [Field, RegExp][] = [
  ['supplierGstin', /gstin of supplier/], ['supplierName', /trade.*legal name|legal.*trade name|name of supplier/],
  ['noteType', /note type/], ['docNum', /(invoice|note|document) (number|no)/], ['docDate', /(invoice|note|document) date/],
  ['docValue', /(invoice|note|document) value/], ['rcm', /reverse charge/], ['taxable', /taxable value/],
  ['igst', /integrated tax/], ['cgst', /central tax/], ['sgst', /state.?\/?.?ut tax|state tax/], ['cess', /\bcess\b/],
  ['filingDate', /filing date/], ['itcAvailable', /itc availability|itc available/], ['itcReason', /^.*\breason\b/],
];

/** Reads one GSTR-2B Excel. Sheets B2B and B2B-CDNR (the amendment sheets B2BA / B2B-CDNRA too); the header row is the one with
 *  "GSTIN of supplier", its sub-header row under it. Also returns the GSTIN / period the "Read me" sheet names, when it does. */
export async function parse2b(buf: Buffer): Promise<{ rows: Row2b[]; gstin: string | null; period: string | null; sheets: string[]; layout: 'GST_PORTAL' | 'CONSOLIDATED' }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  const cons = consolidated(wb);
  if (cons) return { ...cons, gstin: null, period: null, layout: 'CONSOLIDATED' };
  const rows: Row2b[] = []; const sheets: string[] = [];
  let gstin: string | null = null; let period: string | null = null; let fy: string | null = null; let monthOnly: number | null = null;
  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  for (const ws of wb.worksheets) {
    const name = ws.name.trim().toUpperCase();
    if (/READ ?ME|SUMMARY/.test(name) && (!gstin || !period)) {
      ws.eachRow((r) => {
        const cells = (r.values as unknown[]).slice(1).map(text).map(x => x.trim());
        for (let i = 0; i < cells.length; i++) {
          const c = cells[i].toLowerCase();
          const nxt = cells.slice(i + 1).find(x => x) ?? '';
          if (!gstin && /^gstin\b/.test(c) && GSTIN_RE.test(nxt.toUpperCase())) gstin = nxt.toUpperCase();
          if (!fy && /financial year/.test(c)) { const f = /(\d{4})/.exec(nxt); if (f) fy = f[1]; }
          if (!period && /tax period|return period/.test(c)) {
            const m = /^(\d{2})[-/]?(\d{4})$/.exec(nxt.trim());
            const mon = /([A-Za-z]+)\W*(\d{4})?/.exec(nxt);
            if (m) period = `${m[2]}-${m[1]}`;
            else if (mon) {
              const k = MONTHS.findIndex(x => x.startsWith(mon[1].toLowerCase().slice(0, 3)));
              if (k >= 0) { if (mon[2]) period = `${mon[2]}-${String(k + 1).padStart(2, '0')}`; else monthOnly = k + 1; }
            }
          }
        }
      });
      continue;
    }
    const isCdn = /CDN/.test(name);
    if (!/^B2B/.test(name.replace(/\s/g, '')) || /ISD|IMPG/.test(name)) continue;
    let head = 0;
    for (let r = 1; r <= Math.min(12, ws.rowCount); r++) if ((ws.getRow(r).values as unknown[]).some(v => /gstin of supplier/i.test(text(v)))) { head = r; break; }
    if (!head) continue;
    sheets.push(ws.name);
    const width = ws.columnCount;
    const label = (c: number) => `${text(ws.getRow(head).getCell(c).value)} ${text(ws.getRow(head + 1).getCell(c).value)}`.toLowerCase().replace(/\s+/g, ' ').replace(/\(₹\)|\(rs\.?\)|₹/g, '').trim();
    const col: Partial<Record<Field, number>> = {};
    for (let c = 1; c <= width; c++) {
      const l = label(c);
      // a merged group heading ("Invoice details", "Tax Amount") repeats on the cells under it: the sub-header decides
      for (const [f, re] of PATTERNS) if (col[f] === undefined && re.test(l) && !(f === 'docDate' && /irn|filing/.test(l)) && !(f === 'itcReason' && col.itcReason !== undefined)) { col[f] = c; break; }
    }
    if (!col.supplierGstin || !col.docNum) continue;
    const start = (ws.getRow(head + 1).values as unknown[]).some(v => GSTIN_RE.test(text(v).trim().toUpperCase())) ? head + 1 : head + 2;
    for (let r = start; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const g = text(row.getCell(col.supplierGstin).value).trim().toUpperCase();
      if (!GSTIN_RE.test(g)) continue;
      const get = (f: Field) => col[f] ? row.getCell(col[f]!).value : null;
      const docNum = text(get('docNum')).trim(); if (!docNum) continue;
      const nt = text(get('noteType')).toLowerCase();
      const docType: Row2b['docType'] = !isCdn ? 'INVOICE' : /debit/.test(nt) ? 'DEBIT_NOTE' : 'CREDIT_NOTE';
      const itc = text(get('itcAvailable')).trim().toLowerCase();
      rows.push({ tableType: /CDN/.test(name) ? (/A$/.test(name.replace(/\W/g, '')) ? 'CDNA' : 'CDN') : (/A$/.test(name.replace(/\W/g, '')) ? 'B2BA' : 'B2B'),
        supplierGstin: g, supplierName: text(get('supplierName')).trim() || null, docType, docNum, docDate: parseDate(get('docDate')),
        docValue: num(get('docValue')), taxable: num(get('taxable')), igst: num(get('igst')) ?? 0, cgst: num(get('cgst')) ?? 0, sgst: num(get('sgst')) ?? 0,
        cess: num(get('cess')) ?? 0, rcm: /^y/i.test(text(get('rcm')).trim()), itcAvailable: !/^no?$/.test(itc), itcReason: text(get('itcReason')).trim() || null,
        filingDate: parseDate(get('filingDate')) });
    }
  }
  // "Tax Period: November" with "Financial Year: 2026-27": April - December of the first year, January - March of the next
  if (!period && monthOnly && fy) period = `${monthOnly >= 4 ? Number(fy) : Number(fy) + 1}-${String(monthOnly).padStart(2, '0')}`;
  return { rows, gstin, period, sheets, layout: 'GST_PORTAL' };
}

/** v47e: the consolidated GSTR-2B report - a sheet whose header row has Recipient GSTIN, Supplier GSTIN, Document Number and
 *  Return Period (the columns are found by name, in any order). Returns null when no sheet looks like it. */
function consolidated(wb: ExcelJS.Workbook): { rows: Row2b[]; sheets: string[] } | null {
  const H = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').replace(/[()₹]/g, '').trim();
  for (const ws of wb.worksheets) {
    let head = 0; let names: string[] = [];
    for (let r = 1; r <= Math.min(10, ws.rowCount); r++) {
      const v = (ws.getRow(r).values as unknown[]).slice(1).map(x => H(text(x)));
      if (v.includes('recipient gstin') && v.includes('supplier gstin') && v.some(x => /^document number$|^invoice number$/.test(x)) && v.includes('return period')) { head = r; names = v; break; }
    }
    if (!head) continue;
    const c = (re: RegExp) => { const i = names.findIndex(x => re.test(x)); return i < 0 ? 0 : i + 1; };
    const col = {
      period: c(/^return period$/), dk: c(/^recipient gstin$/), sup: c(/^supplier gstin$/), name: c(/^supplier name$|trade.*name/), type: c(/^document type$/),
      supply: c(/^supply type$/), num: c(/^document number$|^invoice number$/), date: c(/^document date$|^invoice date$/), taxable: c(/^taxable value/),
      igst: c(/^igst amount$|^integrated tax/), cgst: c(/^cgst amount$|^central tax/), sgst: c(/^sgst amount$|^state.*tax/), cess: c(/^cess amount$|^cess$/),
      value: c(/^invoice value$|^document value$/), rcm: c(/^reverse charge/), itc: c(/^itc availability$/), reason: c(/reason for itc unavailability/),
      table: c(/^table type$/), origNum: c(/^original document number$/), origDate: c(/^original document date$/), key: c(/^invoice key$/), uid: c(/^uniqueid$|^unique id$/),
      irn: c(/^irn no$|^irn$/), ims: c(/^ims action$/), gen: c(/2b.?generation ?date/), filed: c(/gstr-1\/5\/6 filing date|filing date/),
    };
    const rows: Row2b[] = [];
    for (let r = head + 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r); const g = (k: number) => k ? row.getCell(k).value : null;
      const sup = text(g(col.sup)).trim().toUpperCase(); const dk = text(g(col.dk)).trim().toUpperCase();
      const docNum = text(g(col.num)).trim();
      if (!GSTIN_RE.test(sup) || !GSTIN_RE.test(dk) || !docNum) continue;
      const p = text(g(col.period)).trim().replace(/\D/g, '').padStart(6, '0');        // MMYYYY
      const period = /^\d{6}$/.test(p) && Number(p.slice(0, 2)) >= 1 && Number(p.slice(0, 2)) <= 12 ? `${p.slice(2)}-${p.slice(0, 2)}` : undefined;
      const t = text(g(col.type)).trim().toUpperCase(); const tt = text(g(col.table)).trim().toUpperCase() || null;
      const docType: Row2b['docType'] = t === 'C' || /CREDIT/.test(t) ? 'CREDIT_NOTE' : t === 'D' || /DEBIT/.test(t) ? 'DEBIT_NOTE' : 'INVOICE';
      const itc = text(g(col.itc)).trim().toLowerCase();
      rows.push({ dkGstin: dk, period, supplierGstin: sup, supplierName: text(g(col.name)).trim() || null, docType, docNum, docDate: parseDate(g(col.date)),
        docValue: num(g(col.value)), taxable: num(g(col.taxable)), igst: num(g(col.igst)) ?? 0, cgst: num(g(col.cgst)) ?? 0, sgst: num(g(col.sgst)) ?? 0,
        cess: num(g(col.cess)) ?? 0, rcm: /^y/i.test(text(g(col.rcm)).trim()), itcAvailable: !/^no?$/.test(itc), itcReason: text(g(col.reason)).trim() || null,
        filingDate: parseDate(g(col.filed)), docKey: text(g(col.key)).trim() || undefined, uniqueId: text(g(col.uid)).trim() || null, tableType: tt,
        supplyType: t || null, origDocNum: text(g(col.origNum)).trim() || null, origDocDate: parseDate(g(col.origDate)), irn: text(g(col.irn)).trim() || null,
        imsAction: text(g(col.ims)).trim() || null, genDate: parseDate(g(col.gen)) });
    }
    return { rows, sheets: [ws.name] };
  }
  return null;
}

/** v47g (Mitesh 08-Dec): the consolidated GSTR-6A of the ISD GSTIN, a CSV (Consolidated_GSTR_6A_*.csv): one row per document line,
 *  "Recipent GSTIN" (sic), Document Type INV / CN / DN / RNV, Document Number with a leading apostrophe, Invoice Key per document.
 *  Lines of one document are added up. */
export function parse6a(buf: Buffer): { rows: Row2b[]; sheets: string[] } | null {
  const t = buf.toString('utf8').replace(/^\uFEFF/, '');
  const recs: string[][] = []; let cur: string[] = [], f = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; continue; }
    if (ch === '"') q = true; else if (ch === ',') { cur.push(f); f = ''; } else if (ch === '\n' || ch === '\r') { if (ch === '\r' && t[i + 1] === '\n') i++; cur.push(f); recs.push(cur); cur = []; f = ''; } else f += ch;
  }
  if (f || cur.length) { cur.push(f); recs.push(cur); }
  const H = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const head = (recs[0] ?? []).map(H);
  if (!head.some(h => /^recipi?ent gstin$/.test(h)) || !head.includes('supplier gstin') || !head.includes('document number')) return null;
  const c = (re: RegExp) => head.findIndex(x => re.test(x));
  const col = { period: c(/^return period$/), dk: c(/^recipi?ent gstin$/), sup: c(/^supplier gstin$/), name: c(/^supplier legal name$/), type: c(/^document type$/),
    num: c(/^document number$/), date: c(/^document date$/), taxable: c(/^taxable value$/), igst: c(/^integrated tax/), cgst: c(/^central tax/), sgst: c(/^state.*tax/),
    cess: c(/^cess/), value: c(/^invoice value$/), rcm: c(/^reverse charge/), table: c(/^table type$/), origNum: c(/^original document number$/), origDate: c(/^original document date$/),
    key: c(/^invoice key$/), uid: c(/^uniqueid$/), irn: c(/^irn$/), filed: c(/^gstr1-filingperiod$/), source: c(/^source type$/) };
  const g = (r: string[], k: number) => (k < 0 ? '' : String(r[k] ?? '')).trim();
  const n = (v: string) => { const x = Number(v.replace(/,/g, '')); return v === '' || !Number.isFinite(x) ? null : x; };
  const by = new Map<string, Row2b>();
  for (const r of recs.slice(1)) {
    const sup = g(r, col.sup).toUpperCase(); const dk = g(r, col.dk).toUpperCase(); const docNum = g(r, col.num).replace(/^'+/, '').trim();
    if (!GSTIN_RE.test(sup) || !GSTIN_RE.test(dk) || !docNum) continue;
    const p = g(r, col.period).replace(/\D/g, '').padStart(6, '0');
    const period = /^\d{6}$/.test(p) && Number(p.slice(0, 2)) >= 1 && Number(p.slice(0, 2)) <= 12 ? `${p.slice(2)}-${p.slice(0, 2)}` : undefined;
    const ty = g(r, col.type).toUpperCase(); const tt = g(r, col.table).toUpperCase() || null;
    const docType: Row2b['docType'] = /^R?CN$|CREDIT/.test(ty) ? 'CREDIT_NOTE' : /^R?DN$|DEBIT/.test(ty) ? 'DEBIT_NOTE' : 'INVOICE';
    const key = `6A|${(g(r, col.key) || `${sup}|${dk}|${docNum}|${g(r, col.date)}|${ty}`).toUpperCase()}`;
    const amt = { taxable: n(g(r, col.taxable)) ?? 0, igst: n(g(r, col.igst)) ?? 0, cgst: n(g(r, col.cgst)) ?? 0, sgst: n(g(r, col.sgst)) ?? 0, cess: n(g(r, col.cess)) ?? 0 };
    const was = by.get(key);
    if (was) { was.taxable = (was.taxable ?? 0) + amt.taxable; was.igst += amt.igst; was.cgst += amt.cgst; was.sgst += amt.sgst; was.cess += amt.cess; continue; }
    by.set(key, { dkGstin: dk, period, supplierGstin: sup, supplierName: g(r, col.name) || null, docType, docNum, docDate: /^\d{4}-\d{2}-\d{2}$/.test(g(r, col.date)) ? g(r, col.date) : null,
      docValue: n(g(r, col.value)), ...amt, rcm: /^y/i.test(g(r, col.rcm)), itcAvailable: true, itcReason: null, filingDate: null, docKey: key,
      uniqueId: g(r, col.uid) || null, tableType: tt, supplyType: ty || null, origDocNum: g(r, col.origNum).replace(/^'+/, '') || null,
      origDocDate: /^\d{4}-\d{2}-\d{2}$/.test(g(r, col.origDate)) ? g(r, col.origDate) : null, irn: g(r, col.irn) || null, imsAction: null, genDate: null });
  }
  return { rows: [...by.values()].map(r => ({ ...r, taxable: Math.round((r.taxable ?? 0) * 100) / 100 })), sheets: ['CSV'] };
}

/** v47e: saves an upload. Each row is kept once per document key: a new key is added; the same key with other amounts updates
 *  the row (change_log, updated_upload_id); the same amounts count as unchanged. An amendment marks the document it amends
 *  (same DK GSTIN, supplier GSTIN, type, original number / date) as amended_by it. Rows of an ISD GSTIN or a GSTIN not in the
 *  location master are skipped. */
export async function save2b(db: Q, d: { layout: 'GST_PORTAL' | 'CONSOLIDATED' | 'GSTR6A'; dkGstin: string | null; period: string | null; fileName: string; sha256: string; rows: Row2b[] }, by: number) {
  const six = d.layout === 'GSTR6A';   // v47g: the GSTR-6A rows belong to the ISD GSTIN only; the 2B rows to every other GSTIN
  const ok = new Set((await gstins2b(db)).map(g => g.gstin)); const isd = new Set(await isdGstins(db));
  const skipped: Record<string, number> = {};
  const rows = d.rows.map(r => ({ ...r, dkGstin: (r.dkGstin ?? d.dkGstin ?? '').toUpperCase(), period: r.period ?? d.period ?? undefined }))
    .filter(r => { const why = six ? (!isd.has(r.dkGstin) ? `${r.dkGstin} is not the ISD GSTIN (GSTR-6A is for the ISD only)` : !r.period ? 'no return period' : '')
      : isd.has(r.dkGstin) ? `${r.dkGstin} is the ISD GSTIN (upload its GSTR-6A)` : !ok.has(r.dkGstin) ? `${r.dkGstin} is not in the location master` : !r.period ? 'no return period' : '';
      if (why) skipped[why] = (skipped[why] ?? 0) + 1; return !why; });
  // the consolidated report is the whole entity's: it covers every 2B GSTIN for its months, even one without documents that month
  const gstins = d.layout === 'CONSOLIDATED' && !d.dkGstin ? [...ok].sort() : six ? [...isd].sort() : [...new Set(rows.map(r => r.dkGstin))].sort();
  const periods = [...new Set(rows.map(r => r.period!))].sort();
  const skipNote = Object.entries(skipped).map(([k, n]) => `${n} row(s): ${k}`).join('; ') || null;
  const up = (await db.query(`INSERT INTO gstr2b_upload(dk_gstin, period, file_name, sha256, rows_read, uploaded_by, layout, gstins, periods, rows_skipped, skip_note, return_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [gstins.length === 1 ? gstins[0] : null, periods.length === 1 ? periods[0] : null, d.fileName, d.sha256, d.rows.length, by, d.layout, gstins, periods,
     d.rows.length - rows.length, skipNote, six ? '6A' : '2B'])).rows[0];
  let fresh = 0, updated = 0, same = 0, amended = 0;
  const amends: { id: number; r: typeof rows[number] }[] = [];
  for (const r of rows) {
    const key = docKeyOf(r.dkGstin, r);
    const vals = [r.period, r.supplierGstin, r.supplierName, r.docType, r.docNum, normDocNum(r.docNum), r.docDate, r.docValue, r.taxable, r.igst, r.cgst, r.sgst, r.cess, r.rcm,
      r.itcAvailable, r.itcReason, r.filingDate, r.uniqueId ?? null, r.tableType ?? null, r.supplyType ?? null, r.origDocNum ?? null, r.origDocNum ? normDocNum(r.origDocNum) : null,
      r.origDocDate ?? null, r.irn ?? null, r.imsAction ?? null, r.genDate ?? null];
    const was = (await db.query(`SELECT id, taxable, igst, cgst, sgst, cess, doc_value, itc_available, doc_date FROM gstr2b_row WHERE doc_key=$1`, [key])).rows[0];
    let id: number;
    if (!was) {
      id = (await db.query(`INSERT INTO gstr2b_row(upload_id, dk_gstin, doc_key, period, supplier_gstin, supplier_name, doc_type, doc_num, doc_num_norm, doc_date, doc_value, taxable,
            igst, cgst, sgst, cess, rcm, itc_available, itc_reason, filing_date, unique_id, table_type, supply_type, orig_doc_num, orig_doc_num_norm, orig_doc_date, irn, ims_action, gen_date)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29) RETURNING id`,
        [up.id, r.dkGstin, key, ...vals])).rows[0].id;
      fresh++;
    } else {
      id = Number(was.id);
      const n2 = (x: unknown) => Number(x ?? 0).toFixed(2);
      const diff = ([['taxable', r.taxable], ['igst', r.igst], ['cgst', r.cgst], ['sgst', r.sgst], ['cess', r.cess], ['doc_value', r.docValue]] as [string, unknown][])
        .filter(([k, v]) => n2(was[k]) !== n2(v)).map(([k, v]) => ({ field: k, was: was[k], now: v }));
      if (Boolean(was.itc_available) !== r.itcAvailable) diff.push({ field: 'itc_available', was: was.itc_available, now: r.itcAvailable });
      if (diff.length) {
        await db.query(`UPDATE gstr2b_row SET period=$2, supplier_gstin=$3, supplier_name=$4, doc_type=$5, doc_num=$6, doc_num_norm=$7, doc_date=$8, doc_value=$9, taxable=$10,
              igst=$11, cgst=$12, sgst=$13, cess=$14, rcm=$15, itc_available=$16, itc_reason=$17, filing_date=$18, unique_id=$19, table_type=$20, supply_type=$21, orig_doc_num=$22,
              orig_doc_num_norm=$23, orig_doc_date=$24, irn=$25, ims_action=$26, gen_date=$27, updated_upload_id=$28, updated_at=now(),
              change_log = change_log || jsonb_build_array(jsonb_build_object('at', now(), 'upload', $29::text, 'changes', $30::jsonb))
            WHERE id=$1`, [id, ...vals, up.id, up.ref, JSON.stringify(diff)]);
        updated++;
      } else same++;
    }
    if (r.origDocNum && /A$/.test(String(r.tableType ?? ''))) amends.push({ id, r });
  }
  // amendments: the document amended is superseded (only the latest version is matched)
  for (const { id, r } of amends) {
    const x = await db.query(`UPDATE gstr2b_row SET amended_by=$1 WHERE id<>$1 AND dk_gstin=$2 AND supplier_gstin=$3 AND doc_type=$4 AND doc_num_norm=$5
          AND ($6::date IS NULL OR doc_date=$6::date) AND (amended_by IS NULL OR amended_by < $1) RETURNING id`,
      [id, r.dkGstin, r.supplierGstin, r.docType, normDocNum(r.origDocNum!), r.origDocDate ?? null]);
    amended += x.rowCount ?? 0;
  }
  await db.query(`UPDATE gstr2b_upload SET rows_new=$2, rows_dup=$3, rows_updated=$4, rows_amended=$5 WHERE id=$1`, [up.id, fresh, same, updated, amended]);
  if (six) await db.query(`UPDATE gstr2b_row SET return_type='6A' WHERE doc_key LIKE '6A|%' AND return_type <> '6A'`);
  await audit(db, { actorId: by, action: 'GSTR2B_UPLOADED', entity: 'gstr2b_upload', entityKey: up.ref,
    newValue: { layout: d.layout, gstins, periods, file: d.fileName, rows: d.rows.length, new: fresh, updated, unchanged: same, amended, skipped: d.rows.length - rows.length } });
  return { ...up, rows_new: fresh, rows_dup: same, rows_updated: updated, rows_amended: amended, rows_skipped: d.rows.length - rows.length, skip_note: skipNote, gstins, periods };
}

const DOC_TYPE: Record<string, Row2b['docType']> = { 'Tax Invoice': 'INVOICE', 'Bill of Supply': 'INVOICE', 'Debit Note': 'DEBIT_NOTE', 'Credit Note': 'CREDIT_NOTE' };

/** Bills the 2B match covers: GST input on the bill, not RCM, not imports, not advances / LD memos; not rejected or cancelled. */
// v47e: bills without GST (SEZ without payment) are matched too - for presence only, never held
const ELIGIBLE = `i.kind IN ('NONPO','PO','RECURRING') AND i.doc_type IN ('Tax Invoice','Debit Note','Credit Note') AND NOT i.reverse_charge AND NOT i.is_import
  AND i.status NOT IN ('REJECTED','CANCELLED')`;

/** Matches every eligible bill with the 2B rows (all uploads). Returns the counts per result. */
export async function match2b(db: Q) {
  const cfg = await gstCfg(db); const tol = cfg.amountTolerance;
  const bills = (await db.query(`SELECT i.id, i.invoice_num, i.invoice_date, i.doc_type, i.taxable_total, i.gst_total, l.dk_gstin, s.gstin AS sup_gstin, m.status AS was,
       m.manual_row, m.row_id AS linked_row, lu.full_name AS linked_name, m.link_note
      FROM invoice i JOIN ou_location l ON l.id=i.ou_location_id JOIN supplier_site s ON s.id=i.sup_gst_site_id LEFT JOIN gst_match m ON m.invoice_id=i.id
     LEFT JOIN app_user lu ON lu.id=m.linked_by
     WHERE ${ELIGIBLE} AND l.dk_gstin IS NOT NULL AND s.gstin IS NOT NULL
       AND (NOT (upper(l.dk_gstin) = ANY($1)) OR EXISTS (SELECT 1 FROM gstr2b_row r6 WHERE r6.return_type='6A'))`, [await isdGstins(db)])).rows;   // v47g: ISD bills once a GSTR-6A is in
  const counts: Record<string, number> = { MATCHED: 0, AMOUNT_DIFFERS: 0, NOT_IN_2B: 0, ITC_NOT_AVAILABLE: 0 };
  for (const b of bills) {
    // v47e: only the latest version of a document (not amended since); an amendment also answers to the number it amends
    // v47f (3.69): a bill the Tax team linked by hand keeps its 2B row; a row linked by hand to another bill is not taken automatically
    const cands = b.manual_row && b.linked_row ? (await db.query(`SELECT * FROM gstr2b_row WHERE id=$1`, [b.linked_row])).rows
      : (await db.query(`SELECT * FROM gstr2b_row r WHERE dk_gstin=$1 AND supplier_gstin=$2 AND doc_type=$3 AND amended_by IS NULL
         AND (doc_num_norm=$4 OR orig_doc_num_norm=$4) AND NOT EXISTS (SELECT 1 FROM gst_match mm WHERE mm.row_id=r.id AND mm.manual_row AND mm.invoice_id<>$6)
         ORDER BY (doc_date=$5::date) DESC, (doc_num_norm=$4) DESC, id DESC`,
      [String(b.dk_gstin).toUpperCase(), String(b.sup_gstin).toUpperCase(), DOC_TYPE[b.doc_type], normDocNum(b.invoice_num), iso(b.invoice_date), b.id])).rows;
    let status = 'NOT_IN_2B'; let row: any = null; let note: string | null = null;
    if (cands.length) {
      row = cands[0];
      // credit notes are negative in 2B: amounts are compared without their sign
      const tax = Math.abs(Number(row.igst) + Number(row.cgst) + Number(row.sgst));
      const diffs: string[] = [];
      if (iso(row.doc_date) !== iso(b.invoice_date) && !(row.orig_doc_date && iso(row.orig_doc_date) === iso(b.invoice_date))) diffs.push(`date ${iso(row.doc_date)} in 2B, ${iso(b.invoice_date)} on the bill`);
      if (row.taxable != null && Math.abs(Math.abs(Number(row.taxable)) - Math.abs(Number(b.taxable_total))) > tol) diffs.push(`taxable ${inr(Math.abs(Number(row.taxable)))} in 2B, ${inr(Math.abs(Number(b.taxable_total)))} on the bill`);
      if (Math.abs(tax - Math.abs(Number(b.gst_total))) > tol) diffs.push(`GST ${inr(tax)} in 2B, ${inr(Math.abs(Number(b.gst_total)))} on the bill`);
      if (/A$/.test(String(row.table_type ?? ''))) diffs.length ? diffs.push(`amended in 2B ${row.period}`) : (note = `As amended in 2B ${row.period}`);
      // a manual link: the dates / numbers may differ by nature - only the amounts decide; the note says who linked it and why
      if (b.manual_row) { for (let i = diffs.length - 1; i >= 0; i--) if (/^date /.test(diffs[i])) diffs.splice(i, 1);
        const by = `Linked by hand by ${b.linked_name ?? 'the Tax team'}${b.link_note ? ` – ${b.link_note}` : ''}`;
        note = diffs.length ? null : [by, note].filter(Boolean).join('; '); if (diffs.length) diffs.unshift(by); }
      if (!row.itc_available) { status = 'ITC_NOT_AVAILABLE'; note = row.itc_reason ? `ITC not available: ${row.itc_reason}` : 'ITC not available in 2B'; }
      else if (diffs.length) { status = 'AMOUNT_DIFFERS'; note = diffs.join('; '); }
      else status = 'MATCHED';
    }
    counts[status]++;
    await db.query(`INSERT INTO gst_match(invoice_id, status, row_id, diff_note, period, matched_at) VALUES ($1,$2,$3,$4,$5, CASE WHEN $2='MATCHED' THEN now() END)
      ON CONFLICT (invoice_id) DO UPDATE SET status=EXCLUDED.status, row_id=EXCLUDED.row_id, diff_note=EXCLUDED.diff_note, period=EXCLUDED.period, checked_at=now(),
        matched_at=CASE WHEN EXCLUDED.status='MATCHED' THEN COALESCE(gst_match.matched_at, now()) ELSE NULL END`,
      [b.id, status, row?.id ?? null, note, row?.period ?? null]);
    if (b.was && b.was !== status) await audit(db, { actorId: null, action: 'GSTR2B_MATCH_CHANGED', entity: 'invoice', entityKey: String(b.id), oldValue: { status: b.was }, newValue: { status, note } });
  }
  return counts;
}

/** 2B rows no portal bill stands for (the "In 2B, no portal bill" list). */
export async function rowsWithoutBill(db: Q, dkGstins?: string[] | null) {
  return (await db.query(`SELECT r.*, u.ref AS upload_ref FROM gstr2b_row r JOIN gstr2b_upload u ON u.id=r.upload_id
     WHERE ($1::text[] IS NULL OR r.dk_gstin = ANY($1)) AND r.amended_by IS NULL AND NOT EXISTS (SELECT 1 FROM gst_match m WHERE m.row_id=r.id)
     ORDER BY r.period DESC, r.supplier_gstin, r.doc_num LIMIT 5000`, [dkGstins ?? null])).rows;
}

// ---------------------------------------------------------------- option A1 and the alerts (run every few minutes)
type Sched = { payment_num: number; amount_remaining: number; hold_flag: string | null; gross_amount: number };
const heldEqualsGst = (s: Sched[], gst: number, tol: number) => s.some(x => x.hold_flag === 'Y' && Math.abs(Number(x.amount_remaining) - gst) <= tol);

export async function gstHoldTick(db: Q, now = new Date()) {
  const cfg = await gstCfg(db); const today = todayIst(now); let n = 0;
  const rows = (await db.query(`SELECT m.*, i.id AS inv_id, i.kind, i.oracle_invoice_id, i.portal_ref, i.invoice_num, i.invoice_date, i.gst_total, i.invoice_total, i.reviewed_by, i.org_id, i.msme,
       c.legal_name FROM gst_match m JOIN invoice i ON i.id=m.invoice_id JOIN supplier_case c ON c.id=i.case_id WHERE i.status='IN_ORACLE'`)).rows;
  for (const r of rows) {
    const ids = await oracleInvoicesOf(db, { id: r.inv_id, kind: r.kind, oracle_invoice_id: r.oracle_invoice_id });
    if (!ids.length) continue;
    const ois = (await db.query(`SELECT * FROM ora_invoice WHERE invoice_id = ANY($1) AND cancelled_date IS NULL`, [ids])).rows;
    if (!ois.length) continue;
    const sched = (await db.query(`SELECT * FROM ora_pay_sched WHERE invoice_id = ANY($1)`, [ids])).rows as Sched[];
    const paid = ois.every(o => o.payment_status_flag === 'Y');
    const due = ois.map(o => iso(o.first_due_date)).filter(Boolean).sort()[0] as string | undefined;
    const gst = Number(r.gst_total);
    if (!(gst > 0)) continue;   // v47e: nothing to hold on a bill without GST (SEWOP / nil tax) - matched for presence only
    const set = async (sql: string, args: unknown[] = []) => { await db.query(`UPDATE gst_match SET ${sql} WHERE invoice_id=$1`, [r.inv_id, ...args]); n++; };
    const notIn = r.status === 'NOT_IN_2B';
    // 1. due soon and not in 2B: AP decides (split and hold the GST in Oracle, or not)
    if (notIn && r.hold_state === 'NONE' && !paid && due) {
      const dueDay = new Date(due + 'T00:00:00Z'); dueDay.setUTCDate(dueDay.getUTCDate() - cfg.holdDaysBeforeDue);
      if (today >= dueDay.toISOString().slice(0, 10)) {
        await set(`hold_state='TO_DECIDE'`);
        await audit(db, { actorId: null, action: 'GST_HOLD_TO_DECIDE', entity: 'invoice', entityKey: String(r.inv_id), newValue: { due, gst, msme: r.msme } });
      }
    }
    // in 2B before AP decided: nothing to hold any more
    if (!notIn && r.hold_state === 'TO_DECIDE') await set(`hold_state='NONE'`);
    // 2. AP says it held the GST: the read-back must show a held instalment of the GST amount
    if (r.hold_state === 'HELD' && !r.held_seen_at && heldEqualsGst(sched, gst, cfg.amountTolerance)) {
      await set(`held_seen_at=now()`);
      await audit(db, { actorId: null, action: 'GST_HOLD_SEEN_IN_ORACLE', entity: 'invoice', entityKey: String(r.inv_id), newValue: { gst } });
    }
    // 3. now in 2B with the GST held: AP releases it
    if (r.status === 'MATCHED' && r.hold_state === 'HELD') await set(`hold_state='TO_RELEASE'`);
    if (r.hold_state === 'TO_RELEASE' && r.release_at && !r.release_seen_at && !sched.some(s => s.hold_flag === 'Y')) {
      await set(`release_seen_at=now(), hold_state='RELEASED'`);
      await audit(db, { actorId: null, action: 'GST_RELEASE_SEEN_IN_ORACLE', entity: 'invoice', entityKey: String(r.inv_id) });
    }
    // 4. paid in full while not in 2B / 6A: recorded now; v48d (4.19 E72, Mitesh "Once a day with all the invoices paid during the day"):
    //    paidNotIn2bDigest mails the AP user who handled the bill, the reporting manager and the AP Manager once a day with all of them
    if (notIn && paid && !r.paid_alert_at) {
      await set(`paid_alert_at=now()`);
      await audit(db, { actorId: null, action: 'GST_PAID_NOT_IN_2B_ALERT', entity: 'invoice', entityKey: String(r.inv_id), newValue: { gst, mailed: 'daily list' } });
    }
    // 5. N months not in 2B: task for AP / Tax
    const months = (new Date(today).getUTCFullYear() - new Date(iso(r.invoice_date)!).getUTCFullYear()) * 12 + (new Date(today).getUTCMonth() - new Date(iso(r.invoice_date)!).getUTCMonth());
    if (notIn && !r.overdue_at && months >= cfg.notIn2bMonths) {
      await set(`overdue_at=now()`);
      // v48d (4.19 E73, Mitesh 12-Dec 23:54 "both"): the Tax team, the AP user who sent the bill to Oracle and the AP review owner
      const to73 = (await roleUsers(db, ['GST_TAX'], null)).map(t => t.login_id);
      if (r.reviewed_by) { const ap = (await db.query(`SELECT login_id FROM app_user WHERE id=$1 AND status='ACTIVE'`, [r.reviewed_by])).rows[0]; if (ap) to73.push(ap.login_id); }
      try { const { ownerFor } = await import('./work.js'); const o = await ownerFor(db, 'AP_REVIEW', { orgId: Number(r.org_id), location: r.dashboard_location ?? null });
        const u = o?.userId ? (await db.query(`SELECT login_id FROM app_user WHERE id=$1 AND status='ACTIVE'`, [o.userId])).rows[0] : null; if (u) to73.push(u.login_id); } catch { /* no owner master row */ }
      for (const e of [...new Set(to73.map(x => x.toLowerCase()))]) await sendMail(db, e, `Not in GSTR-2B / GSTR-6A for ${cfg.notIn2bMonths} months: ${r.legal_name} ${r.invoice_num} (${r.portal_ref})`,
        `The invoice below is still not in GSTR-2B / GSTR-6A after ${cfg.notIn2bMonths} months (GST ${inr(gst)}). It is in My work for AP / Tax (GSTR-2B › Match results).\n\n${await billTable(db, [Number(r.inv_id)])}`);
    }
  }
  return n;
}

/** Daily: 2B upload reminders to the Tax team from the day after uploadDay; the supplier's monthly list on supplierReminderDay. */
export async function gstNoticeTick(db: Q, now = new Date()) {
  const cfg = await gstCfg(db); const today = todayIst(now); const day = Number(today.slice(8, 10)); let n = 0;
  const once = async (kind: string, key: string) => (await db.query(`INSERT INTO gst_notice(kind, key) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1`, [kind, key])).rowCount! > 0;
  // the month 2B is for: the previous month
  const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1);
  const period = d.toISOString().slice(0, 7);
  if (day > cfg.uploadDay) {
    // v47e: an upload covers every GSTIN and month it names (a consolidated report covers several); the ISD GSTIN takes 6A
    const gstins = (await gstins2b(db)).map(g => g.gstin);
    const have = new Set((await db.query(`SELECT DISTINCT upper(g) g FROM gstr2b_upload u, unnest(u.gstins) g WHERE $1 = ANY(u.periods)`, [period])).rows.map(r => r.g));
    const missing = gstins.filter(g => !have.has(g));
    // v48d (4.19 E70 "And also for GSTR-6A"): the ISD GSTIN's GSTR-6A for the month too
    const missing6a = (await isdGstins(db)).filter(g => /^\d{2}[A-Z0-9]{13}$/.test(g) && !have.has(g));
    if ((missing.length || missing6a.length) && await once('2B_UPLOAD', today)) {
      const what = [missing.length && `GSTR-2B for: ${missing.join(', ')}`, missing6a.length && `GSTR-6A (ISD) for: ${missing6a.join(', ')}`].filter(Boolean).join('\n');
      for (const t of await roleUsers(db, ['GST_TAX'], null)) await sendMail(db, t.login_id, `GSTR-2B / GSTR-6A ${period}: ${missing.length + missing6a.length} GSTIN(s) not uploaded yet`,
        `These returns for ${period} are not yet on the portal:\n${what}\n\nPlease download them from the GST portal and upload them (GSTR-2B › Upload). Bills due for payment are checked against them.`);
      n++;
    }
  }
  if (day === cfg.supplierReminderDay) {
    const sup = (await db.query(`SELECT c.id, c.legal_name, c.contact_email, u.login_id, array_agg(i.invoice_num || ' of ' || to_char(i.invoice_date,'DD-MM-YYYY') || ' (GST ' || i.gst_total || ')' ORDER BY i.invoice_date) AS bills
        FROM gst_match m JOIN invoice i ON i.id=m.invoice_id JOIN supplier_case c ON c.id=i.case_id LEFT JOIN app_user u ON u.id=c.app_user_id AND u.status='ACTIVE'
       WHERE m.status='NOT_IN_2B' AND to_char(i.invoice_date,'YYYY-MM') <= $1 GROUP BY c.id, c.legal_name, c.contact_email, u.login_id`, [period])).rows;
    for (const s of sup) {
      const to = s.login_id ?? s.contact_email; if (!to || !(await once('SUPPLIER_2B', `${s.id}:${today.slice(0, 7)}`))) continue;
      await sendMail(db, to, `Dorf Ketal: invoices not in our GSTR-2B/GSTR-6A`, `Dear ${s.legal_name},\n\nThese invoices of yours are not in Dorf Ketal's GSTR-2B/GSTR-6A yet:\n- ${s.bills.join('\n- ')}\n\nPlease report them in your GSTR-1 / IFF. Until they appear, the GST part of a payment may be held. The status shows on the supplier portal (Invoices › Payments).`);   // v48e: sign-off added by sendMail (4.19)
      await db.query(`UPDATE gst_match m SET supplier_told_at=now() FROM invoice i WHERE i.id=m.invoice_id AND i.case_id=$1 AND m.status='NOT_IN_2B'`, [s.id]);
      n++;
    }
  }
  return n;
}

/** Plain words for the supplier (Payments page). */
export const supplierGstText = (m: { status: string; hold_state: string } | null | undefined) => !m ? null
  : ['HELD', 'TO_RELEASE'].includes(m.hold_state) ? 'GST held: not in Dorf Ketal\'s GSTR-2B yet (report it in your GSTR-1)'
  : m.hold_state === 'RELEASED' ? 'GST released' : m.status === 'NOT_IN_2B' ? 'Not in Dorf Ketal\'s GSTR-2B yet' : null;

/** v48d (4.19 E72, Mitesh "Once a day with all the invoices paid during the day"): one mail a day (setting gst_paid_digest.time, 19:00
 *  IST) to each AP user who handled such a bill, their reporting manager and the AP Manager(s) of the unit, with every bill paid in full
 *  in Oracle while not in GSTR-2B / GSTR-6A that was found since the last mail. */
export async function paidNotIn2bDigest(db: Q, now = new Date()): Promise<number> {
  const cfg = (await db.query(`SELECT value FROM setting WHERE key='gst_paid_digest'`)).rows[0]?.value ?? {};
  const [hh, mm] = String(cfg.time ?? '19:00').split(':').map(Number);
  const ist = new Date(now.getTime() + 330 * 60_000);
  if (ist.getUTCHours() * 60 + ist.getUTCMinutes() < (hh || 19) * 60 + (mm || 0)) return 0;
  const day = ist.toISOString().slice(0, 10);
  const rows = (await db.query(`SELECT m.invoice_id, i.portal_ref, i.invoice_num, i.invoice_date, i.gst_total, i.org_id, i.reviewed_by, c.legal_name
                                   FROM gst_match m JOIN invoice i ON i.id=m.invoice_id JOIN supplier_case c ON c.id=i.case_id
                                  WHERE m.paid_alert_at IS NOT NULL AND m.paid_alert_mailed_at IS NULL ORDER BY i.org_id, i.invoice_date`)).rows;
  if (!rows.length) return 0;
  if (!(await db.query(`INSERT INTO gst_notice(kind, key) VALUES ('PAID_NOT_IN_2B', $1) ON CONFLICT DO NOTHING RETURNING 1`, [day])).rowCount) return 0;
  const by = new Map<string, { name: string | null; ids: Set<number> }>();
  const add = (e: string | null | undefined, name: string | null, id: number) => { if (!e) return; const k = e.toLowerCase(); if (!by.has(k)) by.set(k, { name, ids: new Set() }); by.get(k)!.ids.add(id); };
  for (const r of rows) {
    const id = Number(r.invoice_id);
    if (r.reviewed_by) {
      const ap = (await db.query(`SELECT login_id, full_name FROM app_user WHERE id=$1`, [r.reviewed_by])).rows[0]; add(ap?.login_id, ap?.full_name ?? null, id);
      const rm = await reportingManager(db, Number(r.reviewed_by)); add(rm?.email, null, id);
    }
    for (const m of await roleUsers(db, ['AP_MANAGER'], r.org_id)) add(m.login_id, null, id);
  }
  let n = 0;
  for (const [to, g] of by) {
    const mine = rows.filter(r => g.ids.has(Number(r.invoice_id)));
    const head = ['Portal reference number', 'Supplier', 'Invoice number', 'Invoice date', 'GST at risk'];
    const lines = mine.map(r => [r.portal_ref, r.legal_name, r.invoice_num, dmyLocal(r.invoice_date), inr(r.gst_total)]);
    const big = mine.length > MAX_ROWS_IN_BODY;
    await sendMail(db, to, `Paid while not in GSTR-2B / GSTR-6A: ${mine.length} invoice(s)`,
      `${dear(g.name)}\n\nThese invoices were paid in full in Oracle while they are not in Dorf Ketal's GSTR-2B / GSTR-6A. Their GST input credit is at risk until the supplier reports them.\n\n`
      + (big ? `The ${mine.length} invoices are in the attached Excel file.` : textTable(head, lines)) + `\n\nGSTR-2B › Match results in the AP Portal.\n\n${REGARDS}`, false,
      big ? [await xlsxAttachment(`Paid_not_in_GSTR2B_${day}.xlsx`, 'Paid not in 2B', head, lines)] : undefined);
    n++;
  }
  await db.query(`UPDATE gst_match SET paid_alert_mailed_at=now() WHERE invoice_id = ANY($1)`, [rows.map(r => r.invoice_id)]);
  return n;
}
const dmyLocal = (d: unknown) => { const x = iso(d); if (!x) return '—'; const [y, m, dd] = x.split('-'); return `${dd}-${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(m) - 1]}-${y}`; };
