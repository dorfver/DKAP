// v48h employee expenses, stage 2: bill files. A PDF or photo may hold several bills (2 - 5 bills on one photo, 49 pages in one PDF - design
// §3c); the AI reads each bill (merchant, GSTIN, bill number, date, amounts, GST, our GSTIN, city, a type guess, alcohol / fuel / other-company
// flags) and the file is split into one part per bill. The employee confirms each before it becomes a line ("check this"). Without AI the
// text layer still gives the GSTINs; the employee types the rest.
import { createHash } from 'node:crypto';
import type { Q } from '../../db.js';
import { expCfg } from './master.js';

export type Bill = { merchant?: string | null; merchant_gstin?: string | null; bill_number?: string | null; date?: string | null; total?: number | null; taxable?: number | null;
  cgst?: number | null; sgst?: number | null; igst?: number | null; dk_gstin?: string | null; city?: string | null; type_guess?: string | null; nights?: number | null;
  currency?: string | null; flags?: string[]; pages?: number[]; payment_screenshot?: boolean };

export const BILLS_TOOL = {
  name: 'record_bills',
  description: 'Record every separate bill or receipt found in the file (a photo or PDF can hold several). One entry per bill.',
  input_schema: { type: 'object', properties: { bills: { type: 'array', items: { type: 'object', properties: {
    merchant: { type: 'string' }, merchant_gstin: { type: 'string', description: 'GSTIN of the seller, 15 characters, as printed' }, bill_number: { type: 'string' },
    date: { type: 'string', description: 'YYYY-MM-DD' }, total: { type: 'number' }, taxable: { type: 'number' }, cgst: { type: 'number' }, sgst: { type: 'number' }, igst: { type: 'number' },
    currency: { type: 'string' }, dk_gstin: { type: 'string', description: 'GSTIN of Dorf Ketal (the buyer) if printed on the bill' }, city: { type: 'string' },
    type_guess: { type: 'string', enum: ['HOTEL', 'TAXI', 'AUTO', 'TRAIN', 'AIRLINE', 'MEAL', 'BUSINESS_MEAL', 'FUEL', 'TOLL', 'PARKING', 'COURIER', 'OFFICE_SUPPLIES', 'MOBILE', 'TELEPHONE', 'INTERNET', 'MEDICAL', 'LAUNDRY', 'OTHER'] },
    nights: { type: 'number' }, pages: { type: 'array', items: { type: 'number' } },
    flags: { type: 'array', items: { type: 'string', enum: ['ALCOHOL', 'FUEL', 'OTHER_COMPANY', 'HANDWRITTEN', 'FADED'] } },
    payment_screenshot: { type: 'boolean', description: 'true when this is only a payment screenshot (UPI / wallet), not a bill' } } } } }, required: ['bills'] },
};
const PROMPT = 'You read bills and receipts that a Dorf Ketal employee submits with an expense claim (India). A file can hold several bills: record each one separately with the pages it is on. '
  + 'Read only what is printed; leave a field out when it is not there. Flag ALCOHOL when an item line is liquor, beer or wine; FUEL for petrol / diesel bills; OTHER_COMPANY when the bill is made out to a company other than Dorf Ketal.';

const MIME: Record<string, string> = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', webp: 'image/webp' };
export const mimeOf = (name: string) => MIME[String(name.split('.').pop() ?? '').toLowerCase()] ?? null;

