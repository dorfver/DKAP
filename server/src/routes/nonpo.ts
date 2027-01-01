// Rest of the non-PO scope (Mitesh 22-Nov), on top of routes/invoices.ts:
//   LD debit memos (point 9) · advances (D32: request, approval, AP, ledger, supplier view) · recurring bills (point 15, schedules
//   in Masters) · month-end provision (I26) · supplier Payments & status (V7/V10) and Company documents (V8/V9).
import { supplierVisibleFrom } from '../lib/poAge.js';
import { overdueAdvances, roleApprover, todayIst } from '../lib/advances.js';
import { advancePctOf, apManagerFor, poExtra, supplierBlock, blockText } from '../lib/v48f.js';
import { ouName, ouNames } from '../lib/ou.js';
import { prefillFromOracle } from './suppliers.js';
import { defaultExpenseAccount, zeroSegmentErrors } from '../lib/gl.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pool, settingNum, tx, type Q } from '../db.js';
import { audit } from '../lib/audit.js';
import { sendMail } from '../lib/mail.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { provisionLines, sendProvision, runJournalImport, makeRecurringBill } from '../lib/nonpoExtras.js';
import { oracle, oracleConfigured } from '../lib/oracle.js';
import { accountErrors, readFile } from './invoices.js';
const inr = (n: number) => '₹' + Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const err = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const me = (req: FastifyRequest) => req.user!.id;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const nextRef = async (db: { query: typeof pool.query }) => String((await db.query(`SELECT next_ref('IN') AS r`)).rows[0].r);   // v45: IN + 8 digits
/** Dorf Ketal location of an Oracle invoice from its GST lines (view V26), mapped to the OU / location master by
 *  org + inventory org + location (the GSTIN alone is shared, e.g. Taloja Plant, Malad HO and Lote). */
async function oracleGstLocation(invoiceId: number): Promise<{ ouLocationId: number; dkGstin: string | null } | null> {
  if (!oracleConfigured()) return null;
  try {
    const ora = await oracle();
    const rows = await ora.select(`SELECT invoice_id, org_id, inv_org_id, location_id, dk_gstin, tax_lines FROM apps.xxdk_ap_portal_inv_loc_v WHERE invoice_id = :id`, { id: invoiceId });
    for (const r of [...rows].sort((a: any, b: any) => Number(b.tax_lines) - Number(a.tax_lines))) {
      const exact = (await pool.query(`SELECT id, dk_gstin FROM ou_location WHERE active AND org_id=$1 AND inv_org_id=$2 AND location_id=$3`, [r.org_id, r.inv_org_id, r.location_id])).rows;
      const byOrg = exact.length ? exact : (await pool.query(`SELECT id, dk_gstin FROM ou_location WHERE active AND org_id=$1 AND inv_org_id=$2`, [r.org_id, r.inv_org_id])).rows;
      const m = byOrg.length === 1 ? byOrg[0] : null;     // inv org alone counts only when it has one location
      if (m) return { ouLocationId: Number(m.id), dkGstin: r.dk_gstin ?? m.dk_gstin };
    }
  } catch { /* view V26 not created yet: AP picks the location, with a warning on the LD */ }
  return null;
}
const ldPattern = async () => String((await pool.query(`SELECT value FROM setting WHERE key='ld_account_pattern'`)).rows[0]?.value ?? '{company}.611214.9951.1201.211.{location}.00.0000.000');
/** LD account for a location (Mitesh 23-Nov): company of the OU, location segment of the Dorf Ketal location. */
export const ldAccount = (pattern: string, l: { company_segment: string; location_segment: string }) =>
  pattern.replace('{company}', l.company_segment).replace('{location}', l.location_segment);

/** A supplier that is in Oracle but not on the portal: a reference record (no portal user) with its GST and Oracle sites read from
 *  Oracle (V11), so an advance or a debit note can be raised and sent to its Oracle site. Inviting the supplier later reuses it. */
export async function oracleRefCase(db: Q, supplierNumber: string, actor: number): Promise<number> {
  const have = (await db.query(`SELECT id FROM supplier_case WHERE supplier_number=$1 AND (status='ACTIVE' OR oracle_only OR change_kind IS NOT NULL) ORDER BY oracle_only, id DESC LIMIT 1`, [supplierNumber])).rows[0];
  if (have) return Number(have.id);
  let rows: Record<string, any>[] = [];
  if (oracleConfigured()) rows = await (await oracle()).select(
    `SELECT vendor_id, supplier_number, vendor_name, vendor_site_id, vendor_site_code, org_id, pan, gstin, tds_section, address_line1, city, state, zip
       FROM apps.xxdk_ap_portal_sup_v WHERE supplier_number = :q AND (inactive_date IS NULL OR inactive_date > SYSDATE)`, { q: supplierNumber });
  if (!rows.length) {   // off-line: the nightly site list
    const l = (await db.query(`SELECT s.code, s.attrs, v.meaning, v.attrs AS va FROM lov_value s LEFT JOIN lov_value v ON v.set_code='oracle_supplier' AND v.code=s.parent
                                WHERE s.set_code='oracle_site' AND s.parent=$1`, [supplierNumber])).rows;
    rows = l.map((x: any) => ({ vendor_id: x.va?.vendorId ?? null, supplier_number: supplierNumber, vendor_name: x.meaning ?? supplierNumber, vendor_site_id: Number(x.code),
      vendor_site_code: x.attrs.siteCode, org_id: x.attrs.orgId, tds_section: x.attrs.tds ?? null, gstin: null }));
  }
  if (!rows.length) throw Object.assign(new Error(`Supplier ${supplierNumber} has no active site in Oracle`), { statusCode: 400 });
  return refCaseFromRows(db, rows, actor, 'ADVANCE');
}

/** v47g (3.70 - 3.72): the reference record from Oracle site rows (live view, nightly copy mx.sup_v or the site list); actor null = made
 *  by the portal itself (e-mail intake). source: why it was made - ADVANCE / INTAKE / PRELOAD. */
export async function refCaseFromRows(db: Q, rows: Record<string, any>[], actor: number | null, source: 'ADVANCE' | 'INTAKE' | 'PRELOAD'): Promise<number> {
  const supplierNumber = String(rows[0].supplier_number);
  const have = (await db.query(`SELECT id FROM supplier_case WHERE supplier_number=$1 AND (status='ACTIVE' OR oracle_only OR change_kind IS NOT NULL) ORDER BY oracle_only, id DESC LIMIT 1`, [supplierNumber])).rows[0];
  if (have) return Number(have.id);
  const ous = [...new Set(rows.map(r => Number(r.org_id)))];
  const why = source === 'ADVANCE' ? 'Oracle supplier not on the portal (advance / debit note)' : source === 'INTAKE' ? 'Oracle supplier not on the portal (bill by e-mail)' : 'Oracle supplier of the last 12 months (pre-load)';
  const id = Number((await db.query(`INSERT INTO supplier_case(kind, status, oracle_only, legal_name, contact_email, ou_ids, purpose, sponsor, justification, vendor_id, supplier_number, pan, invited_by, data, ref_source)
      VALUES ('EXISTING','ACTIVE',true,$1,'',$2,'ONLY PAYMENT','Oracle reference',$8,$3,$4,$5,$6,$7,$9) RETURNING id`,
    [rows[0].vendor_name, ous, rows[0].vendor_id, supplierNumber, rows.find(r => r.pan)?.pan ?? null, actor,
     JSON.stringify({ legalName: rows[0].vendor_name, domestic: 'Domestic', currency: 'INR' }), why, source])).rows[0].id);
  await db.query(`UPDATE supplier_case SET portal_ref = next_ref('SP') WHERE id=$1 AND portal_ref IS NULL`, [id]);
  await prefillFromOracle(db, id, rows);
  await audit(db, { actorId: actor, action: 'ORACLE_SUPPLIER_REFERENCED', entity: 'supplier_case', entityKey: String(id), newValue: { supplierNumber, sites: rows.length, source } });
  return id;
}

