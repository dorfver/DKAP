// Sanction-list screening, D34 option A (Mitesh 05-Nov): the portal downloads the free official lists itself
// (OFAC SDN + non-SDN, UN Security Council, EU consolidated, UK sanctions list) every day, keeps the India MHA
// (UAPA) list as a small Finance-kept table, and matches supplier names itself (pg_trgm). Supplier entity only
// (legal and trade name, O46). Nothing leaves the portal: the lists come in, no supplier data goes out.
// A possible match stops the supplier until Finance clears it; a true match needs the CFO and puts the Oracle
// sites on payment hold through the package (AP_VENDOR_PUB_PKG.UPDATE_VENDOR_SITE, Decision Log 2.16).
// If a download fails or parses to no names the last good copy stays in use and its date is shown;
// after sanction_stale_days without a fresh copy onboarding approvals wait (D34).
import { pool, settingNum, tx, type Q } from '../db.js';
import { normName } from './kyc.js';
import { oracle, oracleConfigured } from './oracle.js';
import { sendMail } from './mail.js';

/** E-mail addresses of active users holding an active role (alerts, Mitesh 20-Nov). */
export async function roleEmails(db: Q, role: string): Promise<string[]> {
  return (await db.query(`SELECT DISTINCT u.login_id FROM app_user u JOIN role_grant g ON g.app_user_id = u.id
                           WHERE g.role_code = $1 AND g.status = 'ACTIVE' AND u.status = 'ACTIVE' AND u.user_type = 'STAFF'`, [role])).rows.map(r => r.login_id);
}
export async function mailRole(db: Q, role: string, subject: string, body: string) {
  for (const to of await roleEmails(db, role)) await sendMail(db, to, subject, body + '\n\nOpen Vendor › Sanction screening in the AP portal.');
}

export type Entry = { ref?: string | null; name: string; kind?: string | null; program?: string | null; country?: string | null;
  /** everything else the source file says about the listed party (address, birth date, remarks, regulation ...) */
  details?: Record<string, string | null> };

// ---------------------------------------------------------------- parsers (formats as published; headers found by name)

/** RFC-4180 CSV (quotes, doubled quotes, line breaks in quotes); any single-character separator. */
export function parseCsv(text: string, sep = ','): string[][] {
  const out: string[][] = []; let row: string[] = []; let f = ''; let q = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === sep) { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(f); f = ''; if (row.some(x => x !== '')) out.push(row); row = []; }
    else f += ch;
  }
  row.push(f); if (row.some(x => x !== '')) out.push(row);
  return out;
}
const nul = (v?: string) => { const t = (v ?? '').trim(); return !t || t === '-0-' ? null : t; };

/** OFAC SDN.CSV / CONS_PRIM.CSV: no header; ent_num, name, type ("individual" or blank = entity), program, ... */
export function parseOfac(text: string): Entry[] {
  return parseCsv(text).filter(r => r.length >= 4 && /^\d+$/.test(r[0].trim()) && nul(r[1])).map(r => ({
    ref: r[0].trim(), name: r[1].trim(), kind: (nul(r[2]) ?? 'entity').toLowerCase() === 'individual' ? 'Individual' : nul(r[2]) ?? 'Entity',
    program: nul(r[3]), country: null,
    details: { Type: nul(r[2]) ?? 'Entity', Programme: nul(r[3]), Title: nul(r[4]), 'Call sign': nul(r[5]), 'Vessel type': nul(r[6]), Tonnage: nul(r[7]),
               'Gross registered tonnage': nul(r[8]), 'Vessel flag': nul(r[9]), 'Vessel owner': nul(r[10]), Remarks: nul(r[11]) } }));
}

