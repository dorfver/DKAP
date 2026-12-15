// v48b (Decision Log 4.11 / 4.12, Mitesh 11-Dec-2026 20:55 Document2, 20:58 "all agree from A to E", 21:12, 21:32):
// Customs master of import Bills of Entry (BOE) and export Shipping Bills (SB), read from the ICEGATE PDF copies.
//  - ICEGATE mails in the portal mailbox (From noreply@icegate.gov.in, subject "... copy of BoE / SB ..." - spaces and case ignored,
//    ICEGATE's subjects carry double spaces) go to the customs reader, not to the Indexer (mailIntake.ts).
//  - the reader is a separate container (customs-reader, Python, validated on 774 BOEs / 16 SBs on 11-Dec): the portal sends the PDF,
//    gets the data back and keeps file, result and copy history here. Nothing is written to Oracle.
//  - one row per document: the final copy (BOE OOC / SB Let Export) is used before the first copy, then the newest ICEGATE stamp.
//  - a clearing / freight / transport / CFS bill is linked to its BOE(s) / SB(s) by ANY reference on it - BOE or SB number, DK invoice
//    number (import supplier invoice on the BOE, export invoice on the SB), BL / AWB number, container number (not mandatory, 20:55).
//  - checks on the bill (AP only, Dorf Ketal users): A no reference matches -> Warning; B document of another company -> Stop;
//    C references point to different documents -> Warning; D same supplier already billed the same charge for the same BOE / SB /
//    container -> Stop (possible duplicate); E bill dated before the document, or port not of the billed unit -> Warning.
//    Stop = AP sends only with a written reason (logged, INVOICE_CUSTOMS_CONFIRMED).
import { createHash } from 'node:crypto';
import type { Q } from '../db.js';
import { audit } from './audit.js';
import type { Check } from './kyc.js';
import { config } from '../config.js';

export type CustomsCfg = { enabled: boolean; senders: string[]; subjects: string[]; processedFolder: string; backlogFolder: string; ourPans: string[];
  readEveryMinutes: number; maxTries: number };
