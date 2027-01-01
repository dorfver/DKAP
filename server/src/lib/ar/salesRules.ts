// v48l (tracker row 64, Decision Log 5.99zzzz7 / 5.99zzzz8 / 5.99zzzz14; Mitesh 31-Dec 20:23 "Remove sales person from oracle",
// 20:32 answers, 21:12 "finalized"): the sales person and region of each outstanding invoice come from the AR sales person rules,
// not from Oracle's salesperson. A rule applies when ALL its filled conditions fit the invoice (views v1.47 V84):
//   customer number, unit, bill-to / ship-to city or site name, line item descriptions (contains / excludes), transaction type
//   (SCRAP), line warehouse code or site name. The lowest order wins; equal lowest order with different persons -> the AR
//   preparer confirms (answer 2). Two sales persons on a rule -> both get the statement (answer 1). No statement for FPS,
//   Intercompany and Scrap (answer 3). The Excel load of the rules is applied only after a second AR approver / AR Head approves.
import ExcelJS from 'exceljs';
import type { Q } from '../../db.js';

export type InvAttr = { customerTrxId: number; orgId: number; trxNumber: string; customerNumber: string; trxType: string | null; billToSite: string | null;
  billToCity: string | null; shipToSite: string | null; shipToCity: string | null; items: string | null; warehouses: string | null };
export type SalesRule = { id: number; priority: number; customer_number: string | null; org_id: number | null; location_contains: string | null; product_contains: string | null;
  product_excludes: string | null; doc_type: string | null; warehouse_code: string | null; no_statement: boolean; sales_person_ids: (number | string)[]; region: string | null };
export type Assignment = { status: 'RULE' | 'CONFIRMED' | 'TO_CONFIRM' | 'NO_RULE'; salesPersonIds: number[]; noStatement: boolean; region: string | null; ruleId: number | null;
  candidates: { ruleId: number; salesPersonIds: number[]; noStatement: boolean; region: string | null; priority: number }[] };

const norm = (s: string | null | undefined) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
const list = (s: string | null | undefined) => String(s ?? '').split(/[,;\n]/).map(x => norm(x)).filter(Boolean);
/** a term is found in a text: short codes (under 4 characters, e.g. DA) as a whole word; longer ones also with the spaces left out
 *  ("Dorf-1440", "DORF 1440" and "DORF1440" are the same) */
export function hasTerm(text: string, term: string): boolean {
  const t = norm(text); const w = norm(term);
  if (!w) return false;
  if (` ${t} `.includes(` ${w} `)) return true;
  if (w.length < 4) return false;
  return t.replace(/ /g, '').includes(w.replace(/ /g, ''));
}
export function ruleFits(r: SalesRule, a: InvAttr): boolean {
  if (r.customer_number && String(r.customer_number).trim() !== String(a.customerNumber).trim()) return false;
  if (r.org_id != null && Number(r.org_id) !== a.orgId) return false;
  const places = [a.billToSite, a.billToCity, a.shipToSite, a.shipToCity].filter(Boolean).join(' | ');
  if (r.location_contains && !list(r.location_contains).some(w => hasTerm(places, w))) return false;
  const items = String(a.items ?? '');
  if (r.product_contains && !list(r.product_contains).some(w => hasTerm(items, w))) return false;
  if (r.product_excludes && list(r.product_excludes).some(w => hasTerm(items, w))) return false;
  if (r.doc_type && !hasTerm(String(a.trxType ?? ''), r.doc_type)) return false;
  if (r.warehouse_code && !list(r.warehouse_code).some(w => hasTerm(`${a.warehouses ?? ''} | ${places}`, w))) return false;
  return true;
}
const ids = (x: (number | string)[] | null | undefined) => (x ?? []).map(Number).filter(Boolean).sort((p, q) => p - q);
export function assign(rules: SalesRule[], a: InvAttr, confirmed?: { sales_person_ids: (number | string)[]; no_statement: boolean; region: string | null; rule_id: number | null } | null): Assignment {
  if (confirmed) return { status: 'CONFIRMED', salesPersonIds: ids(confirmed.sales_person_ids), noStatement: !!confirmed.no_statement, region: confirmed.region ?? null, ruleId: confirmed.rule_id ?? null, candidates: [] };
  const fit = rules.filter(r => ruleFits(r, a)).map(r => ({ ruleId: Number(r.id), salesPersonIds: ids(r.sales_person_ids), noStatement: !!r.no_statement, region: r.region ?? null, priority: Number(r.priority) }))
    .sort((p, q) => p.priority - q.priority || p.ruleId - q.ruleId);
  if (!fit.length) return { status: 'NO_RULE', salesPersonIds: [], noStatement: false, region: null, ruleId: null, candidates: [] };
  const best = fit.filter(f => f.priority === fit[0].priority);
  const same = best.every(b => b.noStatement === best[0].noStatement && b.salesPersonIds.join(',') === best[0].salesPersonIds.join(','));
  if (!same) return { status: 'TO_CONFIRM', salesPersonIds: [], noStatement: false, region: null, ruleId: null, candidates: fit };
  return { status: 'RULE', salesPersonIds: best[0].salesPersonIds, noStatement: best[0].noStatement, region: best[0].region, ruleId: best[0].ruleId, candidates: fit };
}
/** every outstanding invoice with its assignment (rules + the AR preparer's confirmations) */
export async function assignAll(db: Q, attrs: InvAttr[]): Promise<Map<number, Assignment>> {
  const rules = (await db.query(`SELECT * FROM ar_sales_rule WHERE status='ACTIVE' ORDER BY priority, id`)).rows as SalesRule[];
  const conf = new Map((await db.query(`SELECT * FROM ar_invoice_sales`)).rows.map(r => [Number(r.customer_trx_id), r]));
  return new Map(attrs.map(a => [a.customerTrxId, assign(rules, a, conf.get(a.customerTrxId) ?? null)]));
}

