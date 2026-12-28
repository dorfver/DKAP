// v42 Indexer (prototype "Indexer queue", D30; brief R4 / R7). Invoices that arrive by e-mail or as scans: the indexer uploads the file,
// the portal reads it (QR → text → AI), the indexer confirms the fields against the image and links the supplier. For a portal supplier
// the bill is created through the same path as a supplier submission (checks, approval matrix). Suppliers not in the portal (imports,
// R7) keep the confirmed fields for AP. Indexers confirm fields only: they cannot approve, release or change supplier master data.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { supplierBlock, blockText } from '../lib/v48f.js';
import { pool } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';
import { STATES } from '../lib/kyc.js';
import { DOC_TYPES, GST_TYPES, r4Verified } from '../lib/invoices.js';
import { readingView } from './reading.js';
import { requeueReading } from '../lib/reader/reader.js';
import { intakeLookup } from '../lib/intake.js';
import { readMailFile, isMailFile } from '../lib/mailFile.js';

const me = (req: FastifyRequest) => Number((req.user as any).id);
const ROLES = ['INDEXER', 'AP_FINANCE'] as const;
export const DK_DOC_REJECT = 'Dorf Ketal\'s own document (debit note / cover sheet), not a supplier bill: raise it in the portal under Invoices › Debit notes on suppliers';
const fileBody = z.object({ fileName: z.string().trim().min(1).max(200), mime: z.enum(['application/pdf', 'image/jpeg', 'image/png']), base64: z.string().min(10) });
// v46j (3.44 point 8): under "Came by: E-mail" an e-mail saved as a file (.eml / Outlook .msg) may be uploaded; its attachments become items
const uploadBody = z.object({ fileName: z.string().trim().min(1).max(200), mime: z.string().max(100).optional().default(''), base64: z.string().min(10) });

/** Fields the indexer confirms (R4 for all, R7 extra for imports), with where each value came from. */
export const IDX_FIELDS: { key: string; label: string; res: string; r4?: boolean; r7?: boolean; hint: string }[] = [
  { key: 'supplierName', label: 'Supplier name', res: 'seller_name', r7: true, hint: 'Name of the company issuing the invoice.' },
  { key: 'supplierCountry', label: 'Supplier country', res: 'supplier_country', r7: true, hint: 'Imports only.' },
  { key: 'supplierGstin', label: 'Supplier GSTIN (15 characters)', res: 'seller_gstin', r4: true, hint: "The supplier's GSTIN – not Dorf Ketal's GSTIN in the bill-to block. Blank for imports." },
  { key: 'dkGstin', label: 'Dorf Ketal GSTIN (bill-to)', res: 'buyer_gstin', r4: true, hint: 'The GSTIN in the bill-to block. It decides the operating unit (R8a).' },
  { key: 'docType', label: 'Document type', res: 'document_type', hint: 'Tax invoice, debit note, credit note or bill of supply.' },
  { key: 'invoiceNum', label: "Supplier's invoice number", res: 'invoice_number', r4: true, r7: true, hint: 'As printed by the supplier. Not our PO, GRN, LR or the Dorf Ketal stamp (R8b).' },
  { key: 'invoiceDate', label: 'Invoice date', res: 'invoice_date', r4: true, r7: true, hint: 'Not the due date, delivery date or e-invoice acknowledgement date.' },
  { key: 'currency', label: 'Currency', res: 'currency', r7: true, hint: 'INR unless the invoice is in a foreign currency.' },
  { key: 'taxable', label: 'Taxable value', res: 'taxable_amount', r4: true, hint: 'Before GST.' },
  { key: 'gst', label: 'GST on the invoice', res: 'gst', r4: true, hint: 'CGST + SGST, or IGST, as printed.' },
  { key: 'total', label: 'Invoice total payable (incl. GST)', res: 'total_amount', r4: true, r7: true, hint: 'Taxable value + GST (+ round-off, + pass-through). Not the amount after TDS.' },
  { key: 'poNumber', label: 'PO number', res: 'po_number', r7: true, hint: 'Dorf Ketal PO number, if the invoice quotes one.' },
  { key: 'dkInternalRef', label: 'Dorf Ketal reference (stamp)', res: 'dk_internal_ref', hint: 'e.g. an import shipment number stamped by Dorf Ketal (R8b).' },
];

