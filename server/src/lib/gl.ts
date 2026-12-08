// GL rules (Mitesh 24-Nov 10:50, corrected 15:47):
// - Defaults ONLY for the debit-note accounts 611201 / 612605 on GRN invoices (and LD 611214), never for other expense accounts:
//   Product 9951, Client 1201, Cost centre 211, Location = the original / bill location, Inter-company 00, Future1 0000, Future2 000.
//   The user can change any of them.
// - Product, Client, Cost centre and Location may never be 0 (all zeros) on an expense account (all expense accounts).
// Which accounts are "expense accounts" and which segments may not be 0 comes from Oracle's own cross-validation rules
// (Mitesh 24-Nov 11:49; table gl_cvr, seeded from EBS_TEST and refreshed from view V28). Only when no rule is loaded the
// portal falls back to: natural account 6xxxxx, product / client / cost centre / location not 0.
export const GL_DEFAULTS = { product: '9951', client: '1201', costCentre: '211', intercompany: '00', future1: '0000', future2: '000' };
export const isExpenseAccount = (natural: string) => /^6\d{5}$/.test(String(natural ?? ''));
const zero = (v: unknown) => /^0+$/.test(String(v ?? '').trim());

/** Full 9-segment default for an expense account at a company / location. */
export function defaultExpenseAccount(company: string, natural: string, location: string) {
  const d = GL_DEFAULTS;
  return [company, natural, d.product, d.client, d.costCentre, location, d.intercompany, d.future1, d.future2].join('.');
}

// ---------------------------------------------------------------- cross-validation rules (Oracle semantics)
type CvrLine = { ie: 'I' | 'E'; low: string[]; high: string[] };
type Cvr = { name: string; message: string; lines: CvrLine[] };
let cvrCache: { at: number; rules: Cvr[] } | null = null;

/** Loads the enabled, in-date rules into memory (10 minutes; reload after a Lists of values refresh). */
export async function loadCvr(db: { query: (q: string, p?: any[]) => Promise<{ rows: any[] }> }, force = false) {
  if (!force && cvrCache && Date.now() - cvrCache.at < 600_000) return cvrCache.rules;
  // the rules Finance applies (Mitesh 24-Nov 11:55: Client, Expense Account, Location, Product); setting cvr_rules
  const names = ((await db.query(`SELECT value FROM setting WHERE key='cvr_rules'`)).rows[0]?.value ?? null) as string[] | null;
  const rows = (await db.query(`SELECT rule_name, message, ie, low, high FROM gl_cvr
                                  WHERE (start_date IS NULL OR start_date <= CURRENT_DATE) AND (end_date IS NULL OR end_date >= CURRENT_DATE)
                                    AND ($1::text[] IS NULL OR rule_name = ANY($1::text[]))
                                  ORDER BY rule_name, id`, [names])).rows;
  const by = new Map<string, Cvr>();
  for (const r of rows) {
    if (!by.has(r.rule_name)) by.set(r.rule_name, { name: r.rule_name, message: r.message ?? r.rule_name, lines: [] });
    by.get(r.rule_name)!.lines.push({ ie: r.ie, low: String(r.low).split('.'), high: String(r.high).split('.') });
  }
  cvrCache = { at: Date.now(), rules: [...by.values()] };
  return cvrCache.rules;
}
export const cvrLoaded = () => !!cvrCache && cvrCache.rules.length > 0;

// a blank segment in a range = no limit (Oracle); values compared as text, as the DKCI value sets are fixed-length
const inRange = (seg: string[], l: CvrLine) => seg.every((v, k) => (!l.low[k] || v >= l.low[k]) && (!l.high[k] || v <= l.high[k]));

/** Oracle's rule: a combination passes a rule when it is inside at least one Include line and inside no Exclude line. */
export function cvrErrors(acct: string): string[] {
  const seg = String(acct ?? '').split('.');
  if (seg.length !== 9 || !cvrCache) return [];
  const out: string[] = [];
  for (const r of cvrCache.rules) {
    const inc = r.lines.filter(l => l.ie === 'I'), exc = r.lines.filter(l => l.ie === 'E');
    if ((inc.length && !inc.some(l => inRange(seg, l))) || exc.some(l => inRange(seg, l))) out.push(`${r.message} (cross-validation rule ${r.name})`);
  }
  return out;
}

/** Errors for a full account: Oracle's cross-validation rules when loaded, else the fallback (6xxxxx: product, client,
 *  cost centre, location not 0). */
export function zeroSegmentErrors(acct: string): string[] {
  if (cvrLoaded()) return cvrErrors(acct);
  const s = String(acct ?? '').split('.');
  if (s.length !== 9 || !isExpenseAccount(s[1])) return [];
  return ([[2, 'Product'], [3, 'Client'], [4, 'Cost centre'], [5, 'Location']] as [number, string][])
    .filter(([k]) => zero(s[k])).map(([, n]) => `${n} cannot be 0 on an expense account`);
}

/** Same rule for masters that hold the segments separately (approval matrix, employee master). */
export function zeroSegmentFields(v: Record<string, unknown>, map: Record<string, string>): string | null {
  for (const [field, name] of Object.entries(map)) if (v[field] != null && v[field] !== '' && zero(v[field])) return `${name} cannot be 0 on an expense account`;
  return null;
}

/** A segment value that is set and not 0 (else undefined, so the next source or the default is used). */
export const nz = (v: unknown): string | undefined => { const t = String(v ?? '').trim(); return !t || /^0+$/.test(t) ? undefined : t; };

/** Disable Oracle products that are not in setting gl_product_allowed (empty or missing list = all enabled). */
export async function applyProductAllowed(db: { query: (q: string, p?: any[]) => Promise<{ rows: any[] }> }): Promise<void> {
  const allowed = ((await db.query(`SELECT value FROM setting WHERE key='gl_product_allowed'`)).rows[0]?.value ?? null) as string[] | null;
  await db.query(`UPDATE lov_value SET enabled = ($1::text[] IS NULL OR cardinality($1::text[]) = 0 OR code = ANY($1::text[]))
                   WHERE set_code = 'gl_product'`, [allowed]);
}
