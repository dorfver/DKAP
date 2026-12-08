// Account per line (v42 coverage matrix G1-G6, handover s.4, prototype deriveGL):
//   company + location  : from the Dorf Ketal GSTIN's location (G1)
//   natural account     : the matrix row's account (D33), AP may change it
//   travel lines        : cost centre, product, client from the EMPLOYEE on the line (G2)
//   freight outward / export / detention: product SOLD - the line's DK sales document -> V21 delivery -> V22 items and
//                         business lines -> business line map -> product; the line is split by INR line value (G3).
//                         Export (custom / commercial invoice or foreign currency): client 1211 when it exists (G5).
//   nothing found       : 9951 Corporate, AP picks or adds the reference (G4)
//   other lines         : the level-1 approver's / requester's employee master (G6)
import type { Q } from '../db.js';
import { oracle, oracleConfigured } from './oracle.js';
import { GL_DEFAULTS as D, nz } from './gl.js';

export type Part = { amount: number; account: string; basis: string };
export type LineAccounts = { lineNo: number; parts: Part[]; notes: string[]; salesLookup?: { docNumber: string; deliveries: number[]; businessLines: { businessLine: string; product: string | null; valueInr: number; pct: number }[] } };

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Splits an amount over weights; the rounding goes to the largest part so the parts add up exactly. */
export function splitAmount(amount: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  if (!total) return weights.map((_, i) => (i === 0 ? amount : 0));
  const parts = weights.map(w => round2(amount * w / total));
  const diff = round2(amount - parts.reduce((a, b) => a + b, 0));
  const big = weights.indexOf(Math.max(...weights));
  parts[big] = round2(parts[big] + diff);
  return parts;
}

/** V21 + V22: business lines of the delivery behind a DK sales document number, with INR value. */
export async function productSold(db: Q, orgId: number, docNumber: string) {
  if (!oracleConfigured()) return null;
  const ora = await oracle();
  const docs = await ora.select(`SELECT DISTINCT doc_type, delivery_id FROM apps.xxdk_ap_portal_sales_doc_v
                                  WHERE UPPER(doc_number) = UPPER(:n) AND org_id = :org AND delivery_id IS NOT NULL`, { n: docNumber.trim(), org: orgId });
  if (!docs.length) return { found: false as const, export: false, deliveries: [], lines: [] };
  const ids = [...new Set(docs.map(d => Number(d.delivery_id)))];
  const binds: Record<string, unknown> = {}; ids.forEach((id, i) => { binds[`d${i}`] = id; });
  const rows = await ora.select(`SELECT business_line, currency, SUM(line_value_inr) AS value_inr FROM apps.xxdk_ap_portal_sales_bl_v
                                  WHERE delivery_id IN (${ids.map((_, i) => `:d${i}`).join(',')}) GROUP BY business_line, currency`, binds);
  const map = new Map((await db.query('SELECT business_line, product_code FROM business_line_map')).rows.map(r => [String(r.business_line).toUpperCase(), r.product_code as string | null]));
  const isExport = docs.some(d => ['CUSTOM_INVOICE', 'COMMERCIAL_INVOICE'].includes(String(d.doc_type))) || rows.some(r => r.currency && r.currency !== 'INR');
  const byProduct = new Map<string, { businessLine: string; product: string | null; valueInr: number }>();
  for (const r of rows) {
    const bl = String(r.business_line ?? '(none)');
    const product = map.get(bl.toUpperCase()) ?? null;
    const key = product ?? `?${bl}`;
    const cur = byProduct.get(key) ?? { businessLine: bl, product, valueInr: 0 };
    cur.valueInr += Number(r.value_inr ?? 0); if (!cur.businessLine.includes(bl)) cur.businessLine += `, ${bl}`;
    byProduct.set(key, cur);
  }
  return { found: true as const, export: isExport, deliveries: ids, lines: [...byProduct.values()] };
}

