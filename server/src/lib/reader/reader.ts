// Reading chain (brief s.2 step 3): e-invoice QR -> PDF text layer -> Claude (primary model, fallback model only when
// a rule check FAILS) -> nothing more when AI is off (the supplier / Indexer types the rest, R3). Runs in the background:
// the upload returns at once and the Submit invoice page fills in when the reading is done (AI2).
import { pool, type Q } from '../../db.js';
import type { Check } from '../kyc.js';
import { pageCount, pageTexts, pageJpeg } from './pdf.js';
import { findEInvoiceQr, type EInvoiceQr } from './qr.js';
import { callClaude, invoicePrompt, INVOICE_TOOL, type Content } from './ai.js';
import { ruleChecks, isImport, gstinOk } from './rules.js';
import { agreementPrompt, AGREEMENT_TOOL, agreementChecks, normaliseAgreement } from './agreement.js';
import { applySheetMaps, readWorkbook, sheetPreview, XLSX_MIME, type Sheet } from './sheet.js';

export type AiSettings = { enabled: boolean; primaryModel: string; fallbackModel: string; monthlyCapUsd: number; timeoutSeconds: number;
  maxTextPages: number; maxImagePages: number; imageDpi: number; jpegQuality: number;
  agreementMaxPages: number; agreementDpi: number; agreementTailPages: number; tailPages?: number };

export async function aiSettings(db: Q): Promise<AiSettings> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='ai_reading'`)).rows[0]?.value ?? {};
  return { enabled: false, primaryModel: 'claude-haiku-5-5', fallbackModel: 'claude-sonnet-5-5', monthlyCapUsd: 50, timeoutSeconds: 60,
    maxTextPages: 6, maxImagePages: 4, imageDpi: 150, jpegQuality: 80, agreementMaxPages: 14, agreementDpi: 120, agreementTailPages: 6, ...v };
}
export async function monthSpend(db: Q): Promise<number> {
  return Number((await db.query(`SELECT COALESCE(sum(cost_usd),0) AS s FROM ai_call WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'`)).rows[0].s);
}
export async function dkGstins(db: Q): Promise<Set<string>> {
  return new Set((await db.query(`SELECT DISTINCT upper(dk_gstin) AS g FROM ou_location WHERE dk_gstin IS NOT NULL`)).rows.map(r => r.g));
}

/** Text-layer reading when AI is off or unavailable: the GSTINs printed (seller = first non-DK GSTIN, buyer = a DK GSTIN). */
export function textLayerFields(texts: string[], dk: Set<string>) {
  const all = [...new Set((texts.join('\n').toUpperCase().match(/\b\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]\b/g) ?? []).filter(gstinOk))];
  const out: Record<string, any> = {};
  const buyer = all.find(g => dk.has(g)); const seller = all.find(g => !dk.has(g));
  if (buyer) out.buyer_gstin = buyer;
  if (seller) out.seller_gstin = seller;
  return out;
}

/** Applies the QR fields over the reading (R5: QR wins, no confirmation needed for these). */
export function mergeQr(d: Record<string, any>, qr: EInvoiceQr | null, sources: Record<string, string>) {
  if (!qr) return d;
  const set = (k: string, v: any) => { if (v !== null && v !== undefined && v !== '') { d[k] = v; sources[k] = 'QR'; } };
  set('seller_gstin', qr.sellerGstin); set('buyer_gstin', qr.buyerGstin); set('invoice_number', qr.docNo); set('invoice_date', qr.docDate);
  set('total_amount', qr.totalValue); set('irn', qr.irn);
  if (qr.docType === 'CRN') set('document_type', 'credit note'); else if (qr.docType === 'DBN') set('document_type', 'debit note');
  return d;
}

