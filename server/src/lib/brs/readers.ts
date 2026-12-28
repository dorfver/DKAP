// v48f BRS (tracker row 27, design claude/DK_AP_BRS_Design.md 12b, Decision Log 5.43 / 5.46 / 5.55za - 5.55zg): statement readers.
// Each reader turns one bank file into statements (one per account and day) with lines, the way Oracle's loader would map them
// (Kotak DK-SWIFT940 with the number after '//' in BANK_TRX_NUMBER, Citi DK-BAI2) - proved 81 of 81 and 67 of 67 lines equal.
// Formats: BAI2 (Citi, JP Morgan, HSBC), MT940 (Kotak, SMBC "BR_MT940_SWIFT", HDFC), ICICI CSV, a simple Excel / CSV table
// (BOB export saved as .xlsx or .csv, AP upload) and typed lines (SBI PDF and any other bank uploaded by AP).

export type StmtLine = {
  no: number; trxDate: string; valueDate: string | null; dc: 'D' | 'C'; amount: number;
  code: string;                 // bank's transaction code (BAI2 type code, MT940 "N"+3, CSV: DR / CR)
  text: string;                 // full narration (TRX_TEXT, up to 2000)
  bankRef: string | null;       // bank's own reference (BAI2 bank ref / MT940 ref before //)
  number: string | null;        // number Oracle matches on (MT940 after //, BAI2 bank ref) -> BANK_TRX_NUMBER
  customerRef: string | null;   // BAI2 customer ref / MT940 supplementary line -> CUSTOMER_TEXT
  utr: string | null;           // UTR found in the text (NEFT / RTGS / IMPS)
};
export type Statement = {
  account: string; currency: string; date: string; statementNumber: string | null; bankStatementId: string | null;
  opening: number | null; closing: number | null; lines: StmtLine[]; format: string; warnings: string[];
};