/** Proposed accounts for every line of an invoice. */
export async function proposeAccounts(db: Q, inv: any, lines: any[], mx: any | null, requesterEmp: any | null): Promise<LineAccounts[]> {
  const refs = ((await db.query(`SELECT value FROM setting WHERE key='expense_line_refs'`)).rows[0]?.value ?? {}) as Record<string, string[]>;
  const exportClient = String((await db.query(`SELECT value FROM setting WHERE key='freight_client_export'`)).rows[0]?.value ?? '1211');
  const clientExists = async (c: string) => !!(await db.query(`SELECT 1 FROM lov_value WHERE set_code='gl_client' AND code=$1 AND enabled`, [c])).rowCount;
  const natural = mx?.natural_account ?? '';
  const freight = mx?.product === 'BY_PRODUCT' || (refs.SALES_DOC ?? []).includes(natural);
  const out: LineAccounts[] = [];
  for (const l of lines) {
    const notes: string[] = [];
    // defaults (Mitesh 24-Nov): 9951 / 1201 / 211 / bill location / 00 / 0000 / 000; 0 never used for product, client, cost centre, location
    const base = [inv.company_segment, natural, D.product, nz(mx?.client) ?? D.client, nz(mx?.cost_centre) ?? nz(requesterEmp?.seg_cost_centre) ?? '',   // no default cost centre: AP picks (211 only on debit notes, Mitesh 24-Nov 15:47)
      nz(mx?.location) ?? inv.location_segment, D.intercompany, D.future1, D.future2];
    const taxable = Number(l.taxable);
    // G2: the employee on the line (travel, hotel, conveyance)
    const empCode = l.employee_code ? String(l.employee_code).trim().toUpperCase() : null;
    const emp = empCode ? (await db.query(`SELECT * FROM employee WHERE upper(code)=$1`, [empCode])).rows[0] : null;
    if (emp) {
      const seg = [...base]; seg[2] = nz(emp.seg_product) ?? D.product; seg[3] = nz(emp.seg_client) ?? seg[3]; seg[4] = nz(emp.seg_cost_centre) ?? seg[4];
      notes.push(`Cost centre ${seg[4]}, product ${seg[2]}, client ${seg[3]} from employee ${emp.code} ${emp.name}${emp.status === 'ENDED' ? ' (left – check)' : ''}`);
      out.push({ lineNo: l.line_no, parts: [{ amount: taxable, account: seg.join('.'), basis: `Employee ${emp.code}` }], notes });
      continue;
    }
    if (empCode) notes.push(`Employee ${empCode} is not in the employee master – AP picks the employee`);
    // G3: product sold on freight lines
    if (freight && l.sales_doc_no) {
      let ps: Awaited<ReturnType<typeof productSold>> = null;
      try { ps = await productSold(db, Number(inv.org_id), String(l.sales_doc_no)); } catch (e: any) { notes.push(`Product sold lookup failed (${String(e.message).slice(0, 80)}) – 9951 until AP picks`); }
      if (ps?.found && ps.lines.length) {
        const client = ps.export ? ((await clientExists(exportClient)) ? exportClient : (notes.push(`Export freight: client ${exportClient} not yet in Oracle, 1201 used`), '1201')) : '1201';
        const amounts = splitAmount(taxable, ps.lines.map(x => x.valueInr));
        const total = ps.lines.reduce((a, b) => a + b.valueInr, 0);
        const parts = ps.lines.map((x, i) => {
          const seg = [...base]; seg[2] = x.product ?? '9951'; seg[3] = client;
          return { amount: amounts[i], account: seg.join('.'), basis: `${x.businessLine} ${total ? Math.round(x.valueInr / total * 1000) / 10 : 0}%${x.product ? '' : ' (not in the business line map: 9951)'}` };
        }).filter(p => p.amount !== 0);
        notes.push(`Product sold from DK sales document ${l.sales_doc_no} (delivery ${ps.deliveries.join(', ')})${parts.length > 1 ? `, split over ${parts.length} products by line value` : ''}`);
        out.push({ lineNo: l.line_no, parts, notes, salesLookup: { docNumber: l.sales_doc_no, deliveries: ps.deliveries,
          businessLines: ps.lines.map(x => ({ businessLine: x.businessLine, product: x.product, valueInr: Math.round(x.valueInr), pct: total ? Math.round(x.valueInr / total * 1000) / 10 : 0 })) } });
        continue;
      }
      if (ps && !ps.found) notes.push(`DK sales document ${l.sales_doc_no} not found in Oracle for this OU – 9951 until AP corrects the number`);
      if (!ps && !notes.length) notes.push('Oracle not connected – product sold cannot be looked up; 9951 until AP picks');
    } else if (freight) notes.push('No DK sales document on this freight line – 9951 (common) until AP adds the reference');
    // G6 / G4: matrix product, else the requester's employee master, else 9951
    const seg = [...base];
    seg[2] = freight ? D.product : (mx?.product && mx.product !== 'BY_PRODUCT' ? nz(mx.product) ?? D.product : nz(requesterEmp?.seg_product) ?? D.product);
    if (!freight && requesterEmp) notes.push(`Cost centre ${seg[4]} from the approver / requester (${requesterEmp.code})`);
    out.push({ lineNo: l.line_no, parts: [{ amount: taxable, account: seg.join('.'), basis: freight ? 'Common 9951' : 'Matrix / requester' }], notes });
  }
  return out;
}
