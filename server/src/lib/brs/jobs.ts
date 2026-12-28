// v48f BRS jobs (every minute, one server at a time): H2H inbox, statement mails, statements through the rules and Oracle,
// read-back, hourly later-entry matching, missing-statement alerts (T1). Nothing runs while Masters > Settings > brs.enabled is false.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Q } from '../../db.js';
import { oracle, oracleConfigured } from '../oracle.js';
import { brsCfg, identify, ingestFile, laterMatch, queue, readBack, toOracle, type BrsOracle } from './engine.js';
import { brsOracle } from './oracleBrs.js';

let lastLater = 0; let lastMail = 0;
let testOracle: BrsOracle | null = null;
export function setBrsOracle(o: BrsOracle | null) { testOracle = o; }
async function oraOrNull(): Promise<BrsOracle | null> { if (testOracle) return testOracle; return oracleConfigured() ? brsOracle(await oracle()) : null; }

/** H2H drop folder on the portal server (5.48: the bank-connected server pushes a second copy by SFTP). Read files move to done/. */
export async function readInbox(db: Q, dir: string): Promise<number> {
  if (!existsSync(dir)) return 0;
  const done = join(dir, 'done'); if (!existsSync(done)) mkdirSync(done, { recursive: true });
  let n = 0;
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (f.startsWith('.') || !statSync(p).isFile() || Date.now() - statSync(p).mtimeMs < 30_000) continue;   // still being written
    const r = await ingestFile(db, { channel: 'H2H', name: f, buf: readFileSync(p) });
    const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
    renameSync(p, join(done, `${stamp}_${f}`));
    n += r.statements.length;
  }
  return n;
}

/** Statement mails redirected into the portal mailbox folder (HSBC, SMBC, ICICI, DBS; 5.55zg), never the Indexer. */
export async function readMails(db: Q, folder: string): Promise<number> {
  const { config } = await import('../../config.js');
  if (!config.graph.clientId || !config.graph.mailbox) return 0;
  const { token, graph, folderId } = await import('../mailIntake.js');
  const g = graph(fetch, await token(fetch));
  const fid = await folderId(g, folder); const doneId = await folderId(g, `${folder} – read`);
  const list = await g(`/mailFolders/${encodeURIComponent(fid)}/messages?$top=25&$select=id,subject,from,receivedDateTime,hasAttachments`);
  let n = 0;
  for (const m of list.value ?? []) {
    const from = m.from?.emailAddress?.address ?? null;
    const atts = m.hasAttachments ? (await g(`/messages/${encodeURIComponent(m.id)}/attachments`)).value ?? [] : [];
    for (const a of atts) {
      if (!a.contentBytes || a.isInline) continue;
      let buf: Buffer = Buffer.from(a.contentBytes, "base64");
      if (buf.subarray(0, 4).toString('latin1') === '%PDF') buf = await unlockPdf(buf, from);   // Citi advices / protected statements: password from .env
      if (buf.subarray(0, 12).toString('latin1') === '%PORTAL-TEXT') { await citiAdvice(db, buf.toString('utf8')); continue; }
      const r = await ingestFile(db, { channel: 'EMAIL', name: String(a.name ?? 'attachment'), buf, from });
      if (r.error) await queue(db, { accountId: null, type: 'T1', title: `Statement mail from ${from ?? '?'} (${a.name}): ${r.error}`.slice(0, 300), detail: { subject: m.subject } });
      n += r.statements.length;
    }
    await g(`/messages/${encodeURIComponent(m.id)}/move`, { method: 'POST', body: { destinationId: doneId } }).catch(() => null);
  }
  return n;
}

/** Password-protected PDF attachments: the passwords come only from the server's .env (entered by Mitesh; never in chat, files,
 *  documents, screens or logs): BRS_PDF_PASSWORD_CITI, BRS_PDF_PASSWORDS_CITI_OLD (comma-separated), BRS_ATTACHMENT_PASSWORD_SMBC. */
async function unlockPdf(buf: Buffer, from: string | null): Promise<Buffer> {
  const pw = [process.env.BRS_PDF_PASSWORD_CITI, ...(process.env.BRS_PDF_PASSWORDS_CITI_OLD ?? '').split(','), process.env.BRS_ATTACHMENT_PASSWORD_SMBC].map(x => (x ?? '').trim()).filter(Boolean);
  if (!pw.length) return buf;
  try {
    const mupdf: any = await import('mupdf');
    const doc = mupdf.Document.openDocument(buf, 'application/pdf');
    if (!doc.needsPassword()) return buf;
    for (const p of pw) if (doc.authenticatePassword(p)) {
      const text = Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).toStructuredText('preserve-whitespace').asText()).join('\n');
      return Buffer.from(`%PORTAL-TEXT from ${from ?? ''}\n${text}`, 'utf8');
    }
  } catch { /* not readable: the caller queues it */ }
  return buf;
}

/** B8: Citi's export bill advice (bill number C0... and our export invoice) -> unit of the invoice in Oracle (V21), kept for the bill's
 *  charges. The address on the advice (always Mundra) is never used. An invoice not found, or two units: nothing kept (queue later). */