const iso = (yymmdd: string) => `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
const r2 = (n: number) => Math.round(n * 100) / 100;
const MON: Record<string, string> = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

/** UTR / bank reference in a narration: RTGS / NEFT / IMPS reference forms seen in the Kotak, ICICI, HSBC, HDFC files. */
export function utrOf(text: string): string | null {
  const t = text.toUpperCase();
  const m = /\b([A-Z]{4}[RHN]\d{1}\d{4}\d{3}\d{8,})\b/.exec(t)       // RTGS SBINR12026122255313240, CITIR52026110300706911
    ?? /\b([A-Z]{4}[RHN]\d{12,})\b/.exec(t)
    ?? /\b(N\d{3}\d{2}\d{9,})\b/.exec(t)                              // NEFT N3xx...
    ?? /\b(CMS\d{10,})\b/.exec(t)
    ?? /\b(IN\d{14,})\b/.exec(t)                                      // Kotak NEFT IN42631855279556
    ?? /\b(\d{12})\b/.exec(t);                                        // IMPS RRN
  return m ? m[1] : null;
}

// ------------------------------------------------------------------ BAI2
/** BAI2: 01 file, 02 group (as-of date), 03 account (currency, balances 010 / 015 opening / closing ledger), 16 detail, 88 continuation,
 *  49 account trailer. Text of 88 lines is joined without a space (JP Morgan wraps at 80 characters mid-word); trailing padding cut. */
export function readBai2(raw: string, opts: { format?: string } = {}): Statement[] {
  const rows = raw.replace(/\r/g, '').split('\n').map(l => l.replace(/\s+$/, '')).filter(Boolean);
  const out: Statement[] = [];
  let asOf = '', cur: Statement | null = null, last: (StmtLine & { _t: string[] }) | null = null, rec03: string[] | null = null;
  const finishLine = () => {
    if (last) { last.text = [last.text, ...last._t].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 2000); last.utr = utrOf(last.text); delete (last as any)._t; }
    last = null;
  };
  const bal = (f: string[], code: string): number | null => {
    for (let i = 3; i + 1 < f.length; i += 4) if (f[i] === code && f[i + 1] !== '' && f[i + 1] !== undefined) return Number(f[i + 1]) / 100;
    return null;
  };
  for (const r of rows) {
    const body = r.replace(/\/$/, '');
    const f = body.split(',');
    if (f[0] === '88') {
      const t = r.slice(3).replace(/\/$/, '');
      if (last) last._t.push(t);
      else if (rec03) { rec03 = [...rec03, ...t.split(',')]; if (cur) { cur.opening ??= bal(['03', '', '', ...rec03.slice(3)], '010') ?? bal(['03', '', '', ...rec03.slice(3)], '040'); cur.closing ??= bal(['03', '', '', ...rec03.slice(3)], '015'); } }
      continue;
    }
    finishLine();
    if (f[0] === '02') { asOf = f[4]; rec03 = null; }
    else if (f[0] === '03') {
      rec03 = f;
      cur = { account: f[1].trim(), currency: (f[2] || 'INR').trim(), date: iso(asOf), statementNumber: null, bankStatementId: null,
        opening: bal(f, '010') ?? bal(f, '040'), closing: bal(f, '015'), lines: [], format: opts.format ?? 'BAI2', warnings: [] };
      out.push(cur);
    } else if (f[0] === '16' && cur) {
      rec03 = null;
      // 16,type,amount,funds type[,funds detail...],bank ref,customer ref,text
      const type = f[1]; const amt = Number(f[2]) / 100;
      let i = 3; const fund = f[i++];
      if (fund === 'S') i += 3; else if (fund === 'V') i += 2; else if (fund === 'D') i += 1 + 2 * Number(f[i] ?? 0);
      const bankRef = (f[i] ?? '').trim() || null, custRef = (f[i + 1] ?? '').trim() || null;
      const text = f.slice(i + 2).join(',').trim();
      const code = Number(type);
      last = { no: cur.lines.length + 1, trxDate: cur.date, valueDate: cur.date, dc: code >= 400 ? 'D' : 'C', amount: r2(amt), code: type, text, bankRef,
        number: bankRef && !/^NONREF$/i.test(bankRef) ? bankRef : null, customerRef: custRef, utr: null, _t: [] };
      cur.lines.push(last);
    } else if (f[0] === '49') rec03 = null;
  }
  finishLine();
  for (const s of out) check(s);
  return out.filter(s => s.lines.length || s.opening != null);
}

// ------------------------------------------------------------------ MT940
/** MT940: one message per account and day ({4: ... -}). :20: reference, :25: account, :28C: statement number, :60F/:60M: opening,
 *  :61: line (value date, entry date, D / C / RD / RC / DR / CR, amount, N+code, reference//bank ref, supplementary line),
 *  :86: narration, :62F/:62M: closing. Kotak statement number = :20: + " - DD-MON-YY" (as Oracle's loader). */
export function readMt940(raw: string, opts: { format?: string; bank?: string } = {}): Statement[] {
  const text = raw.replace(/\r/g, '');
  const msgs = text.split(/\{4:|(?=^:20:)/m).filter(m => /:61:|:60[FM]:|:25:/.test(m));
  const out: Statement[] = [];
  for (const m of msgs) {
    const tag = (t: string) => new RegExp(`^:${t}:(.*)$`, 'm').exec(m)?.[1]?.trim() ?? null;
    const acct = (tag('25') ?? '').replace(/^.*\//, '').trim();
    const ref20 = tag('20');
    const st28 = tag('28C');
    const bal = (t: string) => { const v = new RegExp(`^:${t}:([CD])(\\d{6})([A-Z]{3})([\\d,.]+)`, 'm').exec(m); return v ? { sign: v[1] === 'C' ? 1 : -1, date: iso(v[2]), cur: v[3], amt: Number(v[4].replace(',', '.')) } : null; };
    const o = bal('60F') ?? bal('60M'), c = bal('62F') ?? bal('62M');
    const s: Statement = { account: acct, currency: o?.cur ?? c?.cur ?? 'INR', date: c?.date ?? o?.date ?? '', statementNumber: null, bankStatementId: st28 ?? ref20,
      opening: o ? r2(o.sign * o.amt) : null, closing: c ? r2(c.sign * c.amt) : null, lines: [], format: opts.format ?? 'MT940', warnings: [] };
    // split into :61: blocks, each with its supplementary line and :86:
    const parts = m.split(/\n(?=:61:)/).slice(1);
    for (const p of parts) {
      const head = /^:61:(\d{6})(\d{4})?(RC|RD|CR|DR|C|D)([A-Z])?([\d,.]+)([NFS][A-Z0-9]{3})(.*)$/m.exec(p);
      if (!head) { s.warnings.push(`Line not read: ${p.slice(0, 40)}`); continue; }
      const rest = p.split('\n');
      const refPart = head[7];
      const supp = rest[1] && !rest[1].startsWith(':') ? rest[1].trim() : null;
      const n86 = /\n:86:([\s\S]*?)(?=\n:6[0-9][A-Z]?:|\n-\}|\n\}|$)/.exec(p)?.[1]?.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim() ?? '';
      const [ref, bankRef] = refPart.split('//');
      const dcRaw = head[3]; const dc: 'D' | 'C' = /D/.test(dcRaw) && !/^RD$/.test(dcRaw) ? 'D' : dcRaw === 'RD' ? 'C' : dcRaw === 'RC' ? 'D' : 'C';
      const valueDate = iso(head[1]);
      const entry = head[2] ? `${valueDate.slice(0, 4)}-${head[2].slice(0, 2)}-${head[2].slice(2, 4)}` : valueDate;
      // HDFC: the full UTR sits on the supplementary line after '//'; Kotak: the payment number after '//' on the :61: line
      const suppNum = supp?.replace(/^\/\//, '').trim() || null;
      const number = (bankRef?.trim() || null);
      s.lines.push({ no: s.lines.length + 1, trxDate: entry, valueDate, dc, amount: r2(Number(head[5].replace(',', '.'))), code: head[6], text: n86.slice(0, 2000),
        bankRef: ref?.trim() && !/^NO(N)?REF$/i.test(ref.trim()) ? ref.trim() : null, number, customerRef: suppNum, utr: utrOf(`${suppNum ?? ''} ${n86}`) ?? (suppNum && /^[A-Z]{4}[RHN]\d{10,}$/.test(suppNum) ? suppNum : null) });
    }
    if (!s.date && s.lines.length) s.date = s.lines[s.lines.length - 1].trxDate;
    if (opts.bank === 'KOTAK' && ref20 && s.date) s.statementNumber = `${ref20} - ${s.date.slice(8, 10)}-${Object.keys(MON)[Number(s.date.slice(5, 7)) - 1]}-${s.date.slice(2, 4)}`;
    check(s);
    out.push(s);
  }
  return out;
}

// ------------------------------------------------------------------ ICICI CSV
/** ICICI CSV export: header row "Account Number","Tran Date","Tran Particular","Tran Remarks",...,"Dr Tran Amt","Cr Tran Amt","Bal Amt".
 *  Opening = first balance -/+ its amount; closing = last balance. ICICI's text has spaces inside words: kept as given (UTR intact). */
export function readIciciCsv(raw: string): Statement[] {
  const rows = parseCsv(raw);
  const h = rows.findIndex(r => r.some(c => /tran date/i.test(c)) && r.some(c => /bal amt/i.test(c)));
  if (h < 0) return [];
  const col = (name: RegExp) => rows[h].findIndex(c => name.test(c));
  const [cA, cD, cP, cR, cI, cC, cDr, cCr, cB] = [col(/account/i), col(/tran date/i), col(/particular/i), col(/remarks/i), col(/inst/i), col(/currency/i), col(/dr tran/i), col(/cr tran/i), col(/bal amt/i)];
  const data = rows.slice(h + 1).filter(r => r[cD] && /\d{2}-[A-Za-z]{3}-\d{4}/.test(r[cD]));
  const byDay = new Map<string, Statement>();
  const num = (s: string) => Number(String(s ?? '').replace(/,/g, '')) || 0;
  let account = '';
  for (const r of data) {
    account ||= String(r[cA]).replace(/^Ac No:\s*/i, '').trim();
    const [dd, mon, yyyy] = r[cD].split('-'); const d = `${yyyy}-${MON[mon.toUpperCase()]}-${dd}`;
    if (!byDay.has(d)) byDay.set(d, { account, currency: r[cC] || 'INR', date: d, statementNumber: null, bankStatementId: null, opening: null, closing: null, lines: [], format: 'ICICI_CSV', warnings: [] });
    const s = byDay.get(d)!;
    const dr = num(r[cDr]), cr = num(r[cCr]), bal = num(r[cB]);
    if (s.opening == null) s.opening = r2(bal + dr - cr);
    s.closing = bal;
    const text = [r[cP], r[cR]].filter(Boolean).join(' ').trim();
    s.lines.push({ no: s.lines.length + 1, trxDate: d, valueDate: d, dc: dr > 0 ? 'D' : 'C', amount: r2(dr > 0 ? dr : cr), code: dr > 0 ? 'DR' : 'CR', text: text.slice(0, 2000),
      bankRef: (r[cI] || '').trim() || null, number: (r[cI] || '').trim() || null, customerRef: (r[cR] || '').trim() || null, utr: utrOf(text) });
  }
  const out = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
  for (const s of out) check(s);
  return out;
}

// ------------------------------------------------------------------ simple table (AP upload: BOB Excel saved as .xlsx / .csv, any bank)
/** Rows with Date, Narration / Description, Debit, Credit, Balance (any order, names as most Indian banks export). */
export function readTable(rows: string[][], o: { account: string; currency?: string; format?: string }): Statement[] {
  const h = rows.findIndex(r => r.some(c => /date/i.test(c)) && r.some(c => /debit|withdraw|dr\b/i.test(c)) && r.some(c => /credit|deposit|cr\b/i.test(c)));
  if (h < 0) return [];
  const idx = (re: RegExp) => rows[h].findIndex(c => re.test(String(c)));
  const cD = idx(/^\s*(tran(saction)?\s*)?date|value date|txn date/i), cT = idx(/narration|description|particular|remark/i), cDr = idx(/debit|withdraw|^dr/i),
    cCr = idx(/credit|deposit|^cr/i), cB = idx(/balance/i), cRef = idx(/ref|cheque|chq|inst/i);
  const num = (s: unknown) => Number(String(s ?? '').replace(/[,\s]|Cr|Dr/gi, '')) || 0;
  const day = (s: string) => {
    const t = String(s).trim();
    let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = /^(\d{1,2})[-/ ]([A-Za-z]{3}|\d{1,2})[-/ ](\d{2,4})/.exec(t);
    if (m) { const mo = isNaN(Number(m[2])) ? MON[m[2].toUpperCase()] : m[2].padStart(2, '0'); const y = m[3].length === 2 ? `20${m[3]}` : m[3]; return `${y}-${mo}-${m[1].padStart(2, '0')}`; }
    return null;
  };
  const byDay = new Map<string, Statement>();
  for (const r of rows.slice(h + 1)) {
    const d = day(r[cD] ?? ''); if (!d) continue;
    const dr = num(r[cDr]), cr = num(r[cCr]); if (!dr && !cr) continue;
    if (!byDay.has(d)) byDay.set(d, { account: o.account, currency: o.currency ?? 'INR', date: d, statementNumber: null, bankStatementId: null, opening: null, closing: null, lines: [], format: o.format ?? 'TABLE', warnings: [] });
    const s = byDay.get(d)!; const bal = cB >= 0 ? num(r[cB]) : null;
    if (s.opening == null && bal != null) s.opening = r2(bal + dr - cr);
    if (bal != null) s.closing = bal;
    const text = String(r[cT] ?? '').trim();
    s.lines.push({ no: s.lines.length + 1, trxDate: d, valueDate: d, dc: dr ? 'D' : 'C', amount: r2(dr || cr), code: dr ? 'DR' : 'CR', text: text.slice(0, 2000),
      bankRef: cRef >= 0 ? String(r[cRef] ?? '').trim() || null : null, number: cRef >= 0 ? String(r[cRef] ?? '').trim() || null : null, customerRef: null, utr: utrOf(text) });
  }
  const out = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
  for (const s of out) check(s);
  return out;
}

export function parseCsv(text: string): string[][] {
  const out: string[][] = []; let row: string[] = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"') q = true; else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n') { row.push(cell.replace(/\r$/, '')); out.push(row); row = []; cell = ''; } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); out.push(row); }
  return out.map(r => r.map(c => c.trim()));
}

/** Balance check: opening + credits - debits = closing (B2). */
export function check(s: Statement) {
  const cr = s.lines.filter(l => l.dc === 'C').reduce((a, l) => a + l.amount, 0), dr = s.lines.filter(l => l.dc === 'D').reduce((a, l) => a + l.amount, 0);
  if (s.opening != null && s.closing != null && Math.abs(s.opening + cr - dr - s.closing) > 0.005)
    s.warnings.push(`Balances do not tie: opening ${s.opening.toFixed(2)} + credits ${cr.toFixed(2)} - debits ${dr.toFixed(2)} <> closing ${s.closing.toFixed(2)}`);
}
export const totals = (s: Statement) => ({ dr: r2(s.lines.filter(l => l.dc === 'D').reduce((a, l) => a + l.amount, 0)), cr: r2(s.lines.filter(l => l.dc === 'C').reduce((a, l) => a + l.amount, 0)),
  drCount: s.lines.filter(l => l.dc === 'D').length, crCount: s.lines.filter(l => l.dc === 'C').length });

/** Which reader a file needs, from its content (H2H and e-mail files have no reliable name). */
export function sniff(name: string, buf: Buffer): 'BAI2' | 'MT940' | 'ICICI_CSV' | 'TABLE_CSV' | 'XLSX' | 'XLS' | 'PDF' | null {
  const head = buf.subarray(0, 600).toString('latin1');
  if (head.startsWith('%PDF')) return 'PDF';
  if (head.startsWith('PK')) return 'XLSX';
  if (head.startsWith('\xD0\xCF\x11\xE0')) return 'XLS';
  if (/^01,/.test(head.trimStart())) return 'BAI2';
  if (/:20:|\{1:F01|:25:/.test(head)) return 'MT940';
  if (/Tran Date/i.test(buf.subarray(0, 3000).toString('latin1')) && /ICICI/i.test(head)) return 'ICICI_CSV';
  if (/\.csv$/i.test(name) || /,/.test(head)) return 'TABLE_CSV';
  return null;
}