export function buildContent(texts: string[], buf: Buffer, mime: string, s: AiSettings, ask: string) {
  const content: Content[] = []; const sent: string[] = []; let tp = 0, ip = 0;
  // long agreements: the first pages and the last tailPages (schedules with fees and payment terms sit at the end,
  // e.g. Travel Plus: 18 pages, fees on 16-18). Pages in between are skipped and named in "sent".
  const max = Math.max(s.maxTextPages, s.maxImagePages), tail = Math.min(s.tailPages ?? 0, max);
  const pick = (i: number) => !tail || texts.length <= max || i < max - tail || i >= texts.length - tail;
  const skipped: number[] = [];
  for (let i = 0; i < texts.length; i++) {
    if (!pick(i)) { skipped.push(i + 1); continue; }
    if (texts[i].length >= 200) {
      if (tp >= s.maxTextPages) continue;
      content.push({ type: 'text', text: `--- Page ${i + 1} (text layer) ---\n${texts[i]}` }); tp++; sent.push(`${i + 1}T`);
    } else {
      if (ip >= s.maxImagePages) continue;
      const jpg = pageJpeg(buf, mime, i, s.imageDpi, s.jpegQuality);
      content.push({ type: 'text', text: `--- Page ${i + 1} (image) ---` });
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpg.toString('base64') } }); ip++; sent.push(`${i + 1}I`);
    }
  }
  if (skipped.length) {
    content.push({ type: 'text', text: `Pages ${skipped[0]}-${skipped[skipped.length - 1]} were not sent (length limit).` });
    sent.push(`skipped ${skipped[0]}-${skipped[skipped.length - 1]}`);
  }
  content.push({ type: 'text', text: ask });
  return { content, sent: sent.join(',') };
}

