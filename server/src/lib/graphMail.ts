// v48c (Decision Log 4.16, Mitesh 12-Dec-2026 12:03 "instead of SMTP, we will use API based authentication", 12:11 "we will use
// aptestho@dorfketal.com for sending", 12:18 "finalized"): the portal's e-mail goes out through Microsoft Graph, not an SMTP relay.
//  - Same app registration as the invoice mailbox (GRAPH_TENANT_ID / GRAPH_CLIENT_ID / GRAPH_CLIENT_SECRET; UAT app AP-Portal-UAT holds
//    Mail.ReadWrite + Mail.Send, checked 12-Dec 12:12). IT limits the app to the portal mailbox (Exchange application access policy).
//  - Sender MAIL_FROM (empty = INTAKE_MAILBOX). A copy is kept in the sender's Sent Items (point 4: audit evidence outside the portal).
//  - Up to 3 MB of attachments: one sendMail call. Larger (a big PO copy PDF): a draft, each large file through an upload session
//    (outlook.office.com, opened from UAT 12-Dec), then send - the draft route also leaves the copy in Sent Items.
//  - Every mail carries the header X-DKAP-Portal (outbox id), so the intake can tell the portal's own mails (point 9).
// Endpoints: login.microsoftonline.com, graph.microsoft.com, outlook.office.com - all HTTPS 443 outbound.
import { config } from '../config.js';

type Fetch = typeof fetch;
let fetchImpl: Fetch | null = null;
/** Tests stand in for Microsoft with this. */
export function setGraphMailFetch(f: Fetch | null) { fetchImpl = f; cached = null; }
const ff = (): Fetch => fetchImpl ?? fetch;

export const SIMPLE_LIMIT = 3 * 1024 * 1024;          // total attachment bytes sent in one sendMail call
const CHUNK = 320 * 1024 * 9;                          // upload session chunk: a multiple of 320 KiB, under 4 MB
export const PORTAL_HEADER = 'X-DKAP-Portal';

export const mailSendConfigured = () => !!(config.graph.tenantId && config.graph.clientId && config.graph.clientSecret && config.mail.from);

let cached: { token: string; until: number } | null = null;
/** Microsoft sign-in (client credentials); the token is reused until 5 minutes before it expires. */
export async function sendToken(force = false): Promise<string> {
  if (!force && cached && cached.until > Date.now()) return cached.token;
  const g = config.graph;
  const r = await ff()(`https://login.microsoftonline.com/${encodeURIComponent(g.tenantId)}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(30_000),
    body: new URLSearchParams({ client_id: g.clientId, client_secret: g.clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }).toString(),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Microsoft sign-in failed (${r.status}): ${String(j.error_description ?? j.error ?? 'no token').split('\n')[0].slice(0, 200)}`);
  cached = { token: j.access_token, until: Date.now() + Math.max(60, Number(j.expires_in ?? 3600) - 300) * 1000 };
  return j.access_token;
}

/** The application permissions in the token (e.g. Mail.ReadWrite, Mail.Send) - for the mail check. */
export function tokenRoles(tok: string): string[] {
  try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()).roles ?? []; } catch { return []; }
}

async function call(tok: string, url: string, method: string, body?: any, okEmpty = false): Promise<any> {
  const r = await ff()(url, { method, signal: AbortSignal.timeout(60_000),
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text().catch(() => '');
  let j: any = {}; try { j = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  if (!r.ok) {
    const code = String(j?.error?.code ?? ''), msg = String(j?.error?.message ?? text ?? 'error').slice(0, 200);
    // the usual causes, in words AP and IT can act on
    const hint = r.status === 401 ? ' – the app could not sign in (secret expired or wrong)'
      : r.status === 403 || code === 'ErrorAccessDenied' ? ' – the app may not send as this mailbox (Mail.Send / access policy, IT)'
      : r.status === 404 || code === 'ErrorInvalidUser' || code === 'MailboxNotEnabledForRESTAPI' ? ' – the sender mailbox was not found (MAIL_FROM)'
      : r.status === 429 ? ' – Microsoft asks to slow down; try again in a minute' : '';
    throw new Error(`Microsoft Graph ${method} ${new URL(url).pathname.split('/').slice(-1)[0]} failed (${r.status}${code ? ' ' + code : ''}): ${msg}${hint}`);
  }
  return okEmpty ? {} : j;
}

export type GraphAttachment = { filename: string; content: Buffer; contentType?: string };

/** Sends one mail as config.mail.from. `to` may hold several addresses separated by , or ;. */
export async function graphSend(to: string, subject: string, text: string, attachments: GraphAttachment[] = [], outboxId?: number | string): Promise<void> {
  const from = config.mail.from;
  const tok = await sendToken();
  const base = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(from)}`;
  const recipients = String(to).split(/[,;]/).map(x => x.trim()).filter(Boolean).map(address => ({ emailAddress: { address } }));
  if (!recipients.length) throw new Error('No recipient');
  const message: any = {
    subject, body: { contentType: 'Text', content: text }, toRecipients: recipients,
    internetMessageHeaders: [{ name: PORTAL_HEADER, value: `outbox-${outboxId ?? 'check'}` }],
  };
  const file = (a: GraphAttachment) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: a.filename, contentType: a.contentType ?? 'application/octet-stream', contentBytes: a.content.toString('base64') });
  const total = attachments.reduce((s, a) => s + a.content.length, 0);
  if (total <= SIMPLE_LIMIT) {
    if (attachments.length) message.attachments = attachments.map(file);
    await call(tok, `${base}/sendMail`, 'POST', { message, saveToSentItems: true }, true);
    return;
  }
  // large attachments: draft -> attachments (small ones directly, large ones by upload session) -> send
  const draft = await call(tok, `${base}/messages`, 'POST', message);
  const mid = encodeURIComponent(draft.id);
  try {
    for (const a of attachments) {
      if (a.content.length < SIMPLE_LIMIT) { await call(tok, `${base}/messages/${mid}/attachments`, 'POST', file(a)); continue; }
      const s = await call(tok, `${base}/messages/${mid}/attachments/createUploadSession`, 'POST',
        { AttachmentItem: { attachmentType: 'file', name: a.filename, size: a.content.length, contentType: a.contentType ?? 'application/octet-stream' } });
      for (let at = 0; at < a.content.length; at += CHUNK) {
        const part = a.content.subarray(at, Math.min(at + CHUNK, a.content.length));
        // the upload URL carries its own permission: no Authorization header
        const r = await ff()(s.uploadUrl, { method: 'PUT', signal: AbortSignal.timeout(120_000), body: new Uint8Array(part),
          headers: { 'content-type': 'application/octet-stream', 'content-range': `bytes ${at}-${at + part.length - 1}/${a.content.length}` } });
        if (!r.ok) throw new Error(`Microsoft Graph upload of ${a.filename} failed (${r.status})`);
      }
    }
    await call(tok, `${base}/messages/${mid}/send`, 'POST', undefined, true);
  } catch (e) {
    await call(tok, `${base}/messages/${mid}`, 'DELETE', undefined, true).catch(() => { /* the draft stays in Drafts; harmless */ });
    throw e;
  }
}