export async function citiAdvice(db: Q, text: string): Promise<number> {
  const bills = [...new Set(text.toUpperCase().match(/\bC0\d{3}[A-Z]\d{4}\b/g) ?? [])];
  const invs = [...new Set(text.toUpperCase().match(/\b[A-Z]{1,4}PRE\/\d{2}-\d{2}\/\d{3,5}\b|\b(?:EXP|DOM)\/\d{8}\b/g) ?? [])];
  if (!bills.length || !invs.length || !oracleConfigured()) return 0;
  const ora = await oracle();
  const orgs = new Set<number>();
  for (const i of invs) for (const r of await ora.select(`SELECT DISTINCT org_id FROM apps.xxdk_ap_portal_sales_doc_v WHERE doc_number = :n`, { n: i }).catch(() => [])) orgs.add(Number(r.org_id));
  if (orgs.size !== 1) return 0;
  const org = [...orgs][0]; let n = 0;
  for (const b of bills) n += (await db.query(`INSERT INTO brs_ref_unit(bank_ref, org_id, note) VALUES ($1,$2,$3) ON CONFLICT (bank_ref) DO NOTHING`, [b, org, `B8: Citi advice, invoice ${invs.join(', ')}`])).rowCount ?? 0;
  return n;
}

/** Statement of the previous working day not received by the account's due time (B2 alert, T1); once per account and day. */
export async function missingStatements(db: Q, now = new Date()): Promise<number> {
  const ist = new Date(now.getTime() + 330 * 60_000); const hhmm = ist.toISOString().slice(11, 16);
  const prev = new Date(ist); do { prev.setUTCDate(prev.getUTCDate() - 1); } while ([0].includes(prev.getUTCDay()));   // Sundays carry no statement for most banks
  const d = prev.toISOString().slice(0, 10);
  let n = 0;
  for (const a of (await db.query(`SELECT * FROM brs_account WHERE active AND channel IN ('H2H','EMAIL')`)).rows) {
    if (hhmm < String(a.file_due_time ?? '10:00')) continue;
    const have = (await db.query(`SELECT 1 FROM brs_statement WHERE account_id=$1 AND statement_date >= $2`, [a.id, d])).rowCount;
    if (have) continue;
    if ((await db.query(`SELECT 1 FROM brs_queue WHERE account_id=$1 AND item_type='T1' AND detail->>'missingDate'=$2`, [a.id, d])).rowCount) continue;
    await queue(db, { accountId: Number(a.id), type: 'T1', title: `${a.bank_name} ${a.account_num}: no statement for ${d} by ${a.file_due_time} (${a.channel})`, detail: { missingDate: d } });
    n++;
  }
  return n;
}

export async function brsTick(db: Q, info: (m: string) => void = () => {}): Promise<void> {
  const cfg = await brsCfg(db);
  if (!cfg.enabled) return;
  let read = 0;
  try { read += await readInbox(db, cfg.inboxDir); } catch (e) { info(`BRS inbox: ${(e as Error).message}`); }
  if (Date.now() - lastMail > 5 * 60_000) { lastMail = Date.now(); try { read += await readMails(db, cfg.mailFolder); } catch (e) { info(`BRS mails: ${(e as Error).message}`); } }
  const ora = await oraOrNull();
  for (const s of (await db.query(`SELECT id FROM brs_statement WHERE status IN ('READ') ORDER BY statement_date, id LIMIT 20`)).rows) await identify(db, ora, Number(s.id));
  if (ora) {
    // one statement per account at a time, oldest first, and only after the account's previous statement is in Oracle
    for (const s of (await db.query(`SELECT s.id FROM brs_statement s WHERE s.status='PREPARED'
                                        AND NOT EXISTS (SELECT 1 FROM brs_statement p WHERE p.account_id=s.account_id AND p.statement_date < s.statement_date AND p.status IN ('READ','PREPARED','IMPORTING','CHECK_FAILED','ERROR','LOADED'))
                                      ORDER BY s.statement_date LIMIT 10`)).rows) {
      try { await toOracle(db, ora, Number(s.id)); } catch (e) { await db.query(`UPDATE brs_statement SET status='ERROR', error=$2 WHERE id=$1`, [s.id, (e as Error).message]); }
    }
    for (const s of (await db.query(`SELECT id FROM brs_statement WHERE status='IMPORTING' OR (status='IMPORTED' AND recon_req IS NOT NULL) LIMIT 20`)).rows) {
      try { const st = await readBack(db, ora, Number(s.id)); if (st !== 'IMPORTING') await db.query(`UPDATE brs_statement SET recon_req=NULL WHERE id=$1 AND status IN ('IMPORTED','RECONCILED')`, [s.id]); } catch (e) { info(`BRS read-back ${s.id}: ${(e as Error).message}`); }
    }
    if (Date.now() - lastLater > 3_600_000) { lastLater = Date.now(); const r = await laterMatch(db, ora); if (r.matched || r.queued) info(`BRS: ${r.matched} line(s) matched to later entries, ${r.queued} to the queue`); }
  }
  await missingStatements(db);
  if (read) info(`BRS: ${read} statement(s) read`);
}