// ------------------------------------------------------------------ Excel load (template DK_AP_AR_Sales_Person_Rules_First_Load_v1.0.xlsx)
export const RULE_COLS = ['Customer No', 'Customer name', 'OU (ORG_ID)', 'Location contains', 'Product contains', 'Product excludes', 'Document type', 'Warehouse code',
  'No statement (Y)', 'Sales person 1 (employee code or e-mail)', 'Sales person 1 name', 'Sales person 2 (employee code or e-mail)', 'Sales person 2 name', 'Region', 'Order', 'Note (logic in the rule file)'];
export type LoadPerson = { ref: string; name: string | null };
export type LoadRow = { row: number; customer_number: string | null; customer_name: string | null; org_id: number | null; location_contains: string | null; product_contains: string | null;
  product_excludes: string | null; doc_type: string | null; warehouse_code: string | null; no_statement: boolean; persons: LoadPerson[]; region: string | null; priority: number; note: string | null };
const cell = (v: unknown): string | null => {
  if (v == null || v === '') return null;
  if (typeof v === 'object' && 'result' in (v as any)) return cell((v as any).result);
  if (typeof v === 'object' && 'text' in (v as any)) return String((v as any).text).trim() || null;
  if (typeof v === 'object' && 'richText' in (v as any)) return (v as any).richText.map((x: any) => x.text).join('').trim() || null;
  return String(v).trim() || null;
};
const ORGS = [722, 102, 1193, 1499, 1801];
/** specificity order when the file leaves Order empty: the customer counts 1, each other condition 1.5 (100 - 10 x points) */
export const autoOrder = (r: Pick<LoadRow, 'customer_number' | 'org_id' | 'location_contains' | 'product_contains' | 'product_excludes' | 'doc_type' | 'warehouse_code'>) =>
  Math.round(100 - 10 * ((r.customer_number ? 1 : 0) + 1.5 * [r.org_id, r.location_contains, r.product_contains, r.product_excludes, r.doc_type, r.warehouse_code].filter(x => x != null && x !== '').length));
export async function parseRules(buf: Buffer): Promise<{ rows: LoadRow[]; problems: string[] }> {
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any);
  const ws = wb.getWorksheet('Rules') ?? wb.worksheets[0];
  if (!ws) return { rows: [], problems: ['No sheet "Rules"'] };
  const head = (ws.getRow(1).values as unknown[]).slice(1).map(v => (cell(v) ?? '').toLowerCase());
  const idx = (c: string) => head.indexOf(c.toLowerCase());
  const miss = RULE_COLS.filter(c => idx(c) < 0);
  if (miss.length) return { rows: [], problems: [`Columns missing (use the template): ${miss.join(', ')}`] };
  const rows: LoadRow[] = []; const problems: string[] = [];
  ws.eachRow({ includeEmpty: false }, (r, n) => {
    if (n === 1) return;
    const v = (r.values as unknown[]).slice(1);
    const g = (c: string) => cell(v[idx(c)]);
    const org = g('OU (ORG_ID)'); const orgId = org ? Number(org) : null;
    if (orgId != null && !ORGS.includes(orgId)) { problems.push(`Row ${n}: OU ${org} is not one of 722, 102, 1193, 1499, 1801`); return; }
    const persons: LoadPerson[] = [];
    for (const i of [1, 2]) { const ref = g(`Sales person ${i} (employee code or e-mail)`); const name = g(`Sales person ${i} name`); if (ref || name) persons.push({ ref: ref ?? '', name }); }
    const base = { customer_number: g('Customer No'), org_id: orgId, location_contains: g('Location contains'), product_contains: g('Product contains'),
      product_excludes: g('Product excludes'), doc_type: g('Document type'), warehouse_code: g('Warehouse code') };
    if (!Object.values(base).some(x => x != null)) { problems.push(`Row ${n}: no condition at all – a rule needs a customer or another condition`); return; }
    const no = /^(y|yes)$/i.test(g('No statement (Y)') ?? '');
    const ord = g('Order');
    rows.push({ row: n, ...base, customer_name: g('Customer name'), no_statement: no, persons, region: g('Region'), priority: ord && !isNaN(Number(ord)) ? Number(ord) : autoOrder(base), note: g('Note (logic in the rule file)') });
  });
  return { rows, problems };
}
/** the sales persons a load needs: existing (by employee code or e-mail), new from the employee master, new by e-mail (not in the
 *  India employee master), or not found (the row keeps no person and is reported) */