async function logCall(db: Q, readingId: number, model: string, r: { inputTokens?: number; outputTokens?: number; costUsd?: number; seconds?: number }, result: string) {
  await db.query(`INSERT INTO ai_call(reading_id, model, input_tokens, output_tokens, cost_usd, seconds, result) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [readingId, model, r.inputTokens ?? null, r.outputTokens ?? null, r.costUsd ?? 0, r.seconds != null ? Number(r.seconds.toFixed(1)) : null, result.slice(0, 500)]);
}

const asChecks = (fails: string[], warns: string[]): Check[] => [
  ...fails.map(m => ({ area: 'Reading', check: 'Read from the file', result: 'FAIL' as const, message: m, owner: 'Supplier' as const })),
  ...warns.map(m => ({ area: 'Reading', check: 'Read from the file', result: 'WARN' as const, message: m, owner: 'Supplier' as const }))];

/** Reads one queued file. fetchImpl lets the tests stand in for the AI service. */
export async function processReading(id: number, fetchImpl?: typeof fetch) {
  const t0 = Date.now();
  const r = (await pool.query(`UPDATE doc_reading SET status='READING' WHERE id=$1 AND status IN ('QUEUED','READING') RETURNING *`, [id])).rows[0];
  if (!r) return;
  try {
    const buf: Buffer = r.content; const mime: string = r.mime;
    const sheets: Sheet[] | null = mime === XLSX_MIME ? await readWorkbook(buf) : null;
    const pages = sheets ? sheets.length : pageCount(buf, mime); const texts = sheets ? [] : pageTexts(buf, mime);
    const dk = await dkGstins(pool); const s = await aiSettings(pool);
    const sources: Record<string, string> = {};
    let qr: EInvoiceQr | null = null; let result: Record<string, any> = {};
    if (r.purpose === 'INVOICE') {
      qr = (await findEInvoiceQr(buf, mime, pages, dk)).qr;
      for (const [k, v] of Object.entries(textLayerFields(texts, dk))) { result[k] = v; sources[k] = 'TEXT'; }
    }
    let model: string | null = null, fallback = false, cost = 0, api = 0, sent = '';
    const capLeft = async () => (await monthSpend(pool)) < s.monthlyCapUsd;
    if (s.enabled && await capLeft()) {
      const inv = r.purpose === 'INVOICE';
      const system = inv ? invoicePrompt([...dk]) : agreementPrompt();
      const tool = inv ? INVOICE_TOOL : AGREEMENT_TOOL;
      const hint = `File name: "${r.file_name}".`;
      // agreements: every page up to agreementMaxPages; longer files: first pages + last agreementTailPages; a little lower resolution
      const as = inv ? s : { ...s, maxTextPages: s.agreementMaxPages, maxImagePages: s.agreementMaxPages, imageDpi: s.agreementDpi, tailPages: s.agreementTailPages };
      const built = sheets
        ? { content: [{ type: 'text', text: `Spreadsheet rate contract. First rows of each sheet:\n\n${sheetPreview(sheets)}` }, { type: 'text', text: `${hint} Read this rate contract for Dorf Ketal: fill the header fields and sheet_maps.` }] as Content[], sent: `${sheets.length} sheet(s)` }
        : buildContent(texts, buf, mime, as, inv ? `${hint} Read the supplier document addressed to Dorf Ketal in these pages.` : `${hint} Read this agreement for Dorf Ketal.`);
      sent = built.sent;
      const prices = ((await pool.query(`SELECT value FROM setting WHERE key='ai_prices'`)).rows[0]?.value ?? {}) as Record<string, [number, number]>;
      const judge = (d: any): { fails: string[]; warns: string[]; retry?: boolean; noRetry?: boolean } => inv ? ruleChecks(mergeQr({ ...d }, qr, {}), dk) : agreementChecks(normaliseAgreement(d));
      const unsure = (d: any) => (d?.legibility_issues?.length ?? 0) + (d?.incomplete ? 1 : 0);
      const tryModel = async (m: string) => {
        try {
          const c = await callClaude({ model: m, system, tool, content: built.content, timeoutSeconds: inv ? s.timeoutSeconds : Math.max(s.timeoutSeconds, 180), prices, fetchImpl, maxTokens: inv ? 8000 : 16000 });
          const j = c.data ? judge(c.data) : { fails: ['no reading returned'], warns: [] };
          await logCall(pool, id, m, c, j.fails.length ? j.fails.join('; ') : 'ok');
          cost += c.costUsd; api += c.seconds;
          return { data: c.data, ...j };
        } catch (e: any) {
          await logCall(pool, id, m, {}, `error: ${e.message}`);
          return { data: null, fails: [`AI error: ${e.message}`], warns: [] as string[], retry: false, noRetry: false };
        }
      };
      let best = await tryModel(s.primaryModel); model = s.primaryModel;
      // second reading: a rule check fails, or (agreements) parts were not legible / the document looks incomplete
      if (((best.fails.length && !best.noRetry) || best.retry) && s.fallbackModel && s.fallbackModel !== s.primaryModel && await capLeft()) {
        const second = await tryModel(s.fallbackModel); fallback = true;
        if (second.data && (!best.data || second.fails.length < best.fails.length || (second.fails.length === best.fails.length && unsure(second.data) <= unsure(best.data)))) {
          best = second; model = s.fallbackModel;
        }
      }
      if (best.data) for (const [k, v] of Object.entries(best.data)) { if (v !== null && v !== undefined && v !== '') { result[k] = v; if (k !== 'lines') sources[k] = 'AI'; } }
      // spreadsheet: every row of the sheets the AI mapped (rows are read by the portal, not retyped by AI)
      if (sheets && Array.isArray(result.sheet_maps)) {
        const x = applySheetMaps(sheets, result.sheet_maps);
        result.rates = [...(Array.isArray(result.rates) ? result.rates : []), ...x.rates]; sources.rates = 'SHEET'; result.sheet_notes = x.notes;
      }
    }
    if (r.purpose === 'INVOICE') mergeQr(result, qr, sources);
    const j = r.purpose === 'INVOICE' ? ruleChecks(result, dk) : agreementChecks(result);
    if (r.purpose === 'INVOICE') result.is_import = isImport(result);
    const level = j.fails.length ? 'FAIL' : j.warns.length ? 'WARN' : 'PASS';
    await pool.query(`UPDATE doc_reading SET status='DONE', pages=$2, pages_sent=$3, qr=$4, result=$5, sources=$6, checks=$7, status_level=$8, model=$9,
                        fallback_used=$10, cost_usd=$11, api_seconds=$12, wall_seconds=$13, done_at=now(), error=NULL WHERE id=$1`,
      [id, pages, sent || null, qr ? JSON.stringify(qr) : null, JSON.stringify(result), JSON.stringify(sources), JSON.stringify(asChecks(j.fails, j.warns)),
       level, model, fallback, cost.toFixed(6), api.toFixed(1), ((Date.now() - t0) / 1000).toFixed(1)]);
  } catch (e: any) {
    await pool.query(`UPDATE doc_reading SET status='FAILED', error=$2, wall_seconds=$3, done_at=now() WHERE id=$1`, [id, String(e.message ?? e).slice(0, 500), ((Date.now() - t0) / 1000).toFixed(1)]);
  }
}

let running = 0;
/** Background job: reads queued files, up to 4 at a time (round 1: parallel reading for batches). */
export async function readingTick(fetchImpl?: typeof fetch): Promise<number> {
  const free = 4 - running; if (free <= 0) return 0;
  const ids = (await pool.query(`SELECT id FROM doc_reading WHERE status='QUEUED' OR (status='READING' AND created_at < now() - interval '15 minutes')
                                   ORDER BY id LIMIT $1`, [free])).rows.map(x => Number(x.id));
  await Promise.all(ids.map(async id => { running++; try { await processReading(id, fetchImpl); } finally { running--; } }));
  return ids.length;
}
