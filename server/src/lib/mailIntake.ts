// v46i (Decision Log 3.41 pts 4-6, Mitesh 02-Dec-2026): e-mail intake (D30). The invoice mailbox (UAT: aptestho@dorfketal.com,
// all locations) is read through Microsoft Graph with an app registration that may read only that mailbox (Mail.ReadWrite,
// admin consent, access policy - confirmed by IT 02-Dec 17:36). Every PDF / image attachment becomes an item of the Indexer
// queue (EM reference) and is read like an upload (QR, IRP when available, PDF text, AI). The mail is moved to "Processed",
// or to "Not an invoice" when it carries no usable attachment. A mail is never read twice (mail_intake, unique message id).
// The Dorf Ketal unit is not taken from the mailbox: the reader finds it from the DK GSTIN, else the bill-to address; when
// that is not sure, the Indexer picks it (both values shown).
import { OTV_WORDS } from './otv.js';
import { createHash } from 'node:crypto';
import type { Q } from '../db.js';
import { config } from '../config.js';
import { customsCfg, isCustomsMail, storeFile } from './customs.js';

export type IntakeCfg = { enabled: boolean; everyMinutes: number; processedFolder: string; notInvoiceFolder: string; portalRepliesFolder: string; maxPerRun: number; secretExpires?: string | null };
export async function intakeCfg(db: Q): Promise<IntakeCfg> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='mail_intake'`)).rows[0]?.value ?? {};
  return { enabled: !!v.enabled, everyMinutes: Math.max(1, Number(v.everyMinutes ?? 5)), processedFolder: String(v.processedFolder ?? 'Processed'),
    notInvoiceFolder: String(v.notInvoiceFolder ?? 'Not an invoice'), portalRepliesFolder: String(v.portalRepliesFolder ?? 'Portal replies'), maxPerRun: Math.min(100, Math.max(1, Number(v.maxPerRun ?? 25))), secretExpires: v.secretExpires ?? null };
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

// v48c (Decision Log 4.16 point 9, Mitesh 12-Dec 12:18 "9 ok"): the portal now also SENDS from this mailbox, so replies to portal
// mails, out-of-office answers and bounces ("Undeliverable: ...", often with the original mail attached) arrive in the same Inbox.
// They are moved to "Portal replies" and never become Indexer items. A real invoice sent as a new mail is read as before.
const BOUNCE_FROM = /^(postmaster|mailer-daemon|microsoftexchange[0-9a-f]*|mail-daemon|bounce[s]?)@/i;
const AUTO_SUBJECT = /^\s*(undeliverable|undelivered mail|delivery status notification|delivery has failed|mail delivery failed|returned mail|non[- ]?delivery|automatic reply|auto[- ]?reply|autoreply|out of (the )?office|abwesenheitsnotiz)\b/i;
const REPLY_PREFIX = /^\s*((re|aw|sv|vs|antw|ref|rif|r)\s*(\[\d+\])?\s*:\s*)+/i;
const norm = (x: string) => x.replace(/\s+/g, ' ').trim().toLowerCase();
function header(m: any, name: string): string | null {
  const h = (m.internetMessageHeaders ?? []).find((x: any) => String(x?.name ?? '').toLowerCase() === name.toLowerCase());
  return h ? String(h.value ?? '') : null;
}
/** Why a mail is a portal reply / bounce / automatic answer (null = treat it as before). */
export async function portalReplyReason(db: Q, m: any): Promise<string | null> {
  const from = String(m.from?.emailAddress?.address ?? '').toLowerCase();
  const subject = String(m.subject ?? '');
  const own = [config.mail.from, config.graph.mailbox].map(x => String(x ?? '').toLowerCase()).filter(Boolean);
  if (from && own.includes(from)) return 'Sent by the portal mailbox itself';
  if (header(m, 'X-DKAP-Portal')) return 'The portal\'s own mail';
  if (from && BOUNCE_FROM.test(from)) return 'Bounce (mail could not be delivered)';
  if (header(m, 'X-MS-Exchange-Message-Is-Ndr') != null || /multipart\/report/i.test(header(m, 'Content-Type') ?? '')) return 'Bounce (mail could not be delivered)';
  const auto = header(m, 'Auto-Submitted');
  if (auto && !/^\s*no\b/i.test(auto)) return 'Automatic reply';
  if (/^\s*auto_reply\b/i.test(header(m, 'Precedence') ?? '') || header(m, 'X-Autoreply') != null || header(m, 'X-Autorespond') != null) return 'Automatic reply';
  if (AUTO_SUBJECT.test(subject)) return /undeliver|delivery|returned|non[- ]?delivery/i.test(subject) ? 'Bounce (mail could not be delivered)' : 'Automatic reply';
  if (REPLY_PREFIX.test(subject)) {
    const orig = norm(subject.replace(REPLY_PREFIX, ''));
    if (orig && (await db.query(`SELECT 1 FROM mail_outbox WHERE lower(regexp_replace(subject, '\\s+', ' ', 'g')) = $1 AND created_at > now() - interval '180 days' LIMIT 1`, [orig])).rowCount)
      return 'Reply to a portal mail';
  }
  return null;
}

type Fetch = typeof fetch;
export async function token(f: Fetch): Promise<string> {
  const g = config.graph;
  const r = await f(`https://login.microsoftonline.com/${encodeURIComponent(g.tenantId)}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(30_000),
    body: new URLSearchParams({ client_id: g.clientId, client_secret: g.clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }).toString(),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Microsoft sign-in failed (${r.status}): ${String(j.error_description ?? j.error ?? 'no token').split('\n')[0].slice(0, 200)}`);
  return j.access_token;
}
export function graph(f: Fetch, tok: string) {
  const base = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.graph.mailbox)}`;
  return async (path: string, init: { method?: string; body?: any } = {}) => {
    const r = await f(path.startsWith('https://') ? path : `${base}${path}`, { method: init.method ?? 'GET', signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', prefer: 'IdType="ImmutableId"' }, body: init.body ? JSON.stringify(init.body) : undefined });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Mailbox ${init.method ?? 'GET'} ${path.split('?')[0]} failed (${r.status}): ${String(j?.error?.message ?? 'error').slice(0, 200)}`);
    return j;
  };
}
export async function folderId(g: ReturnType<typeof graph>, name: string): Promise<string> {
  const found = await g(`/mailFolders?$filter=${encodeURIComponent(`displayName eq '${name.replace(/'/g, "''")}'`)}&$select=id,displayName`);
  if (found.value?.[0]?.id) return found.value[0].id;
  return (await g('/mailFolders', { method: 'POST', body: { displayName: name } })).id;
}