export async function customsCfg(db: Q): Promise<CustomsCfg> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='customs_master'`)).rows[0]?.value ?? {};
  return {
    enabled: v.enabled !== false,
    senders: (v.senders ?? ['noreply@icegate.gov.in']).map((s: string) => String(s).toLowerCase().trim()),
    subjects: (v.subjects ?? ['first copy of boe', 'ooc copy of boe', 'first copy of sb', 'leo copy of sb']).map(squash),
    processedFolder: String(v.processedFolder ?? 'Customs processed'), backlogFolder: String(v.backlogFolder ?? 'ICEGATE backlog'),
    ourPans: (v.ourPans ?? ['AAACD3819P']).map((p: string) => String(p).toUpperCase()),
    readEveryMinutes: Math.max(1, Number(v.readEveryMinutes ?? 1)), maxTries: Math.max(1, Number(v.maxTries ?? 3)),
  };
}

/** lower case, every run of spaces one space (ICEGATE: "Electronic Final  LEO copy of SB   for Shipping Bill"). */
export const squash = (s: unknown) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
/** A-Z 0-9 only, for matching numbers as bills print them ("EGLV 0916003-96112" = "EGLV091600396112"). */
export const normRef = (s: unknown) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Is this mail an ICEGATE BOE / SB copy? Sender AND subject (both from the setting). */
export function isCustomsMail(cfg: CustomsCfg, from: string | null | undefined, subject: string | null | undefined): boolean {
  if (!cfg.enabled) return false;
  const f = String(from ?? '').toLowerCase().trim();
  const s = squash(subject);
  return cfg.senders.includes(f) && cfg.subjects.some(x => s.includes(x));
}

// ------------------------------------------------------------------ reader service
export type ReaderFn = (pdf: Buffer) => Promise<{ ok: boolean; doc?: any; error?: string; reader?: string }>;
let readerOverride: ReaderFn | null = null;
/** Tests stand in for the reader container. */
export function setCustomsReader(fn: ReaderFn | null) { readerOverride = fn; }
export const readerUrl = () => (process.env.CUSTOMS_READER_URL ?? (config.env === 'test' ? '' : 'http://customs-reader:8090')).replace(/\/$/, '');
export const readerConfigured = () => !!readerOverride || !!readerUrl();

async function callReader(pdf: Buffer): Promise<{ ok: boolean; doc?: any; error?: string; reader?: string }> {
  if (readerOverride) return readerOverride(pdf);
  const url = readerUrl();
  if (!url) throw new Error('Customs reader not configured (CUSTOMS_READER_URL)');
  const r = await fetch(`${url}/read`, { method: 'POST', body: new Uint8Array(pdf), headers: { 'content-type': 'application/pdf' }, signal: AbortSignal.timeout(120_000) });
  const j: any = await r.json().catch(() => ({ ok: false, error: `Reader answered ${r.status}` }));
  if (r.status >= 500) throw new Error(j.error ?? `Reader answered ${r.status}`);   // service problem: tried again later
  return j;
}
export async function readerHealth(): Promise<{ ok: boolean; reader?: string; error?: string }> {
  if (readerOverride) return { ok: true, reader: 'test reader' };
  if (!readerUrl()) return { ok: false, error: 'CUSTOMS_READER_URL not set' };
  try { const r = await fetch(`${readerUrl()}/health`, { signal: AbortSignal.timeout(5_000) }); const j: any = await r.json(); return { ok: !!j.ok, reader: j.reader }; }
  catch (e: any) { return { ok: false, error: String(e.message ?? e).slice(0, 200) }; }
}

// ------------------------------------------------------------------ files
export type FileIn = { name: string; bytes: Buffer; source: 'EMAIL' | 'BACKLOG' | 'UPLOAD'; mailFrom?: string | null; mailSubject?: string | null;
  mailId?: string | null; receivedAt?: string | null; uploadedBy?: number | null };
/** Keeps the PDF once (sha256). Returns the file id and whether it is new. */
export async function storeFile(db: Q, f: FileIn): Promise<{ id: number; isNew: boolean }> {
  const sha = createHash('sha256').update(f.bytes).digest('hex');
  const old = (await db.query(`SELECT id FROM customs_file WHERE sha256=$1`, [sha])).rows[0];
  if (old) return { id: Number(old.id), isNew: false };
  const id = Number((await db.query(`INSERT INTO customs_file(sha256, file_name, size_bytes, content, source, mail_from, mail_subject, mail_id, received_at, uploaded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (sha256) DO NOTHING RETURNING id`,
    [sha, f.name.slice(0, 200), f.bytes.length, f.bytes, f.source, f.mailFrom ?? null, (f.mailSubject ?? '').slice(0, 300) || null, f.mailId ?? null, f.receivedAt ?? null, f.uploadedBy ?? null])).rows[0]?.id
    ?? (await db.query(`SELECT id FROM customs_file WHERE sha256=$1`, [sha])).rows[0].id);
  return { id, isNew: true };
}

// ------------------------------------------------------------------ the document from the reader's result
const pad = (n: number) => String(n).padStart(2, '0');
/** '27/11/2026', '27-11-2026', '27-NOV-26', '2026-11-27' -> '2026-11-27' */
export function isoDate(s: unknown): string | null {
  const t = String(s ?? '').trim(); if (!t) return null;
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{2})[/-](\d{2})[/-](\d{4})$/.exec(t); if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = /^(\d{2})-([A-Z]{3})-(\d{2,4})$/i.exec(t);
  if (m) { const mon = 'JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC'.indexOf(m[2].toUpperCase()) / 3 + 1; const y = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]); return mon > 0 ? `${y}-${pad(mon)}-${m[1]}` : null; }
  return null;
}
const numOrNull = (x: unknown) => x == null || x === '' || Number.isNaN(Number(x)) ? null : Number(x);
/** ICEGATE stamp at the end of the file name (…BE12 / SB22 + ddmmyyyyhhmm) - the newer copy wins between two of the same kind. */
export function icegateStamp(name: string): string {
  const m = /(?:BE|SB)\d{2}(\d{2})(\d{2})(\d{4})(\d{2})(\d{2})\.pdf$/i.exec(name);
  return m ? `${m[3]}${m[2]}${m[1]}${m[4]}${m[5]}` : '';
}

export type DocRow = { doc_type: 'BOE' | 'SB'; doc_key: string; port_code: string | null; doc_no: string; doc_date: string | null; copy: 'FINAL' | 'FIRST' | 'OTHER';
  be_type: string | null; mode: string | null; is_dkcil: boolean; gstin: string | null; iec: string | null; party_name: string | null; counterparty: string | null;
  cb_code: string | null; cb_name: string | null; igm_no: string | null; igm_date: string | null; mawb_no: string | null; mawb_date: string | null;
  hawb_no: string | null; hawb_date: string | null; container_nos: string; invoice_nos: string; n_containers: number | null; amounts: Record<string, number | null>;
  leo_ooc_date: string | null; check_result: string; refs: { kind: string; value: string }[] };

/** The reader's JSON -> one document row and the numbers to index. */
export function docFrom(d: any, ourPans: string[]): DocRow {
  const boe = d.doc_type === 'BOE';
  const no = String(boe ? d.be_no : d.sb_no ?? '').trim();
  if (!no) throw new Error('The reader found no BE / SB number');
  const date = isoDate(boe ? d.be_date : d.sb_date);
  const gstin = String((boe ? d.importer_gstin : d.exporter_gstin) ?? '').toUpperCase() || null;
  const copy: DocRow['copy'] = ['OOC', 'LEO'].includes(String(d.copy)) ? 'FINAL' : d.copy === 'FIRST' ? 'FIRST' : 'OTHER';
  const air = String(d.mode ?? '').toUpperCase() === 'AIR' || !boe;      // SB: MAWB / HAWB are airway bills
  const conts: any[] = d.containers ?? []; const invs: any[] = d.invoices ?? [];
  // BOE totals from the item lines (Part III, checked by the reader against the Part I IGST); the Part I summary block is used only
  // for that check - its column captions shift on some copies (e.g. BOE 3037693: assessable value read as G. CESS, 11-Dec)
  const items: any[] = d.items ?? [];
  const sumA = (k: string) => items.length ? Math.round(items.reduce((a, it) => a + (Number(it?.amount?.[k]) || 0), 0) * 100) / 100 : null;
  const amounts: Record<string, number | null> = boe
    ? { assessableValue: items.length ? Math.round(items.reduce((a, it) => a + (Number(it?.assess_value) || 0), 0) * 100) / 100 : null,
        bcd: sumA('BCD'), sws: sumA('SWS'), igst: sumA('IGST'), gstCess: sumA('G.CESS'),
        totalDuty: items.length ? Math.round(items.reduce((a, it) => a + (Number(it?.total_duty) || 0), 0) * 100) / 100 : null,
        licenceDebitDuty: numOrNull(d.licence_debit_duty) }
    : { fobInr: numOrNull(d.fob_inr), freightInr: numOrNull(d.freight_inr), insuranceInr: numOrNull(d.insurance_inr), drawback: numOrNull(d.dbk_claim),
        igstPaid: numOrNull(d.igst_amt ?? d.igst_paid_items), rodtep: numOrNull(d.rodtep_amt), rosctl: numOrNull(d.rosctl_amt) };
  const refs: { kind: string; value: string }[] = [{ kind: 'DOC_NO', value: no }];
  if (d.mawb_no) refs.push({ kind: air ? 'AWB' : 'BL', value: String(d.mawb_no) });
  if (d.hawb_no) refs.push({ kind: air ? 'AWB' : 'BL', value: String(d.hawb_no) });
  for (const c of conts) if (c?.container_no) refs.push({ kind: 'CONTAINER', value: String(c.container_no) });
  for (const i of invs) if (i?.invoice_no) refs.push({ kind: 'INVOICE', value: String(i.invoice_no) });
  return {
    doc_type: boe ? 'BOE' : 'SB', doc_key: `${boe ? 'BOE' : 'SB'}/${d.port_code ?? ''}/${no}/${date ?? ''}`, port_code: d.port_code ?? null, doc_no: no, doc_date: date, copy,
    be_type: boe ? d.be_type ?? null : null, mode: d.mode ?? null, is_dkcil: !!gstin && ourPans.includes(gstin.slice(2, 12)), gstin, iec: d.iec ?? null,
    party_name: (boe ? d.importer_name : d.exporter_name) ?? null,
    counterparty: boe ? d.supplier_name ?? invs.find(i => i?.supplier_name)?.supplier_name ?? null : invs.find(i => i?.buyer_name)?.buyer_name ?? null,
    cb_code: d.cb_code ?? null, cb_name: d.cb_name ?? null, igm_no: d.igm_no ?? null, igm_date: isoDate(d.igm_date),
    mawb_no: d.mawb_no ?? null, mawb_date: isoDate(d.mawb_date), hawb_no: d.hawb_no ?? null, hawb_date: isoDate(d.hawb_date),
    container_nos: conts.map(c => c.container_no).filter(Boolean).join(', '), invoice_nos: invs.map(i => i.invoice_no).filter(Boolean).join(', '),
    n_containers: numOrNull(d.n_cont), amounts, leo_ooc_date: isoDate(boe ? d.ooc_date : d.leo_date), check_result: String(d.check ?? 'OK'), refs,
  };
}

const RANK: Record<string, number> = { FINAL: 2, FIRST: 1, OTHER: 0 };

/** Reads one stored file through the reader and files it under its document (final copy first). */
export async function readFile(db: Q, fileId: number, actorId: number | null = null): Promise<{ status: string; docId?: number; error?: string }> {
  const f = (await db.query(`SELECT id, file_name, content, received_at, tries FROM customs_file WHERE id=$1`, [fileId])).rows[0];
  if (!f) return { status: 'MISSING' };
  const cfg = await customsCfg(db);
  let res;
  try { res = await callReader(f.content); }
  catch (e: any) {                                         // service down / time-out: stays NEW, tried again (maxTries)
    const tries = Number(f.tries) + 1;
    await db.query(`UPDATE customs_file SET tries=$2::int, error=$3, status=CASE WHEN $2::int >= $4::int THEN 'NOT_READABLE' ELSE status END WHERE id=$1`,
      [fileId, tries, `Reader not reachable: ${String(e.message).slice(0, 200)}`, cfg.maxTries]);
    return { status: tries >= cfg.maxTries ? 'NOT_READABLE' : 'RETRY', error: e.message };
  }
  if (!res.ok || !res.doc) {
    await db.query(`UPDATE customs_file SET status='NOT_READABLE', error=$2, tries=tries+1, read_at=now() WHERE id=$1`, [fileId, String(res.error ?? 'Not readable').slice(0, 500)]);
    return { status: 'NOT_READABLE', error: res.error };
  }
  let row: DocRow;
  try { row = docFrom(res.doc, cfg.ourPans); }
  catch (e: any) {
    await db.query(`UPDATE customs_file SET status='NOT_READABLE', error=$2, tries=tries+1, read_at=now() WHERE id=$1`, [fileId, e.message.slice(0, 500)]);
    return { status: 'NOT_READABLE', error: e.message };
  }
  const docId = await fileDoc(db, fileId, f.file_name, row, res.doc, res.reader ?? null, actorId);
  return { status: 'READ', docId };
}

async function fileDoc(db: Q, fileId: number, fileName: string, row: DocRow, data: any, reader: string | null, actorId: number | null): Promise<number> {
  const cur = (await db.query(`SELECT d.id, d.copy, f.file_name AS used_name FROM customs_doc d LEFT JOIN customs_file f ON f.id=d.file_id WHERE d.doc_key=$1`, [row.doc_key])).rows[0];
  // this copy is used when it is the first one, a higher kind (final over first), or the same kind with a newer ICEGATE stamp
  const wins = !cur || RANK[row.copy] > RANK[cur.copy] || (RANK[row.copy] === RANK[cur.copy] && icegateStamp(fileName) >= icegateStamp(String(cur.used_name ?? '')));
  const cols = [row.doc_type, row.doc_key, row.port_code, row.doc_no, row.doc_date, row.copy, row.be_type, row.mode, row.is_dkcil, row.gstin, row.iec, row.party_name,
    row.counterparty, row.cb_code, row.cb_name, row.igm_no, row.igm_date, row.mawb_no, row.mawb_date, row.hawb_no, row.hawb_date, row.container_nos, row.invoice_nos,
    row.n_containers, JSON.stringify(row.amounts), row.leo_ooc_date, row.check_result, JSON.stringify(data), fileId, reader];
  let docId: number;
  if (!cur) {
    docId = Number((await db.query(`INSERT INTO customs_doc(doc_type, doc_key, port_code, doc_no, doc_date, copy, be_type, mode, is_dkcil, gstin, iec, party_name, counterparty,
        cb_code, cb_name, igm_no, igm_date, mawb_no, mawb_date, hawb_no, hawb_date, container_nos, invoice_nos, n_containers, amounts, leo_ooc_date, check_result, data, file_id, reader)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30) RETURNING id`, cols)).rows[0].id);
  } else {
    docId = Number(cur.id);
    if (wins) await db.query(`UPDATE customs_doc SET doc_type=$1, port_code=$3, doc_no=$4, doc_date=$5, copy=$6, be_type=$7, mode=$8, is_dkcil=$9, gstin=$10, iec=$11, party_name=$12,
        counterparty=$13, cb_code=$14, cb_name=$15, igm_no=$16, igm_date=$17, mawb_no=$18, mawb_date=$19, hawb_no=$20, hawb_date=$21, container_nos=$22, invoice_nos=$23,
        n_containers=$24, amounts=$25, leo_ooc_date=$26, check_result=$27, data=$28, file_id=$29, reader=$30, updated_at=now() WHERE doc_key=$2`, cols);
  }
  if (wins) {
    await db.query(`DELETE FROM customs_ref WHERE doc_id=$1`, [docId]);
    for (const r of row.refs) {
      const n = normRef(r.value); if (n.length < 4) continue;
      await db.query(`INSERT INTO customs_ref(doc_id, kind, value, norm) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [docId, r.kind, r.value, n]);
    }
    await db.query(`UPDATE customs_file SET used=false WHERE doc_id=$1 AND id<>$2`, [docId, fileId]);
  }
  await db.query(`UPDATE customs_file SET status='READ', error=NULL, doc_id=$2, copy=$3, used=$4, read_at=now() WHERE id=$1`, [fileId, docId, row.copy, wins]);
  await audit(db, { actorId, action: cur ? (wins ? 'CUSTOMS_COPY_REPLACED' : 'CUSTOMS_COPY_KEPT') : 'CUSTOMS_DOC_ADDED', entity: 'customs_doc', entityKey: String(docId),
    newValue: { docKey: row.doc_key, copy: row.copy, fileId, used: wins, check: row.check_result } });
  return docId;
}

