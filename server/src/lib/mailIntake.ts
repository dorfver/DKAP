// v46i (Decision Log 3.41 pts 4-6, Mitesh 02-Dec-2026): e-mail intake (D30). The invoice mailbox (UAT: aptestho@dorfketal.com,
// all locations) is read through Microsoft Graph with an app registration that may read only that mailbox (Mail.ReadWrite,
// admin consent, access policy - confirmed by IT 02-Dec 17:36). Every PDF / image attachment becomes an item of the Indexer
// queue (EM reference) and is read like an upload (QR, IRP when available, PDF text, AI). The mail is moved to "Processed",
// or to "Not an invoice" when it carries no usable attachment. A mail is never read twice (mail_intake, unique message id).
// The Dorf Ketal unit is not taken from the mailbox: the reader finds it from the DK GSTIN, else the bill-to address; when
// that is not sure, the Indexer picks it (both values shown).
import { createHash } from 'node:crypto';
import type { Q } from '../db.js';
import { config } from '../config.js';

export type IntakeCfg = { enabled: boolean; everyMinutes: number; processedFolder: string; notInvoiceFolder: string; maxPerRun: number; secretExpires?: string | null };
export async function intakeCfg(db: Q): Promise<IntakeCfg> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='mail_intake'`)).rows[0]?.value ?? {};
  return { enabled: !!v.enabled, everyMinutes: Math.max(1, Number(v.everyMinutes ?? 5)), processedFolder: String(v.processedFolder ?? 'Processed'),
    notInvoiceFolder: String(v.notInvoiceFolder ?? 'Not an invoice'), maxPerRun: Math.min(100, Math.max(1, Number(v.maxPerRun ?? 25))), secretExpires: v.secretExpires ?? null };
}
export const graphConfigured = () => !!(config.graph.tenantId && config.graph.clientId && config.graph.clientSecret && config.graph.mailbox);

const OK_TYPES: Record<string, string> = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png' };
/** The attachments that can be invoices: PDF / JPG / PNG files, not inline images (logos and signatures in the mail body). */
export function usableAttachments(list: any[], maxMb = 20): { name: string; mime: string; bytes: Buffer }[] {
  const out: { name: string; mime: string; bytes: Buffer }[] = [];
  for (const a of list ?? []) {
    if (a?.['@odata.type'] && a['@odata.type'] !== '#microsoft.graph.fileAttachment') continue;
    const ext = String(a?.name ?? '').toLowerCase().split('.').pop() ?? '';
    const mime = OK_TYPES[ext]; if (!mime || !a.contentBytes) continue;
    if (a.isInline && mime !== 'application/pdf') continue;
    const bytes = Buffer.from(String(a.contentBytes), 'base64');
    if (!bytes.length || bytes.length > maxMb * 1024 * 1024) continue;
    if (mime !== 'application/pdf' && bytes.length < 20 * 1024) continue;   // small images: logos, icons
    out.push({ name: String(a.name), mime, bytes });
  }
  return out;
}

type Fetch = typeof fetch;
async function token(f: Fetch): Promise<string> {
  const g = config.graph;
  const r = await f(`https://login.microsoftonline.com/${encodeURIComponent(g.tenantId)}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(30_000),
    body: new URLSearchParams({ client_id: g.clientId, client_secret: g.clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }).toString(),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Microsoft sign-in failed (${r.status}): ${String(j.error_description ?? j.error ?? 'no token').split('\n')[0].slice(0, 200)}`);
  return j.access_token;
}
function graph(f: Fetch, tok: string) {
  const base = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.graph.mailbox)}`;
  return async (path: string, init: { method?: string; body?: any } = {}) => {
    const r = await f(`${base}${path}`, { method: init.method ?? 'GET', signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', prefer: 'IdType="ImmutableId"' }, body: init.body ? JSON.stringify(init.body) : undefined });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Mailbox ${init.method ?? 'GET'} ${path.split('?')[0]} failed (${r.status}): ${String(j?.error?.message ?? 'error').slice(0, 200)}`);
    return j;
  };
}
async function folderId(g: ReturnType<typeof graph>, name: string): Promise<string> {
  const found = await g(`/mailFolders?$filter=${encodeURIComponent(`displayName eq '${name.replace(/'/g, "''")}'`)}&$select=id,displayName`);
  if (found.value?.[0]?.id) return found.value[0].id;
  return (await g('/mailFolders', { method: 'POST', body: { displayName: name } })).id;
}