export function fieldRows(r: any) {
  const res = r?.result ?? {}, src = r?.sources ?? {};
  const imp = res.is_import != null ? !!res.is_import : !res.seller_gstin && !!res.currency && String(res.currency).toUpperCase() !== 'INR' || (!!res.supplier_country && !/^(india|in)$/i.test(res.supplier_country));
  const gst = (Number(res.cgst) || 0) + (Number(res.sgst) || 0) + (Number(res.igst) || 0);
  return { isImport: imp, rows: IDX_FIELDS.filter(f => !(f.key === 'supplierCountry' && !imp)).map(f => {
    const value = f.key === 'gst' ? (res.cgst == null && res.sgst == null && res.igst == null ? '' : String(gst)) : res[f.res] == null ? '' : String(res[f.res]);
    const source = f.key === 'gst' ? (src.cgst ?? src.igst ?? (value ? 'AI' : '')) : src[f.res] ?? (value ? 'AI' : '');
    const req = imp ? !!f.r7 : !!f.r4;
    // must look: needed and not from the signed QR (R4/R5), or missing
    const needs = req && source !== 'QR' && !(imp && (f.key === 'supplierGstin' || f.key === 'dkGstin' || f.key === 'taxable' || f.key === 'gst'));
    return { key: f.key, label: f.label, hint: f.hint, value, source, required: req, needs, missing: req && !value };
  }) };
}

async function itemRow(id: number) {
  return (await pool.query(`SELECT i.*, r.status AS r_status, r.result, r.sources, r.checks AS r_checks, r.pages, r.pages_sent, r.qr, r.model, r.fallback_used, r.wall_seconds, r.error, r.file_name, r.mime,
                                   r.cost_usd, cu.full_name AS created_by_name, iu.full_name AS indexed_by_name, su.full_name AS saved_by_name, c.legal_name, c.supplier_number, inv.portal_ref
                              FROM index_item i JOIN doc_reading r ON r.id=i.reading_id LEFT JOIN app_user cu ON cu.id=i.created_by LEFT JOIN app_user iu ON iu.id=i.indexed_by
                              LEFT JOIN app_user su ON su.id=i.saved_by
                              LEFT JOIN supplier_case c ON c.id=i.case_id LEFT JOIN invoice inv ON inv.id=i.invoice_id WHERE i.id=$1`, [id])).rows[0];
}
/** READING → TO_INDEX once the reading is done (or failed: then everything is typed). */
async function settle(x: any) {
  if (x.status === 'READING' && ['DONE', 'FAILED'].includes(x.r_status)) {
    const fr = fieldRows({ result: x.result, sources: x.sources });
    const why = x.r_status === 'FAILED' ? `File could not be read (${x.error ?? 'error'}): type the fields`
      : [fr.isImport && 'Import invoice: indexer confirms the import fields (R7)', fr.rows.some(r => r.missing) && `Not found: ${fr.rows.filter(r => r.missing).map(r => r.label).join(', ')}`,
         fr.rows.some(r => r.needs) && !fr.isImport && 'Main fields not from a signed e-invoice QR (R4)'].filter(Boolean).join('; ');
    const done = (await pool.query(`UPDATE index_item SET status='TO_INDEX', why=$2 WHERE id=$1 AND status='READING'`, [x.id, why])).rowCount;
    x.status = 'TO_INDEX'; x.why = why;
    // v47f (3.69 point 3): link the supplier by GSTIN as soon as the reading is done, not only when someone opens the item
    if (done && x.r_status === 'DONE' && !x.case_id && !x.supplier_by) {
      const cands = await candidates(x.result ?? {});
      if (cands.length === 1 && cands[0].how === 'GSTIN' && (await pool.query(`UPDATE index_item SET case_id=$2, supplier_by='AUTO_GSTIN' WHERE id=$1 AND case_id IS NULL`, [x.id, cands[0].id])).rowCount) {
        await audit(pool, { actorId: null, action: 'INDEX_SUPPLIER_AUTO_LINKED', entity: 'index_item', entityKey: String(x.id), newValue: { caseId: cands[0].id, supplier: cands[0].name, gstin: x.result?.seller_gstin, when: 'reading done' } });
        return (await itemRow(Number(x.id))) ?? x;
      }
    }
  }
  // v47g (3.70 - 3.72 point 6): no portal supplier yet - a supplier / site created since links now; otherwise the Oracle look-up
  // (nightly copy), at most once an hour per item
  if (x.status === 'TO_INDEX' && x.r_status === 'DONE' && !x.case_id && x.supplier_by !== 'INDEXER') {
    const cands = await candidates(x.result ?? {});
    if (cands.length === 1 && cands[0].how === 'GSTIN') {
      if ((await pool.query(`UPDATE index_item SET case_id=$2, supplier_by='AUTO_GSTIN', supplier_wait=NULL WHERE id=$1 AND case_id IS NULL`, [x.id, cands[0].id])).rowCount) {
        await pool.query(`UPDATE intake_supplier_task SET status='DONE', done_at=now(), case_id=$2 WHERE item_id=$1 AND status IN ('OPEN','STARTED')`, [x.id, cands[0].id]);
        await audit(pool, { actorId: null, action: 'INDEX_SUPPLIER_AUTO_LINKED', entity: 'index_item', entityKey: String(x.id), newValue: { caseId: cands[0].id, supplier: cands[0].name, gstin: x.result?.seller_gstin, when: x.supplier_wait ? 'created from the portal' : 'portal supplier' } });
      }
      return (await itemRow(Number(x.id))) ?? x;
    }
    if (!cands.length && (!x.oracle_checked_at || Date.now() - new Date(x.oracle_checked_at).getTime() > 3_600_000)) {
      await pool.query(`UPDATE index_item SET oracle_checked_at=now() WHERE id=$1`, [x.id]);
      const r = await intakeLookup(pool, x).catch(() => ({} as any));
      if (r.note) await pool.query(`UPDATE index_item SET why=concat_ws('; ', NULLIF(why,''), $2::text) WHERE id=$1 AND position($2::text in COALESCE(why,''))=0`, [x.id, r.note]);
      if (r.linked || r.task || r.note) return (await itemRow(Number(x.id))) ?? x;
    }
  }
  return x;
}