/** Clock: reads waiting files a few at a time. */
export async function customsReadTick(db: Q, max = 20): Promise<number> {
  if (!readerConfigured()) return 0;
  const ids = (await db.query(`SELECT id FROM customs_file WHERE status='NEW' ORDER BY id LIMIT $1`, [max])).rows.map(r => Number(r.id));
  let n = 0;
  for (const id of ids) { const r = await readFile(db, id); if (r.status === 'READ') n++; if (r.status === 'RETRY') break; }
  return n;
}

// ------------------------------------------------------------------ bills: references -> documents
export type BillRef = { lineNo: number; kind: 'BOE' | 'SB' | 'BL' | 'AWB' | 'CONTAINER' | 'DK_INVOICE' | 'OTHER'; value: string };
const CONT_RE = /^[A-Z]{4}\d{7}$/;

/** Every customs-type reference on the bill's lines. customsRefs = BOE / SB / BL / AWB / container / other import reference (these make check A apply). */
export function billRefs(lines: any[]): { refs: BillRef[]; customsRefs: number } {
  const refs: BillRef[] = []; let customsRefs = 0;
  const add = (lineNo: number, kind: BillRef['kind'], value: string) => {
    const v = value.trim(); if (normRef(v).length < 4) return;
    if (!refs.some(r => r.lineNo === lineNo && r.kind === kind && normRef(r.value) === normRef(v))) refs.push({ lineNo, kind, value: v });
  };
  for (const l of lines) {
    const n = Number(l.line_no ?? l.lineNo);
    const type = String(l.import_ref_type ?? l.importRefType ?? '').toUpperCase();
    const imp = String(l.import_ref ?? l.importRef ?? '');
    for (const v of imp.split(/[,;\n]+|\s+(?:and|&)\s+/i).map(x => x.trim()).filter(Boolean)) {
      const k: BillRef['kind'] = type === 'BOE' ? 'BOE' : type === 'SB' ? 'SB' : type === 'BL' ? 'BL' : type === 'AWB' ? 'AWB'
        : type === 'CONTAINER' || CONT_RE.test(normRef(v)) ? 'CONTAINER' : 'OTHER';
      add(n, k, v); customsRefs++;
    }
    // containers as bills print them: "EGSU 2147682, EGHU3560589" - letters and digits joined, every ISO number in the field
    for (const piece of String(l.container_no ?? l.containerNo ?? '').split(/[,;\n]+/))
      for (const c of normRef(piece).match(/[A-Z]{3}[UJZ]\d{7}/g) ?? []) { add(n, 'CONTAINER', c); customsRefs++; }
    for (const s of String(l.sales_doc_no ?? l.salesDocNo ?? '').split(/[,;&]|\s+and\s+/i).map(x => x.trim()).filter(x => x.length >= 5)) add(n, 'DK_INVOICE', s);
  }
  return { refs, customsRefs };
}