/** One run: new mails of the Inbox, oldest first, up to maxPerRun. Returns what was done. fetchImpl lets the tests stand in for Microsoft. */
export async function intakeRun(db: Q, fetchImpl?: Fetch): Promise<{ mails: number; items: number; skipped: number }> {
  const cfg = await intakeCfg(db);
  if (!cfg.enabled || !graphConfigured()) return { mails: 0, items: 0, skipped: 0 };
  const f = fetchImpl ?? fetch;
  const run = Number((await db.query(`INSERT INTO mail_intake_run DEFAULT VALUES RETURNING id`)).rows[0].id);
  let mails = 0, items = 0, skipped = 0;
  try {
    const g = graph(f, await token(f));
    const list = await g(`/mailFolders/inbox/messages?$top=${cfg.maxPerRun}&$orderby=receivedDateTime asc&$select=id,internetMessageId,subject,from,receivedDateTime,hasAttachments`);
    const maxMb = Number((await db.query(`SELECT value FROM setting WHERE key='supplier_doc_max_mb'`)).rows[0]?.value ?? 20) || 20;
    let processed: string | null = null, notInv: string | null = null;
    for (const m of list.value ?? []) {
      const key = String(m.internetMessageId || m.id);
      if ((await db.query(`SELECT 1 FROM mail_intake WHERE mailbox=$1 AND message_id=$2`, [config.graph.mailbox, key])).rowCount) {
        skipped++;   // read before but still in the Inbox (the move failed last time): move it now
        try { processed ??= await folderId(g, cfg.processedFolder); await g(`/messages/${encodeURIComponent(m.id)}/move`, { method: 'POST', body: { destinationId: processed } }); } catch { /* next run */ }
        continue;
      }
      const from = m.from?.emailAddress?.address ?? null;
      let atts: { name: string; mime: string; bytes: Buffer }[] = []; let raw = 0;
      try {
        if (m.hasAttachments !== false) { const a = await g(`/messages/${encodeURIComponent(m.id)}/attachments`); raw = (a.value ?? []).length; atts = usableAttachments(a.value ?? [], maxMb); }
      } catch (e: any) {
        await db.query(`INSERT INTO mail_intake(mailbox, message_id, received_at, mail_from, subject, attachments, status, error) VALUES ($1,$2,$3,$4,$5,0,'FAILED',$6)
                        ON CONFLICT (mailbox, message_id) DO NOTHING`, [config.graph.mailbox, key, m.receivedDateTime ?? null, from, String(m.subject ?? '').slice(0, 300), e.message.slice(0, 500)]);
        mails++; continue;
      }
      const intake = Number((await db.query(`INSERT INTO mail_intake(mailbox, message_id, received_at, mail_from, subject, attachments, items, status) VALUES ($1,$2,$3,$4,$5,$6,0,$7) RETURNING id`,
        [config.graph.mailbox, key, m.receivedDateTime ?? null, from, String(m.subject ?? '').slice(0, 300), raw, atts.length ? 'DONE' : 'NOT_INVOICE'])).rows[0].id);
      let made = 0;
      for (const a of atts) {
        const sha = createHash('sha256').update(a.bytes).digest('hex');
        // the same file already in the queue (sent twice, or also uploaded): not queued again
        if ((await db.query(`SELECT 1 FROM index_item i JOIN doc_reading r ON r.id=i.reading_id WHERE r.sha256=$1 AND i.status <> 'REJECTED' LIMIT 1`, [sha])).rowCount) continue;
        const rid = Number((await db.query(`INSERT INTO doc_reading(purpose, owner_id, file_name, mime, size_bytes, sha256, content) VALUES ('INVOICE',NULL,$1,$2,$3,$4,$5) RETURNING id`,
          [a.name, a.mime, a.bytes.length, sha, a.bytes])).rows[0].id);
        await db.query(`INSERT INTO index_item(ref, reading_id, source, mail_from, mail_subject, mail_box, org_id, created_by, intake_id)
                        VALUES ((SELECT next_ref('EM')),$1,'EMAIL',$2,$3,$4,NULL,NULL,$5)`, [rid, from, String(m.subject ?? '').slice(0, 300), config.graph.mailbox, intake]);
        made++;
      }
      await db.query(`UPDATE mail_intake SET items=$2 WHERE id=$1`, [intake, made]);
      mails++; items += made;
      try {
        if (atts.length) { processed ??= await folderId(g, cfg.processedFolder); await g(`/messages/${encodeURIComponent(m.id)}/move`, { method: 'POST', body: { destinationId: processed } }); }
        else { notInv ??= await folderId(g, cfg.notInvoiceFolder); await g(`/messages/${encodeURIComponent(m.id)}/move`, { method: 'POST', body: { destinationId: notInv } }); }
      } catch { /* moved on the next run; the mail is not read twice */ }
    }
    await db.query(`UPDATE mail_intake_run SET finished_at=now(), mails=$2, items=$3, status='OK' WHERE id=$1`, [run, mails, items]);
  } catch (e: any) {
    await db.query(`UPDATE mail_intake_run SET finished_at=now(), mails=$2, items=$3, status='FAILED', error=$4 WHERE id=$1`, [run, mails, items, String(e.message ?? e).slice(0, 500)]);
    throw e;
  }
  return { mails, items, skipped };
}

/** Admin page: the mailbox, the last runs and the mails read; warning 30 days before the Graph secret expires. */
export async function intakeStatus(db: Q) {
  const cfg = await intakeCfg(db);
  const runs = (await db.query(`SELECT id, started_at, finished_at, mails, items, status, error FROM mail_intake_run ORDER BY id DESC LIMIT 10`)).rows;
  const mails = (await db.query(`SELECT id, received_at, mail_from, subject, attachments, items, status, error, created_at FROM mail_intake ORDER BY id DESC LIMIT 50`)).rows;
  const days = cfg.secretExpires ? Math.ceil((new Date(`${cfg.secretExpires}T00:00:00Z`).getTime() - Date.now()) / 86_400_000) : null;
  return { configured: graphConfigured(), mailbox: config.graph.mailbox || null, enabled: cfg.enabled, everyMinutes: cfg.everyMinutes,
    secretExpires: cfg.secretExpires, secretDaysLeft: days, secretWarning: days != null && days <= 30, runs, mails };
}