/** v47f (3.69 point 3): the same "✓ Verified" the invoice screen shows, worked out for the queue list without opening the item.
 *  From the saved values when the item was saved, else from the reading as the invoice screen would fill it. */
async function verifiedOf(x: any): Promise<Record<string, string>> {
  if (x.status !== 'TO_INDEX' || x.r_status !== 'DONE') return {};
  try {
    const sd = x.saved_data?.d;
    if (sd && x.case_id) return await r4Verified(pool, Number(x.case_id), { ...sd, readingId: Number(x.reading_id) });
    const res = x.result ?? {};
    const site = x.case_id && res.seller_gstin ? (await pool.query(`SELECT id FROM supplier_site WHERE case_id=$1 AND upper(gstin)=upper($2) ORDER BY id LIMIT 1`, [x.case_id, res.seller_gstin])).rows[0]?.id : null;
    const loc = res.dk_location_id ?? (res.buyer_gstin ? (await pool.query(`SELECT id FROM ou_location WHERE upper(dk_gstin)=upper($1) AND active ORDER BY id LIMIT 1`, [res.buyer_gstin])).rows[0]?.id : null);
    return await r4Verified(pool, Number(x.case_id ?? 0), { readingId: Number(x.reading_id), invoiceNum: res.invoice_number ?? '', invoiceDate: res.invoice_date ?? '',
      supGstSiteId: site ? Number(site) : undefined, ouLocationId: loc ? Number(loc) : undefined } as any, { readingLines: true });
  } catch { return {}; }
}
/** Fields still to look at: missing, or needed and neither from the QR, ✓ Verified, nor ticked (also ticks saved on the item). */
async function looks(x: any) {
  const fr = fieldRows({ result: x.result, sources: x.sources });
  const ver = await verifiedOf(x);
  const ticked = new Set<string>(Array.isArray(x.saved_data?.confirmed) ? x.saved_data.confirmed : []);
  const fields = fr.rows.map(r => ({ ...r, verified: ver[r.key] ?? null, ticked: ticked.has(r.key), needs: r.needs && !ver[r.key] && !ticked.has(r.key) }));
  return { fields, toLook: fields.filter(r => r.needs || r.missing).length };
}

/** Portal suppliers matching the reading: by supplier GSTIN, else by name (imports). */
async function candidates(res: any) {
  const out: any[] = [];
  if (res?.seller_gstin) out.push(...(await pool.query(`SELECT DISTINCT c.id, c.legal_name, c.supplier_number, 'GSTIN' AS how FROM supplier_site s JOIN supplier_case c ON c.id=s.case_id
                                                        WHERE upper(s.gstin)=upper($1) AND c.vendor_id IS NOT NULL`, [res.seller_gstin])).rows);
  if (!out.length && res?.seller_name) {
    const w = String(res.seller_name).replace(/\b(pvt|private|ltd|limited|llp|inc|co|company|gmbh|bv|sa|plc|the)\b\.?/gi, ' ').replace(/[^a-z0-9 ]/gi, ' ').trim().split(/\s+/).filter(x => x.length > 2).slice(0, 2);
    if (w.length) out.push(...(await pool.query(`SELECT id, legal_name, supplier_number, 'NAME' AS how FROM supplier_case WHERE vendor_id IS NOT NULL AND ${w.map((_, i) => `legal_name ILIKE $${i + 1}`).join(' AND ')} LIMIT 5`,
      w.map(x => `%${x}%`))).rows);
  }
  return out.map(c => ({ id: Number(c.id), name: c.legal_name, supplierNumber: c.supplier_number, how: c.how }));
}