/** UN consolidated.xml: INDIVIDUAL (FIRST_NAME … FOURTH_NAME) and ENTITY (FIRST_NAME = name), with aliases. */
export function parseUn(xml: string): Entry[] {
  const out: Entry[] = [];
  const tag = (b: string, t: string) => [...b.matchAll(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`, 'g'))].map(m => decode(m[1]).trim()).filter(Boolean);
  for (const [kind, re] of [['Individual', /<INDIVIDUAL>([\s\S]*?)<\/INDIVIDUAL>/g], ['Entity', /<ENTITY>([\s\S]*?)<\/ENTITY>/g]] as const) {
    for (const m of xml.matchAll(re)) {
      const b = m[1];
      const name = ['FIRST_NAME', 'SECOND_NAME', 'THIRD_NAME', 'FOURTH_NAME'].map(t => tag(b, t)[0]).filter(Boolean).join(' ');
      const ref = tag(b, 'REFERENCE_NUMBER')[0] ?? null, program = tag(b, 'UN_LIST_TYPE')[0] ?? null;
      const country = (tag(b, 'COUNTRY')[0] ?? tag(b, 'NATIONALITY').join(' ').trim()) || null;
      const blocks = (t: string) => [...b.matchAll(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`, 'g'))].map(x => x[1]);
      const join = (parts: (string | undefined)[]) => parts.filter(Boolean).join(', ');
      const details: Record<string, string | null> = {
        'Reference number': ref, 'List': program, 'Listed on': tag(b, 'LISTED_ON')[0] ?? null,
        'Designation': blocks('DESIGNATION').map(x => tag(x, 'VALUE').join('; ')).join('; ') || null,
        'Title': blocks('TITLE').map(x => tag(x, 'VALUE').join('; ')).join('; ') || null,
        'Nationality': blocks('NATIONALITY').map(x => tag(x, 'VALUE').join('; ')).join('; ') || null,
        'Date of birth': blocks('INDIVIDUAL_DATE_OF_BIRTH').map(x => join([tag(x, 'DATE')[0], tag(x, 'YEAR')[0], tag(x, 'FROM_YEAR')[0] && `${tag(x, 'FROM_YEAR')[0]}-${tag(x, 'TO_YEAR')[0] ?? ''}`, tag(x, 'NOTE')[0]])).filter(Boolean).join('; ') || null,
        'Place of birth': blocks('INDIVIDUAL_PLACE_OF_BIRTH').map(x => join([tag(x, 'CITY')[0], tag(x, 'STATE_PROVINCE')[0], tag(x, 'COUNTRY')[0]])).filter(Boolean).join('; ') || null,
        'Address': blocks(kind === 'Individual' ? 'INDIVIDUAL_ADDRESS' : 'ENTITY_ADDRESS').map(x => join([tag(x, 'STREET')[0], tag(x, 'CITY')[0], tag(x, 'STATE_PROVINCE')[0], tag(x, 'ZIP_CODE')[0], tag(x, 'COUNTRY')[0], tag(x, 'NOTE')[0]])).filter(Boolean).join(' | ') || null,
        'Documents': blocks('INDIVIDUAL_DOCUMENT').map(x => join([tag(x, 'TYPE_OF_DOCUMENT')[0], tag(x, 'NUMBER')[0], tag(x, 'ISSUING_COUNTRY')[0]])).filter(Boolean).join(' | ') || null,
        'Comments': tag(b, 'COMMENTS1')[0] ?? null,
      };
      if (name) out.push({ ref, name, kind, program, country, details });
      for (const a of tag(b, 'ALIAS_NAME')) out.push({ ref, name: a, kind, program: program ? `${program} (alias)` : 'alias', country, details });
    }
  }
  return out;
}
const decode = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");

/** EU FSF csvFullSanctionsList_1_1: ';' separated, one row per name; header has a *WholeName column. */
export function parseEu(text: string): Entry[] {
  const rows = parseCsv(text, text.slice(0, 2000).split(';').length > text.slice(0, 2000).split(',').length ? ';' : ',');
  const h = rows.findIndex(r => r.some(c => /wholename/i.test(c)));
  if (h < 0) return [];
  const col = (re: RegExp) => rows[h].findIndex(c => re.test(c));
  const n = col(/wholename/i), id = col(/logicalid/i), t = col(/subject_?type|subjecttype/i), p = col(/programme/i), c = col(/citizenship_?countrydescription|address_?countrydescription/i);
  return rows.slice(h + 1).filter(r => nul(r[n])).map(r => ({ ref: id >= 0 ? nul(r[id]) : null, name: r[n].trim(),
    kind: t >= 0 && /person/i.test(r[t]) ? 'Individual' : 'Entity', program: p >= 0 ? nul(r[p]) : null, country: c >= 0 ? nul(r[c]) : null,
    details: rowDetails(rows[h], r, [n, id]) }));
}

