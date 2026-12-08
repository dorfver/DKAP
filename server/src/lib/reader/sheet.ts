// Spreadsheet rate contracts (Rego stationery 471 items, Wowtruck lanes 300-600 rows, export freight auction working sheet).
// The AI sees only the first rows of each sheet and says which row is the header and which column holds what (sheet_maps);
// the portal then reads every row itself, so a 5,000-row sheet costs no more than a 25-row one and no row is retyped by AI.
import ExcelJS from 'exceljs';

export type Cell = string | number | null;
export type Sheet = { name: string; rows: Cell[][] };
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function cellValue(v: any): Cell {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return v.trim() || null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (v.result !== undefined) return cellValue(v.result);                 // formula
  if (v.richText) return v.richText.map((t: any) => t.text).join('').trim() || null;
  if (v.text) return String(v.text).trim() || null;                      // hyperlink
  if (v.error) return null;
  return String(v);
}

export async function readWorkbook(buf: Buffer, maxRows = 6000): Promise<Sheet[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  const out: Sheet[] = [];
  wb.eachSheet(ws => {
    if (ws.state && ws.state !== 'visible') return;
    const rows: Cell[][] = [];
    for (let r = 1; r <= Math.min(ws.rowCount, maxRows); r++) {
      const row = ws.getRow(r); const vals: Cell[] = [];
      for (let c = 1; c <= Math.min(ws.columnCount, 40); c++) vals.push(cellValue(row.getCell(c).value));
      rows.push(vals);
    }
    out.push({ name: ws.name, rows });
  });
  return out;
}

const colName = (i: number) => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
export const colIndex = (s: string | number | null | undefined): number | null => {
  if (s == null || s === '') return null;
  if (typeof s === 'number') return s >= 1 ? s - 1 : null;
  const t = String(s).trim().toUpperCase();
  if (/^\d+$/.test(t)) return Number(t) - 1;
  if (!/^[A-Z]{1,2}$/.test(t)) return null;
  return [...t].reduce((a, ch) => a * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
};

/** First rows of each sheet as text for the AI: "row 3 | A: From | B: To | ...". */
export function sheetPreview(sheets: Sheet[], rowsPer = 25): string {
  return sheets.map(s => {
    const used = s.rows.filter(r => r.some(v => v != null)).length;
    const lines = s.rows.slice(0, rowsPer).map((r, i) => {
      const cells = r.map((v, c) => v == null ? null : `${colName(c)}: ${String(v).replace(/\s+/g, ' ').slice(0, 80)}`).filter(Boolean);
      return cells.length ? `row ${i + 1} | ${cells.join(' | ')}` : null;
    }).filter(Boolean);
    return `=== Sheet "${s.name}" (${used} rows with data) ===\n${lines.join('\n')}`;
  }).join('\n\n');
}

export type SheetMap = { sheet: string; use?: boolean | null; header_row?: number | null; first_data_row?: number | null; currency?: string | null; uom?: string | null;
  columns?: Record<string, string | number | null> | null };
export const RATE_COLS = ['item', 'make', 'from', 'to', 'vehicle_type', 'size', 'cargo', 'uom', 'rate', 'currency', 'gst_rate_percent', 'remarks'] as const;

const num = (v: Cell): number | null => {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = String(v).replace(/[,₹\s]|rs\.?|inr|usd/gi, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

/** Every row of the mapped sheets as a rate line. Rows without a numeric rate are skipped (group headings, totals, notes). */
export function applySheetMaps(sheets: Sheet[], maps: SheetMap[], cap = 5000) {
  const rates: Record<string, any>[] = []; const notes: string[] = [];
  for (const m of maps ?? []) {
    if (m.use === false) continue;
    const s = sheets.find(x => x.name.trim().toLowerCase() === String(m.sheet ?? '').trim().toLowerCase());
    if (!s) { notes.push(`sheet "${m.sheet}" not found`); continue; }
    const cols: Record<string, number | null> = {};
    for (const k of RATE_COLS) cols[k] = colIndex(m.columns?.[k] as any);
    if (cols.rate == null) { notes.push(`sheet "${s.name}": no rate column`); continue; }
    const start = Math.max(1, Number(m.first_data_row) || (Number(m.header_row) || 0) + 1) - 1;
    let n = 0, skipped = 0;
    for (let r = start; r < s.rows.length && rates.length < cap; r++) {
      const row = s.rows[r]; const get = (k: string) => cols[k] == null ? null : row[cols[k] as number] ?? null;
      const rate = num(get('rate'));
      if (rate == null) { if (row.some(v => v != null)) skipped++; continue; }
      const txt = (k: string) => { const v = get(k); return v == null ? null : String(v).replace(/\s+/g, ' ').trim(); };
      const item = [txt('item'), txt('cargo')].filter(Boolean).join(' · ') || null;
      if (!item && !txt('from') && !txt('to')) { skipped++; continue; }
      rates.push({ item, make: txt('make'), from: txt('from'), to: txt('to'), vehicle_type: txt('vehicle_type') ?? txt('size'), uom: txt('uom') ?? m.uom ?? null, rate,
        currency: txt('currency') ?? m.currency ?? null, gst_rate_percent: num(get('gst_rate_percent')), remarks: txt('remarks'), source: `${s.name}!${r + 1}` });
      n++;
    }
    notes.push(`sheet "${s.name}": ${n} rate rows${skipped ? `, ${skipped} other rows skipped` : ''}`);
  }
  if (rates.length >= cap) notes.push(`stopped at ${cap} rows`);
  return { rates, notes };
}