function view(x: any, extra: object = {}) {
  const fr = fieldRows({ result: x.result, sources: x.sources });
  return {
    id: Number(x.id), ref: x.ref, otv: !!x.otv, otvBy: x.otv_by ?? null, status: x.status, source: x.source, mailFrom: x.mail_from, mailSubject: x.mail_subject, mailBox: x.mail_box, orgId: x.org_id ? Number(x.org_id) : null,
    why: x.why, note: x.note, createdAt: x.created_at, createdBy: x.created_by_name ?? (x.intake_id ? 'E-mail intake' : null), indexedBy: x.indexed_by_name, indexedAt: x.indexed_at, fileName: x.file_name, mime: x.mime,
    readingId: Number(x.reading_id), caseId: x.case_id ? Number(x.case_id) : null, supplierBy: x.supplier_by ?? null, supplier: x.legal_name ?? null, supplierNumber: x.supplier_number ?? null,
    invoiceId: x.invoice_id ? Number(x.invoice_id) : null, portalRef: x.portal_ref ?? null, confirmed: x.fields ?? {},
    isImport: fr.isImport, fields: fr.rows, toLook: fr.rows.filter(r => r.needs || r.missing).length, skipped: !!x.skipped_until && new Date(x.skipped_until) > new Date(),
    // v47e (3.68 points 5 / 6): saved on the item - "Saved – in progress (by …)"
    savedBy: x.saved_at ? x.saved_by_name ?? null : null, savedAt: x.saved_at ?? null,
    supplierWait: x.supplier_wait ?? null,   // v47g: SUPPLIER / SITE being created from the portal (AP Finance)
    ...extra,
  };
}

type Deps = { preview: (caseId: number, body: any) => Promise<any>; saveInvoice: (req: FastifyRequest, existing?: any, ctx?: any) => Promise<number>; billable: (db: any, caseId: number) => Promise<any[]>; invoiceView: (id: number) => Promise<any> };