/** UK Sanctions List CSV (FCDO): may start with a "Report Date" line; names in "Name 1" … "Name 6". */
export function parseUk(text: string): Entry[] {
  const rows = parseCsv(text);
  const h = rows.findIndex(r => r.some(c => /^name 6$/i.test(c.trim())) || r.some(c => /^name 1$/i.test(c.trim())));
  if (h < 0) return [];
  const H = rows[h].map(c => c.trim().toLowerCase());
  const nameCols = [1, 2, 3, 4, 5, 6].map(i => H.indexOf(`name ${i}`)).filter(i => i >= 0);
  const id = H.findIndex(c => c === 'unique id' || c === 'group id' || c === 'ofsi group id'), t = H.findIndex(c => c === 'group type' || c === 'type' || c === 'designation type');
  const p = H.findIndex(c => c === 'regime' || c === 'regime name'), c = H.findIndex(c => c === 'country' || c === 'nationality');
  return rows.slice(h + 1).map(r => ({ ref: id >= 0 ? nul(r[id]) : null, name: nameCols.map(i => nul(r[i])).filter(Boolean).join(' '),
    kind: t >= 0 ? nul(r[t]) : null, program: p >= 0 ? nul(r[p]) : null, country: c >= 0 ? nul(r[c]) : null,
    details: rowDetails(rows[h], r, nameCols) })).filter(e => e.name);
}

/** A CSV row as "column title: value" for the details panel (technical columns left out). */
function rowDetails(head: string[], r: string[], skip: number[]): Record<string, string | null> {
  const d: Record<string, string | null> = {};
  head.forEach((h, i) => {
    if (skip.includes(i) || /logicalid|language|^filegenerationdate$|_?regulation_?type|_?numbertitle|^id$/i.test(h.trim())) return;
    const v = nul(r[i]); if (v) d[h.trim()] = v;
  });
  return d;
}

/** One row per party (ref): the values of all its rows merged, and the list names deduplicated. */
export function mergeParties(entries: Entry[]) {
  const parties = new Map<string, Record<string, string[]>>();
  const names = new Set<string>(); const out: Entry[] = [];
  for (const e of entries) {
    if (e.ref && e.details) {
      const p = parties.get(e.ref) ?? {}; parties.set(e.ref, p);
      for (const [k, v] of Object.entries(e.details)) if (v) { const a = (p[k] ??= []); if (!a.includes(v) && a.length < 12) a.push(v); }
    }
    const k = `${e.ref}|${e.name}`; if (names.has(k)) continue; names.add(k); out.push({ ...e, details: undefined });
  }
  return { entries: out, parties };
}

/** OFAC companion files (same site): ALT.CSV / CONS_ALT.CSV = other names (a.k.a.), ADD.CSV / CONS_ADD.CSV = addresses. */
export function addOfacExtras(main: Entry[], alt: string | null, add: string | null): Entry[] {
  const byRef = new Map(main.map(e => [e.ref, e]));
  const out = [...main];
  if (alt) for (const r of parseCsv(alt)) {
    if (!/^\d+$/.test((r[0] ?? '').trim()) || !nul(r[3])) continue;
    const m = byRef.get(r[0].trim()); if (!m) continue;
    out.push({ ref: m.ref, name: r[3].trim(), kind: m.kind, program: m.program, country: null, details: { [`Other name (${(nul(r[2]) ?? 'aka').toLowerCase()})`]: r[3].trim() } });
  }
  if (add) for (const r of parseCsv(add)) {
    if (!/^\d+$/.test((r[0] ?? '').trim())) continue;
    const m = byRef.get(r[0].trim()); if (!m) continue;
    const a = [nul(r[2]), nul(r[3]), nul(r[4]), nul(r[5])].filter(Boolean).join(', ');
    if (a) out.push({ ref: m.ref, name: m.name, kind: m.kind, program: m.program, country: nul(r[4]), details: { Address: a } });
  }
  return out;
}

const PARSERS: Record<string, (t: string) => Entry[]> = { OFAC_SDN: parseOfac, OFAC_CONS: parseOfac, UN: parseUn, EU: parseEu, UK: parseUk };

// ---------------------------------------------------------------- download