/** One run: new mails of the Inbox, oldest first, up to maxPerRun. Returns what was done. fetchImpl lets the tests stand in for Microsoft. */
export async function intakeRun(db: Q, fetchImpl?: Fetch): Promise<{ mails: number; items: number; skipped: number; customs: number; replies: number }> {
  const cfg = await intakeCfg(db);
  if (!cfg.enabled || !graphConfigured()) return { mails: 0, items: 0, skipped: 0, customs: 0, replies: 0 };
  const f = fetchImpl ?? fetch;
  const run = Number((await db.query(`INSERT INTO mail_intake_run DEFAULT VALUES RETURNING id`)).rows[0].id);
  let mails = 0, items = 0, skipped = 0, customs = 0, replies = 0;
  try {
    const g = graph(f, await token(f));
    const list = await g(`/mailFolders/inbox/messages?$top=${cfg.maxPerRun}&$orderby=receivedDateTime asc&$select=id,internetMessageId,subject,from,receivedDateTime,hasAttachments,internetMessageHeaders,body`);
    const maxMb = Number((await db.query(`SELECT value FROM setting WHERE key='supplier_doc_max_mb'`)).rows[0]?.value ?? 20) || 20;
    let processed: string | null = null, notInv: string | null = null, customsFolder: string | null = null, repliesFolder: string | null = null;
    let ccfg: Awaited<ReturnType<typeof customsCfg>> | undefined;
    for (const m of list.value ?? []) {
      const key = String(m.internetMessageId || m.id);
      if ((await db.query(`SELECT 1 FROM mail_intake WHERE mailbox=$1 AND message_id=$2`, [config.graph.mailbox, key])).rowCount) {
        skipped++;   // read before but still in the Inbox (the move failed last time): move it now
        try { processed ??= await folderId(g, cfg.processedFolder); await g(`/messages/${encodeURIComponent(m.id)}/move`, { method: 'POST', body: { destinationId: processed } }); } catch { /* next run */ }
        continue;
      }
      const from = m.from?.emailAddress?.address ?? null;
      // v48b (Decision Log 4.12): ICEGATE Bill of Entry / Shipping Bill copies go to the customs master, not to the Indexer
      ccfg ??= await customsCfg(db);
      if (isCustomsMail(ccfg, from, m.subject)) {
        let n = 0, raw2 = 0, err: string | null = null;
        try {
          const a = await g(`/messages/${encodeURIComponent(m.id)}/attachments`); raw2 = (a.value ?? []).length;
          for (const x of usableAttachments(a.value ?? [], maxMb).filter(x => x.mime === 'application/pdf')) {
            await storeFile(db, { name: x.name, bytes: x.bytes, source: 'EMAIL', mailFrom: from, mailSubject: m.subject ?? null, mailId: key, receivedAt: m.receivedDateTime ?? null });
            n++;
          }
        } catch (e: any) { err = String(e.message ?? e).slice(0, 500); }
        await db.query(`INSERT INTO mail_intake(mailbox, message_id, received_at, mail_from, subject, attachments, items, status, error) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
                        ON CONFLICT (mailbox, message_id) DO NOTHING`, [config.graph.mailbox, key, m.receivedDateTime ?? null, from, String(m.subject ?? '').slice(0, 300), raw2, n, err ? 'FAILED' : 'CUSTOMS', err]);
        mails++; customs += n;
        if (!err) try { customsFolder ??= await folderId(g, ccfg.processedFolder); await g(`/messages/${encodeURIComponent(m.id)}/move`, { method: 'POST', body: { destinationId: customsFolder } }); } catch { /* next run */ }
        continue;
      }
      // v48c (4.16 point 9): replies to portal mails, automatic answers and bounces - "Portal replies", never the Indexer
      const why = await portalReplyReason(db, m);
      if (why) {
        await db.query(`INSERT INTO mail_intake(mailbox, message_id, received_at, mail_from, subject, attachments, items, status, reason) VALUES ($1,$2,$3,$4,$5,0,0,'PORTAL_REPLY',$6)
                        ON CONFLICT (mailbox, message_id) DO NOTHING`, [config.graph.mailbox, key, m.receivedDateTime ?? null, from, String(m.subject ?? '').slice(0, 300), why]);
        mails++; replies++;
        try { repliesFolder ??= await folderId(g, cfg.portalRepliesFolder); await g(`/messages/${encodeURIComponent(m.id)}/move`, { method: 'POST', body: { destinationId: repliesFolder } }); } catch { /* next run */ }
        continue;
      }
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
      // v48f (tracker row 9): "One Time Vendor" in the mail body marks the item(s); the mail text is kept for the approval in the chain.
      // A one-time request without an attachment becomes one item with the mail text as its document.
      const bodyText = htmlToText(String(m.body?.content ?? '')).slice(0, 100_000);
      const otv = OTV_WORDS.test(bodyText) || OTV_WORDS.test(String(m.subject ?? ''));
      if (otv && !atts.length) atts = [{ name: `Mail ${String(m.subject ?? '').replace(/[^\w .-]+/g, '').slice(0, 60) || 'request'}.txt`, mime: 'text/plain',
        bytes: Buffer.from(`From: ${from ?? ''}\nSubject: ${m.subject ?? ''}\nReceived: ${m.receivedDateTime ?? ''}\n\n${bodyText}`, 'utf8') }];
      for (const a of atts) {
        const sha = createHash('sha256').update(a.bytes).digest('hex');
        // the same file already in the queue (sent twice, or also uploaded): not queued again
        if ((await db.query(`SELECT 1 FROM index_item i JOIN doc_reading r ON r.id=i.reading_id WHERE r.sha256=$1 AND i.status <> 'REJECTED' LIMIT 1`, [sha])).rowCount) continue;
        const rid = Number((await db.query(`INSERT INTO doc_reading(purpose, owner_id, file_name, mime, size_bytes, sha256, content) VALUES ('INVOICE',NULL,$1,$2,$3,$4,$5) RETURNING id`,
          [a.name, a.mime, a.bytes.length, sha, a.bytes])).rows[0].id);
        await db.query(`INSERT INTO index_item(ref, reading_id, source, mail_from, mail_subject, mail_box, org_id, created_by, intake_id, otv, otv_by, mail_body)
                        VALUES ((SELECT next_ref('EM')),$1,'EMAIL',$2,$3,$4,NULL,NULL,$5,$6,$7,$8)`, [rid, from, String(m.subject ?? '').slice(0, 300), config.graph.mailbox, intake,
          otv, otv ? 'MAIL' : null, otv ? bodyText : null]);
        if (a.mime === 'text/plain') await db.query(`UPDATE doc_reading SET status='DONE', result='{}'::jsonb WHERE id=$1`, [rid]);   // nothing to read: the Indexer types it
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
  return { mails, items, skipped, customs, replies };
}

/** Admin page: the mailbox, the last runs and the mails read; warning 30 days before the Graph secret expires. */
export async function intakeStatus(db: Q) {
  const cfg = await intakeCfg(db);
  const runs = (await db.query(`SELECT id, started_at, finished_at, mails, items, status, error FROM mail_intake_run ORDER BY id DESC LIMIT 10`)).rows;
  const mails = (await db.query(`SELECT id, received_at, mail_from, subject, attachments, items, status, error, reason, created_at FROM mail_intake ORDER BY id DESC LIMIT 50`)).rows;
  const days = cfg.secretExpires ? Math.ceil((new Date(`${cfg.secretExpires}T00:00:00Z`).getTime() - Date.now()) / 86_400_000) : null;
  return { configured: graphConfigured(), mailbox: config.graph.mailbox || null, enabled: cfg.enabled, everyMinutes: cfg.everyMinutes,
    secretExpires: cfg.secretExpires, secretDaysLeft: days, secretWarning: days != null && days <= 30, runs, mails,
    // v48c (4.16): the same app and secret send the portal's e-mail
    sending: { configured: !!(config.graph.tenantId && config.graph.clientId && config.graph.clientSecret && config.mail.from), from: config.mail.from || null, logOnly: config.logMailInsteadOfSend },
    portalRepliesFolder: cfg.portalRepliesFolder };
}

/** Plain text of an HTML mail body (line breaks kept), for the one-time vendor approval in the chain. */
export function htmlToText(h: string): string {
  if (!/<[a-z][\s\S]*>/i.test(h)) return h;
  return h.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, '\n\n').trim();
}
