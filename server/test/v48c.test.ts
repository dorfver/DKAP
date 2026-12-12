// v48c (Decision Log 4.16, Mitesh 12-Dec-2026 12:18 "finalized"): portal e-mail through Microsoft Graph as the portal mailbox
// (no SMTP), copy in Sent Items, large attachments by upload session; the intake moves replies / automatic answers / bounces
// to "Portal replies" and never to the Indexer (point 9).
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { freshApp } from './helpers.js';
import { graphSend, setGraphMailFetch, SIMPLE_LIMIT, tokenRoles } from '../src/lib/graphMail.js';
import { sendMail } from '../src/lib/mail.js';
import { intakeRun, intakeStatus, portalReplyReason } from '../src/lib/mailIntake.js';

let app: FastifyInstance;
const MAILBOX = 'aptestho@dorfketal.com';
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); });
afterEach(() => {
  setGraphMailFetch(null);
  Object.assign(config.graph, { tenantId: '', clientId: '', clientSecret: '', mailbox: '' });
  config.mail.from = ''; config.logMailInsteadOfSend = true;
});
const setUp = () => { Object.assign(config.graph, { tenantId: 't-1', clientId: 'c-1', clientSecret: 'secret', mailbox: MAILBOX }); config.mail.from = MAILBOX; };
const ok = (b: any, status = 200) => new Response(b === null ? null : JSON.stringify(b), { status });

