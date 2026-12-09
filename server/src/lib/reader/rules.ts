// Rule checks on what was read (script v2 of UAT round 1, 23-Nov): FAIL = key data wrong or missing (the reader
// asks the fallback model once); WARN = to confirm; PASS. Imports (R7) skip the GSTIN and GST checks; unregistered
// suppliers, bills of supply and supplier debit / credit notes (R8c) make a missing GSTIN a warning.
export type Read = Record<string, any> & { lines?: Record<string, any>[] };

const GST_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export function gstinOk(g: string | null | undefined): boolean {
  const s = String(g ?? '').trim().toUpperCase();
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(s)) return false;
  let t = 0;
  for (let i = 0; i < 14; i++) { const p = GST_CHARS.indexOf(s[i]) * (i % 2 === 0 ? 1 : 2); t += Math.floor(p / 36) + (p % 36); }
  return GST_CHARS[(36 - (t % 36)) % 36] === s[14];
}
const num = (x: unknown): number | null => { if (x === null || x === undefined || x === '') return null; const n = Number(x); return Number.isFinite(n) ? n : null; };

export function isImport(d: Read): boolean {
  const cur = String(d.currency ?? 'INR').trim().toUpperCase();
  const country = String(d.supplier_country ?? '').trim().toUpperCase();
  // a supplier with an Indian GSTIN is never an import (Mitesh 25-Nov: domestic Wowtruck bills went to Direct Tax)
  if (/^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(String(d.seller_gstin ?? '').toUpperCase().trim())) return false;
  return !!d.is_import || !['INR', 'RS', 'RS.', '₹', ''].includes(cur) || !['', 'INDIA', 'IN', 'BHARAT'].includes(country);
}

/** noRetry: a second reading cannot help (the file holds no supplier invoice). */
export function ruleChecks(d: Read, dkGstins: Set<string>): { fails: string[]; warns: string[]; noRetry?: boolean } {
  const fails: string[] = [], warns: string[] = [];
  if (String(d.document_type ?? '').toLowerCase() === 'not a supplier document')
    return { fails: [`not a supplier invoice${d.notes ? `: ${String(d.notes).slice(0, 120)}` : ''}`], warns, noRetry: true };
  for (const k of ['invoice_number', 'invoice_date', 'total_amount']) if (d[k] === null || d[k] === undefined || d[k] === '') fails.push(`missing ${k}`);
  const dtype = String(d.document_type ?? '').toLowerCase();
  const imp = isImport(d);
  const sg = String(d.seller_gstin ?? '').trim().toUpperCase(), bg = String(d.buyer_gstin ?? '').trim().toUpperCase();
  if (imp) {
    if (!d.seller_name) fails.push('missing seller_name');
    if (bg && !dkGstins.has(bg)) fails.push('buyer GSTIN not DK');
    else if (!bg && !String(d.buyer_name ?? '').toUpperCase().includes('DORF')) fails.push('buyer name not Dorf Ketal');
  } else {
    const legit = !!d.unregistered_supplier || ['bill of supply', 'utility bill'].includes(dtype);
    if (!sg) (legit ? warns : fails).push(legit ? 'no seller GSTIN (unregistered / bill of supply)' : 'missing seller_gstin');
    else if (!gstinOk(sg)) fails.push('seller GSTIN check digit');
    else if (dkGstins.has(sg)) fails.push("seller is a DK GSTIN (DK's own invoice?)");
    if (!bg) (legit || ['debit note', 'credit note'].includes(dtype) ? warns : fails).push(legit || ['debit note', 'credit note'].includes(dtype) ? 'no buyer GSTIN printed' : 'missing buyer_gstin');
    else if (!dkGstins.has(bg)) fails.push('buyer not DK GSTIN');
  }
  const cg = num(d.cgst) ?? 0, sgst = num(d.sgst) ?? 0, ig = num(d.igst) ?? 0;
  if (!imp) {
    if (Math.abs(cg - sgst) > 1) fails.push('CGST <> SGST');
    if ((cg || sgst) && ig) fails.push('both CGST/SGST and IGST');
  } else if (cg || sgst || ig) warns.push('GST shown on import invoice');
  const tax = num(d.taxable_amount), tot = num(d.total_amount);
  const gst = cg + sgst + ig + (num(d.cess) ?? 0), reimb = num(d.reimbursement_amount) ?? 0;
  if (tot !== null) {
    const calc = (tax ?? 0) + gst + reimb + (num(d.round_off) ?? 0);
    if (Math.abs(Math.abs(calc) - Math.abs(tot)) > Math.max(1, 0.001 * Math.abs(tot))) fails.push(`taxable+GST+reimbursement <> total (${calc.toFixed(2)} vs ${tot.toFixed(2)})`);
  }
  const lines = d.lines ?? [];
  const amts = lines.map(l => num(l.amount));
  if (tax !== null && lines.length && amts.every(a => a !== null)) {
    const s = amts.reduce<number>((a, b) => a + (b as number), 0);
    const off = (x: number) => Math.abs(Math.abs(s) - Math.abs(x)) > Math.max(1, 0.001 * Math.abs(x));
    if (off(tax) && off(tax + reimb)) warns.push(`lines <> taxable (${s.toFixed(2)} vs ${tax.toFixed(2)})`);
  }
  const bad = lines.filter(l => { const q = num(l.quantity), r = num(l.rate), a = num(l.amount); return q !== null && r !== null && a !== null && Math.abs(q * r - a) > Math.max(1, 0.005 * Math.abs(a)); }).length;
  if (bad) warns.push(`qty x rate <> amount on ${bad} line(s)`);
  return { fails, warns };
}