export type Fetcher = (url: string) => Promise<string>;
let fetcher: Fetcher = async url => {
  const r = await fetch(url, { signal: AbortSignal.timeout(180_000), headers: { 'User-Agent': 'DorfKetal-AP-Portal/1.0 (sanction screening)' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`);
  return r.text();
};
export const setFetcher = (f: Fetcher) => { fetcher = f; };

/** Replaces one list's entries with a fresh copy. A failed or empty copy keeps the last good one. */
export async function downloadList(code: string): Promise<{ ok: boolean; entries: number; error?: string }> {
  const l = (await pool.query('SELECT * FROM sanction_list WHERE code=$1', [code])).rows[0];
  if (!l || l.manual || !l.url) return { ok: false, entries: 0, error: 'Not a downloaded list' };
  await pool.query('UPDATE sanction_list SET last_try_at=now() WHERE code=$1', [code]);
  try {
    const text = await fetcher(l.url);
    let entries = PARSERS[code](text);
    if (!entries.length) throw new Error('The file has no names the portal can read (format changed?): the last good copy stays in use');
    let note: string | null = null;
    if (code.startsWith('OFAC')) {         // other names and addresses; the list still loads if these two fail
      const get = async (f: string) => { try { return await fetcher(l.url.replace(/(SDN|CONS_PRIM)\.CSV$/i, f)); } catch (e) { note = `${f}: ${(e as Error).message}`; return null; } };
      const pre = code === 'OFAC_SDN' ? '' : 'CONS_';
      entries = addOfacExtras(entries, await get(`${pre}ALT.CSV`), await get(`${pre}ADD.CSV`));
    }
    await saveEntries(code, entries);
    if (note) await pool.query('UPDATE sanction_list SET error=$2 WHERE code=$1', [code, `Loaded; other names / addresses not read: ${note}`.slice(0, 500)]);
    return { ok: true, entries: Number((await pool.query('SELECT entries FROM sanction_list WHERE code=$1', [code])).rows[0].entries) };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    await pool.query(`UPDATE sanction_list SET status='FAILED', error=$2 WHERE code=$1`, [code, msg]);
    return { ok: false, entries: 0, error: msg };
  }
}

export async function saveEntries(code: string, all: Entry[]) {
  const { entries, parties } = mergeParties(all);
  await tx(async c => {
    await c.query('DELETE FROM sanction_entry WHERE list_code=$1', [code]);
    await c.query('DELETE FROM sanction_party WHERE list_code=$1', [code]);
    for (let i = 0; i < entries.length; i += 5000) {
      const part = entries.slice(i, i + 5000).map(e => ({ ...e, norm: normName(e.name) })).filter(e => e.norm.length >= 2);
      await c.query(`INSERT INTO sanction_entry(list_code, ref, name, norm, kind, program, country)
                     SELECT $1, x.ref, x.name, x.norm, x.kind, x.program, x.country
                       FROM jsonb_to_recordset($2::jsonb) AS x(ref text, name text, norm text, kind text, program text, country text)`,
        [code, JSON.stringify(part)]);
    }
    const ps = [...parties].map(([ref, details]) => ({ ref, details }));
    for (let i = 0; i < ps.length; i += 2000)
      await c.query(`INSERT INTO sanction_party(list_code, ref, details) SELECT $1, x.ref, x.details FROM jsonb_to_recordset($2::jsonb) AS x(ref text, details jsonb)
                     ON CONFLICT DO NOTHING`, [code, JSON.stringify(ps.slice(i, i + 2000))]);
    await c.query(`UPDATE sanction_list SET status='OK', error=NULL, last_ok_at=now(),
                     entries=(SELECT count(*) FROM sanction_entry WHERE list_code=$1) WHERE code=$1`, [code]);
  });
}

export async function downloadAll() {
  const codes = (await pool.query(`SELECT code FROM sanction_list WHERE NOT manual ORDER BY sort`)).rows.map(r => r.code as string);
  const res: Record<string, unknown> = {};
  for (const c of codes) res[c] = await downloadList(c);
  await pool.query(`INSERT INTO sanction_run(kind, finished_at, detail) VALUES ('DOWNLOAD', now(), $1)`, [JSON.stringify(res)]);
  return res;
}

/** null when every downloaded list has a copy younger than sanction_stale_days; else the reason approvals wait. */
export async function listsStale(db: Q = pool): Promise<string | null> {
  const days = await settingNum(db, 'sanction_stale_days');
  const bad = (await db.query(`SELECT name, last_ok_at FROM sanction_list WHERE NOT manual
                                 AND (last_ok_at IS NULL OR last_ok_at < now() - make_interval(days => $1)) ORDER BY sort`, [days])).rows;
  if (!bad.length) return null;
  return `Sanction lists without a copy from the last ${days} days: ${bad.map(b => `${b.name} (${b.last_ok_at ? `last good copy ${new Date(b.last_ok_at).toISOString().slice(0, 10)}` : 'never downloaded'})`).join(', ')}. Onboarding approvals wait until DK IT fixes the download (D34).`;
}

// ---------------------------------------------------------------- screening

// Name matching (Mitesh 20-Nov, two rounds of review):
//  - one shared word is never a match (CANARA LOGISTICS vs CANARA, Mohammad Anwar vs alias Mohammad);
//  - common business words carry no weight (SHREE ENGINEERING CO vs T.M.G. ENGINEERING LIMITED, MAK ENTERPRISES vs
//    KAFAK ENTERPRISES, MOL LOGISTICS vs M9 LOGISTICS were flagged because ENGINEERING / ENTERPRISES / LOGISTICS
//    dominated the score).
// Rule: compare only the DISTINCTIVE words of both names; every distinctive word on each side must find a close
// partner on the other side (spelling variants allowed, word order ignored). Initials (T.M.G.) count as one word.
// Names made only of common words match only when all their words are the same.
// ignored completely: titles, legal forms, joining words
const LEGAL = new Set(`MR MRS MISS MS DR SHRI SHREE SRI SMT KUMARI MESSRS M S THE AND OF FOR AT IN
 PRIVATE PVT LIMITED LTD LLP LLC INC CO COMPANY CORP CORPORATION PLC GMBH AG SA SAS SARL BV NV SPA JSC PJSC OJSC OOO ZAO TOO
 FZE FZCO FZC FZ DMCC EST ESTABLISHMENT INDIA INDIAN`.split(/\s+/).filter(Boolean));
// business words: never enough to match, but must agree when only one distinctive word matches
const TRADE = new Set(`GROUP HOLDING HOLDINGS INTERNATIONAL INTL GLOBAL WORLDWIDE OVERSEAS
 ENTERPRISE ENTERPRISES ENGINEERING ENGINEERS WORKS WORK TRADING TRADERS TRADE INDUSTRIES INDUSTRY INDUSTRIAL
 SERVICE SERVICES SOLUTIONS SOLUTION CHEMICAL CHEMICALS PRODUCTS PRODUCT MANUFACTURING MANUFACTURERS TECHNOLOGIES TECHNOLOGY TECH
 SYSTEMS SYSTEM LOGISTICS LOGISTIC SHIPPING SHIPPERS MARINE TRANSPORT TRANSPORTS TRANSPORTATION CARRIERS CARRIER ROADWAYS ROADLINES
 CARGO FREIGHT EXPRESS AIRLINES AIRLINE AIRWAYS AVIATION EXPORT EXPORTS EXPORTERS IMPORT IMPORTS IMPORTERS AGENCY AGENCIES ASSOCIATES
 CONSULTANTS CONSULTANCY CONSULTING CONSTRUCTION CONSTRUCTIONS CONTRACTORS PROJECTS PROJECT INFRA INFRASTRUCTURE DEVELOPERS
 HOTEL HOTELS TRAVELS TRAVEL TOURS RESORTS FOODS FOOD STORES STORE MART CENTRE CENTER BROTHERS BROS SONS PARTNERS MOTORS
 ELECTRICALS ELECTRICAL ELECTRONICS PLASTICS STEEL STEELS METALS METAL PETROLEUM PETROCHEMICAL OIL GAS ENERGY POWER BANK
 INVESTMENT INVESTMENTS FINANCE FINANCIAL CAPITAL VENTURES MEDICAL PHARMA PHARMACEUTICALS HEALTHCARE FURNISHING FURNISHINGS
 ENGINEER SALES MARKETING DISTRIBUTORS DISTRIBUTOR SUPPLIERS SUPPLIER SUPPLY TEXTILES TEXTILE PACKAGING PRINTERS`.split(/\s+/).filter(Boolean));
export const GENERIC = new Set([...LEGAL, ...TRADE]);

/** Words of a name: normalised, initials joined (T M G -> TMG). */
function nameWords(s: string): string[] {
  const raw = String(s ?? '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let initials = false;                       // the last word was built from single letters
  for (const w of raw) {
    if (w.length === 1 && initials) out[out.length - 1] += w;
    else { out.push(w); initials = w.length === 1; }
  }
  return out;
}
function dice(x: string, y: string): number {
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 3 || y.length < 3) return 0;
  const bi = (t: string) => { const m = new Map<string, number>(); for (let i = 0; i < t.length - 1; i++) { const k = t.slice(i, i + 2); m.set(k, (m.get(k) ?? 0) + 1); } return m; };
  const A = bi(x), B = bi(y); let n = 0;
  for (const [k, v] of A) n += Math.min(v, B.get(k) ?? 0);
  return (2 * n) / ((x.length - 1) + (y.length - 1));
}
/** Consonant outline of a word with its first letter kept: MOHAMMAD / MUHAMMAD -> MHMMD (transliteration variants). */
const outline = (w: string) => w[0] + w.slice(1).replace(/[AEIOUY]/g, '').replace(/(.)\1+/g, '$1');
/** How alike two words are: the same word, the same outline (Mohammad / Muhammad), or a close spelling of a long word
 *  (Aerocaribean / Aerocaribbean). Anything else counts as different (Ranjeeta / Manjeet, Arval / Narval, Cho / Chol). */
function wordSim(x: string, y: string): number {
  if (x === y) return 1;
  if (x.length >= 5 && y.length >= 5 && x[0] === y[0] && outline(x) === outline(y)) return 1;
  if (x.length < 6 || y.length < 6) return 0;
  const d = dice(x, y);
  return d >= 0.85 ? d : 0;
}
/** Each word of `from` against its closest word in `to`, averaged. */
const cover = (from: string[], to: string[]) => from.reduce((a, w) => a + Math.max(...to.map(t => wordSim(w, t))), 0) / from.length;
const stem = (w: string) => w.slice(0, 5);
/** 0..1: how alike two names are (see the rule above). The business words must be the same (by their first 5 letters:
 *  ENGINEERS / ENGINEERING agree, ENGINEERING / ENERGY do not); if not, the score is at most 80. So CANARA LOGISTICS
 *  is not the entry CANARA, PIONEER CHEMICAL INDUSTRIES is not PIONEER ENERGY INDUSTRIES, ABDUL KARIM FURNISHING is not
 *  the person ABDUL KARIM; KAFAK ENTERPRISES is KAFAK ENTERPRISES LTD. A one-word name matches only the same word. */
export function nameScore(a: string, b: string): number {
  const A = nameWords(a).filter(w => !LEGAL.has(w)), B = nameWords(b).filter(w => !LEGAL.has(w));
  if (!A.length || !B.length) return 0;
  const dA = A.filter(w => !TRADE.has(w)), dB = B.filter(w => !TRADE.has(w));
  // only common words (M R ENGINEERING, SMT ENGINEERING): a match only when the whole names are the same
  if (!dA.length || !dB.length) return !dA.length && !dB.length && nameWords(a).sort().join(' ') === nameWords(b).sort().join(' ') ? 1 : 0;
  const core = Math.min(cover(dA, dB), cover(dB, dA));
  if ((dA.length === 1 || dB.length === 1) && core < 1) return 0;
  const tA = [...new Set(A.filter(w => TRADE.has(w)).map(stem))].sort().join(' '), tB = [...new Set(B.filter(w => TRADE.has(w)).map(stem))].sort().join(' ');
  return core * (tA === tB ? 1 : 0.8);
}
const words = (s: string) => nameWords(s).filter(w => !GENERIC.has(w));

/** Screens one name against all lists; returns the list entries (list|entry) at or above the threshold. New ones
 *  are recorded as POSSIBLE. A FALSE_POSITIVE decision stays (the supplier is whitelisted against that entry). */
export async function screenName(db: Q, subject: string, name: string, country: string | null, context: string): Promise<string[]> {
  const norm = normName(name);
  if (norm.length < 3 || !words(name).length && norm.split(' ').length < 2) return [];
  const th = (await settingNum(db, 'sanction_threshold')) / 100;
  const r = await db.query(
    `SELECT e.list_code, e.name, e.ref, e.program, l.last_ok_at FROM sanction_entry e JOIN sanction_list l ON l.code = e.list_code
      WHERE (e.norm % $1 OR e.norm = $1 OR ($2 <> '' AND $2 <% e.norm))
        AND lower(coalesce(e.kind, '')) NOT IN ('vessel', 'ship', 'aircraft')   -- ships are not supplier entities ORDER BY greatest(similarity(e.norm, $1), word_similarity($2, e.norm)) DESC LIMIT 80`, [norm, words(name).join(' ')]);
  const found: string[] = [];
  for (const h of r.rows) {
    const sc = nameScore(name, h.name);
    if (sc < th) continue;
    found.push(`${h.list_code}|${h.name}`);
    await db.query(
      `INSERT INTO sanction_hit(subject, name, country, context, list_code, entry_name, entry_ref, program, list_date, score)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (subject, list_code, entry_name) DO NOTHING`,
      [subject, name, country, context, h.list_code, h.name, h.ref, h.program, h.last_ok_at, Math.round(sc * 100)]);
  }
  return found;
}

/** Screens all names of one subject; undecided matches that no longer match (rule or list changed) are dropped. */
export async function screenSubject(db: Q, subject: string, names: string[], country: string | null, context: string): Promise<number> {
  const found: string[] = [];
  for (const nm of [...new Set(names.filter(Boolean))]) found.push(...await screenName(db, subject, nm, country, context));
  await db.query(`DELETE FROM sanction_hit WHERE subject=$1 AND status='POSSIBLE' AND NOT ((list_code || '|' || entry_name) = ANY($2))`, [subject, found]);
  return (await db.query(`SELECT count(*)::int n FROM sanction_hit WHERE subject=$1 AND status IN ('POSSIBLE','AWAITING_CFO')`, [subject])).rows[0].n;
}

/** Screens a portal case (legal and trade name, D34 O46) and stores the case's sanction state. */
export async function screenCase(db: Q, caseId: number, context: string, notify = true): Promise<string> {
  const k = (await db.query('SELECT legal_name, data, portal_ref FROM supplier_case WHERE id=$1', [caseId])).rows[0];
  if (!k) return 'CLEAR';
  const d = k.data ?? {};
  const country = d.domestic === 'Import' ? d.country ?? null : 'India';
  const before = (await db.query(`SELECT count(*)::int n FROM sanction_hit WHERE subject=$1`, [`CASE:${caseId}`])).rows[0].n;
  const open = await screenSubject(db, `CASE:${caseId}`, [d.legalName ?? k.legal_name, d.trade], country, context);
  const added = (await db.query(`SELECT count(*)::int n FROM sanction_hit WHERE subject=$1`, [`CASE:${caseId}`])).rows[0].n - before;
  if (notify && added > 0) await mailRole(db, 'AP_FINANCE', `Sanction screening: possible match for ${d.legalName ?? k.legal_name}`,
    `${d.legalName ?? k.legal_name} (request ${k.portal_ref}) has ${added} new possible match(es) on the sanction lists (${context}). ` +
    `The supplier cannot be approved until a Finance user other than the inviter or approver marks each one as a false positive or a true match. ${open} open in total.`);
  return caseSanction(db, caseId);
}

export async function caseSanction(db: Q, caseId: number): Promise<string> {
  const st = (await db.query(`SELECT status FROM sanction_hit WHERE subject=$1`, [`CASE:${caseId}`])).rows.map(r => r.status);
  const s = st.includes('TRUE_MATCH') ? 'TRUE_MATCH' : st.some(x => x === 'POSSIBLE' || x === 'AWAITING_CFO') ? 'POSSIBLE' : 'CLEAR';
  await db.query('UPDATE supplier_case SET sanction=$2, sanction_at=now() WHERE id=$1', [caseId, s]);
  return s;
}

/** Weekly re-screen (O47): every portal supplier, and every active Oracle supplier without a portal case (V11). */
export async function weeklyRescreen(): Promise<{ screened: number; hits: number }> {
  const run = Number((await pool.query(`INSERT INTO sanction_run(kind) VALUES ('WEEKLY') RETURNING id`)).rows[0].id);
  let screened = 0, hits = 0;
  const cases = (await pool.query(`SELECT id, vendor_id FROM supplier_case WHERE status IN ('SUBMITTED','RETURNED','APPROVED','CREATING','ORACLE_ERROR','ACTIVE')`)).rows;
  const linked = new Set(cases.filter(c => c.vendor_id).map(c => Number(c.vendor_id)));
  for (const c of cases) {
    const before = (await pool.query(`SELECT count(*)::int n FROM sanction_hit WHERE subject=$1`, [`CASE:${c.id}`])).rows[0].n;
    await screenCase(pool, Number(c.id), 'Weekly re-screen', false);
    hits += (await pool.query(`SELECT count(*)::int n FROM sanction_hit WHERE subject=$1`, [`CASE:${c.id}`])).rows[0].n - before;
    screened++;
  }
  let note = '';
  if (oracleConfigured()) {
    try {
      // employees paid as suppliers (VENDOR TYPE EMPLOYEE) are DK's own staff, not supplier entities: not screened (Mitesh 20-Nov)
      const sup = await (await oracle()).select(
        `SELECT vendor_id, MAX(vendor_name) AS vendor_name, MAX(country) AS country FROM apps.xxdk_ap_portal_sup_v
          WHERE NVL(end_date_active, SYSDATE + 1) > SYSDATE AND (inactive_date IS NULL OR inactive_date > SYSDATE)
            AND NVL(vendor_type_lookup_code, 'X') <> 'EMPLOYEE' GROUP BY vendor_id`);
      const done: string[] = [];
      for (const s of sup) {
        if (linked.has(Number(s.vendor_id))) continue;
        const subj = `VENDOR:${s.vendor_id}`;
        const before = (await pool.query(`SELECT count(*)::int n FROM sanction_hit WHERE subject=$1`, [subj])).rows[0].n;
        await screenSubject(pool, subj, [String(s.vendor_name)], s.country ?? null, 'Weekly re-screen (Oracle supplier)');
        hits += Math.max(0, (await pool.query(`SELECT count(*)::int n FROM sanction_hit WHERE subject=$1`, [subj])).rows[0].n - before);
        done.push(subj); screened++;
      }
      // undecided matches of Oracle suppliers no longer screened (ended, or employees) are dropped
      const gone = await pool.query(`DELETE FROM sanction_hit WHERE subject LIKE 'VENDOR:%' AND status='POSSIBLE' AND NOT (subject = ANY($1))`, [done]);
      if (gone.rowCount) note = `${gone.rowCount} undecided match(es) of suppliers no longer screened removed`;
    } catch (e) { note = `Oracle suppliers not screened: ${(e as Error).message.slice(0, 300)}`; }
  } else note = 'Oracle not connected: only portal suppliers screened';
  await pool.query(`UPDATE sanction_run SET finished_at=now(), screened=$2, hits=$3, detail=$4 WHERE id=$1`, [run, screened, hits, note || null]);
  if (hits > 0) await mailRole(pool, 'AP_FINANCE', `Sanction screening: ${hits} new possible match(es) in the weekly re-screen`,
    `The weekly re-screen checked ${screened} suppliers against the OFAC, UN, EU, UK and India MHA lists and found ${hits} new possible match(es). ` +
    `Nothing is held in Oracle for a possible match; a Finance user marks each one as a false positive or a true match, and only a true match confirmed by the CFO puts the supplier's sites on payment hold.`);
  return { screened, hits };
}

/** Scheduler: daily download at sanction_download_hour; weekly re-screen on sanction_rescreen_day after the download. */
export async function sanctionTick(now = new Date()): Promise<string[]> {
  const done: string[] = [];
  const last = async (kind: string) => (await pool.query(`SELECT max(started_at) t FROM sanction_run WHERE kind=$1`, [kind])).rows[0].t as Date | null;
  const at = new Date(now); at.setHours(await settingNum(pool, 'sanction_download_hour'), 0, 0, 0);
  const ld = await last('DOWNLOAD');
  if (now >= at && (!ld || ld < at)) { await downloadAll(); done.push('DOWNLOAD'); }
  const day = await settingNum(pool, 'sanction_rescreen_day');
  const lw = await last('WEEKLY');
  if (now.getDay() === day && now >= at && (!lw || lw < at)) { await weeklyRescreen(); done.push('WEEKLY'); }
  return done;
}