export default async function nonpoRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------ Recurring bills page (prototype "Recurring bills", Mitesh 23-Nov)
  // schedules with this month's bill (or "Due – not generated"); AP can generate a due bill at once instead of waiting for the daily run
  const istNow = () => new Date(Date.now() + 330 * 60_000);
  app.get('/api/recurring', { preHandler: requireUser('AP_FINANCE', 'CFO') }, async () => {
    const ist = istNow(); const period = ist.toISOString().slice(0, 7); const day = ist.getUTCDate(); const iso = ist.toISOString().slice(0, 10);
    const rows = (await pool.query(`SELECT r.*, r.valid_from::text AS vf, r.valid_to::text AS vt, a.agreement_no, a.title AS agreement_title,
                                           COALESCE(s.meaning, k.legal_name, r.supplier_number) AS supplier_name, k.id AS case_id,
                                           ol.dashboard_location, ol.location_code, st.attrs->>'tds' AS tds_section,
                                           b.id AS bill_id, b.portal_ref AS bill_ref, b.status AS bill_status, b.invoice_total AS bill_total
                                      FROM recurring_schedule r LEFT JOIN agreement a ON a.id = r.agreement_id
                                      LEFT JOIN lov_value s ON s.set_code = 'oracle_supplier' AND s.code = r.supplier_number
                                      LEFT JOIN LATERAL (SELECT id, legal_name FROM supplier_case c WHERE c.supplier_number = r.supplier_number AND c.status='ACTIVE' ORDER BY id DESC LIMIT 1) k ON true
                                      LEFT JOIN ou_location ol ON ol.id = r.ou_location_id
                                      LEFT JOIN lov_value st ON st.set_code = 'oracle_site' AND st.code = r.vendor_site_id::text
                                      LEFT JOIN LATERAL (SELECT id, portal_ref, status, invoice_total FROM invoice i WHERE i.schedule_id = r.id AND i.period = $1
                                                          AND i.status NOT IN ('REJECTED','CANCELLED') ORDER BY id DESC LIMIT 1) b ON true
                                     WHERE r.status = 'ACTIVE' ORDER BY r.day_of_month, r.id`, [period])).rows;
    const out = rows.map(r => {
      const live = r.vf <= iso && r.vt >= iso;
      const state = r.bill_id ? 'GENERATED' : !live ? 'OUTSIDE' : r.day_of_month <= day ? 'DUE' : 'UPCOMING';
      const rcm = r.reverse_charge ? Math.round(Number(r.amount) * Number(r.gst_rate)) / 100 : 0;
      return { ...r, id: Number(r.id), amount: Number(r.amount), period, state, rcm, canGenerate: state === 'DUE' && !!r.case_id };
    });
    return { period, due: out.filter(r => r.state === 'DUE').length, rows: out };
  });
  app.post('/api/recurring/:id/generate', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const ist = istNow(); const period = ist.toISOString().slice(0, 7);
    const s = (await pool.query(`SELECT s.*, c.id AS case_id, c.legal_name FROM recurring_schedule s
                                   LEFT JOIN supplier_case c ON c.supplier_number = s.supplier_number AND c.status='ACTIVE'
                                  WHERE s.id=$1 AND s.status='ACTIVE'`, [id])).rows[0];
    if (!s) return reply.code(404).send({ error: 'Schedule not found' });
    if (!s.case_id) return reply.code(400).send({ error: `Supplier ${s.supplier_number} is not linked on the portal yet: invite it as an existing Oracle supplier first` });
    if ((await pool.query(`SELECT 1 FROM invoice WHERE schedule_id=$1 AND period=$2 AND status NOT IN ('REJECTED','CANCELLED')`, [id, period])).rowCount)
      return reply.code(409).send({ error: `The ${period} bill already exists` });
    const billId = await tx(async c => {
      const b = await makeRecurringBill(c, s, period, `${period}-${String(s.day_of_month).padStart(2, '0')}`);
      await c.query('UPDATE recurring_schedule SET last_period=$2 WHERE id=$1', [id, period]);
      await audit(c, { actorId: req.user!.id, action: 'RECURRING_GENERATED', entity: 'recurring_schedule', entityKey: String(id), newValue: { period, billId: b } });
      return b;
    });
    return { billId };
  });

  // ------------------------------------------------------------ LD debit memo (point 9): AP Finance raises, a second AP Finance user approves
  app.get('/api/ld-memos/setup', { preHandler: requireUser('AP_FINANCE') }, async (req) => {
    const orgs = req.user!.roles.filter(r => r.role === 'AP_FINANCE').map(r => r.orgId);
    const rows = (await pool.query(`SELECT c.id, c.legal_name, c.supplier_number, o.org_id, o.vendor_site_id, o.site_code FROM supplier_case c
                                      JOIN supplier_oracle_site o ON o.case_id=c.id AND o.vendor_site_id IS NOT NULL AND o.oracle_status IS DISTINCT FROM 'ENDED_IN_ORACLE'
                                     WHERE c.status='ACTIVE' AND ($1 OR o.org_id = ANY($2)) ORDER BY c.legal_name, o.org_id, o.site_code`, [orgs.includes(null), orgs.filter(o => o != null)])).rows;
    const locs = (await pool.query(`SELECT id, org_id, location_code, dashboard_location, company_segment, location_segment, dk_gstin FROM ou_location WHERE active ORDER BY org_id, id`)).rows;
    const pattern = await ldPattern();
    return { pattern, suppliers: rows.map(r => ({ caseId: Number(r.id), name: r.legal_name, number: r.supplier_number, orgId: r.org_id, vendorSiteId: Number(r.vendor_site_id), siteCode: r.site_code })),
      locations: locs.map(l => ({ id: Number(l.id), orgId: l.org_id, gstin: l.dk_gstin, name: `${l.dashboard_location} · ${l.location_code}`, account: ldAccount(pattern, l) })) };
  });
  // ---- LD against an invoice / PO (Mitesh 23-Nov): everything is taken from that invoice
  /** Invoices of the supplier an LD can be raised against: portal bills approved / in Oracle, and the supplier's Oracle invoices
   *  (e.g. PO / Pay on Receipt invoices that did not come through the portal). LD already raised against each is shown. */
  app.get('/api/ld-memos/invoices', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const q = req.query as { caseId?: string; q?: string };
    const c = (await pool.query('SELECT id, vendor_id FROM supplier_case WHERE id=$1', [Number(q.caseId)])).rows[0];
    if (!c) return reply.code(404).send({ error: 'Supplier not found' });
    const like = `%${String(q.q ?? '').trim()}%`;
    const portal = (await pool.query(`SELECT i.id, i.invoice_num, i.invoice_date::text AS invoice_date, i.org_id, i.po_number, i.taxable_total, i.invoice_total, i.oracle_invoice_id
        FROM invoice i WHERE i.case_id=$1 AND i.kind IN ('NONPO','RECURRING') AND i.status IN ('AP_REVIEW','IN_ORACLE','ORACLE_ERROR') AND i.doc_type <> 'Credit Note'
         AND (i.invoice_num ILIKE $2 OR COALESCE(i.po_number,'') ILIKE $2) ORDER BY i.invoice_date DESC LIMIT 300`, [c.id, like])).rows;
    const portalOra = portal.map(r => r.oracle_invoice_id).filter(Boolean);
    const ora = c.vendor_id ? (await pool.query(`SELECT o.invoice_id, o.invoice_num, o.invoice_date::text AS invoice_date, o.org_id, o.vendor_site_id, o.invoice_amount, o.invoice_type
        FROM ora_invoice o WHERE o.vendor_id=$1 AND o.cancelled_date IS NULL AND o.invoice_type IN ('STANDARD','MIXED') AND o.invoice_num ILIKE $2
         AND NOT (o.invoice_id = ANY($3::bigint[])) ORDER BY o.invoice_date DESC LIMIT 300`, [c.vendor_id, like, portalOra])).rows : [];
    const used = async (col: string, id: number) => Number((await pool.query(`SELECT COALESCE(sum(taxable_total),0) AS s FROM invoice WHERE kind='LD' AND ${col}=$1 AND status NOT IN ('REJECTED','CANCELLED')`, [id])).rows[0].s);
    const out = [];
    for (const r of portal) out.push({ key: `P${r.id}`, source: 'Portal', invoiceNum: r.invoice_num, invoiceDate: r.invoice_date, orgId: r.org_id, poNumber: r.po_number,
      cap: Number(r.taxable_total), capBasis: 'taxable value', ldSoFar: await used('against_invoice_id', Number(r.id)) });
    for (const r of ora) out.push({ key: `O${r.invoice_id}`, source: 'Oracle', invoiceNum: r.invoice_num, invoiceDate: r.invoice_date, orgId: r.org_id, poNumber: null,
      cap: Number(r.invoice_amount ?? 0), capBasis: 'invoice amount (Oracle read-back has no taxable split)', ldSoFar: await used('against_oracle_invoice_id', Number(r.invoice_id)) });
    return out;
  });
  /** Everything an LD against one invoice needs: supplier, Oracle site, OU, location, number, date, PO, limit. */
  const againstFacts = async (caseId: number, key: string) => {
    if (key.startsWith('P')) {
      const r = (await pool.query(`SELECT i.*, i.invoice_date::text AS d FROM invoice i WHERE i.id=$1 AND i.case_id=$2 AND i.kind IN ('NONPO','RECURRING')`, [Number(key.slice(1)), caseId])).rows[0];
      if (!r) return null;
      const used = Number((await pool.query(`SELECT COALESCE(sum(taxable_total),0) AS s FROM invoice WHERE kind='LD' AND against_invoice_id=$1 AND status NOT IN ('REJECTED','CANCELLED')`, [r.id])).rows[0].s);
      // the bill's Oracle site; before AP coding, the site of its GST registration in the OU (as AP review proposes it)
      const site = r.vendor_site_id ?? (await pool.query(`SELECT vendor_site_id FROM supplier_oracle_site WHERE case_id=$1 AND org_id=$2 AND vendor_site_id IS NOT NULL AND oracle_status IS DISTINCT FROM 'ENDED_IN_ORACLE'
                                                           ORDER BY (gst_site_id = $3) DESC, id LIMIT 1`, [caseId, r.org_id, r.sup_gst_site_id])).rows[0]?.vendor_site_id;
      // location = the Dorf Ketal GST registration (org + inv org + location) the bill was raised on (Mitesh 23-Nov)
      const gl = r.ou_location_id ? (await pool.query('SELECT dk_gstin FROM ou_location WHERE id=$1', [r.ou_location_id])).rows[0] : null;
      return { key, source: 'Portal', invoiceId: Number(r.id), oracleInvoiceId: null as number | null, orgId: r.org_id, vendorSiteId: site ? Number(site) : null,
        ouLocationId: r.ou_location_id ? Number(r.ou_location_id) : null, dkGstin: gl?.dk_gstin ?? null as string | null,
        locSource: r.ou_location_id ? 'the GSTIN the invoice was billed to' : null as string | null, invoiceNum: r.invoice_num, invoiceDate: r.d, poNumber: r.po_number, cap: Number(r.taxable_total), capBasis: 'taxable value', ldSoFar: used };
    }
    const c = (await pool.query('SELECT vendor_id FROM supplier_case WHERE id=$1', [caseId])).rows[0];
    const r = (await pool.query(`SELECT o.*, o.invoice_date::text AS d FROM ora_invoice o WHERE o.invoice_id=$1 AND o.vendor_id=$2`, [Number(key.slice(1)), c?.vendor_id ?? -1])).rows[0];
    if (!r) return null;
    const used = Number((await pool.query(`SELECT COALESCE(sum(taxable_total),0) AS s FROM invoice WHERE kind='LD' AND against_oracle_invoice_id=$1 AND status NOT IN ('REJECTED','CANCELLED')`, [r.invoice_id])).rows[0].s);
    // location from the invoice's GST lines in Oracle (view V26: org, inv org, location, DK GSTIN); no GST lines -> AP picks it
    const gl = await oracleGstLocation(Number(r.invoice_id));
    return { key, source: 'Oracle', invoiceId: null as number | null, oracleInvoiceId: Number(r.invoice_id), orgId: r.org_id, vendorSiteId: r.vendor_site_id ? Number(r.vendor_site_id) : null,
      ouLocationId: gl?.ouLocationId ?? null, dkGstin: gl?.dkGstin ?? null, locSource: gl ? 'the GST lines of the invoice in Oracle' : null, invoiceNum: r.invoice_num, invoiceDate: r.d, poNumber: null as string | null, cap: Number(r.invoice_amount ?? 0), capBasis: 'invoice amount', ldSoFar: used };
  };
  /** v43 debit notes (D4, D6): the original invoice's accounts (with amounts), GST type and rate, and whether it was booked against a GRN.
   *  Portal bills: their own lines. Oracle invoices: view V29 (read-only); when V29 is not there yet, origin.note says so and the user picks. */
  const originOf = async (f: NonNullable<Awaited<ReturnType<typeof againstFacts>>>) => {
    if (f.invoiceId) {
      const lines = (await pool.query(`SELECT l.id, l.taxable, l.gl_account, l.gst_type, l.gst_rate FROM invoice_line l WHERE l.invoice_id=$1 ORDER BY l.line_no`, [f.invoiceId])).rows;
      const dists = (await pool.query(`SELECT line_id, amount, gl_account FROM invoice_line_dist WHERE invoice_id=$1`, [f.invoiceId])).rows;
      const acc = new Map<string, number>();
      for (const l of lines) {
        const parts = dists.filter(d => Number(d.line_id) === Number(l.id));
        for (const x of parts.length ? parts : [{ gl_account: l.gl_account, amount: l.taxable }]) if (x.gl_account) acc.set(x.gl_account, (acc.get(x.gl_account) ?? 0) + Number(x.amount));
      }
      // a 0% GST line counts too: the debit note then carries the same GST at 0% (Mitesh 24-Nov)
      const g = lines.find(l => l.gst_type !== 'NONE' && Number(l.gst_rate) > 0) ?? lines.find(l => l.gst_type !== 'NONE');
      return { grn: false, accounts: [...acc].map(([account, amount]) => ({ account, amount })), gstType: g?.gst_type ?? 'NONE', gstRate: g ? Number(g.gst_rate) : 0, note: null as string | null };
    }
    if (!oracleConfigured()) return { grn: null, accounts: [], gstType: null, gstRate: null, note: 'Oracle not connected: pick the account and GST' };
    try {
      const rows = await (await oracle()).select(`SELECT account, amount, po_matched, tax_codes FROM apps.xxdk_ap_portal_inv_dist_v WHERE invoice_id = :i AND org_id = :o`,
        { i: f.oracleInvoiceId, o: f.orgId });
      const acc = new Map<string, number>(); let igst = 0, cgst = 0, sgst = 0, grn = false, hasI = false, hasC = false;
      for (const r of rows) {
        acc.set(String(r.account), (acc.get(String(r.account)) ?? 0) + Number(r.amount)); if (r.po_matched === 'Y') grn = true;
        for (const t of String(r.tax_codes ?? '').split(',').filter(Boolean)) {
          const [code, pct] = t.split(':'); const v = Number(pct) || 0;
          if (/IGST/i.test(code)) { igst = Math.max(igst, v); hasI = true; } else if (/CGST/i.test(code)) { cgst = Math.max(cgst, v); hasC = true; } else if (/SGST|UTGST/i.test(code)) sgst = Math.max(sgst, v);
        }
      }
      return { grn, accounts: [...acc].map(([account, amount]) => ({ account, amount })), gstType: igst ? 'IGST' : cgst ? 'CGST+SGST' : hasI ? 'IGST' : hasC ? 'CGST+SGST' : 'NONE', gstRate: igst || cgst + sgst, note: null };
    } catch (e) { return { grn: null, accounts: [], gstType: null, gstRate: null, note: `Original invoice's accounts and GST not read from Oracle (view V29: ${(e as Error).message.slice(0, 80)}): pick them` }; }
  };
  app.get('/api/ld-memos/against/:caseId/:key', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const p = req.params as { caseId: string; key: string };
    const f = await againstFacts(Number(p.caseId), p.key);
    return f ? { ...f, origin: await originOf(f), dnAccounts: (await pool.query(`SELECT value FROM setting WHERE key='dn_accounts'`)).rows[0]?.value ?? {} }
      : reply.code(404).send({ error: 'Invoice not found for this supplier' });
  });
  const REASON: Record<string, string> = { PRICE: 'Price / rate difference', QTY: 'Quantity difference (short supply)', QUALITY: 'Quality', OTHER: 'Other' };
  /** Debit note on supplier with GST (decisions 10e-10i): accounts and GST from the original invoice as agreed; maker-checker as LD. */
  const raiseDebitNote = async (req: FastifyRequest, reply: any, d: any) => {
    let f: Awaited<ReturnType<typeof againstFacts>> = null; let origin: Awaited<ReturnType<typeof originOf>> | null = null;
    let orgId = d.orgId, siteId = d.vendorSiteId;
    if (d.mode === 'AGAINST') {
      if (!d.against) return reply.code(400).send({ error: 'Pick the invoice the debit note is raised against' });
      f = await againstFacts(d.caseId, d.against);
      if (!f) return reply.code(400).send({ error: 'Invoice not found for this supplier' });
      orgId = f.orgId; siteId = f.vendorSiteId ?? d.vendorSiteId;
      if (f.ldSoFar + d.amount > f.cap + 0.005)
        return reply.code(400).send({ error: `Debit notes against ${f.invoiceNum} would total ₹${(f.ldSoFar + d.amount).toLocaleString('en-IN')}, more than its ${f.capBasis} ₹${f.cap.toLocaleString('en-IN')}` });
      origin = await originOf(f);
    }
    if (!orgId || !siteId) return reply.code(400).send({ error: 'Pick the supplier\'s Oracle site' });
    if (!(await pool.query('SELECT 1 FROM supplier_oracle_site WHERE case_id=$1 AND org_id=$2 AND vendor_site_id=$3', [d.caseId, orgId, siteId])).rowCount)
      return reply.code(400).send({ error: 'That Oracle site is not this supplier\'s site in the OU' });
    if (f?.ouLocationId && d.ouLocationId !== f.ouLocationId) return reply.code(400).send({ error: `The location comes from ${f.locSource} (${f.dkGstin}); it cannot be changed` });
    const loc = (await pool.query('SELECT * FROM ou_location WHERE id=$1 AND org_id=$2 AND active', [d.ouLocationId, orgId])).rows[0];
    if (!loc) return reply.code(400).send({ error: 'Pick a Dorf Ketal location of the OU' });
    const warns: string[] = [];
    if (f && !f.ouLocationId) warns.push(`No GST registration found on invoice ${f.invoiceNum}: location ${loc.dashboard_location} (${loc.dk_gstin}) picked by AP - check before approving`);
    // GST (D6): the original invoice's type and rate; standalone / not readable: the user's choice
    let gstType = origin?.gstType ?? null, gstRate = origin?.gstRate ?? null;
    if (gstType == null || gstRate == null) {
      if (!d.gstType || d.gstRate == null) return reply.code(400).send({ error: 'Pick the GST type and rate of the debit note' });
      gstType = d.gstType; gstRate = d.gstType === 'NONE' ? 0 : Number(d.gstRate);
      if (f) warns.push(`GST ${gstType} ${gstRate}% picked by AP (${origin?.note ?? 'original GST not known'}) - check before approving`);
    } else if (d.gstType && (d.gstType !== gstType || Number(d.gstRate) !== Number(gstRate)))
      return reply.code(400).send({ error: `GST follows the original invoice: ${gstType} ${gstRate}%` });
    // accounts (D4)
    const dnAcc = ((await pool.query(`SELECT value FROM setting WHERE key='dn_accounts'`)).rows[0]?.value ?? {}) as Record<string, string>;
    let parts: { account: string; amount: number }[] = (d.accounts ?? []).filter((x: any) => x.account);
    let rule: string;
    if (f && origin?.grn === false) {
      // non-PO original: only the original's accounts, any reason; split allowed
      const allowed = origin.accounts.map(a => a.account);
      if (!parts.length && allowed.length === 1) parts = [{ account: allowed[0], amount: d.amount }];
      if (!parts.length) return reply.code(400).send({ error: `Pick the account(s) from the original invoice: ${allowed.join(', ')}` });
      const bad = parts.find(x => !allowed.includes(x.account));
      if (bad) return reply.code(400).send({ error: `${bad.account} is not an account of invoice ${f.invoiceNum}; pick from ${allowed.join(', ')}` });
      rule = `original invoice's account${parts.length > 1 ? 's' : ''}`;
    } else if (f && origin?.grn === true && dnAcc[d.reasonCode]) {
      const def = defaultExpenseAccount(loc.company_segment, dnAcc[d.reasonCode], loc.location_segment);
      if (!parts.length) parts = [{ account: def, amount: d.amount }];
      rule = `GRN invoice, ${REASON[d.reasonCode].toLowerCase()}: ${dnAcc[d.reasonCode]}${parts[0].account !== def ? ' (changed by AP)' : ''}`;
    } else {
      if (!parts.length) return reply.code(400).send({ error: 'Pick the full account combination' });
      rule = f ? (origin?.grn ? 'GRN invoice, account picked by AP' : `account picked by AP (${origin?.note ?? 'original not known'})`) : 'standalone, account picked by AP';
      if (f && origin?.grn == null) warns.push(`Account picked by AP: ${origin?.note ?? 'original invoice not read'}`);
    }
    if (Math.abs(parts.reduce((a, x) => a + Number(x.amount), 0) - d.amount) > 0.005) return reply.code(400).send({ error: 'The account amounts must add up to the debit note amount' });
    for (const x of parts) {
      const e = await accountErrors(pool, x.account, loc.company_segment);
      if (e.length) return reply.code(400).send({ error: `${x.account}: ${e.join('; ')}` });
    }
    const gst = gstType === 'NONE' ? 0 : Math.round(d.amount * Number(gstRate)) / 100;
    const po = f?.poNumber ?? d.poNumber ?? null;
    const id = await tx(async db => {
      const ref = await nextRef(db);
      const what = f ? `against ${f.invoiceNum}${po ? ` / PO ${po}` : ''}` : 'standalone';
      const nid = Number((await db.query(`INSERT INTO invoice(portal_ref, case_id, kind, doc_type, invoice_num, invoice_date, org_id, description, purpose, po_number,
            orig_invoice_num, orig_invoice_date, taxable_total, gst_total, invoice_total, status, vendor_site_id, created_by_dk, approval_chain, checks, ou_location_id,
            ld_mode, against_invoice_id, against_oracle_invoice_id, dn_reason)
          VALUES ($1,$2,'LD','Debit Memo',$3,CURRENT_DATE,$4,$5,$6,$7,$8,$9,$10,$11,$12,'PENDING_APPROVAL',$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING id`,
        [ref, d.caseId, `DN-${ref}`, orgId, `Debit note – ${REASON[d.reasonCode]} ${what}`, d.reason, po, f?.invoiceNum ?? null, f?.invoiceDate ?? null,
         d.amount, gst, Math.round((d.amount + gst) * 100) / 100, siteId, me(req),
         JSON.stringify([{ level: 1, name: 'Second AP Finance user', userId: null, status: 'PENDING' }]),
         JSON.stringify([...warns.map(w => ({ area: 'Debit note', check: 'For the approver', result: 'WARN', message: w, owner: 'Finance' })),
           { area: 'Debit note', check: `${REASON[d.reasonCode]} with GST`, result: 'PASS', owner: 'Finance',
             message: `${f ? `Against ${f.source.toLowerCase()} invoice ${f.invoiceNum} (${f.invoiceDate})` : 'Standalone'} · ${gstType === 'NONE' ? 'no GST' : `${gstType} ${gstRate}% ₹${gst.toFixed(2)} (reverses the GST credit)`} · ${rule}: ${parts.map(x => `${x.account} ₹${Number(x.amount).toFixed(2)}`).join(', ')} · ${d.reason}` }]),
         d.ouLocationId, d.mode, f?.invoiceId ?? null, f?.oracleInvoiceId ?? null, d.reasonCode])).rows[0].id);
      const lid = Number((await db.query(`INSERT INTO invoice_line(invoice_id, line_no, description, qty, rate, taxable, gst_type, gst_rate, gst_amount, gl_account, acct_status)
                      VALUES ($1,1,$2,1,$3,$3,$4,$5,$6,$7,'FINAL') RETURNING id`,
        [nid, `${REASON[d.reasonCode]}${f ? ' ' + f.invoiceNum : ''}: ${d.reason}`.slice(0, 240), d.amount, gstType, gstRate, gst, parts[0].account])).rows[0].id);
      if (parts.length > 1) for (const [k, x] of parts.entries())
        await db.query(`INSERT INTO invoice_line_dist(invoice_id, line_id, dist_no, amount, gl_account, basis) VALUES ($1,$2,$3,$4,$5,$6)`, [nid, lid, k + 1, x.amount, x.account, rule]);
      await audit(db, { actorId: me(req), action: 'DEBIT_NOTE_RAISED', entity: 'invoice', entityKey: String(nid), newValue: { reason: d.reasonCode, mode: d.mode, against: f?.invoiceNum ?? null, amount: d.amount, gst, accounts: parts, note: d.reason }, ip: req.ip });
      if (f?.invoiceId) await audit(db, { actorId: me(req), action: 'DEBIT_NOTE_RAISED', entity: 'invoice', entityKey: String(f.invoiceId), newValue: { debitNote: ref, amount: d.amount } });
      return nid;
    });
    return { id };
  };
  app.post('/api/ld-memos', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const b = z.object({ mode: z.enum(['AGAINST', 'STANDALONE']), caseId: z.coerce.number().int(), against: z.string().regex(/^[PO]\d+$/).optional(),
      orgId: z.coerce.number().int().optional(), vendorSiteId: z.coerce.number().int().optional(), ouLocationId: z.coerce.number().int(),
      amount: z.coerce.number().positive().max(1e10), reason: z.string().trim().min(5).max(500), poNumber: z.string().trim().max(30).optional(),
      // v43: debit note on supplier for every reason (10e-10i); LD as before
      reasonCode: z.enum(['LD', 'PRICE', 'QTY', 'QUALITY', 'OTHER']).default('LD'),
      gstType: z.enum(['IGST', 'CGST+SGST', 'NONE']).optional(), gstRate: z.coerce.number().min(0).max(40).optional(),
      accounts: z.array(z.object({ account: z.string().trim().max(60), amount: z.coerce.number().positive() })).max(20).optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Supplier, Dorf Ketal location, amount and reason are required' });
    const d = b.data;
    if (d.reasonCode !== 'LD') return raiseDebitNote(req, reply, d);
    let orgId = d.orgId, siteId = d.vendorSiteId, f: Awaited<ReturnType<typeof againstFacts>> = null;
    if (d.mode === 'AGAINST') {
      if (!d.against) return reply.code(400).send({ error: 'Pick the invoice the LD is raised against' });
      f = await againstFacts(d.caseId, d.against);
      if (!f) return reply.code(400).send({ error: 'Invoice not found for this supplier' });
      orgId = f.orgId; siteId = f.vendorSiteId ?? d.vendorSiteId;      // supplier, site and OU come from the invoice
      if (f.ldSoFar + d.amount > f.cap + 0.005)
        return reply.code(400).send({ error: `LD against ${f.invoiceNum} would total ₹${(f.ldSoFar + d.amount).toLocaleString('en-IN')}, more than its ${f.capBasis} ₹${f.cap.toLocaleString('en-IN')}` });
    }
    if (!orgId || !siteId) return reply.code(400).send({ error: 'Pick the supplier\'s Oracle site' });
    if (!(await pool.query('SELECT 1 FROM supplier_oracle_site WHERE case_id=$1 AND org_id=$2 AND vendor_site_id=$3', [d.caseId, orgId, siteId])).rowCount)
      return reply.code(400).send({ error: 'That Oracle site is not this supplier\'s site in the OU' });
    // against an invoice the location is the invoice's GST registration; AP picks it only when the invoice has none
    if (f?.ouLocationId && d.ouLocationId !== f.ouLocationId)
      return reply.code(400).send({ error: `The location comes from ${f.locSource} (${f.dkGstin}); it cannot be changed` });
    const loc = (await pool.query('SELECT * FROM ou_location WHERE id=$1 AND org_id=$2 AND active', [d.ouLocationId, orgId])).rows[0];
    if (!loc) return reply.code(400).send({ error: 'Pick a Dorf Ketal location of the OU' });
    const locWarn = f && !f.ouLocationId ? `No GST registration found on invoice ${f.invoiceNum}: location ${loc.dashboard_location} (${loc.dk_gstin}) picked by AP - check before approving` : null;
    const account = ldAccount(await ldPattern(), loc);   // Mitesh 23-Nov
    const po = f?.poNumber ?? d.poNumber ?? null;
    const id = await tx(async db => {
      const ref = await nextRef(db);
      const what = f ? `against ${f.invoiceNum}${po ? ` / PO ${po}` : ''}` : 'standalone';
      // DEBIT memo without GST (point 9); against an invoice it carries that invoice as the original document
      const nid = Number((await db.query(`INSERT INTO invoice(portal_ref, case_id, kind, doc_type, invoice_num, invoice_date, org_id, description, purpose, po_number,
            orig_invoice_num, orig_invoice_date, taxable_total, gst_total, invoice_total, status, vendor_site_id, created_by_dk, approval_chain, checks, ou_location_id,
            ld_mode, against_invoice_id, against_oracle_invoice_id)
          VALUES ($1,$2,'LD','Debit Memo',$3,CURRENT_DATE,$4,$5,$6,$7,$8,$9,$10,0,$10,'PENDING_APPROVAL',$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
        [ref, d.caseId, `LD-${ref}`, orgId, `Liquidated damages ${what}`, d.reason, po, f?.invoiceNum ?? null, f?.invoiceDate ?? null, d.amount, siteId, me(req),
         JSON.stringify([{ level: 1, name: 'Second AP Finance user', userId: null, status: 'PENDING' }]),
         JSON.stringify([...(locWarn ? [{ area: 'LD', check: 'Location from the invoice GSTIN', result: 'WARN', message: locWarn, owner: 'Finance' }] : []),
           { area: 'LD', check: 'Debit memo without GST', result: 'PASS', message: `${f ? `Against ${f.source.toLowerCase()} invoice ${f.invoiceNum} (${f.invoiceDate})${po ? `, PO ${po}` : ''}; LD so far ₹${(f.ldSoFar + d.amount).toLocaleString('en-IN')} of ${f.capBasis} ₹${f.cap.toLocaleString('en-IN')}` : 'Standalone LD'} · ${loc.dashboard_location} · ${account}: ${d.reason}`, owner: 'Finance' }]),
         d.ouLocationId, d.mode, f?.invoiceId ?? null, f?.oracleInvoiceId ?? null])).rows[0].id);
      await db.query(`INSERT INTO invoice_line(invoice_id, line_no, description, qty, rate, taxable, gst_type, gst_rate, gst_amount, gl_account)
                      VALUES ($1,1,$2,1,$3,$3,'NONE',0,0,$4)`, [nid, `LD ${f ? f.invoiceNum + ': ' : ''}${d.reason}`.slice(0, 240), d.amount, account]);
      await audit(db, { actorId: me(req), action: 'LD_MEMO_RAISED', entity: 'invoice', entityKey: String(nid), newValue: { mode: d.mode, against: f?.invoiceNum ?? null, po, amount: d.amount, account, note: d.reason }, ip: req.ip });
      if (f?.invoiceId) await audit(db, { actorId: me(req), action: 'LD_MEMO_RAISED', entity: 'invoice', entityKey: String(f.invoiceId), newValue: { ld: ref, amount: d.amount } });
      return nid;
    });
    return { id };
  });

  // ------------------------------------------------------------ advances (D32)
  /** The requester's rows in the advance requester master (valid today). */
  const myAdvanceRights = async (req: FastifyRequest) => (await pool.query(`SELECT a.*, ap.id AS approver_user_id, ap.full_name AS approver_name FROM advance_requester a
      JOIN app_user u ON u.employee_code=a.employee_code AND u.id=$1 LEFT JOIN app_user ap ON ap.employee_code=a.approver_code AND ap.status='ACTIVE'
     WHERE a.valid_from <= CURRENT_DATE AND (a.valid_to IS NULL OR a.valid_to >= CURRENT_DATE)`, [me(req)])).rows;
  // v41 (prototype "New advance request", Mitesh 23-Nov): against a PO (Oracle) or an agreement; needed-by date; proforma /
  // quotation mandatory; ABG reference; "Checks before you submit". The requester master gives OU, limit and approver (no purpose).
  app.get('/api/advances/setup', { preHandler: requireUser('REQUESTER') }, async (req) => {
    const rights = await myAdvanceRights(req);
    const orgs = [...new Set(rights.map(r => r.org_id))];
    const sups = orgs.length ? (await pool.query(`SELECT DISTINCT c.id, c.legal_name, c.supplier_number, c.vendor_id, o.org_id FROM supplier_case c JOIN supplier_oracle_site o ON o.case_id=c.id AND o.vendor_site_id IS NOT NULL
                                                   WHERE c.status='ACTIVE' AND o.org_id = ANY($1) ORDER BY c.legal_name`, [orgs])).rows : [];
    const me1 = (await pool.query(`SELECT u.full_name, e.department, e.unit FROM app_user u LEFT JOIN employee e ON e.code=u.employee_code WHERE u.id=$1`, [me(req)])).rows[0];
    // every Oracle supplier with a site in the OU, not only those on the portal (Mitesh 24-Nov)
    const ora = orgs.length ? (await pool.query(`SELECT DISTINCT s.parent AS number, (s.attrs->>'orgId')::int AS org_id, COALESCE(v.meaning, s.parent) AS name
                                                   FROM lov_value s LEFT JOIN lov_value v ON v.set_code='oracle_supplier' AND v.code=s.parent
                                                  WHERE s.set_code='oracle_site' AND s.enabled AND (s.attrs->>'orgId')::int = ANY($1)`, [orgs])).rows : [];
    const onPortal = new Set(sups.map(s => `${s.supplier_number}|${s.org_id}`));
    const ous = (await pool.query(`SELECT code, meaning FROM lov_value WHERE set_code='ou'`)).rows;
    return { me: me1, rights: rights.map(r => ({ orgId: r.org_id, ouName: ous.find(o => o.code === String(r.org_id))?.meaning ?? ouName(r.org_id),
        limit: r.value_limit_inr ? Number(r.value_limit_inr) : null, approver: r.approver_name ?? r.approver_code })),
      suppliers: [...sups.map(s => ({ key: `C${s.id}`, caseId: Number(s.id), name: s.legal_name, number: s.supplier_number, orgId: s.org_id, portal: true })),
        ...ora.filter(o => !onPortal.has(`${o.number}|${o.org_id}`)).map(o => ({ key: `O${o.number}`, caseId: null, name: o.name, number: o.number, orgId: o.org_id, portal: false }))]
        .sort((a, b) => String(a.name).localeCompare(String(b.name))) };
  });
  /** Open, approved POs of the supplier in the OU (Oracle V09, read-only): value, received, advances already raised on it. */
  const vendorOf = async (caseId: number | null | undefined, supplierNumber?: string | null) => caseId
    ? (await pool.query('SELECT vendor_id FROM supplier_case WHERE id=$1', [caseId])).rows[0]?.vendor_id ?? null
    : supplierNumber ? (await pool.query(`SELECT (attrs->>'vendorId')::bigint AS v FROM lov_value WHERE set_code='oracle_supplier' AND code=$1`, [supplierNumber])).rows[0]?.v ?? null : null;
  const supplierPos = async (caseId: number | null, orgId: number, supplierNumber?: string | null) => {
    const k = { vendor_id: await vendorOf(caseId, supplierNumber) };
    if (!k?.vendor_id || !oracleConfigured()) return null;
    const ora = await oracle();
    const rows = await ora.select(`SELECT po_number, MAX(currency_code) AS currency, MAX(approved_date) AS approved_date, MAX(authorization_status) AS auth, MAX(terms_name) AS terms_name, MAX(po_note_to_vendor) AS note_to_vendor,
                                          SUM(quantity * unit_price) AS value, SUM(NVL(quantity_received,0) * unit_price) AS received_value
                                     FROM apps.xxdk_ap_portal_po_v
                                    WHERE vendor_id = :v AND org_id = :o AND NVL(po_cancel_flag,'N') = 'N' AND NVL(po_closed_code,'OPEN') NOT IN ('CLOSED','FINALLY CLOSED')
                                    GROUP BY po_number ORDER BY po_number DESC`, { v: Number(k.vendor_id), o: orgId });
    return rows.map(r => ({ poNumber: String(r.po_number), currency: r.currency, approved: r.auth === 'APPROVED', value: Number(r.value ?? 0), received: Number(r.received_value ?? 0), termsName: (r.terms_name ?? null) as string | null, noteToVendor: (r.note_to_vendor ?? null) as string | null }));
  };
  app.get('/api/advances/pos', { preHandler: requireUser('REQUESTER', 'AP_FINANCE') }, async (req, reply) => {
    const q = req.query as { caseId?: string; orgId?: string; supplierNumber?: string };
    try {
      const pos = await supplierPos(q.caseId ? Number(q.caseId) : null, Number(q.orgId), q.supplierNumber ?? null);
      return pos === null ? { pos: [], note: 'The PO list is read from Oracle; the Oracle connection is not set up on this server.' } : { pos };
    } catch (e) { return reply.code(502).send({ error: `Oracle PO list: ${(e as Error).message}` }); }
  });
  const advBody = z.object({ caseId: z.coerce.number().int().nullish(), supplierNumber: z.string().trim().regex(/^\d{2,12}$/).nullish(), orgId: z.coerce.number().int(),
    against: z.enum(['PO', 'AGREEMENT', 'NONPO']),
    poNumber: z.string().trim().max(30).optional().nullable(), agreementId: z.coerce.number().int().optional().nullable(),
    amount: z.coerce.number().positive().max(1e10), neededBy: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable().or(z.literal('')),
    description: z.string().trim().max(300), abgRef: z.string().trim().max(60).optional().nullable(), hasProforma: z.boolean().optional(),
    expectedInvoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable().or(z.literal('')) });   // v47 (3.50): mandatory, checked below
  type AdvIn = z.infer<typeof advBody>;
  /** Checks before you submit (prototype rqnew). FAIL blocks submit. */
  const advanceChecks = async (req: FastifyRequest, d: AdvIn) => {
    const out: { area: string; check: string; result: 'PASS' | 'WARN' | 'FAIL' | 'INFO'; message: string; owner: string }[] = [];
    const add = (check: string, result: 'PASS' | 'WARN' | 'FAIL' | 'INFO', message: string) => out.push({ area: 'Advance', check, result, message, owner: 'Requester' });
    const right = (await myAdvanceRights(req)).find(r => r.org_id === d.orgId);
    const k = d.caseId ? (await pool.query(`SELECT * FROM supplier_case WHERE id=$1`, [d.caseId])).rows[0] : null;
    const oraSites = !d.caseId && d.supplierNumber ? (await pool.query(`SELECT code, attrs FROM lov_value WHERE set_code='oracle_site' AND enabled AND parent=$1 AND (attrs->>'orgId')::int=$2`,
      [d.supplierNumber, d.orgId])).rows : [];
    if (!right) add('Requester set up for the OU', 'FAIL', 'You are not in Masters › Advance requesters for this OU');
    else if (!right.approver_user_id) add('Approver', 'FAIL', 'Your advance approver has no portal login yet');
    if (!d.caseId) {
      if (!d.supplierNumber) add('Supplier', 'FAIL', 'Pick the supplier');
      else add('Supplier in Oracle', oraSites.length ? 'PASS' : 'FAIL', oraSites.length ? `Not on the portal: paid on its Oracle site (${oraSites.map(x => x.attrs.siteCode).join(', ')}); no sanction screening on the portal yet`
        : `Supplier ${d.supplierNumber} has no active Oracle site in ${ouName(d.orgId)}`);
    } else if (!k || k.status !== 'ACTIVE') add('Supplier status & sanction screening', 'FAIL', 'Supplier not active on the portal');
    else {
      const hit = (await pool.query(`SELECT status FROM sanction_hit WHERE subject=$1 AND status IN ('POSSIBLE','AWAITING_CFO','TRUE_MATCH') ORDER BY id DESC LIMIT 1`, [`CASE:${k.id}`])).rows[0];
      add('Supplier status & sanction screening', hit?.status === 'TRUE_MATCH' ? 'FAIL' : hit ? 'WARN' : 'PASS', hit ? `Open screening result: ${hit.status.replace(/_/g, ' ').toLowerCase()}` : 'Active; no open screening hit');
    }
    const prepay = ((await pool.query(`SELECT value FROM setting WHERE key='advance_prepay_account'`)).rows[0]?.value ?? {})[String(d.orgId)];
    add('Prepayment account', prepay ? 'PASS' : 'FAIL', prepay ? `${prepay} (setting advance_prepay_account)` : `No prepayment account for ${ouName(d.orgId)}`);
    const others = async (where: string, args: unknown[]) => Number((await pool.query(`SELECT COALESCE(sum(invoice_total),0) AS t FROM invoice WHERE kind='ADVANCE' AND status NOT IN ('REJECTED','CANCELLED') AND ${where}`, args)).rows[0].t);
    if (d.against === 'PO') {
      if (!d.poNumber) add('PO open and approved', 'FAIL', 'Pick the PO');
      else {
        let pos: Awaited<ReturnType<typeof supplierPos>> = null;
        try { pos = await supplierPos(d.caseId ?? null, d.orgId, d.supplierNumber); } catch { pos = null; }
        const po = pos?.find(p => p.poNumber === d.poNumber);
        if (pos === null) add('PO open and approved', 'WARN', `PO ${d.poNumber}: Oracle not reachable, AP checks it`);
        else if (!po) add('PO open and approved', 'FAIL', `PO ${d.poNumber} is not an open PO of this supplier in ${ouName(d.orgId)}`);
        else {
          add('PO open and approved', po.approved ? 'PASS' : 'FAIL', `PO ${po.poNumber} ${po.approved ? 'approved' : 'not approved'} · received ${inr(po.received)} of ${inr(po.value)}`);
          const prev = await others(`po_number=$1 AND case_id IN (SELECT id FROM supplier_case WHERE supplier_number=$2)`, [d.poNumber, k?.supplier_number ?? d.supplierNumber]);
          // v48f (tracker row 13, Decision Log 4.55, Mitesh 18-Dec 14:29): at most the advance % of the PO terms x the PO basic value
          // (without GST), less advances already raised; the % is read from the terms text, else Masters > Settings > advance_terms_pct
          // v48l (row 64): terms text, then the PO's Note to Vendor, then the AP Admin's list
          const got = await advancePctOf(pool, po.termsName, po.noteToVendor);
          const pct = got?.pct ?? null;
          if (pct === null) add('Advance within the PO terms', 'FAIL', `Neither the PO terms "${po.termsName ?? '—'}" nor the PO's Note to Vendor give an advance %. The AP Admin can add the terms to Masters › Settings › advance_terms_pct (0 = no advance).`);
          else {
            const max = Math.round(po.value * pct) / 100;
            add('Advance within the PO terms', prev + d.amount <= max + 0.005 ? 'PASS' : 'FAIL', `This + other advances on the PO = ${inr(prev + d.amount)}; allowed ${pct}% of the PO basic value ${inr(po.value)} (without GST) = ${inr(max)} (${got!.source === 'NOTE' ? "% from the PO's Note to Vendor – AP to confirm" : got!.source === 'LIST' ? `terms "${po.termsName ?? '—'}" in Masters › Settings › advance_terms_pct` : `terms "${po.termsName ?? '—'}"`})`);
          }
        }
      }
    } else if (d.against === 'NONPO') {
      add('Against', 'INFO', 'Non-PO advance: no PO or agreement. Attach the proforma invoice (PI) if the supplier gave one.');
    } else {
      const a = d.agreementId ? (await pool.query(`SELECT a.*, a.valid_from::text vf, a.valid_to::text vt FROM agreement a WHERE id=$1 AND status='ACTIVE'`, [d.agreementId])).rows[0] : null;
      if (!a) add('Agreement in force', 'FAIL', 'Pick the agreement');
      else {
        const today = new Date().toISOString().slice(0, 10);
        add('Agreement in force', a.supplier_number === (k?.supplier_number ?? d.supplierNumber) && a.org_id === d.orgId && a.vf <= today && (!a.vt || a.vt >= today) ? 'PASS' : 'FAIL', `${a.agreement_no}, ${a.vf} to ${a.vt ?? 'open-ended'}`);
        if (a.value_cap) {
          const prev = await others('agreement_id=$1', [a.id]);
          add('Advance within the agreement cap', prev + d.amount <= Number(a.value_cap) + 0.005 ? 'PASS' : 'FAIL', `This + other advances = ${inr(prev + d.amount)}; cap ${inr(Number(a.value_cap))}`);
        }
      }
    }
    if (right?.value_limit_inr) add('Your advance limit', d.amount <= Number(right.value_limit_inr) ? 'PASS' : 'FAIL', `Limit ${inr(Number(right.value_limit_inr))}`);
    const dup = (await pool.query(`SELECT i.portal_ref FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.kind='ADVANCE' AND c.supplier_number=$1 AND i.invoice_total=$2
                                     AND i.status NOT IN ('REJECTED','CANCELLED') AND i.created_at > now() - interval '30 days' LIMIT 1`, [k?.supplier_number ?? d.supplierNumber ?? '-', d.amount])).rows[0];
    add('Duplicate request', dup ? 'WARN' : 'PASS', dup ? `Same amount to this supplier in the last 30 days: ${dup.portal_ref}` : 'No similar request');
    add('Advance bank guarantee', d.abgRef ? 'PASS' : 'INFO', d.abgRef ? `ABG ${d.abgRef}` : 'Give the ABG reference if the PO / agreement asks for one');
    const site = k ? (await pool.query(`SELECT tds_section FROM supplier_oracle_site WHERE case_id=$1 AND org_id=$2 AND vendor_site_id IS NOT NULL AND oracle_status IS DISTINCT FROM 'ENDED_IN_ORACLE' ORDER BY id LIMIT 1`, [k.id, d.orgId])).rows[0]
      : oraSites[0] ? { tds_section: oraSites[0].attrs.tds ?? null } : null;
    add('TDS (set by AP Finance)', 'INFO', `Proposed from the site default: ${site?.tds_section ?? 'none'}. AP Finance confirms or changes the TDS before the advance goes to Oracle (13-Nov).`);
    add('GST', 'PASS', 'Advances are released on the basic value only, without GST, MSME suppliers included (v48f, Mitesh 18-Dec). GST is taken on the final invoice (Tax team review).');
    if (d.against === 'NONPO') add('Proforma invoice (PI)', d.hasProforma ? 'PASS' : 'WARN', d.hasProforma ? 'Attached' : 'No PI attached: attach it if the supplier gave one');
    else add('Proforma / quotation attached', d.hasProforma ? 'PASS' : 'FAIL', d.hasProforma ? 'Attached' : 'Mandatory');
    const kw = (await pool.query(`SELECT value FROM setting WHERE key='tds_keywords'`)).rows[0]?.value ?? {};
    const hint = Object.entries(kw as Record<string, string[]>).filter(([, w]) => w.some(x => d.description.toLowerCase().includes(x.toLowerCase()))).map(([sec]) => sec);
    add('TDS suggested from the description', hint.length ? 'INFO' : 'WARN', hint.length ? `Keywords point to ${hint.join(', ')}; AP Finance decides` : 'No keyword found in the description; AP Finance picks the section');
    if (d.description.trim().length < 5) add('Reason / purpose', 'FAIL', 'Say why the advance is needed');
    // v47 (3.50 / 3.51 / 3.53): expected invoice date on every request; another advance of the supplier past its date needs the
    // AP Manager and then the AVP / VP Finance after the requester's approver
    const today = todayIst();
    if (!d.expectedInvoiceDate) add('Expected invoice date', 'FAIL', 'Give the date by which the supplier\'s invoice is expected');
    else add('Expected invoice date', d.expectedInvoiceDate >= today ? 'PASS' : 'FAIL', d.expectedInvoiceDate >= today ? `Invoice expected by ${d.expectedInvoiceDate}; reminders 7 days before, on the date and weekly after it` : 'The expected invoice date cannot be in the past');
    const vendorId = await vendorOf(d.caseId ?? null, d.supplierNumber);
    let overdue: Awaited<ReturnType<typeof overdueAdvances>> = [];
    let extra: { level: number; name: string; userId: number; status: 'PENDING'; role: string }[] = [];
    if (vendorId) {
      overdue = await overdueAdvances(pool, Number(vendorId), today);
      if (!overdue.length) add('Earlier advances of the supplier', 'PASS', 'None past its expected invoice date');
      else {
        const list = overdue.map(o => `${o.portalRef ?? o.prepayNum} (${ouName(o.orgId)}) ${inr(o.left)} expected ${o.expectedDate}${o.expectedFrom === 'OLD_ADVANCE' ? ' (paid before the portal: prepayment date + days)' : ''}, ${o.daysOverdue} days overdue`).join('; ');
        const apm = await roleApprover(pool, 'AP_MANAGER', d.orgId); const avp = await roleApprover(pool, 'AVP_FINANCE', d.orgId);
        if (!apm || !avp) add('Earlier advance overdue', 'FAIL', `${list}. A new advance then needs the AP Manager and the AVP / VP Finance, but the portal has no ${!apm ? 'AP Manager' : 'AVP / VP Finance'} user for ${ouName(d.orgId)} yet`);
        else {
          add('Earlier advance overdue', 'WARN', `${list}. This request goes to the AP Manager (${apm.full_name}) and then the AVP / VP Finance (${avp.full_name}) after your approver`);
          extra = [{ level: 2, name: `${apm.full_name} (AP Manager)`, userId: apm.id, status: 'PENDING', role: 'AP_MANAGER' }, { level: 3, name: `${avp.full_name} (AVP / VP Finance)`, userId: avp.id, status: 'PENDING', role: 'AVP_FINANCE' }];
        }
      }
    } else add('Earlier advances of the supplier', 'INFO', 'Checked once the supplier is in Oracle');
    // v48f (tracker row 5, Decision Log 4.55): every advance gets a 2nd approval by the AP Manager of the unit after the approver;
    // never the requester or the 1st approver. Kept when the overdue route above already has the AP Manager.
    const notIds = [me(req), Number(right?.approver_user_id ?? 0)];
    if (!extra.some(x => x.role === 'AP_MANAGER')) {
      const apm = await apManagerFor(pool, d.orgId, notIds);
      if (!apm) add('AP Manager approval', 'FAIL', `Every advance needs a 2nd approval by the AP Manager of ${ouName(d.orgId)}, but the portal has no AP Manager user there (other than you or your approver)`);
      else { add('AP Manager approval', 'INFO', `2nd approval: ${apm.full_name} (AP Manager) after your approver`); extra = [{ level: 2, name: `${apm.full_name} (AP Manager)`, userId: Number(apm.id), status: 'PENDING', role: 'AP_MANAGER' }, ...extra.map(x => ({ ...x, level: x.level + 1 }))]; }
    } else if (extra.some(x => x.role === 'AP_MANAGER' && notIds.includes(Number(x.userId)))) {
      const apm = await apManagerFor(pool, d.orgId, notIds);
      if (!apm) add('AP Manager approval', 'FAIL', 'The AP Manager may not approve an advance they asked for or already approved, and no other AP Manager is set up');
      else extra = extra.map(x => x.role === 'AP_MANAGER' ? { ...x, name: `${apm.full_name} (AP Manager)`, userId: Number(apm.id) } : x);
    }
    // v48f (tracker row 8): blocked supplier - pop-up and the request is stopped
    const blk = await supplierBlock(pool, { caseId: d.caseId ?? null, supplierNumber: d.supplierNumber ?? null, orgId: d.orgId });
    if (blk.blocked) add('Supplier blocked', 'FAIL', blockText(blk));
    // v48f (tracker rows 35 / 36): DBK fields of the PO; Bill of Export = Yes and claimed by Dorf Ketal -> EXIM Team instead of AP review
    let dbk: Awaited<ReturnType<typeof poExtra>> = null;
    if (d.against === 'PO' && d.poNumber && oracleConfigured()) { try { dbk = await poExtra(await oracle(), d.orgId, d.poNumber); } catch { dbk = null; } }
    // v48g (tracker row 15, BG design §3): no advance on a PO before its ABG is recorded as received (from bg_control.abgForAdvanceFrom)
    if (d.against === 'PO' && d.poNumber) { const { abgMissing } = await import('../lib/bg.js'); const m = await abgMissing(pool, d.orgId, d.poNumber); if (m) add('Advance bank guarantee (ABG)', 'FAIL', m); }
    if (dbk?.dbk) add('Duty drawback (DBK)', 'INFO', `Bill of Export ${dbk.dbk.billOfExport ?? '—'} · Claimed by ${dbk.dbk.claimedBy ?? '—'} · Scheme ${dbk.dbk.scheme ?? '—'}${dbk.dbk.exim ? ' – pay from foreign currency inward: reviewed by the EXIM Team instead of AP' : ''}`);
    return { checks: out, right, k, prepay, overdue, extra, block: blk, dbk: dbk?.dbk ?? null };
  };
  app.post('/api/advances/preview', { preHandler: requireUser('REQUESTER') }, async (req, reply) => {
    const b = advBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Supplier, OU and amount are needed for the checks' });
    const r = await advanceChecks(req, b.data);
    return { checks: r.checks, blocked: r.block.blocked ? r.block : null, dbk: r.dbk,
      route: r.right ? `L1 ${r.right.approver_name ?? r.right.approver_code}${r.extra.map(x => ` → ${x.name}`).join('')} → ${r.dbk?.exim ? 'EXIM Team check' : 'AP check'} → Oracle` : null };
  });
  app.post('/api/advances', { preHandler: requireUser('REQUESTER') }, async (req, reply) => {
    const raw = req.body as any;
    const b = advBody.safeParse({ ...raw, hasProforma: !!raw?.proforma });
    if (!b.success) return reply.code(400).send({ error: 'Supplier, OU, against, amount and reason are required' });
    const d = b.data;
    let file: Awaited<ReturnType<typeof readFile>> | null = null;
    try { file = raw?.proforma ? await readFile(raw.proforma) : null; } catch (e: any) { return reply.code(400).send({ error: `Proforma / quotation: ${e.message}` }); }
    const { checks, right, k, prepay, overdue, extra, block, dbk } = await advanceChecks(req, d);
    if (block.blocked) return reply.code(400).send({ error: blockText(block), blocked: block, checks });
    const fails = checks.filter(c => c.result === 'FAIL');
    if (fails.length) return reply.code(400).send({ error: `Fix first: ${fails.map(c => `${c.check} (${c.message})`).join('; ')}`, checks });
    const id = await tx(async db => {
      if (!d.caseId) d.caseId = await oracleRefCase(db, String(d.supplierNumber), me(req));
      const ref = await nextRef(db);
      // PRE-<PO> or PRE-<DDMMYYYY> (prototype advq); a second advance the same day gets -2, -3 ...
      const base = d.against === 'PO' && d.poNumber ? `PRE-${d.poNumber}` : `PRE-${new Date().toLocaleDateString('en-GB').replace(/\//g, '')}`;
      const n = Number((await db.query(`SELECT count(*) AS n FROM invoice WHERE case_id=$1 AND kind='ADVANCE' AND (invoice_num=$2 OR invoice_num LIKE $2 || '-%')`, [d.caseId, base])).rows[0].n);
      const num = n ? `${base}-${n + 1}` : base;
      const nid = Number((await db.query(`INSERT INTO invoice(portal_ref, case_id, kind, doc_type, invoice_num, invoice_date, org_id, description, purpose, po_number, agreement_id,
            against_kind, needed_by, abg_ref, taxable_total, gst_total, invoice_total, status, requester_id, current_approver_id, created_by_dk, approval_chain, checks)
          VALUES ($1,$2,'ADVANCE','Advance',$3,CURRENT_DATE,$4,$5,$5,$6,$7,$8,$9,$10,$11,0,$11,'PENDING_APPROVAL',$12,$12,$13,$14,$15) RETURNING id`,
        [ref, d.caseId, num, d.orgId, d.against === 'NONPO' && d.poNumber ? `${d.description} (PI ${d.poNumber})`.slice(0, 300) : d.description, d.against === 'PO' ? d.poNumber : null, d.against === 'AGREEMENT' ? d.agreementId : null,
         d.against, d.neededBy || null, d.abgRef || null, d.amount, right.approver_user_id, me(req),
         JSON.stringify([{ level: 1, name: right.approver_name, userId: Number(right.approver_user_id), status: 'PENDING' }, ...extra]), JSON.stringify(checks)])).rows[0].id);
      await db.query(`UPDATE invoice SET review_team=$2, dbk=$3 WHERE id=$1`, [nid, dbk?.exim ? 'EXIM' : 'AP', dbk ? JSON.stringify(dbk) : null]);
      await db.query(`UPDATE invoice SET expected_invoice_date=$2, adv_overdue_ok=$3 WHERE id=$1`, [nid, d.expectedInvoiceDate,
        overdue.length ? JSON.stringify(overdue.map(o => ({ prepayment: o.prepayNum, ref: o.portalRef, orgId: o.orgId, left: o.left, expected: o.expectedDate, daysOverdue: o.daysOverdue }))) : null]);
      await db.query(`INSERT INTO invoice_line(invoice_id, line_no, description, qty, rate, taxable, gst_type, gst_rate, gst_amount, gl_account)
                      VALUES ($1,1,$2,1,$3,$3,'NONE',0,0,$4)`, [nid, `Advance: ${d.description}`.slice(0, 240), d.amount, prepay]);
      if (file) await db.query(`INSERT INTO invoice_doc(invoice_id, kind, doc_name, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,'SUPPORTING','Proforma / quotation',$2,$3,$4,$5,$6,$7)`,
        [nid, file.fileName, file.mime, file.buf.length, file.sha, file.buf, me(req)]);
      await audit(db, { actorId: me(req), action: 'ADVANCE_REQUESTED', entity: 'invoice', entityKey: String(nid), newValue: { amount: d.amount, against: d.against, po: d.poNumber, agreement: d.agreementId, note: d.description }, ip: req.ip });
      const a = (await db.query('SELECT login_id FROM app_user WHERE id=$1', [right.approver_user_id])).rows[0];
      const sn = (await db.query('SELECT legal_name FROM supplier_case WHERE id=$1', [d.caseId])).rows[0].legal_name;
      const aref = (await db.query('SELECT portal_ref FROM invoice WHERE id=$1', [nid])).rows[0]?.portal_ref ?? '';   // v48d (4.19: portal reference)
      if (a) await sendMail(db, a.login_id, `Advance to approve: ${sn}${aref ? ` (${aref})` : ''}`, `An advance${aref ? ` ${aref}` : ''} of ₹${d.amount.toFixed(2)} to ${sn} (${d.against === 'PO' ? `PO ${d.poNumber}` : d.against === 'NONPO' ? 'non-PO' : 'agreement'}) waits for your approval: Approvals › My approvals.`);
      return nid;
    });
    return { id };
  });
  // advance ledger (AP) and the requester's / supplier's lists: Oracle payment from the read-back; application of the prepayment
  // is not in the read-back yet (shown as "from Oracle in a later release")
  const advanceRows = async (where: string, args: unknown[]) => (await pool.query(`SELECT i.id, i.portal_ref, i.invoice_num, i.invoice_date, i.invoice_total, i.status, i.purpose, i.po_number, i.org_id,
        i.against_kind, i.needed_by, i.expected_invoice_date, (SELECT agreement_no FROM agreement g WHERE g.id=i.agreement_id) AS agreement_no,
        (SELECT o.left_to_apply FROM ora_open_prepay o WHERE o.invoice_id=i.oracle_invoice_id) AS left_to_apply,
        c.legal_name AS supplier, c.supplier_number, rq.full_name AS requester, i.oracle_invoice_id,
        oi.amount_paid, oi.amount_remaining, (SELECT max(p.check_date) FROM ora_payment p WHERE p.invoice_id=i.oracle_invoice_id AND p.void_date IS NULL) AS paid_on,
        (SELECT string_agg(p.utr, ', ') FROM ora_payment p WHERE p.invoice_id=i.oracle_invoice_id AND p.void_date IS NULL) AS utr
      FROM invoice i JOIN supplier_case c ON c.id=i.case_id LEFT JOIN app_user rq ON rq.id=i.created_by_dk LEFT JOIN ora_invoice oi ON oi.invoice_id=i.oracle_invoice_id
     WHERE i.kind='ADVANCE' AND ${where} ORDER BY i.id DESC LIMIT 500`, args)).rows.map(r => {
      const age = r.paid_on ? Math.floor((Date.now() - new Date(r.paid_on).getTime()) / 86_400_000) : null;
      return { ...r, id: Number(r.id), total: Number(r.invoice_total), paid: r.amount_paid != null ? Number(r.amount_paid) : null, ageDays: age,
        alert: age == null ? null : age >= 180 ? '180+ days unapplied?' : age >= 90 ? '90+ days unapplied?' : null };
    });
  // AP list with the prototype's tabs: AP check / To pay / With approvers / All
  app.get('/api/advances/ap', { preHandler: requireUser('AP_FINANCE', 'CFO') }, async (req) => {
    const orgs = req.user!.roles.filter(r => ['AP_FINANCE', 'CFO'].includes(r.role)).map(r => r.orgId);
    const rows = orgs.includes(null) ? await advanceRows('true', []) : await advanceRows('i.org_id = ANY($1)', [orgs]);
    return rows.map(r => ({ ...r, tab: ['AP_REVIEW', 'ORACLE_ERROR', 'POSTING'].includes(r.status) ? 'AP' : r.status === 'PENDING_APPROVAL' || r.status === 'QUERY' ? 'APPROVERS'
      : r.status === 'IN_ORACLE' && !r.paid ? 'PAY' : 'DONE' }));
  });
  app.get('/api/advances/mine', { preHandler: requireUser('REQUESTER') }, async (req) => advanceRows('i.created_by_dk=$1', [me(req)]));
  app.get('/api/advances/ledger', { preHandler: requireUser('AP_FINANCE', 'CFO') }, async (req) => {
    const orgs = req.user!.roles.filter(r => ['AP_FINANCE', 'CFO'].includes(r.role)).map(r => r.orgId);
    return orgs.includes(null) ? advanceRows('true', []) : advanceRows('i.org_id = ANY($1)', [orgs]);
  });
  app.get('/api/supplier/advances', { preHandler: requireUser('SUPPLIER') }, async (req) => {
    const c = (await pool.query('SELECT id FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
    return c ? (await advanceRows(`i.case_id=$1 AND i.status='IN_ORACLE'`, [c.id])).map(r => ({ ...r, requester: undefined })) : [];
  });

  // ------------------------------------------------------------ supplier: Payments & status (V7 / V10) and Company documents (V8 / V9)
  app.get('/api/supplier/payments', { preHandler: requireUser('SUPPLIER') }, async (req) => {
    const c = (await pool.query('SELECT id, vendor_id FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
    if (!c?.vendor_id) return { invoices: [] };
    const from = await supplierVisibleFrom(pool);   // v48d (4.21 points 5 / 6): no Oracle invoice dated before supplier_visible_from, even if open
    const inv = (await pool.query(`SELECT oi.invoice_id, oi.invoice_num, oi.invoice_date, oi.invoice_type, oi.invoice_amount, oi.amount_paid, oi.amount_remaining, oi.first_due_date,
                                          oi.validation_status, oi.payment_status_flag, oi.schedule_hold_flag, oi.cancelled_date, oi.org_id, p.portal_ref
                                     FROM ora_invoice oi LEFT JOIN invoice p ON p.oracle_invoice_id=oi.invoice_id
                                    WHERE oi.vendor_id=$1 AND (oi.invoice_date IS NULL OR oi.invoice_date >= $2::date)
                                    ORDER BY oi.invoice_date DESC NULLS LAST LIMIT 300`, [c.vendor_id, from])).rows;
    const ids = inv.map(r => r.invoice_id);
    const pays = ids.length ? (await pool.query(`SELECT invoice_id, payment_voucher, check_number, check_date, amount_paid, payment_method, utr, bank_value_date
                                                    FROM ora_payment WHERE invoice_id = ANY($1) AND void_date IS NULL ORDER BY check_date`, [ids])).rows : [];
    // v47 (D19): GST held / released, in plain words
    const { supplierGstText } = await import('../lib/gstr2b.js');
    const gstOf = new Map((await pool.query(`SELECT i.portal_ref, m.status, m.hold_state FROM gst_match m JOIN invoice i ON i.id=m.invoice_id WHERE i.case_id=$1`, [c.id])).rows
      .map(r => [r.portal_ref, supplierGstText(r)]));
    return { visibleFrom: from, invoices: inv.map(r => {
      const p = pays.filter(x => String(x.invoice_id) === String(r.invoice_id));
      // plain status for the supplier (prototype vpay): hold reasons in words, UTR only once reconciled (point 21)
      const status = r.cancelled_date ? 'Cancelled' : r.payment_status_flag === 'Y' ? 'Paid' : r.payment_status_flag === 'P' ? 'Part paid'
        : r.schedule_hold_flag === 'Y' ? 'On hold for payment' : r.validation_status === 'APPROVED' || r.validation_status === 'AVAILABLE' || (r.invoice_type === 'PREPAYMENT' && r.validation_status === 'UNPAID') ? 'Approved, awaiting payment' : 'Being checked by Dorf Ketal';
      return { invoiceNum: r.invoice_num, invoiceDate: r.invoice_date, type: r.invoice_type, amount: Number(r.invoice_amount ?? 0), paid: Number(r.amount_paid ?? 0),
        remaining: Number(r.amount_remaining ?? 0), dueDate: r.first_due_date, status, portalRef: r.portal_ref, gst: r.portal_ref ? gstOf.get(r.portal_ref) ?? null : null,
        payments: p.map(x => ({ voucher: x.payment_voucher ?? x.check_number, date: x.check_date, amount: Number(x.amount_paid), method: x.payment_method, utr: x.utr, valueDate: x.bank_value_date })) };
    }) };
  });
  // v44 item 15: every payment (one Oracle payment = one check) with the invoices and credits it settled, and a payment advice
  // v48d (4.21 point 5a): for the supplier only payments made on / after supplier_visible_from (from); they list every invoice they settled
  const paymentChecks = async (vendorId: number, checkId?: number, from?: string) => {
    const rows = (await pool.query(`SELECT p.check_id, p.check_number, p.payment_voucher, p.check_date, p.payment_method, p.utr, p.bank_value_date, p.org_id, p.amount_paid,
                                           oi.invoice_id, oi.invoice_num, oi.invoice_date, oi.invoice_type, oi.invoice_amount, oi.currency, oi.source, pi.portal_ref
                                      FROM ora_payment p JOIN ora_invoice oi ON oi.invoice_id=p.invoice_id LEFT JOIN invoice pi ON pi.oracle_invoice_id=oi.invoice_id
                                     WHERE oi.vendor_id=$1 AND p.void_date IS NULL AND ($2::bigint IS NULL OR p.check_id=$2)
                                       AND ($3::date IS NULL OR p.check_date >= $3::date)
                                     ORDER BY p.check_date DESC, p.check_id, oi.invoice_date, oi.invoice_num`, [vendorId, checkId ?? null, from ?? null])).rows;
    const by = new Map<string, any>();
    for (const r of rows) {
      const k = String(r.check_id);
      if (!by.has(k)) by.set(k, { checkId: Number(r.check_id), voucher: r.payment_voucher ?? r.check_number, checkNumber: r.check_number, date: r.check_date, method: r.payment_method,
        utr: r.utr, valueDate: r.bank_value_date, orgId: r.org_id, currency: r.currency ?? 'INR', total: 0, invoices: [] as any[] });
      const c = by.get(k); const amt = Number(r.amount_paid ?? 0); c.total += amt;
      const credit = amt < 0 || ['CREDIT', 'DEBIT'].includes(String(r.invoice_type));
      c.invoices.push({ invoiceNum: r.invoice_num, invoiceDate: r.invoice_date, type: r.invoice_type, portalRef: r.portal_ref, invoiceAmount: Number(r.invoice_amount ?? 0),
        paid: amt, kind: !credit ? 'Invoice' : /TDS/i.test(`${r.source ?? ''} ${r.invoice_num}`) ? 'TDS deducted' : r.invoice_type === 'DEBIT' ? 'Debit note' : 'Credit / deduction' });
    }
    return [...by.values()].map(c => ({ ...c, total: Math.round(c.total * 100) / 100,
      invoicesPaid: c.invoices.filter((x: any) => x.kind === 'Invoice').reduce((a: number, x: any) => a + x.paid, 0),
      deducted: -c.invoices.filter((x: any) => x.kind !== 'Invoice').reduce((a: number, x: any) => a + x.paid, 0) }));
  };
  app.get('/api/supplier/payment-list', { preHandler: requireUser('SUPPLIER') }, async (req) => {
    const c = (await pool.query('SELECT vendor_id FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
    return c?.vendor_id ? paymentChecks(Number(c.vendor_id), undefined, await supplierVisibleFrom(pool)) : [];
  });
  /** Payment advice (printable; "Save as PDF" from the browser). The supplier sees its own; AP Finance any supplier's (?vendor=). */
  app.get('/api/payments/:checkId/advice', { preHandler: requireUser('SUPPLIER', 'AP_FINANCE', 'AP_MANAGER', 'CFO') }, async (req, reply) => {
    const checkId = Number((req.params as any).checkId);
    const sup = hasRole(req.user, 'SUPPLIER');
    const c = sup ? (await pool.query('SELECT vendor_id, legal_name, supplier_number FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0]
      : (await pool.query(`SELECT c.vendor_id, c.legal_name, c.supplier_number FROM ora_payment p JOIN ora_invoice oi ON oi.invoice_id=p.invoice_id
                            LEFT JOIN supplier_case c ON c.vendor_id=oi.vendor_id WHERE p.check_id=$1 LIMIT 1`, [checkId])).rows[0];
    if (!c?.vendor_id) return reply.code(404).send({ error: 'Payment not found' });
    const [p] = await paymentChecks(Number(c.vendor_id), checkId, sup ? await supplierVisibleFrom(pool) : undefined);
    if (!p) return reply.code(404).send({ error: 'Payment not found' });
    const ou = (await pool.query('SELECT ou_name, dk_gstin FROM ou_location WHERE org_id=$1 ORDER BY id LIMIT 1', [p.orgId])).rows[0];
    const e = (x: unknown) => String(x ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]!));
    const d = (x: any) => x ? new Date(x).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
    const n = (x: number) => x.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    await audit(pool, { actorId: me(req), action: 'PAYMENT_ADVICE_VIEWED', entity: 'ora_payment', entityKey: String(checkId), ip: req.ip });
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Payment advice ${e(p.voucher)}</title><style>
      body{font:13px/1.45 Arial,sans-serif;color:#0f1f38;margin:28px}h1{font-size:18px;margin:0;color:#1565c0}table{border-collapse:collapse;width:100%;margin-top:14px}
      th,td{border:1px solid #d5e1f2;padding:6px 8px;text-align:left}th{background:#e3edfb}td.n,th.n{text-align:right}.kv td{border:0;padding:2px 12px 2px 0}.muted{color:#52627a}
      tfoot td{font-weight:700;background:#f1f6fd}@media print{.noprint{display:none}body{margin:12mm}}</style></head><body>
      <div class="noprint" style="text-align:right"><button onclick="print()">Print / Save as PDF</button></div>
      <h1>Payment advice</h1><div class="muted">${e(ou?.ou_name ?? 'Dorf Ketal')}${ou?.dk_gstin ? ` · GSTIN ${e(ou.dk_gstin)}` : ''}</div>
      <table class="kv"><tr><td class="muted">Paid to</td><td><b>${e(c.legal_name)}</b>${c.supplier_number ? ` (supplier ${e(c.supplier_number)})` : ''}</td></tr>
      <tr><td class="muted">Payment</td><td>${e(p.voucher)}${p.checkNumber && p.checkNumber !== p.voucher ? ` · document ${e(p.checkNumber)}` : ''}</td></tr>
      <tr><td class="muted">Date</td><td>${d(p.date)}</td></tr><tr><td class="muted">Method</td><td>${e(p.method ?? '—')}</td></tr>
      <tr><td class="muted">Bank UTR</td><td>${e(p.utr ?? 'after bank reconciliation')}${p.valueDate ? ` · value date ${d(p.valueDate)}` : ''}</td></tr></table>
      <table><thead><tr><th>Document</th><th>Date</th><th>Kind</th><th class="n">Document amount</th><th class="n">Settled in this payment</th></tr></thead><tbody>
      ${p.invoices.map((x: any) => `<tr><td>${e(x.invoiceNum)}${x.portalRef ? ` <span class="muted">(${e(x.portalRef)})</span>` : ''}</td><td>${d(x.invoiceDate)}</td><td>${e(x.kind)}</td><td class="n">${n(x.invoiceAmount)}</td><td class="n">${n(x.paid)}</td></tr>`).join('')}
      </tbody><tfoot><tr><td colspan="4">Invoices settled</td><td class="n">${n(p.invoicesPaid)}</td></tr>
      ${p.deducted ? `<tr><td colspan="4">Less TDS, debit notes and other credits</td><td class="n">${n(-p.deducted)}</td></tr>` : ''}
      <tr><td colspan="4">Net paid (${e(p.currency)})</td><td class="n">${n(p.total)}</td></tr></tfoot></table>
      <p class="muted">From Dorf Ketal's Oracle books as read by the AP portal on ${d(new Date())}. TDS certificates (Form 16A) are issued separately. This advice is system-generated and needs no signature.</p>
      </body></html>`;
    return reply.header('Content-Type', 'text/html; charset=utf-8').header('Cache-Control', 'no-store').send(html);
  });
  app.get('/api/supplier/documents', { preHandler: requireUser('SUPPLIER') }, async (req) => {
    const c = (await pool.query('SELECT id FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
    if (!c) return [];
    return (await pool.query(`SELECT d.id, d.ref, d.kind, d.file_name, d.mime, d.size_bytes, d.uploaded_at FROM supplier_doc d WHERE d.case_id=$1 ORDER BY d.kind, d.uploaded_at DESC`, [c.id])).rows
      .map(r => ({ ...r, id: Number(r.id), pending: String(r.kind).startsWith('UPDATE:') }));
  });
  app.get('/api/supplier/documents/:id', { preHandler: requireUser('SUPPLIER') }, async (req, reply) => {
    const d = (await pool.query(`SELECT d.* FROM supplier_doc d JOIN supplier_case c ON c.id=d.case_id WHERE d.id=$1 AND c.app_user_id=$2`, [Number((req.params as any).id), me(req)])).rows[0];
    if (!d) return reply.code(404).send({ error: 'Not found' });
    return reply.header('Content-Type', d.mime).header('Content-Disposition', `inline; filename="${String(d.file_name).replace(/[^\w.\- ]/g, '_')}"`).send(d.content);
  });
  // a new version of a company document: kept as UPDATE:<kind> until Finance takes it over (changes go through Finance, prototype vdocs)
  app.post('/api/supplier/documents', { preHandler: requireUser('SUPPLIER'), bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const c = (await pool.query('SELECT id, legal_name, invited_by FROM supplier_case WHERE app_user_id=$1', [me(req)])).rows[0];
    if (!c) return reply.code(404).send({ error: 'Not found' });
    const b = z.object({ kind: z.string().trim().min(2).max(40), fileName: z.string().trim().min(1).max(200), mime: z.enum(['application/pdf', 'image/jpeg', 'image/png']), base64: z.string().min(10), note: z.string().max(300).optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the document type and attach a PDF, JPG or PNG' });
    const buf = Buffer.from(b.data.base64, 'base64');
    if (buf.length > (await settingNum(pool, 'supplier_doc_max_mb')) * 1024 * 1024) return reply.code(400).send({ error: 'The file is too large' });
    const magic = buf.subarray(0, 4).toString('hex');
    if (!(b.data.mime === 'application/pdf' ? magic === '25504446' : b.data.mime === 'image/png' ? magic === '89504e47' : magic.startsWith('ffd8ff'))) return reply.code(400).send({ error: 'The file content is not a real PDF / JPG / PNG' });
    const r = await pool.query(`INSERT INTO supplier_doc(case_id, kind, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [c.id, `UPDATE:${b.data.kind}`, b.data.fileName, b.data.mime, buf.length, createHash('sha256').update(buf).digest('hex'), buf, me(req)]);
    await audit(pool, { actorId: me(req), action: 'SUPPLIER_DOC_UPDATE', entity: 'supplier_case', entityKey: String(c.id), newValue: { kind: b.data.kind, file: b.data.fileName, note: b.data.note ?? null }, ip: req.ip });
    const inviter = (await pool.query('SELECT login_id FROM app_user WHERE id=$1', [c.invited_by])).rows[0];
    if (inviter) await sendMail(pool, inviter.login_id, `${c.legal_name}: new ${b.data.kind} document`, `${c.legal_name} uploaded a new ${b.data.kind} on the AP portal. Check it under Vendor onboarding.`);
    return { id: Number(r.rows[0].id) };
  });

  // ------------------------------------------------------------ month-end provision (I26)
  const provView = async (id: number) => {
    const r = (await pool.query(`SELECT p.*, a.full_name AS closed_name, b.full_name AS finalised_name, s.full_name AS sent_name FROM provision_run p
                                   LEFT JOIN app_user a ON a.id=p.closed_by LEFT JOIN app_user b ON b.id=p.finalised_by LEFT JOIN app_user s ON s.id=p.sent_by WHERE p.id=$1`, [id])).rows[0];
    const lines = (await pool.query('SELECT * FROM provision_line WHERE run_id=$1 ORDER BY org_id, supplier_name, id', [id])).rows;
    const strict = (await pool.query(`SELECT value FROM setting WHERE key='provision_requires_final_accounting'`)).rows[0]?.value === true;
    const live = lines.filter(l => !l.removed);
    // exceptions: no complete account (always), or not finalised by AP once the strict setting is on (Mitesh 24-Nov 11:24)
    const exceptions = live.filter(l => !l.account || zeroSegmentErrors(l.account).length || (strict && l.acct_status === 'PROPOSED')).length;
    return { ...r, lines: lines.map(l => ({ ...l, id: Number(l.id), amount: Number(l.amount) })), total: live.reduce((a, l) => a + Number(l.amount), 0),
      exceptions, strict, proposed: live.filter(l => l.acct_status === 'PROPOSED').length };
  };
  app.get('/api/provisions', { preHandler: requireUser('AP_FINANCE', 'CFO') }, async () =>
    (await pool.query('SELECT id, ref, cut_off, step, gl_groups FROM provision_run ORDER BY cut_off DESC LIMIT 24')).rows);
  app.get('/api/provisions/:id', { preHandler: requireUser('AP_FINANCE', 'CFO') }, async (req, reply) => {
    const v = await provView(Number((req.params as any).id));
    return v ?? reply.code(404).send({ error: 'Not found' });
  });
  // open a cut-off: the lines are taken now and kept until the journal is sent (re-open = refresh while still at step 0)
  app.post('/api/provisions', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const b = z.object({ cutOff: date }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the cut-off date' });
    const id = await tx(async db => {
      const cur = (await db.query('SELECT * FROM provision_run WHERE cut_off=$1', [b.data.cutOff])).rows[0];
      if (cur && cur.step > 0) throw err(400, 'This cut-off is past the review; lines cannot be refreshed');
      const rid = cur ? Number(cur.id) : Number((await db.query('INSERT INTO provision_run(cut_off) VALUES ($1) RETURNING id', [b.data.cutOff])).rows[0].id);
      await db.query('DELETE FROM provision_line WHERE run_id=$1', [rid]);
      for (const l of await provisionLines(db, b.data.cutOff))
        await db.query(`INSERT INTO provision_line(run_id, invoice_id, agreement_id, period, org_id, supplier_number, supplier_name, document, doc_date, stage, account, amount, acct_status, line_ref)
                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [rid, l.invoice_id ?? null, l.agreement_id ?? null, l.period ?? null, l.org_id, l.supplier_number, l.supplier_name, l.document, l.doc_date, l.stage, l.account, l.amount,
           l.acct_status ?? null, l.line_ref ?? null]);
      await audit(db, { actorId: me(req), action: 'PROVISION_OPENED', entity: 'provision_run', entityKey: String(rid), newValue: { cutOff: b.data.cutOff } });
      return rid;
    });
    return provView(id);
  });
  app.post('/api/provisions/:id/lines/:lid', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const b = z.object({ removed: z.boolean(), reason: z.string().trim().max(300).optional(), account: z.string().trim().max(120).optional() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Not valid' });
    const run = (await pool.query('SELECT step FROM provision_run WHERE id=$1', [Number((req.params as any).id)])).rows[0];
    if (!run || run.step !== 1) return reply.code(400).send({ error: 'Lines are reviewed after the month is confirmed closed and before the report is finalised' });
    if (b.data.removed && !b.data.reason) return reply.code(400).send({ error: 'Removing a line needs a reason' });
    if (b.data.account) {
      const s9 = b.data.account.split('.');
      if (s9.length !== 9 || s9.some(x => !x.trim())) return reply.code(400).send({ error: 'The account needs all 9 segments' });
      const z = zeroSegmentErrors(b.data.account); if (z.length) return reply.code(400).send({ error: z.join('; ') });
    }
    await pool.query(`UPDATE provision_line SET removed=$3, removed_reason=$4, removed_by=$5, account=COALESCE($6, account),
                        acct_status=CASE WHEN $6::text IS NOT NULL THEN 'FINAL' ELSE acct_status END WHERE id=$2 AND run_id=$1`,
      [Number((req.params as any).id), Number((req.params as any).lid), b.data.removed, b.data.reason ?? null, me(req), b.data.account || null]);
    await audit(pool, { actorId: me(req), action: 'PROVISION_LINE', entity: 'provision_run', entityKey: String((req.params as any).id), newValue: b.data });
    return provView(Number((req.params as any).id));
  });
  // steps (prototype): 1 AP main user confirms month closed · 2 location users review and finalise (another user) · 3 journal to GL
  app.post('/api/provisions/:id/step', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const run = (await pool.query('SELECT * FROM provision_run WHERE id=$1', [id])).rows[0];
    if (!run) return reply.code(404).send({ error: 'Not found' });
    if (run.step === 0) await pool.query('UPDATE provision_run SET step=1, closed_by=$2, closed_at=now() WHERE id=$1', [id, me(req)]);
    else if (run.step === 1) {
      if (Number(run.closed_by) === me(req)) return reply.code(403).send({ error: 'Another AP Finance user finalises the report' });
      const pv = await provView(id);
      if (pv?.exceptions) return reply.code(400).send({ error: `${pv.exceptions} line(s) have no complete account${pv.strict ? ' or are not finalised by AP' : ''}: fix them before finalising` });
      await pool.query('UPDATE provision_run SET step=2, finalised_by=$2, finalised_at=now() WHERE id=$1', [id, me(req)]);
    } else if (run.step === 2) {
      const pv = await provView(id);
      if (pv?.exceptions) return reply.code(400).send({ error: `${pv.exceptions} line(s) have no complete account${pv.strict ? ' or are not finalised by AP' : ''}: set the account on the line or remove it with a reason (and code the bill under Accounting pending)` });
      await sendProvision(id);
      await pool.query('UPDATE provision_run SET step=3, sent_by=$2, sent_at=now() WHERE id=$1', [id, me(req)]);
    } else return reply.code(400).send({ error: 'Already sent to GL' });
    await audit(pool, { actorId: me(req), action: `PROVISION_STEP_${run.step + 1}`, entity: 'provision_run', entityKey: String(id) });
    return provView(id);
  });
  // Journal Import per OU: request, GL_INTERFACE rows left (0 = imported) and the journal created (package v2.7)
  app.get('/api/provisions/:id/gl', { preHandler: requireUser('AP_FINANCE', 'CFO') }, async (req, reply) => {
    const run = (await pool.query('SELECT gl_groups, gl_requests FROM provision_run WHERE id=$1', [Number((req.params as any).id)])).rows[0];
    if (!run) return reply.code(404).send({ error: 'Not found' });
    if (!oracleConfigured()) return reply.code(400).send({ error: 'Oracle connection is not configured' });
    const ora = await oracle(); const out: Record<string, unknown> = {};
    for (const [org, g] of Object.entries(run.gl_groups ?? {})) {
      const r = await ora.call!(`BEGIN :res_clob := apps.xxdk_ap_portal_pkg.provision_status(p_group_id => :group_id); END;`, { group_id: Number(g) }, ['res_clob']);
      const reqId = Number((run.gl_requests ?? {})[org] ?? 0) || null;
      let request: unknown = null;
      if (reqId) {
        const q = await ora.call!(`BEGIN apps.xxdk_ap_portal_pkg.request_status(p_request_id => :request_id, p_phase => :phase, p_status => :status, p_completion_text => :completion_text); END;`,
          { request_id: reqId }, ['phase', 'status', 'completion_text']);
        request = { id: reqId, phase: q.phase, status: q.status, text: q.completion_text };
      }
      out[org] = { ...JSON.parse(r.res_clob || '{}'), request };
    }
    return out;
  });
  // Retry: submit Journal Import for OU groups without a request (e.g. the submit failed)
  app.post('/api/provisions/:id/journal-import', { preHandler: requireUser('AP_FINANCE') }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const run = (await pool.query('SELECT step FROM provision_run WHERE id=$1', [id])).rows[0];
    if (!run) return reply.code(404).send({ error: 'Not found' });
    if (run.step !== 3) return reply.code(400).send({ error: 'Send the journal to GL first' });
    if (!oracleConfigured()) return reply.code(400).send({ error: 'Oracle connection is not configured' });
    const r = await runJournalImport(id);
    await audit(pool, { actorId: me(req), action: 'PROVISION_JOURNAL_IMPORT', entity: 'provision_run', entityKey: String(id), newValue: r });
    return r;
  });
  void hasRole;
}