describe('v48c sending through Microsoft Graph', () => {
  it('one sendMail call as the portal mailbox: copy in Sent Items, portal header, several recipients, attachment; token reused', async () => {
    setUp();
    const calls: { url: string; init: any }[] = []; let tokens = 0;
    setGraphMailFetch((async (u: any, init: any = {}) => {
      const url = String(u); calls.push({ url, init });
      if (url.includes('/oauth2/v2.0/token')) { tokens++; expect(String(init.body)).toContain('client_credentials'); return ok({ access_token: 'tok', expires_in: 3600 }); }
      expect(init.headers.authorization).toBe('Bearer tok');
      if (url === `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(MAILBOX)}/sendMail`) return ok(null, 202);
      throw new Error('unexpected ' + url);
    }) as any);
    await graphSend('a@dorfketal.com; b@supplier.example', 'PO 1 copy', 'Body text', [{ filename: 'PO1.pdf', content: Buffer.from('%PDF-1.4 x'), contentType: 'application/pdf' }], 41);
    await graphSend('a@dorfketal.com', 'Second', 'Body');
    expect(tokens).toBe(1);                                                    // signed in once
    const b = JSON.parse(calls.find(c => c.url.endsWith('/sendMail'))!.init.body);
    expect(b.saveToSentItems).toBe(true);
    expect(b.message.toRecipients.map((r: any) => r.emailAddress.address)).toEqual(['a@dorfketal.com', 'b@supplier.example']);
    expect(b.message.body).toEqual({ contentType: 'Text', content: 'Body text' });
    expect(b.message.internetMessageHeaders).toEqual([{ name: 'X-DKAP-Portal', value: 'outbox-41' }]);
    expect(b.message.attachments[0]).toMatchObject({ '@odata.type': '#microsoft.graph.fileAttachment', name: 'PO1.pdf', contentType: 'application/pdf', contentBytes: Buffer.from('%PDF-1.4 x').toString('base64') });
  });

  it('over 3 MB of attachments: draft, small file attached, large file by upload session in chunks (no Authorization header), then send', async () => {
    setUp();
    const big = Buffer.alloc(SIMPLE_LIMIT + 1_500_000, 7), small = Buffer.from('%PDF small');
    const seen: string[] = []; const ranges: string[] = []; let uploaded = 0;
    setGraphMailFetch((async (u: any, init: any = {}) => {
      const url = String(u); const m = init.method ?? 'GET';
      if (url.includes('/oauth2/v2.0/token')) return ok({ access_token: 'tok', expires_in: 3600 });
      if (url.startsWith('https://upload.example/')) {
        expect(init.headers.authorization).toBeUndefined();
        ranges.push(init.headers['content-range']); uploaded += (init.body as Uint8Array).length; return ok({}, 200);
      }
      seen.push(`${m} ${url.replace(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(MAILBOX)}`, '')}`);
      if (url.endsWith('/messages') && m === 'POST') { expect(JSON.parse(init.body).attachments).toBeUndefined(); return ok({ id: 'D1' }); }
      if (url.endsWith('/messages/D1/attachments') && m === 'POST') { expect(JSON.parse(init.body).name).toBe('note.pdf'); return ok({ id: 'A1' }); }
      if (url.endsWith('/attachments/createUploadSession')) { expect(JSON.parse(init.body).AttachmentItem).toMatchObject({ attachmentType: 'file', name: 'big.pdf', size: big.length }); return ok({ uploadUrl: 'https://upload.example/s1' }); }
      if (url.endsWith('/messages/D1/send')) return ok(null, 202);
      throw new Error('unexpected ' + url);
    }) as any);
    await graphSend('a@dorfketal.com', 'Big PO copy', 'x', [{ filename: 'note.pdf', content: small }, { filename: 'big.pdf', content: big, contentType: 'application/pdf' }], 7);
    expect(seen).toEqual(['POST /messages', 'POST /messages/D1/attachments', 'POST /messages/D1/attachments/createUploadSession', 'POST /messages/D1/send']);
    expect(uploaded).toBe(big.length);
    expect(ranges[0]).toBe(`bytes 0-${320 * 1024 * 9 - 1}/${big.length}`);
    expect(ranges[ranges.length - 1]).toMatch(new RegExp(`-${big.length - 1}/${big.length}$`));
  });

  it('sendMail: outside PROD only to mail_allow_to (BLOCKED otherwise); SENT through Graph; a refusal is FAILED with the reason', async () => {
    setUp(); config.logMailInsteadOfSend = false;
    await pool.query(`UPDATE setting SET value='["mitesh.test@dorfketal.com"]'::jsonb WHERE key='mail_allow_to'`);
    let refuse = false; let sent = 0;
    setGraphMailFetch((async (u: any) => {
      const url = String(u);
      if (url.includes('/oauth2/v2.0/token')) return ok({ access_token: 'tok', expires_in: 3600 });
      if (url.endsWith('/sendMail')) { if (refuse) return ok({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }, 403); sent++; return ok(null, 202); }
      throw new Error('unexpected ' + url);
    }) as any);
    await sendMail(pool, 'someone@supplier.example', 'Not on the list', 'x');
    await sendMail(pool, 'mitesh.test@dorfketal.com', 'Your AP Portal login code', '123456', true);
    refuse = true;
    await expect(sendMail(pool, 'mitesh.test@dorfketal.com', 'Refused', 'x')).rejects.toThrow('Mail could not be sent');
    const rows = (await pool.query(`SELECT subject, status, body, error FROM mail_outbox ORDER BY id DESC LIMIT 3`)).rows.reverse();
    expect(rows.map(r => r.status)).toEqual(['BLOCKED', 'SENT', 'FAILED']);
    expect(sent).toBe(1);
    expect(rows[1].body).toBe('[content not stored]');                        // login codes are never kept
    expect(rows[2].error).toMatch(/403 ErrorAccessDenied.*may not send as this mailbox/);
  });

  it('nothing set up (or MAIL_LOG_ONLY=true): the mail is only LOGGED; the token check reads the permissions', async () => {
    config.logMailInsteadOfSend = false;                                       // Graph not configured
    await sendMail(pool, 'mitesh.test@dorfketal.com', 'No Graph yet', 'x');
    expect((await pool.query(`SELECT status FROM mail_outbox ORDER BY id DESC LIMIT 1`)).rows[0].status).toBe('LOGGED');
    const fake = `h.${Buffer.from(JSON.stringify({ roles: ['Mail.ReadWrite', 'Mail.Send'] })).toString('base64url')}.s`;
    expect(tokenRoles(fake)).toEqual(['Mail.ReadWrite', 'Mail.Send']);
  });
});

describe('v48c point 9: replies, automatic answers and bounces in the portal mailbox', () => {
  it('recognises each kind; a new invoice mail (also "RE:" of a subject the portal never sent) is read as before', async () => {
    setUp();
    await pool.query(`INSERT INTO mail_outbox(to_address, subject, body) VALUES ('bills@acme.example', 'Dorf Ketal: INV-77 rejected', 'x')`);
    const m = (from: string, subject: string, headers: { name: string; value: string }[] = []) => ({ from: { emailAddress: { address: from } }, subject, internetMessageHeaders: headers });
    expect(await portalReplyReason(pool, m('postmaster@acme.example', 'Delivery failure', []))).toMatch(/Bounce/);
    expect(await portalReplyReason(pool, m('MicrosoftExchange329e71ec88ae4615bbc36ab6ce41109e@dorfketal.com', 'Undeliverable: x'))).toMatch(/Bounce/);
    expect(await portalReplyReason(pool, m('x@acme.example', 'Undeliverable: Your invoice was approved'))).toMatch(/Bounce/);
    expect(await portalReplyReason(pool, m('x@acme.example', 'Leave', [{ name: 'Auto-Submitted', value: 'auto-replied' }]))).toBe('Automatic reply');
    expect(await portalReplyReason(pool, m('x@acme.example', 'Automatic reply: Dorf Ketal advance'))).toBe('Automatic reply');
    expect(await portalReplyReason(pool, m('x@acme.example', 'RE:  re: Dorf Ketal:   INV-77 rejected'))).toBe('Reply to a portal mail');
    expect(await portalReplyReason(pool, m(MAILBOX, 'Anything'))).toBe('Sent by the portal mailbox itself');
    expect(await portalReplyReason(pool, m('x@acme.example', 'Copy', [{ name: 'X-DKAP-Portal', value: 'outbox-5' }]))).toBe("The portal's own mail");
    expect(await portalReplyReason(pool, m('x@acme.example', 'Invoice INV-78', [{ name: 'Auto-Submitted', value: 'no' }]))).toBeNull();
    expect(await portalReplyReason(pool, m('x@acme.example', 'RE: Invoice INV-78 for October'))).toBeNull();
  });

  it('intake run: replies / bounces go to "Portal replies" (no Indexer item, reason kept), the invoice to the queue', async () => {
    setUp();
    await pool.query(`UPDATE setting SET value = value || '{"enabled":true}'::jsonb WHERE key='mail_intake'`);
    expect((await pool.query(`SELECT value->>'portalRepliesFolder' AS f FROM setting WHERE key='mail_intake'`)).rows[0].f).toBe('Portal replies');   // migration 059
    const pdf = Buffer.from('%PDF-1.4 v48c invoice ' + Date.now()).toString('base64');
    const moved: string[] = [];
    const f: typeof fetch = (async (u: any, init: any = {}) => {
      const url = String(u);
      if (url.includes('/oauth2/v2.0/token')) return ok({ access_token: 'tok' });
      if (url.includes('/mailFolders/inbox/messages')) { expect(url).toContain('internetMessageHeaders'); return ok({ value: [
        { id: 'r1', internetMessageId: '<r1@x>', subject: 'Undeliverable: Dorf Ketal: INV-77 rejected', from: { emailAddress: { address: 'postmaster@acme.example' } }, hasAttachments: true },
        { id: 'r2', internetMessageId: '<r2@x>', subject: 'Out of office', from: { emailAddress: { address: 'a@acme.example' } }, hasAttachments: false, internetMessageHeaders: [{ name: 'Auto-Submitted', value: 'auto-replied' }] },
        { id: 'r3', internetMessageId: '<r3@x>', subject: 'Re: Dorf Ketal: INV-77 rejected', from: { emailAddress: { address: 'bills@acme.example' } }, hasAttachments: true },
        { id: 'i1', internetMessageId: '<i1@x>', subject: 'Invoice INV-79', from: { emailAddress: { address: 'bills@acme.example' } }, hasAttachments: true }] }); }
      if (url.endsWith('/messages/i1/attachments')) return ok({ value: [{ '@odata.type': '#microsoft.graph.fileAttachment', name: 'INV-79.pdf', contentBytes: pdf }] });
      if (url.match(/\/messages\/r\d\/attachments$/)) throw new Error('a reply must not be opened');
      if (url.includes('/mailFolders?$filter')) return ok({ value: [] });
      if (url.endsWith('/mailFolders') && init.method === 'POST') return ok({ id: `F-${JSON.parse(init.body).displayName}` });
      if (url.includes('/move')) { moved.push(`${url.split('/messages/')[1].split('/')[0]}>${JSON.parse(init.body).destinationId}`); return ok({}); }
      throw new Error('unexpected ' + url);
    }) as any;
    const r = await intakeRun(pool, f);
    expect(r).toEqual({ mails: 4, items: 1, skipped: 0, customs: 0, replies: 3 });
    expect(moved).toEqual(['r1>F-Portal replies', 'r2>F-Portal replies', 'r3>F-Portal replies', 'i1>F-Processed']);
    const rows = (await pool.query(`SELECT message_id, status, reason, items FROM mail_intake WHERE message_id LIKE '<r%' OR message_id='<i1@x>' ORDER BY id`)).rows;
    expect(rows.map(x => [x.message_id, x.status, x.reason])).toEqual([
      ['<r1@x>', 'PORTAL_REPLY', 'Bounce (mail could not be delivered)'], ['<r2@x>', 'PORTAL_REPLY', 'Automatic reply'],
      ['<r3@x>', 'PORTAL_REPLY', 'Reply to a portal mail'], ['<i1@x>', 'DONE', null]]);
    expect((await pool.query(`SELECT count(*)::int n FROM index_item WHERE mail_subject LIKE '%INV-77%'`)).rows[0].n).toBe(0);
    const st = await intakeStatus(pool);
    expect(st.sending).toEqual({ configured: true, from: MAILBOX, logOnly: true });
    expect(st.portalRepliesFolder).toBe('Portal replies');
  });
});
