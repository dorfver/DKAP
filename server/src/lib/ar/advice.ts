// v48g G4 / G5: remittance advices uploaded by hand (PDF, Excel, CSV, text / e-mail saved as text) and read. Text rules first (table with a
// header row: invoice, amount, TDS, GST TDS, KPI, LD, rounding, bank charges, net); what they cannot read is sent to the AI reader when
// it is on (setting ar_receipts.aiAdvice and the AI reading service). The AR team reviews and only fills what is unreadable (Mitesh,
// review of 25-Dec, G5).
import ExcelJS from 'exceljs';
import type { Q } from '../../db.js';
import { pageTexts } from '../reader/pdf.js';

export type AdviceDeduction = { code: string; amount: number };
export type AdviceLine = { invoice: string; amount: number | null; paid: number | null; deductions: AdviceDeduction[] };
export type Advice = { payer: string | null; utr: string | null; date: string | null; amount: number | null; currency: string | null; lines: AdviceLine[]; firc: string | null };
export type AdviceRead = { status: 'READ' | 'PARTIAL' | 'NOT_READ'; by: 'TEXT' | 'AI' | null; advice: Advice | null; error?: string };

// column words -> meaning (header row); order matters: the more specific first
const COLS: [string, RegExp][] = [
  ['IGST_TDS', /\bigst\s*tds\b|\btds\s*igst\b/i], ['CGST_TDS', /\bcgst\s*tds\b|\btds\s*cgst\b/i], ['SGST_TDS', /\bsgst\s*tds\b|\btds\s*sgst\b/i],
  ['GST_TDS', /\bgst\s*tds\b|\btds\s*(on\s*)?gst\b/i], ['TDS', /\btds\b|income\s*tax|\bwht\b|withholding/i],
  ['KPI', /\bkpi\b|penalt/i], ['LD', /\bl\.?d\.?\b|liquidated/i], ['ROUNDING', /round/i], ['BANK_CHARGES', /bank\s*charge|charges/i],
  ['PAID', /\bnet\b|paid|payment\s*amount|amount\s*paid|remitted|payable/i],
  ['INVOICE', /inv(oice)?\.?\s*(no|num|number|#|ref)|bill\s*(no|number)|document\s*(no|number)|\binvoice\b|reference/i],
  ['DATE', /date/i],
  ['AMOUNT', /amount|gross|value|inv\.?\s*amt|total/i],
];
const NUM = /^-?\(?[₹$€£]?\s*-?[\d,]+(\.\d{1,4})?\)?$/;
export const toNum = (s: unknown): number | null => {
  if (s == null) return null;
  if (typeof s === 'number') return Number.isFinite(s) ? s : null;
  const t = String(s).trim().replace(/\s+/g, '');
  if (!t || !NUM.test(t)) return null;
  const neg = /^\(.*\)$/.test(t) || t.startsWith('-');
  const v = Number(t.replace(/[^\d.]/g, ''));
  return Number.isFinite(v) ? (neg ? -v : v) : null;
};
const INVOICE_RE = /\b((?:DOM|EXP|EXPO|INV|TI|SI|DKC|DKCIPL|[A-Z]{1,5})\/[A-Z0-9/-]{4,20}|2627\d{4,12}|\d{2}[A-Z]{1,4}\d{5,12})\b/;
const UTR_RE = /\b(?:UTR|UTR\s*NO\.?|REF(?:ERENCE)?\s*NO\.?|TRANSACTION\s*(?:REF|ID)\.?)\s*[:#-]?\s*([A-Z0-9]{10,30})\b/i;
const FIRC_RE = /\b(?:FIRC|E-?BRC|BRC)\s*(?:NO\.?|NUMBER|REF)?\s*[:#-]?\s*([A-Z0-9/-]{6,40})\b/i;

/** The deduction codes of a GST TDS column without a split (Lote / Taloja take CGST + SGST, other units IGST): IGST by default. */
const gstCode = (c: string) => c === 'GST_TDS' ? 'IGST_TDS' : c;

/** Reads a table (rows of cells): finds the header row, maps the columns, one advice line per invoice row. */
export function readTable(rows: unknown[][]): Advice | null {
  const asText = (c: unknown) => String(c ?? '').trim();
  let head = -1; let map: Record<number, string> = {};
  for (let i = 0; i < Math.min(rows.length, 40); i++) {
    const m: Record<number, string> = {};
    rows[i].forEach((c, j) => { const t = asText(c); if (!t || t.length > 60) return; const hit = COLS.find(([, re]) => re.test(t)); if (hit && !Object.values(m).includes(hit[0])) m[j] = hit[0]; });
    if (Object.values(m).includes('INVOICE') && Object.values(m).some(v => v === 'AMOUNT' || v === 'PAID')) { head = i; map = m; break; }
  }
  if (head < 0) return null;
  const lines: AdviceLine[] = [];
  for (const r of rows.slice(head + 1)) {
    const invCol = Number(Object.entries(map).find(([, v]) => v === 'INVOICE')![0]);
    const invoice = asText(r[invCol]).replace(/\s+/g, '');
    if (!invoice || /total/i.test(invoice) || invoice.length < 3) continue;
    const get = (k: string) => { const e = Object.entries(map).find(([, v]) => v === k); return e ? toNum(r[Number(e[0])]) : null; };
    const deductions: AdviceDeduction[] = [];
    for (const k of ['TDS', 'IGST_TDS', 'CGST_TDS', 'SGST_TDS', 'GST_TDS', 'KPI', 'LD', 'ROUNDING', 'BANK_CHARGES']) {
      const v = get(k); if (v && Math.abs(v) >= 0.01) deductions.push({ code: gstCode(k), amount: Math.round(Math.abs(v) * 100) / 100 });
    }
    const amount = get('AMOUNT'); let paid = get('PAID');
    if (amount == null && paid == null) continue;
    if (paid == null && amount != null) paid = Math.round((amount - deductions.reduce((s, d) => s + d.amount, 0)) * 100) / 100;
    lines.push({ invoice, amount: amount ?? (paid != null ? Math.round((paid + deductions.reduce((s, d) => s + d.amount, 0)) * 100) / 100 : null), paid, deductions });
  }
  if (!lines.length) return null;
  const flat = rows.map(r => r.map(asText).join(' ')).join('\n');
  return { payer: null, utr: UTR_RE.exec(flat)?.[1] ?? null, date: null, amount: Math.round(lines.reduce((s, l) => s + (l.paid ?? 0), 0) * 100) / 100, currency: null, lines, firc: FIRC_RE.exec(flat)?.[1] ?? null };
}

/** Plain text (PDF text, e-mail): table by columns of 2+ spaces / tabs, else invoice numbers with the amounts on their line. */
export function readText(text: string): Advice | null {
  const rows = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => l.split(/\t|\s{2,}|\s*\|\s*/).map(c => c.trim()).filter(c => c !== ''));
  const t = readTable(rows);
  if (t) return t;
  const lines: AdviceLine[] = [];
  for (const l of text.split(/\r?\n/)) {
    const m = INVOICE_RE.exec(l); if (!m) continue;
    const nums = (l.slice(m.index + m[0].length).match(/-?[\d,]+\.\d{2}\b/g) ?? []).map(toNum).filter((x): x is number => x != null);
    if (!nums.length) continue;
    const amount = nums[0]; const paid = nums[nums.length - 1];
    const deductions: AdviceDeduction[] = [];
    if (nums.length >= 3 && amount - paid > 0.005) {
      const code = /igst/i.test(l) ? 'IGST_TDS' : /kpi|penalt/i.test(l) ? 'KPI' : /\bld\b|liquidated/i.test(l) ? 'LD' : 'TDS';
      deductions.push({ code, amount: Math.round((amount - paid) * 100) / 100 });
    }
    lines.push({ invoice: m[1], amount, paid, deductions });
  }
  if (!lines.length) return null;
  return { payer: null, utr: UTR_RE.exec(text)?.[1] ?? null, date: null, amount: Math.round(lines.reduce((s, l) => s + (l.paid ?? 0), 0) * 100) / 100, currency: null, lines, firc: FIRC_RE.exec(text)?.[1] ?? null };
}

export async function fileRows(buf: Buffer, name: string, mime: string): Promise<{ rows?: unknown[][]; text?: string }> {
  const lower = name.toLowerCase();
  if (lower.endsWith('.xlsx') || mime.includes('spreadsheetml')) {
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any);
    const rows: unknown[][] = [];
    wb.eachSheet(ws => ws.eachRow({ includeEmpty: false }, r => { const v = (r.values as unknown[]).slice(1).map(c => (c && typeof c === 'object' && 'result' in (c as any)) ? (c as any).result : (c && typeof c === 'object' && 'text' in (c as any)) ? (c as any).text : c instanceof Date ? c.toISOString().slice(0, 10) : c); rows.push(v); }));
    return { rows };
  }
  if (lower.endsWith('.csv') || mime === 'text/csv') {
    const rows = buf.toString('utf8').split(/\r?\n/).filter(Boolean).map(l => { const out: string[] = []; let cur = ''; let q = false;
      for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out; });
    return { rows };
  }
  if (lower.endsWith('.pdf') || mime === 'application/pdf') return { text: pageTexts(buf, 'application/pdf').join('\n') };
  return { text: buf.toString('utf8') };
}

export const ADVICE_TOOL = {
  name: 'record_advice',
  description: 'Record what a customer remittance advice says',
  input_schema: { type: 'object', properties: {
    payer: { type: ['string', 'null'] }, utr: { type: ['string', 'null'], description: 'UTR / bank reference of the payment' }, date: { type: ['string', 'null'], description: 'YYYY-MM-DD' },
    amount: { type: ['number', 'null'], description: 'total paid' }, currency: { type: ['string', 'null'] }, firc: { type: ['string', 'null'], description: 'FIRC / e-BRC number if shown' },
    lines: { type: 'array', items: { type: 'object', properties: {
      invoice: { type: 'string', description: 'our invoice number exactly as printed' }, amount: { type: ['number', 'null'], description: 'invoice amount settled before deductions' },
      paid: { type: ['number', 'null'], description: 'cash paid against this invoice' },
      deductions: { type: 'array', items: { type: 'object', properties: { code: { type: 'string', enum: ['TDS', 'IGST_TDS', 'CGST_TDS', 'SGST_TDS', 'KPI', 'LD', 'ROUNDING', 'BANK_CHARGES'] }, amount: { type: 'number' } }, required: ['code', 'amount'] } },
    }, required: ['invoice'] } },
  }, required: ['lines'] },
};

/** Reads an advice: text rules, then AI when on. `ai` is injected (tests); null = no AI. */
export async function readAdvice(buf: Buffer, name: string, mime: string, ai: ((text: string, buf: Buffer, mime: string) => Promise<Advice | null>) | null): Promise<AdviceRead> {
  let src: { rows?: unknown[][]; text?: string };
  try { src = await fileRows(buf, name, mime); } catch (e) { return { status: 'NOT_READ', by: null, advice: null, error: `File could not be opened: ${(e as Error).message}` }; }
  const byText = src.rows ? readTable(src.rows) : src.text ? readText(src.text) : null;
  if (byText && byText.lines.every(l => l.paid != null)) return { status: 'READ', by: 'TEXT', advice: byText };
  if (ai) {
    try {
      const text = src.text ?? (src.rows ?? []).map(r => r.map(c => String(c ?? '')).join('\t')).join('\n');
      const a = await ai(text, buf, mime);
      if (a && a.lines?.length) return { status: a.lines.every(l => l.paid != null || l.amount != null) ? 'READ' : 'PARTIAL', by: 'AI', advice: normalise(a) };
    } catch (e) { if (!byText) return { status: 'NOT_READ', by: null, advice: null, error: `AI reading failed: ${(e as Error).message}` }; }
  }
  return byText ? { status: 'PARTIAL', by: 'TEXT', advice: byText } : { status: 'NOT_READ', by: null, advice: null, error: 'No invoice table or invoice numbers found – fill the invoices by hand' };
}

export function normalise(a: Advice): Advice {
  return { payer: a.payer ?? null, utr: a.utr ?? null, date: a.date ?? null, amount: a.amount ?? null, currency: a.currency ?? null, firc: a.firc ?? null,
    lines: (a.lines ?? []).map(l => {
      const ded = (l.deductions ?? []).filter(d => d && Number(d.amount) > 0).map(d => ({ code: gstCode(String(d.code)), amount: Math.round(Number(d.amount) * 100) / 100 }));
      const dsum = ded.reduce((s, d) => s + d.amount, 0);
      const paid = l.paid ?? (l.amount != null ? Math.round((l.amount - dsum) * 100) / 100 : null);
      return { invoice: String(l.invoice).trim(), amount: l.amount ?? (paid != null ? Math.round((paid + dsum) * 100) / 100 : null), paid, deductions: ded };
    }) };
}

/** AI reader for advices through the portal's AI reading service settings (same key, model and limits as invoice reading). */
export async function aiAdviceReader(db: Q): Promise<((text: string, buf: Buffer, mime: string) => Promise<Advice | null>) | null> {
  const { aiSettings } = await import('../reader/reader.js');
  const s = await aiSettings(db);
  if (!s.enabled || !process.env.ANTHROPIC_API_KEY) return null;
  const { callClaude } = await import('../reader/ai.js');
  const prices = ((await db.query(`SELECT value FROM setting WHERE key='ai_prices'`)).rows[0]?.value ?? {}) as Record<string, [number, number]>;
  return async (text: string) => {
    const r = await callClaude({ model: s.primaryModel, system: 'You read customer remittance advices sent to Dorf Ketal. Record each invoice of Dorf Ketal the customer pays, the cash paid against it and every deduction (TDS, GST TDS, KPI / penalty, LD, rounding, bank charges). Do not guess numbers that are not printed.',
      tool: ADVICE_TOOL, content: [{ type: 'text', text: text.slice(0, 60_000) }], timeoutSeconds: Math.max(s.timeoutSeconds, 90), prices, maxTokens: 4000 });
    return r.data ? (r.data as Advice) : null;
  };
}
