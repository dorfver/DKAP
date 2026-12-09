import nodemailer, { type Transporter } from 'nodemailer';
import { audit } from './audit.js';
import { config } from '../config.js';
import type { Q } from '../db.js';

let transport: Transporter | null = null;
function getTransport() {
  if (!transport && config.smtp.host) {
    const tls = config.smtp.tls;
    transport = nodemailer.createTransport({
      host: config.smtp.host, port: config.smtp.port,
      // v47i (3.78 point 3): a slow or blocked relay must not hold a screen for minutes (nodemailer waits up to 2 / 10 minutes by default)
      connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
      ...(tls === 'off' ? { ignoreTLS: true } : tls === 'verify' ? { requireTLS: true } : { tls: { rejectUnauthorized: false } }),
    });
  }
  return transport;
}

/** v46i: the UAT / TEST allow-list (lower case; an entry "@dorfketal.com" would allow a whole domain, not used today). */
export async function allowed(db: Q, to: string): Promise<boolean> {
  const list: string[] = ((await db.query(`SELECT value FROM setting WHERE key='mail_allow_to'`)).rows[0]?.value ?? []).map((x: any) => String(x).trim().toLowerCase());
  const addrs = String(to).split(/[,;]/).map(x => x.trim().toLowerCase()).filter(Boolean);
  return addrs.length > 0 && addrs.every(a => list.includes(a) || list.some(l => l.startsWith('@') && a.endsWith(l)));
}

/** v47j (Decision Log 3.82): the bootstrap users go on the UAT allow-list by themselves (outside PROD), so their set-password
 *  e-mail and login codes are not held as BLOCKED on a new server where nobody can yet sign in to add them. Audited. */
export async function addToMailAllow(db: Q, emails: string[], reason: string): Promise<string[]> {
  if (config.env === 'prod') return [];
  const cur: string[] = ((await db.query(`SELECT value FROM setting WHERE key='mail_allow_to'`)).rows[0]?.value ?? []).map((x: any) => String(x).trim().toLowerCase());
  const add = [...new Set(emails.map(e => e.trim().toLowerCase()))].filter(e => e && !cur.includes(e));
  if (!add.length) return [];
  const next = [...cur, ...add];
  await db.query(`INSERT INTO setting(key, value, description) VALUES ('mail_allow_to', $1::jsonb, 'UAT / TEST: real mail only to these addresses')
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(next)]);
  await audit(db, { actorId: null, action: 'MAIL_ALLOW_ADDED', entity: 'setting', entityKey: 'mail_allow_to', oldValue: cur, newValue: { added: add, reason } });
  return add;
}

/** Every outgoing mail is logged in mail_outbox. Login codes are never written to the
 *  application log in UAT/PROD; in DEV (MAIL_LOG_ONLY=true) the body is kept for testing. */
export type Attachment = { filename: string; content: Buffer; contentType?: string };
/** v46: optional attachments (the PO copy PDF, 3.25); their names are kept in mail_outbox, not the content. */
export async function sendMail(db: Q, to: string, subject: string, body: string, sensitive = false, attachments?: Attachment[]): Promise<void> {
  const names = attachments?.length ? `\n\n[attached: ${attachments.map(a => a.filename).join(', ')}]` : '';
  const stored = (sensitive && !config.logMailInsteadOfSend ? '[content not stored]' : body) + names;
  const r = await db.query(
    'INSERT INTO mail_outbox(to_address, subject, body) VALUES ($1,$2,$3) RETURNING id', [to, subject, stored]);
  const id = r.rows[0].id;
  const t = getTransport();
  // v46i (3.41 pt 3): outside PROD real mail goes only to the addresses in setting mail_allow_to (empty = none)
  if (config.env !== 'prod' && !config.logMailInsteadOfSend && t && !(await allowed(db, to))) {
    await db.query(`UPDATE mail_outbox SET status='BLOCKED', error='not on the UAT list (setting mail_allow_to)' WHERE id=$1`, [id]);
    return;
  }
  if (config.logMailInsteadOfSend || !t) {
    await db.query(`UPDATE mail_outbox SET status='LOGGED' WHERE id=$1`, [id]);
    if (config.env === 'dev') console.log(`[mail to ${to}] ${subject}\n${body}`);
    return;
  }
  try {
    await t.sendMail({ from: config.smtp.from, to, subject, text: body, attachments });
    await db.query(`UPDATE mail_outbox SET status='SENT', sent_at=now() WHERE id=$1`, [id]);
  } catch (e) {
    await db.query(`UPDATE mail_outbox SET status='FAILED', error=$2 WHERE id=$1`, [id, (e as Error).message]);
    throw new Error('Mail could not be sent');
  }
}