const KINDS: Record<BillRef['kind'], string[]> = {
  BOE: ['DOC_NO'], SB: ['DOC_NO'], BL: ['BL', 'AWB'], AWB: ['AWB', 'BL'], CONTAINER: ['CONTAINER'], DK_INVOICE: ['INVOICE'], OTHER: ['DOC_NO', 'BL', 'AWB', 'CONTAINER'],
};
/** Documents behind one reference. */
export async function docsFor(db: Q, r: BillRef): Promise<number[]> {
  const n = normRef(r.value);
  const typeOnly = r.kind === 'BOE' ? 'BOE' : r.kind === 'SB' ? 'SB' : null;
  // v48d (4.18 point 10, Mitesh 12-Dec "10 yes"): also without a prefix – one number ends with the other, both 8+ characters
  // (bill "2607005001" ↔ copy "DKCIPL/EXP/2607005001", BL "123456789" ↔ "MAEU123456789")
  return (await db.query(`SELECT DISTINCT x.doc_id FROM customs_ref x JOIN customs_doc d ON d.id=x.doc_id
                            WHERE (x.norm=$1 OR (length($1) >= 8 AND length(x.norm) >= 8 AND (x.norm LIKE '%' || $1 OR $1 LIKE '%' || x.norm)))
                              AND x.kind = ANY($2) AND ($3::text IS NULL OR d.doc_type=$3)`, [n, KINDS[r.kind], typeOnly])).rows.map(x => Number(x.doc_id));
}