export function indexerRoutes(app: FastifyInstance, deps: Deps) {
  const load = async (req: FastifyRequest, reply: any) => {
    const x = await itemRow(Number((req.params as any).id));
    if (!x) { reply.code(404).send({ error: 'Not found' }); return null; }
    return settle(x);
  };
  const caseOf = async (x: any) => {
    if (!x.case_id) throw Object.assign(new Error('Link the supplier first'), { statusCode: 400 });
    const c = (await pool.query('SELECT * FROM supplier_case WHERE id=$1', [x.case_id])).rows[0];
    if (!c?.vendor_id) throw Object.assign(new Error('That supplier is not active in Oracle'), { statusCode: 400 });
    return c;
  };
  const readingFor = async (x: any) => (await pool.query(`SELECT id, file_name, mime, sha256, content FROM doc_reading WHERE id=$1`, [x.reading_id])).rows[0];

  // upload an e-mailed / scanned invoice: reading starts in the background
  app.post('/api/indexer/items', { preHandler: requireUser(...ROLES), bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
    // v46j (3.44 point 8): E-mail / Digital / Scanned; codes kept (EMAIL / UPLOAD / SCAN) so older items keep their label
    const p = z.object({ file: uploadBody, source: z.enum(['EMAIL', 'SCAN', 'UPLOAD']).default('EMAIL'), mailFrom: z.string().trim().max(200).nullish(),
      mailSubject: z.string().trim().max(300).nullish(), mailBox: z.string().trim().max(200).nullish(), orgId: z.coerce.number().int().nullish() }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'Some values are not valid' });
    const buf = Buffer.from(p.data.file.base64, 'base64');
    let files: { name: string; mime: string; bytes: Buffer }[];
    let mailFrom = p.data.mailFrom ?? null, mailSubject = p.data.mailSubject ?? null;
    if (isMailFile(p.data.file.fileName)) {
      if (p.data.source !== 'EMAIL') return reply.code(400).send({ error: 'An e-mail file (.eml / .msg) can only be added with "Came by: E-mail"' });
      if (buf.length > 30 * 1024 * 1024) return reply.code(400).send({ error: 'The e-mail file is larger than 30 MB' });
      let m;
      try { m = await readMailFile(p.data.file.fileName, buf); } catch { return reply.code(400).send({ error: 'This e-mail file could not be read. Save the mail again as .eml or .msg, or add its PDF directly.' }); }
      if (!m.attachments.length) return reply.code(400).send({ error: 'This e-mail has no PDF / JPG / PNG attachment, so there is no invoice to add' });
      files = m.attachments; mailFrom = mailFrom || m.from; mailSubject = mailSubject || m.subject;
    } else {
      const f = fileBody.safeParse(p.data.file);
      if (!f.success) return reply.code(400).send({ error: 'Only PDF, JPG or PNG files (or an e-mail file .eml / .msg under E-mail) can be added' });
      if (buf.length > 20 * 1024 * 1024) return reply.code(400).send({ error: 'File is larger than 20 MB' });
      files = [{ name: f.data.fileName, mime: f.data.mime, bytes: buf }];
    }
    const added: any[] = []; const skipped: string[] = [];
    for (const f of files) {
      const sha = createHash('sha256').update(f.bytes).digest('hex');
      const dup = (await pool.query(`SELECT i.ref FROM index_item i JOIN doc_reading r ON r.id=i.reading_id WHERE r.sha256=$1 AND i.status <> 'REJECTED' LIMIT 1`, [sha])).rows[0];
      if (dup) { skipped.push(`${f.name}: already in the queue as ${dup.ref}`); continue; }
      const rid = Number((await pool.query(`INSERT INTO doc_reading(purpose, owner_id, file_name, mime, size_bytes, sha256, content) VALUES ('INVOICE',$1,$2,$3,$4,$5,$6) RETURNING id`,
        [me(req), f.name, f.mime, f.bytes.length, sha, f.bytes])).rows[0].id);
      const id = Number((await pool.query(`INSERT INTO index_item(ref, reading_id, source, mail_from, mail_subject, mail_box, org_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [String((await pool.query(`SELECT next_ref('EM') AS r`)).rows[0].r), rid, p.data.source, mailFrom, mailSubject, p.data.mailBox ?? null, p.data.orgId ?? null, me(req)])).rows[0].id);
      await audit(pool, { actorId: me(req), action: 'INDEX_ITEM_ADDED', entity: 'index_item', entityKey: String(id), newValue: { file: f.name, source: p.data.source, mailFile: isMailFile(p.data.file.fileName) ? p.data.file.fileName : undefined }, ip: req.ip });
      added.push(view(await itemRow(id)));
    }
    if (!added.length) return reply.code(400).send({ error: skipped.length === 1 ? `The same file is ${skipped[0].split(': ')[1]}` : `All attachments are already in the queue (${skipped.join('; ')})` });
    // one file: the item itself (as before); an e-mail file: the items it gave
    return files.length === 1 && !isMailFile(p.data.file.fileName) ? added[0] : { items: added, skipped };
  });

  app.get('/api/indexer/items', { preHandler: requireUser(...ROLES) }, async (req) => {
    const st = String((req.query as any)?.status ?? '');
    // v47e: SAVED = to index, saved by someone (in progress); TO_INDEX = nobody started it
    const where = st === 'SAVED' ? `WHERE i.status='TO_INDEX' AND i.saved_at IS NOT NULL` : st === 'TO_INDEX' ? `WHERE i.status='TO_INDEX' AND i.saved_at IS NULL` : st ? 'WHERE i.status=$1' : '';
    const rows = (await pool.query(`SELECT i.id FROM index_item i ${where} ORDER BY i.created_at LIMIT 1000`, st && !['SAVED', 'TO_INDEX'].includes(st) ? [st] : [])).rows;
    const out = [];
    for (const r of rows) { const x = await settle(await itemRow(Number(r.id))); out.push(view(x, await looks(x))); }
    const all = (await pool.query(`SELECT CASE WHEN status='TO_INDEX' AND saved_at IS NOT NULL THEN 'SAVED' ELSE status END AS status, count(*)::int AS n FROM index_item GROUP BY 1`)).rows;
    return { items: out, counts: Object.fromEntries(all.map(r => [r.status, r.n])) };
  });

  app.get('/api/indexer/items/:id', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    let x = await load(req, reply); if (!x) return;
    const res = x.result ?? {};
    const cands = await candidates(res);
    // v46j (3.44 point 6): exactly one portal supplier with this GSTIN - link it at once (the Indexer can still Change it)
    if (!req.user!.readOnly && x.status === 'TO_INDEX' && !x.case_id && !x.supplier_by && cands.length === 1 && cands[0].how === 'GSTIN') {
      await pool.query(`UPDATE index_item SET case_id=$2, supplier_by='AUTO_GSTIN' WHERE id=$1 AND case_id IS NULL`, [x.id, cands[0].id]);
      await audit(pool, { actorId: me(req), action: 'INDEX_SUPPLIER_AUTO_LINKED', entity: 'index_item', entityKey: String(x.id), newValue: { caseId: cands[0].id, supplier: cands[0].name, gstin: res.seller_gstin }, ip: req.ip });
      x = await load(req, reply); if (!x) return;
    }
    const fr = fieldRows({ result: x.result, sources: x.sources });
    const num = String(x.fields?.invoiceNum ?? res.invoice_number ?? '').trim();
    const dupInv = num ? (await pool.query(`SELECT i.portal_ref, c.legal_name FROM invoice i JOIN supplier_case c ON c.id=i.case_id
                         WHERE regexp_replace(upper(i.invoice_num),'-(RE|DM|A|B)$','')=regexp_replace(upper($1),'-(RE|DM|A|B)$','') AND i.status NOT IN ('REJECTED','CANCELLED')
                           AND ($2::bigint IS NULL OR i.case_id=$2)`, [num, x.case_id ?? (cands.length === 1 ? cands[0].id : null)])).rows : [];
    const dupIdx = num ? (await pool.query(`SELECT ref FROM index_item WHERE id<>$1 AND status IN ('TO_INDEX','NOT_IN_PORTAL') AND upper(fields->>'invoiceNum')=upper($2)`, [x.id, num])).rows : [];
    const gst = (Number(res.cgst) || 0) + (Number(res.sgst) || 0) + (Number(res.igst) || 0);
    // a document Dorf Ketal issued itself (its own GSTIN or name as the seller): not a supplier bill (decision 10e)
    const seller = String(res.seller_gstin ?? '').toUpperCase().trim();
    const ownGstin = seller ? (await pool.query(`SELECT 1 FROM ou_location WHERE upper(dk_gstin)=$1`, [seller])).rowCount : 0;
    const ownName = /dorf\s*ketal/i.test(String(res.seller_name ?? ''));
    const checks = [
      ...(ownGstin || ownName ? [{ area: 'Supplier', check: 'Issued by Dorf Ketal', result: 'FAIL', owner: 'Indexer',
        message: `The seller is Dorf Ketal (${ownGstin ? `GSTIN ${seller}` : res.seller_name}): reject it with "${DK_DOC_REJECT}"` }] : []),
      { area: 'Supplier', check: 'Supplier in the portal / Oracle', result: x.case_id ? 'PASS' : cands.length ? 'WARN' : 'WARN',
        message: x.case_id ? `Linked: ${x.legal_name} (${x.supplier_number})` : cands.length ? `${cands.length} match(es) by ${cands[0].how === 'GSTIN' ? 'GSTIN' : 'name'}: link one` : fr.isImport ? 'Import supplier not in the portal: confirm the fields; AP books it in Oracle' : 'No portal supplier: map or onboard', owner: 'Indexer' },
      { area: 'Duplicates', check: 'Invoice number already in the portal (suffix ignored)', result: dupInv.length || dupIdx.length ? 'FAIL' : 'PASS',
        message: dupInv.length || dupIdx.length ? `Already: ${[...dupInv.map(d => `${d.portal_ref} (${d.legal_name})`), ...dupIdx.map(d => d.ref)].join(', ')}` : 'None found', owner: 'Indexer' },
      ...(res.total_amount != null && res.taxable_amount != null ? [{ area: 'Amounts', check: 'Invoice total vs taxable value + GST', owner: 'Indexer',
        ...(Math.abs(Number(res.taxable_amount) + gst + (Number(res.round_off) || 0) + (Number(res.reimbursement_amount) || 0) - Number(res.total_amount)) <= 1
          ? { result: 'PASS', message: 'Matches' } : { result: 'WARN', message: `Taxable ${res.taxable_amount} + GST ${gst} does not make the total ${res.total_amount}: check the image` }) }] : []),
      ...(Array.isArray(x.r_checks) ? x.r_checks : []).filter((c: any) => c.result !== 'PASS').map((c: any) => ({ ...c, area: 'Reading', owner: 'Indexer' })),
    ];
    const queue = (await pool.query(`SELECT id FROM index_item WHERE status='TO_INDEX' AND (skipped_until IS NULL OR skipped_until < now()) ORDER BY created_at`)).rows.map(r => Number(r.id));
    return view(x, { ...(await looks(x)), reading: readingView({ ...x, id: x.reading_id, status: x.r_status, checks: x.r_checks }), candidates: cands, checks, queue,
      saved: x.saved_at ? { data: x.saved_data, by: x.saved_by_name, at: x.saved_at } : null });
  });

  // v47e (3.68 points 5 / 6): Save keeps the work on the queue item - the form values (header, lines, references, documents ticked as
  // "shown on the invoice") and the ticks; reopening the item brings them back. One saved copy per item, replaced by each Save.
  // v47f (3.69 point 4): "Read again" - the file is read once more; values saved on the item and the supplier link stay
  app.post('/api/indexer/items/:id/reread', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    if (req.user!.readOnly) return reply.code(403).send({ error: 'Read-only user' });
    const x = await load(req, reply); if (!x) return;
    if (x.status !== 'TO_INDEX') return reply.code(400).send({ error: 'Only an item still to index can be read again' });
    if (!(await requeueReading(Number(x.reading_id), `again by user ${me(req)}`))) return reply.code(400).send({ error: 'The file is being read already' });
    await pool.query(`UPDATE index_item SET status='READING' WHERE id=$1 AND status='TO_INDEX'`, [x.id]);
    await audit(pool, { actorId: me(req), action: 'INDEX_READ_AGAIN', entity: 'index_item', entityKey: String(x.id), ip: req.ip });
    return { ok: true };
  });
  app.put('/api/indexer/items/:id/saved', { preHandler: requireUser(...ROLES), bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const x = await load(req, reply); if (!x) return;
    if (!['TO_INDEX', 'NOT_IN_PORTAL'].includes(x.status)) return reply.code(400).send({ error: 'This item is already sent on; nothing to save' });
    const data = (req.body as any)?.data;
    if (!data || typeof data !== 'object') return reply.code(400).send({ error: 'Nothing to save' });
    await pool.query(`UPDATE index_item SET saved_data=$2, saved_by=$3, saved_at=now() WHERE id=$1`, [x.id, JSON.stringify(data), me(req)]);
    await audit(pool, { actorId: me(req), action: 'INDEX_ITEM_SAVED', entity: 'index_item', entityKey: String(x.id),
      newValue: { invoiceNum: data?.d?.invoiceNum ?? null, confirmed: data?.confirmed ?? [] }, ip: req.ip });
    return { ok: true, savedAt: new Date().toISOString() };
  });

  app.get('/api/indexer/items/:id/file', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await load(req, reply); if (!x) return;
    const r = await readingFor(x);
    // v46j (3.44 point 2): shown inside the Indexer page - same-origin framing allowed, as for the bill's invoice copy
    return reply.header('X-Frame-Options', 'SAMEORIGIN').header('Content-Type', r.mime).header('Content-Disposition', `inline; filename="${encodeURIComponent(r.file_name)}"`).send(r.content);
  });

  // link the supplier (portal supplier with an Oracle vendor)
  app.put('/api/indexer/items/:id/supplier', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await load(req, reply); if (!x) return;
    if (x.status !== 'TO_INDEX') return reply.code(400).send({ error: 'Only an item to index can be changed' });
    const caseId = (req.body as any)?.caseId == null ? null : Number((req.body as any).caseId);
    if (caseId && !(await pool.query(`SELECT 1 FROM supplier_case WHERE id=$1 AND vendor_id IS NOT NULL`, [caseId])).rowCount) return reply.code(400).send({ error: 'Not an active supplier' });
    await pool.query(`UPDATE index_item SET case_id=$2, supplier_by='INDEXER' WHERE id=$1`, [x.id, caseId]);
    await audit(pool, { actorId: me(req), action: 'INDEX_ITEM_SUPPLIER', entity: 'index_item', entityKey: String(x.id), newValue: { caseId } });
    return { ok: true };
  });

  // the form setup for the linked supplier (same shape as the supplier's invoice-setup)
  app.get('/api/indexer/items/:id/setup', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await load(req, reply); if (!x) return;
    const c = await caseOf(x);
    const locs = await deps.billable(pool, Number(c.id));
    const gst = (await pool.query(`SELECT id, reg_type, gstin, state_code, city FROM supplier_site WHERE case_id=$1 ORDER BY id`, [c.id])).rows;
    const people = (await pool.query(`SELECT DISTINCT u.id, u.full_name, e.unit FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE'
                                        AND g.role_code IN ('REQUESTER','APPROVER') LEFT JOIN employee e ON e.code=u.employee_code
                                       WHERE u.status='ACTIVE' AND u.user_type <> 'SUPPLIER' ORDER BY u.full_name`)).rows;
    return { supplier: c.legal_name, supplierNumber: c.supplier_number,
      gstSites: gst.map(g => ({ id: Number(g.id), label: g.gstin ? `${g.gstin} · ${STATES[g.state_code] ?? g.state_code}${g.city ? ` · ${g.city}` : ''}` : `Unregistered · ${g.city ?? ''}`, regType: g.reg_type, state: g.state_code })),
      locations: locs.map(l => ({ id: l.id, orgId: l.org_id, label: `${l.dk_gstin} · ${l.location_code} (${l.ou_name})`, state: l.state_code, sez: l.sez })),
      people: people.map(p => ({ id: Number(p.id), name: p.full_name, unit: p.unit })), docTypes: DOC_TYPES, gstTypes: GST_TYPES, states: STATES };
  });

  app.post('/api/indexer/items/:id/preview', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await load(req, reply); if (!x) return;
    try { const c = await caseOf(x); return await deps.preview(Number(c.id), { draft: { ...(req.body as any)?.draft, readingId: Number(x.reading_id) } }); }
    catch (e: any) { if (e.statusCode) return reply.code(e.statusCode).send({ error: e.message }); throw e; }
  });

  // create the bill for the linked supplier: same checks and approval route as a supplier submission
  app.post('/api/indexer/items/:id/submit', { preHandler: requireUser(...ROLES), bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const x = await load(req, reply); if (!x) return;
    if (x.status !== 'TO_INDEX') return reply.code(400).send({ error: 'Already done' });
    try {
      const c = await caseOf(x);
      // v48f (tracker row 8): blocked supplier - pop-up and indexing stops
      { const orgId = Number((req.body as any)?.draft?.orgId ?? x.org_id ?? 0) || null;
        const blk = await supplierBlock(pool, { caseId: c?.id ? Number(c.id) : null, supplierNumber: c?.supplier_number ?? null, orgId });
        if (blk.blocked) return reply.code(400).send({ error: blockText(blk), blocked: blk }); }
      const reading = await readingFor(x);
      (req.body as any).draft = { ...(req.body as any)?.draft, readingId: Number(reading.id) };
      delete (req.body as any).file;   // v47g (3.70 point 2a): the invoice file is the queue item's own file; anything sent is ignored
      const id = await deps.saveInvoice(req, undefined, { c, reading, itemId: Number(x.id) });
      return deps.invoiceView(id);
    } catch (e: any) {
      if (e.checks) return reply.code(400).send({ error: e.message, checks: e.checks });
      if (e.statusCode) return reply.code(e.statusCode).send({ error: e.message });
      throw e;
    }
  });

  // supplier not in the portal (imports, R7): keep the confirmed fields for AP
  app.post('/api/indexer/items/:id/confirm', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await load(req, reply); if (!x) return;
    if (x.status !== 'TO_INDEX') return reply.code(400).send({ error: 'Already done' });
    const f = z.record(z.string().max(40), z.string().max(200)).safeParse((req.body as any)?.fields ?? {});
    if (!f.success) return reply.code(400).send({ error: 'Some values are not valid' });
    const fr = fieldRows({ result: x.result, sources: x.sources });
    const miss = fr.rows.filter(r => r.required && !String(f.data[r.key] ?? '').trim()).map(r => r.label);
    if (miss.length) return reply.code(400).send({ error: `Fill in: ${miss.join(', ')}` });
    if (f.data.invoiceDate && !/^\d{4}-\d{2}-\d{2}$/.test(f.data.invoiceDate)) return reply.code(400).send({ error: 'Invoice date: use the date picker' });
    for (const k of ['total', 'taxable', 'gst']) if (f.data[k] && !(Number(String(f.data[k]).replace(/[,₹\s]/g, '')) >= 0)) return reply.code(400).send({ error: `${k}: not a valid amount` });
    await pool.query(`UPDATE index_item SET status='NOT_IN_PORTAL', fields=$2, note=$3, indexed_by=$4, indexed_at=now() WHERE id=$1`,
      [x.id, JSON.stringify(f.data), String((req.body as any)?.note ?? '').slice(0, 500) || null, me(req)]);
    await audit(pool, { actorId: me(req), action: 'INDEX_ITEM_CONFIRMED', entity: 'index_item', entityKey: String(x.id), newValue: f.data, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/indexer/items/:id/reject', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await load(req, reply); if (!x) return;
    const note = String((req.body as any)?.note ?? '').trim();
    if (!note) return reply.code(400).send({ error: 'Give the reason (not an invoice, duplicate, not addressed to Dorf Ketal…)' });
    if (!['TO_INDEX', 'READING'].includes(x.status)) return reply.code(400).send({ error: 'Already done' });
    await pool.query(`UPDATE index_item SET status='REJECTED', note=$2, indexed_by=$3, indexed_at=now() WHERE id=$1`, [x.id, note.slice(0, 500), me(req)]);
    await audit(pool, { actorId: me(req), action: 'INDEX_ITEM_REJECTED', entity: 'index_item', entityKey: String(x.id), newValue: { note } });
    return { ok: true };
  });

  app.post('/api/indexer/items/:id/skip', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await load(req, reply); if (!x) return;
    await pool.query(`UPDATE index_item SET skipped_until=now() + interval '4 hours' WHERE id=$1`, [x.id]);
    return { ok: true };
  });
}
