// v46i (Decision Log 3.42 pt 4, Mitesh 02-Dec): header fields read by the portal itself from the text of a digital PDF,
// used when the e-invoice QR (and later the IRP fetch) is not available. Only labelled values are taken - a value is left
// empty rather than guessed. Lines are NOT read from the text (Mitesh: "if not then don't include this in pdf text reading");
// they come from the IRP data or from AI. Order of the reading: QR > IRP > PDF text (these fields) > AI.

const AMT = String.raw`(?:₹|rs\.?|inr)?\s*([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})|[0-9]+\.[0-9]{1,2})`;
const MONTHS: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

export function isoDate(s: string): string | null {
  const t = s.trim();
  let m = /^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2}|\d{4})$/.exec(t);
  if (m) { const y = m[3].length === 2 ? `20${m[3]}` : m[3]; const d = m[1].padStart(2, '0'), mo = m[2].padStart(2, '0'); return valid(`${y}-${mo}-${d}`); }
  m = /^(\d{1,2})[-/. ]([A-Za-z]{3})[A-Za-z]*[-/. ,]+(\d{2}|\d{4})$/.exec(t);
  if (m && MONTHS[m[2].toLowerCase()]) { const y = m[3].length === 2 ? `20${m[3]}` : m[3]; return valid(`${y}-${MONTHS[m[2].toLowerCase()]}-${m[1].padStart(2, '0')}`); }
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  return m ? valid(t) : null;
}
function valid(iso: string): string | null {
  const d = new Date(`${iso}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
}
const num = (s: string) => Number(s.replace(/,/g, ''));

/** Labelled header values from the text layer. Each value only when one label pattern finds it. */
export function textHeaderFields(texts: string[]): Record<string, any> {
  const all = texts.join('\n');
  const out: Record<string, any> = {};
  // invoice number: "Invoice No: WT102650075", "Invoice Number : INV/26-27/0012", "Bill No. 123"
  const inv = /(?:tax\s+)?(?:invoice|bill)\s*(?:no\.?|number|num\.?|#)\s*[:.\-]?\s*([A-Z0-9][A-Z0-9/\-_.]{1,29})/i.exec(all);
  if (inv && !/^(date|dt|dated)$/i.test(inv[1]) && /\d/.test(inv[1])) out.invoice_number = inv[1].replace(/[.\-/]$/, '');
  // invoice date: "Invoice Date: 08-10-2026", "Invoice Dt. 08/10/26", "Dated 8-Oct-2026"
  const dt = /(?:invoice|bill)\s*(?:date|dt\.?)\s*[:.\-]?\s*(\d{1,2}[-/. ](?:\d{1,2}|[A-Za-z]{3,9})[-/. ,]+\d{2,4}|\d{4}-\d{2}-\d{2})/i.exec(all)
    ?? /\bdated\s*[:.\-]?\s*(\d{1,2}[-/. ](?:\d{1,2}|[A-Za-z]{3,9})[-/. ,]+\d{2,4})/i.exec(all);
  const d = dt ? isoDate(dt[1]) : null; if (d) out.invoice_date = d;
  // IRN: 64 hexadecimal characters
  const irn = /\b([0-9a-f]{64})\b/i.exec(all); if (irn) out.irn = irn[1].toLowerCase();
  // amounts only after a clear label (the last one printed counts: summaries come after the lines)
  const last = (re: RegExp) => { let v: number | null = null; for (const m of all.matchAll(re)) v = num(m[1]); return v; };
  const total = last(new RegExp(String.raw`(?:grand\s+total|total\s+invoice\s+(?:value|amount)|invoice\s+(?:total|value)|total\s+amount\s+(?:payable|due)|net\s+(?:amount\s+)?payable|amount\s+payable)\s*[:.\-]?\s*${AMT}`, 'gi'));
  if (total != null && total > 0) out.total_amount = total;
  const taxable = last(new RegExp(String.raw`(?:total\s+)?taxable\s+(?:value|amount)\s*[:.\-]?\s*${AMT}`, 'gi'));
  if (taxable != null && taxable > 0) out.taxable_amount = taxable;
  for (const k of ['cgst', 'sgst', 'igst'] as const) {
    const v = last(new RegExp(String.raw`total\s+${k}(?:\s+amount)?\s*[:.\-]?\s*${AMT}`, 'gi'));
    if (v != null) out[k] = v;
  }
  return out;
}

/** Fields of the text reading that differ from the AI reading: listed for Dorf Ketal (Indexer / AP) in the reading notes. */
export function textAiDiffs(text: Record<string, any>, ai: Record<string, any>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(text)) {
    const a = ai?.[k]; if (a == null || a === '') continue;
    const same = typeof v === 'number' ? Math.abs(Number(a) - v) < 0.01 : String(a).trim().toUpperCase() === String(v).trim().toUpperCase();
    if (!same) out.push(`${k.replace(/_/g, ' ')}: PDF text ${v}, AI ${a}`);
  }
  return out;
}