/** The charge a line is for (check D): the expense type of the bill's approval matrix row, else the line's SAC / HSN. */
async function chargeKeys(db: Q, invoiceId: number): Promise<Map<number, string>> {
  const rows = (await db.query(`SELECT l.line_no, l.hsn_sac, m.expense_type FROM invoice_line l JOIN invoice i ON i.id=l.invoice_id
                                  LEFT JOIN approval_matrix m ON m.id=i.matrix_id WHERE l.invoice_id=$1`, [invoiceId])).rows;
  return new Map(rows.map(r => [Number(r.line_no), r.expense_type ? `TYPE:${String(r.expense_type).toUpperCase()}` : r.hsn_sac ? `SAC:${String(r.hsn_sac).trim()}` : 'ANY']));
}

/** Links the bill to the documents its references point to (replaces the earlier links of the bill). */
export async function linkInvoice(db: Q, invoiceId: number) {
  const lines = (await db.query(`SELECT line_no, import_ref, import_ref_type, container_no, sales_doc_no FROM invoice_line WHERE invoice_id=$1 ORDER BY line_no`, [invoiceId])).rows;
  const { refs, customsRefs } = billRefs(lines);
  const charge = await chargeKeys(db, invoiceId);
  const found: { ref: BillRef; docs: number[] }[] = [];
  for (const r of refs) found.push({ ref: r, docs: await docsFor(db, r) });
  await db.query(`DELETE FROM invoice_customs_link WHERE invoice_id=$1`, [invoiceId]);
  for (const f of found) for (const d of f.docs)
    await db.query(`INSERT INTO invoice_customs_link(invoice_id, line_no, doc_id, ref_kind, ref_value, charge_key) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [invoiceId, f.ref.lineNo, d, f.ref.kind, f.ref.value, charge.get(f.ref.lineNo) ?? 'ANY']);
  return { found, customsRefs };
}

const KIND_LABEL: Record<string, string> = { BOE: 'BOE no.', SB: 'Shipping bill no.', BL: 'BL', AWB: 'AWB', CONTAINER: 'container', DK_INVOICE: 'DK invoice', OTHER: 'reference' };
const say = (d: any) => `${d.doc_type === 'BOE' ? 'BOE' : 'SB'} ${d.doc_no} of ${d.doc_date ? new Date(d.doc_date).toISOString().slice(0, 10) : '?'} (${d.port_code ?? '?'})`;

export type CustomsView = { applies: boolean; docs: any[]; links: { lineNo: number; refKind: string; refValue: string; docId: number }[];
  unmatched: { lineNo: number; kind: string; value: string }[]; checks: Check[]; stops: string[] };

/** Checks A-E for one bill (Dorf Ketal users only). Links are refreshed first, so a copy that arrived since shows at once. */
export async function customsForInvoice(db: Q, invoiceId: number): Promise<CustomsView> {
  const empty: CustomsView = { applies: false, docs: [], links: [], unmatched: [], checks: [], stops: [] };
  const inv = (await db.query(`SELECT id, case_id, org_id, kind, status, to_char(invoice_date,'YYYY-MM-DD') AS d FROM invoice WHERE id=$1`, [invoiceId])).rows[0];
  if (!inv || inv.kind !== 'NONPO') return empty;
  const { found, customsRefs } = await linkInvoice(db, invoiceId);
  const docIds = [...new Set(found.flatMap(f => f.docs))];
  if (!customsRefs && !docIds.length) return empty;        // not a logistics bill with customs references: no rows
  const docs = docIds.length ? (await db.query(`SELECT id, doc_type, doc_no, doc_date, port_code, copy, is_dkcil, party_name, gstin, mawb_no, hawb_no, container_nos, check_result
                                                   FROM customs_doc WHERE id = ANY($1) ORDER BY doc_date, doc_no`, [docIds])).rows : [];
  const byId = new Map(docs.map(d => [Number(d.id), d]));
  const checks: Check[] = []; const stops: string[] = [];
  const add = (check: string, result: Check['result'], message: string) => checks.push({ area: 'Customs', check, result, message, owner: 'Finance' });
  const unmatched = found.filter(f => !f.docs.length && f.ref.kind !== 'DK_INVOICE').map(f => ({ lineNo: f.ref.lineNo, kind: f.ref.kind, value: f.ref.value }));
  // A
  if (!docIds.length) add('A · BOE / shipping bill found', 'WARN', `None of the references on the bill (${found.map(f => `line ${f.ref.lineNo} ${KIND_LABEL[f.ref.kind]} ${f.ref.value}`).join(', ') || 'none'}) matches a BOE or shipping bill in the Customs master. Checked again when new ICEGATE copies arrive.`);
  else add('A · BOE / shipping bill found', unmatched.length ? 'WARN' : 'PASS', `${docs.map(say).join('; ')}${unmatched.length ? `. Not found: ${unmatched.map(u => `line ${u.lineNo} ${KIND_LABEL[u.kind]} ${u.value}`).join(', ')}` : ''}`);
  // B
  const other = docs.filter(d => !d.is_dkcil);
  if (other.length) {
    const m = `${other.map(d => `${say(d)} belongs to ${d.party_name ?? 'another company'}${d.gstin ? ` (GSTIN ${d.gstin})` : ''}`).join('; ')}, not to Dorf Ketal: send only with a reason`;
    add('B · Dorf Ketal document', 'FAIL', m); stops.push(`B: ${m}`);
  } else if (docs.length) add('B · Dorf Ketal document', 'PASS', 'Every linked document is a Dorf Ketal BOE / shipping bill');
  // C
  const sets = found.filter(f => f.docs.length).map(f => ({ ref: f.ref, docs: new Set(f.docs) }));
  const clash: string[] = [];
  for (let a = 0; a < sets.length; a++) for (let b = a + 1; b < sets.length; b++) {
    if (sets[a].ref.lineNo !== sets[b].ref.lineNo) continue;            // different lines may be for different shipments
    if (![...sets[a].docs].some(x => sets[b].docs.has(x)))
      clash.push(`line ${sets[a].ref.lineNo}: ${KIND_LABEL[sets[a].ref.kind]} ${sets[a].ref.value} is on ${[...sets[a].docs].map(x => say(byId.get(x))).join(', ')}, ${KIND_LABEL[sets[b].ref.kind]} ${sets[b].ref.value} on ${[...sets[b].docs].map(x => say(byId.get(x))).join(', ')}`);
  }
  if (clash.length) add('C · References agree', 'WARN', `The references point to different documents: ${clash.join('; ')}`);
  else if (sets.length > 1) add('C · References agree', 'PASS', 'The references on each line point to the same BOE / shipping bill');
  // D
  const dups = (await db.query(`SELECT DISTINCT o.portal_ref, o.invoice_num, x.doc_id, x.charge_key FROM invoice_customs_link me
        JOIN invoice_customs_link x ON x.doc_id=me.doc_id AND x.charge_key=me.charge_key AND x.invoice_id<>me.invoice_id
        JOIN invoice o ON o.id=x.invoice_id AND o.case_id=$2 AND o.status NOT IN ('REJECTED','CANCELLED')
       WHERE me.invoice_id=$1`, [invoiceId, inv.case_id])).rows;
  if (dups.length) {
    const m = `The supplier already billed ${dups.map(r => `${String(r.charge_key).replace(/^TYPE:|^SAC:/, '')} for ${say(byId.get(Number(r.doc_id)))} on ${r.portal_ref} (${r.invoice_num})`).join('; ')}: possible duplicate, send only with a reason`;
    add('D · Not billed before', 'FAIL', m); stops.push(`D: ${m}`);
  } else if (docs.length) add('D · Not billed before', 'PASS', 'No other bill of this supplier for the same charge on these documents');
  // E - v48e (Decision Log 4.33, Mitesh 15-Dec 14:16 / 14:19): ports cannot be restricted to a unit, so customs_unit_ports lists the
  // USUAL export ports of each unit and a shipping bill from another port is an Info line only (grey, no reason, never stops);
  // bills of entry are not checked for the port ("for Import no specific port"). Dates: a bill dated before its document is a Warning.
  const ports = ((await db.query(`SELECT value FROM setting WHERE key='customs_unit_ports'`)).rows[0]?.value ?? {}) as Record<string, string[]>;
  const unitPorts = (ports[String(inv.org_id)] ?? []).map(p => String(p).toUpperCase());
  const early = docs.filter(d => d.doc_date && inv.d && inv.d < new Date(d.doc_date).toISOString().slice(0, 10));
  const offPort = unitPorts.length ? docs.filter(d => d.doc_type === 'SB' && d.port_code && !unitPorts.includes(String(d.port_code).toUpperCase())) : [];
  if (early.length) add('E · Dates', 'WARN', `The bill (${inv.d}) is dated before ${early.map(say).join(', ')}`);
  else if (docs.length) add('E · Dates', 'PASS', 'Bill dated on or after the documents');
  if (offPort.length) add('E · Usual port', 'INFO', `For information: shipping bill port ${[...new Set(offPort.map(d => d.port_code))].join(', ')} is not a usual export port of the billed unit (${unitPorts.join(', ')}) – check the bill belongs to this unit`);
  const links = (await db.query(`SELECT line_no, ref_kind, ref_value, doc_id FROM invoice_customs_link WHERE invoice_id=$1 ORDER BY line_no, ref_kind`, [invoiceId])).rows
    .map(r => ({ lineNo: Number(r.line_no), refKind: r.ref_kind, refValue: r.ref_value, docId: Number(r.doc_id) }));
  return { applies: true, docs: docs.map(d => ({ ...d, id: Number(d.id) })), links, unmatched, checks, stops };
}

/** At Send: a Stop (B or D) needs AP's written reason (logged). Returns the error to show, or null. */
export async function customsSendGate(db: Q, invoiceId: number, reason: string | undefined, actorId: number, ip?: string): Promise<string | null> {
  const v = await customsForInvoice(db, invoiceId);
  if (!v.stops.length) return null;
  const note = String(reason ?? '').trim();
  if (note.length < 5) return `Customs: ${v.stops.join(' | ')}. Give the reason to send it anyway (Details › Customs master)`;
  await audit(db, { actorId, action: 'INVOICE_CUSTOMS_CONFIRMED', entity: 'invoice', entityKey: String(invoiceId), newValue: { stops: v.stops, reason: note }, ip });
  return null;
}
