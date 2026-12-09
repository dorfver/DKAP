// v46j (Mitesh 03-Dec 01:38, Decision Log 3.44 point 8): an e-mail saved as a file (.eml from any mail program, .msg from
// Outlook) can be uploaded on the Indexer queue under "Came by: E-mail". The sender and subject are taken from the mail and
// every PDF / JPG / PNG attachment becomes its own Indexer item - the same rule as the invoice mailbox (usableAttachments).
import { simpleParser } from 'mailparser';
import * as MsgMod from '@kenjiuno/msgreader';
// the package is CommonJS: under Node ESM the class sits on default.default
const MsgReader: any = (MsgMod as any).default?.default ?? (MsgMod as any).default;
import { usableAttachments } from './mailIntake.js';

export type MailFile = { from: string | null; subject: string | null; attachments: { name: string; mime: string; bytes: Buffer }[] };

export const isMailFile = (name: string) => /\.(eml|msg)$/i.test(name);

export async function readMailFile(name: string, buf: Buffer): Promise<MailFile> {
  if (/\.msg$/i.test(name)) {
    const r = new MsgReader(buf);
    const info = r.getFileData();
    if (info?.error) throw Object.assign(new Error('This .msg file could not be read'), { statusCode: 400 });
    const list = (info.attachments ?? []).map((a: any) => {
      const att = r.getAttachment(a);
      return { name: att?.fileName ?? a.fileName ?? a.name, contentBytes: Buffer.from(att?.content ?? []).toString('base64'), isInline: !!a.attachmentHidden };
    });
    return { from: info.senderSmtpAddress ?? info.senderEmail ?? null, subject: info.subject ?? null, attachments: usableAttachments(list) };
  }
  const m = await simpleParser(buf);
  const list = (m.attachments ?? []).map(a => ({ name: a.filename ?? '', contentBytes: a.content.toString('base64'), isInline: a.contentDisposition === 'inline' && !!a.related }));
  const from = m.from?.value?.[0]?.address ?? null;
  return { from, subject: m.subject ?? null, attachments: usableAttachments(list) };
}