export async function resolvePersons(db: Q, rows: LoadRow[]): Promise<{ report: string[]; people: { ref: string; name: string; employee_code: string | null; email: string; existingId: number | null }[] }> {
  const report: string[] = []; const people = new Map<string, { ref: string; name: string; employee_code: string | null; email: string; existingId: number | null }>();
  for (const r of rows) {
    if (r.no_statement) continue;
    if (!r.persons.length) { report.push(`Row ${r.row}: no sales person – invoices of this rule get no statement until one is added`); continue; }
    for (const p of r.persons) {
      const ref = p.ref.trim();
      if (!ref) { report.push(`Row ${r.row}: ${p.name ?? 'sales person'} has no employee code or e-mail – left out`); continue; }
      if (people.has(ref.toLowerCase())) continue;
      const isMail = /@/.test(ref);
      if (isMail && !/^[^@\s]+@dorfketal\.com$/i.test(ref)) { report.push(`Row ${r.row}: ${ref} is not a Dorf Ketal e-mail – left out`); continue; }
      const ex = (await db.query(`SELECT id, salesrep, email FROM ar_sales_person WHERE status='ACTIVE' AND (${isMail ? 'lower(email)=lower($1)' : 'employee_code=$1'}) LIMIT 1`, [ref])).rows[0];
      if (ex) { people.set(ref.toLowerCase(), { ref, name: ex.salesrep, employee_code: isMail ? null : ref, email: ex.email, existingId: Number(ex.id) }); continue; }
      if (isMail) { people.set(ref.toLowerCase(), { ref, name: p.name ?? ref, employee_code: null, email: ref.toLowerCase(), existingId: null }); continue; }
      const e = (await db.query(`SELECT code, name, email, status FROM employee WHERE code=$1`, [ref])).rows[0];
      if (!e || e.status !== 'ACTIVE') { report.push(`Row ${r.row}: employee ${ref} is not active in the employee master – left out`); continue; }
      if (!/@dorfketal\.com$/i.test(String(e.email ?? ''))) { report.push(`Row ${r.row}: the employee master has no Dorf Ketal e-mail for ${ref} ${e.name} – give the e-mail instead of the code`); continue; }
      people.set(ref.toLowerCase(), { ref, name: e.name, employee_code: e.code, email: e.email, existingId: null });
    }
  }
  return { report, people: [...people.values()] };
}
/** applies an approved load inside the approving transaction: adds the new sales persons, ends every active rule, inserts the load's rules */
export async function applyLoad(c: Q, load: { rows: LoadRow[] }): Promise<{ rules: number; people: number }> {
  const { people } = await resolvePersons(c, load.rows);
  const idOf = new Map<string, number>(); let added = 0;
  for (const p of people) {
    if (p.existingId) { idOf.set(p.ref.toLowerCase(), p.existingId); continue; }
    const id = Number((await c.query(`INSERT INTO ar_sales_person(salesrep, employee_code, email, email_given, note) VALUES ($1,$2,$3,$4,'Added by the rules load') RETURNING id`,
      [p.name, p.employee_code, p.email, p.employee_code ? null : p.email])).rows[0].id);
    idOf.set(p.ref.toLowerCase(), id); added++;
  }
  await c.query(`UPDATE ar_sales_rule SET status='ENDED', updated_at=now() WHERE status='ACTIVE'`);
  for (const r of load.rows) {
    const spIds = r.no_statement ? [] : r.persons.map(p => idOf.get(p.ref.trim().toLowerCase())).filter((x): x is number => !!x);
    const names = r.persons.map(p => p.name).filter(Boolean).join(' / ');
    await c.query(`INSERT INTO ar_sales_rule(priority, customer_number, customer_name, org_id, location_contains, product_contains, product_excludes, doc_type, warehouse_code,
                     no_statement, sales_person_ids, region, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [r.priority, r.customer_number, r.customer_name, r.org_id, r.location_contains, r.product_contains, r.product_excludes, r.doc_type, r.warehouse_code, r.no_statement, spIds, r.region,
        [r.note, r.no_statement && names ? `(${names})` : null].filter(Boolean).join(' ') || null]);
  }
  return { rules: load.rows.length, people: added };
}
