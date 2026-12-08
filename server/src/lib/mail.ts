import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../config.js';
import type { Q } from '../db.js';

let transport: Transporter | null = null;
function getTransport() {
  if (!transport && config.smtp.host) {
    transport = nodemailer.createTransport({
      host: config.smtp.host, port: config.smtp.port,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    });
  }
  return transport;
}

/** Every outgoing mail is logged in mail_outbox. Login codes are never written to the
 *  application log in UAT/PROD; in DEV (MAIL_LOG_ONLY=true) the body is kept for testing. */
export async function sendMail(db: Q, to: string, subject: string, body: string, sensitive = false): Promise<void> {
  const stored = sensitive && !config.logMailInsteadOfSend ? '[content not stored]' : body;
  const r = await db.query(
    'INSERT INTO mail_outbox(to_address, subject, body) VALUES ($1,$2,$3) RETURNING id', [to, subject, stored]);
  const id = r.rows[0].id;
  const t = getTransport();
  if (config.logMailInsteadOfSend || !t) {
    await db.query(`UPDATE mail_outbox SET status='LOGGED' WHERE id=$1`, [id]);
    if (config.env === 'dev') console.log(`[mail to ${to}] ${subject}\n${body}`);
    return;
  }
  try {
    await t.sendMail({ from: config.smtp.from, to, subject, text: body });
    await db.query(`UPDATE mail_outbox SET status='SENT', sent_at=now() WHERE id=$1`, [id]);
  } catch (e) {
    await db.query(`UPDATE mail_outbox SET status='FAILED', error=$2 WHERE id=$1`, [id, (e as Error).message]);
    throw new Error('Mail could not be sent');
  }
}