/** Stores the file (the original, unchanged) for the employee; a file the employee already uploaded is returned, not stored twice. */
export async function addReceipt(db: Q, emp: { code: string; user_id: number }, name: string, buf: Buffer): Promise<{ id: number; again: boolean }> {
  const cfg = await expCfg(db);
  const mime = mimeOf(name);
  if (!mime) throw Object.assign(new Error('PDF or photo (jpg, png, heic, webp) only'), { status: 400 });
  if (buf.length > cfg.maxFileMb * 1024 * 1024) throw Object.assign(new Error(`File above ${cfg.maxFileMb} MB`), { status: 400 });
  const sha = createHash('sha256').update(buf).digest('hex');
  const ex = (await db.query(`SELECT id FROM exp_receipt WHERE sha256=$1 AND employee_code=$2 AND parent_id IS NULL`, [sha, emp.code])).rows[0];
  if (ex) return { id: Number(ex.id), again: true };
  let pages = 1;
  if (mime === 'application/pdf') { try { const { pageCount } = await import('../reader/pdf.js'); pages = pageCount(buf, mime); } catch { pages = 1; } }
  const id = Number((await db.query(`INSERT INTO exp_receipt(employee_code, app_user_id, file_name, mime, sha256, content, pages) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [emp.code, emp.user_id, name.slice(0, 200), mime, sha, buf, pages])).rows[0].id);
  return { id, again: false };
}

export type AiBills = (buf: Buffer, mime: string, texts: string[]) => Promise<Bill[] | null>;
/** The AI reader (setting ai_reading on and expenses.aiReading); null when off. */
export async function aiBillsReader(db: Q): Promise<AiBills | null> {
  const cfg = await expCfg(db);
  if (!cfg.aiReading) return null;
  const { aiSettings, buildContent } = await import('../reader/reader.js');
  const s = await aiSettings(db);
  if (!s.enabled || !process.env.ANTHROPIC_API_KEY) return null;
  const { callClaude } = await import('../reader/ai.js');
  const prices = ((await db.query(`SELECT value FROM setting WHERE key='ai_prices'`)).rows[0]?.value ?? {}) as Record<string, [number, number]>;
  return async (buf, mime, texts) => {
    const { content } = mime === 'application/pdf' ? buildContent(texts, buf, mime, { ...s, maxImagePages: Math.max(s.maxImagePages, 8), maxTextPages: Math.max(s.maxTextPages, 12) }, 'Record every bill in this file.')
      : { content: [{ type: 'image' as const, source: { type: 'base64' as const, media_type: mime, data: buf.toString('base64') } }, { type: 'text' as const, text: 'Record every bill in this photo.' }] };
    const r = await callClaude({ model: s.primaryModel, system: PROMPT, tool: BILLS_TOOL, content, timeoutSeconds: Math.max(s.timeoutSeconds, 90), prices, maxTokens: 6000 });
    await db.query(`INSERT INTO ai_call(model, input_tokens, output_tokens, cost_usd, seconds, result) VALUES ($1,$2,$3,$4,$5,$6)`,
      [s.primaryModel, r.inputTokens, r.outputTokens, r.costUsd, Number(r.seconds.toFixed(1)), `expense bills: ${(r.data?.bills ?? []).length}`]);
    return r.data?.bills ?? null;
  };
}

/** Reads a stored file; several bills -> one part per bill (child receipts sharing the parent's file). */
export async function readReceipt(db: Q, id: number, ai: AiBills | null): Promise<{ status: string; bills: Bill[]; parts: number[] }> {
  const r = (await db.query(`SELECT * FROM exp_receipt WHERE id=$1`, [id])).rows[0];
  if (!r || r.parent_id) throw Object.assign(new Error('Not found'), { status: 404 });
  let texts: string[] = [];
  if (r.mime === 'application/pdf') { try { const { pageTexts } = await import('../reader/pdf.js'); texts = pageTexts(r.content, r.mime); } catch { texts = []; } }
  let bills: Bill[] = []; let status = 'OFF';
  if (ai) {
    try { bills = ((await ai(r.content, r.mime, texts)) ?? []).filter(b => !b.payment_screenshot || b.total); status = bills.length ? 'READ' : 'NOT_READ'; }
    catch (e) { status = 'NOT_READ'; bills = []; await db.query(`UPDATE exp_receipt SET read_result=$2 WHERE id=$1`, [id, JSON.stringify({ error: (e as Error).message })]); }
  }
  if (!bills.length && texts.length) {
    const { textLayerFields, dkGstins } = await import('../reader/reader.js');
    const f = textLayerFields(texts, await dkGstins(db));
    if (f.seller_gstin || f.buyer_gstin) bills = [{ merchant_gstin: f.seller_gstin ?? null, dk_gstin: f.buyer_gstin ?? null }];
  }
  bills = bills.map(b => ({ ...b, merchant_gstin: b.merchant_gstin ? String(b.merchant_gstin).toUpperCase().replace(/\s/g, '') : null, dk_gstin: b.dk_gstin ? String(b.dk_gstin).toUpperCase().replace(/\s/g, '') : null,
    flags: (b.flags ?? []).map(x => String(x).toUpperCase()) }));
  await db.query(`UPDATE exp_receipt SET read_status=$2, read_result=$3 WHERE id=$1`, [id, status, JSON.stringify({ bills })]);
  const parts: number[] = [];
  if (bills.length > 1) {
    await db.query(`DELETE FROM exp_receipt WHERE parent_id=$1 AND NOT used`, [id]);
    for (const [k, b] of bills.entries()) {
      const p = b.pages?.length ? b.pages : [1];
      parts.push(Number((await db.query(`INSERT INTO exp_receipt(employee_code, app_user_id, file_name, mime, sha256, content, pages, parent_id, page_from, page_to, read_status, read_result)
                                          VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,$9,'READ',$10) RETURNING id`,
        [r.employee_code, r.app_user_id, `${r.file_name} – bill ${k + 1}`, r.mime, `${r.sha256}#${k + 1}`, p.length, id, Math.min(...p), Math.max(...p), JSON.stringify({ bills: [b] })])).rows[0].id));
    }
  }
  return { status, bills, parts };
}
