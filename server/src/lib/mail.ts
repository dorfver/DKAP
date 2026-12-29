// v48c (Decision Log 4.16): sent through Microsoft Graph as MAIL_FROM (lib/graphMail.ts); the SMTP relay is no longer used.
import { audit } from './audit.js';
import { config } from '../config.js';
import type { Q } from '../db.js';
import { graphSend, mailSendConfigured } from './graphMail.js';
import { dmy, houseStyle, money } from './mailText.js';
import { testMailboxCfg } from './testMailbox.js';

/** v48d (Decision Log 4.19, Mitesh 12-Dec review of the e-mail drafts v2): every mail in the house style, whatever code wrote it –
 *  "Dear <name>," and "Regards / Dorf Ketal"; suppliers read "Supplier Portal", Dorf Ketal users "AP Portal"; amounts
 *  ₹ 999,999,999.00 (international grouping); dates DD-MMM-YYYY. The receiver's name: a portal user's name (a supplier user:
 *  the company's registered name), else the supplier registration with that contact e-mail, else "Sir / Madam". */
export async function styleMail(db: Q, to: string, subject: string, body: string): Promise<{ subject: string; body: string }> {
  const one = String(to).split(/[,;]/).map(x => x.trim().toLowerCase()).filter(Boolean);
  let name: string | null = null; let supplier = false;
  if (one.length === 1) {
    const u = (await db.query(`SELECT u.full_name, u.user_type, c.legal_name FROM app_user u LEFT JOIN supplier_case c ON c.app_user_id=u.id
                                WHERE lower(u.login_id)=$1 ORDER BY c.id DESC LIMIT 1`, [one[0]]).catch(() => ({ rows: [] as any[] }))).rows[0];
    if (u) { supplier = u.user_type === 'SUPPLIER'; name = supplier ? (u.legal_name ?? u.full_name) : u.full_name; }
    else {
      const c = (await db.query(`SELECT legal_name FROM supplier_case WHERE lower(contact_email)=$1 ORDER BY id DESC LIMIT 1`, [one[0]]).catch(() => ({ rows: [] as any[] }))).rows[0];
      if (c) { supplier = true; name = c.legal_name; }
    }
  }
  const fix = (t: string) => t
    .replace(/\bsupplier portal\b/gi, 'Supplier Portal')
    .replace(/\bAP portal\b/gi, supplier ? 'Supplier Portal' : 'AP Portal')
    .replace(/₹\s?(-?\d[\d,]*(?:\.\d+)?)/g, (_, n) => money(Number(String(n).replace(/,/g, ''))))
    .replace(/\b(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?![\d:T])/g, (m) => dmy(m))
    .replace(/\b(0?[1-9]|[12]\d|3[01])\/(0?[1-9]|1[0-2])\/(20\d{2})\b(,? \d{1,2}:\d{2}(?::\d{2})?\s?(?:am|pm)?)?/gi,
      (_, d, m, y, t) => `${dmy(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`)}${t ? ' ' + String(t).replace(/^,?\s*/, '').replace(/^(\d{1,2}:\d{2}):\d{2}/, '$1').replace(/\s?([ap]m)$/i, (_x: string, ap: string) => ' ' + ap.toUpperCase()).trim() : ''}`);
  return { subject: fix(subject), body: houseStyle(fix(body), name) };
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
export async function sendMail(db: Q, to: string, subject0: string, body0: string, sensitive = false, attachments?: Attachment[]): Promise<void> {
  const { subject, body } = await styleMail(db, to, subject0, body0);   // v48d (4.19)
  const names = attachments?.length ? `\n\n[attached: ${attachments.map(a => a.filename).join(', ')}]` : '';
  const stored = (sensitive && !config.logMailInsteadOfSend ? '[content not stored]' : body) + names;
  const r = await db.query(
    'INSERT INTO mail_outbox(to_address, subject, body) VALUES ($1,$2,$3) RETURNING id', [to, subject, stored]);
  const id = r.rows[0].id;
  const t = mailSendConfigured();
  // v46i (3.41 pt 3): outside PROD real mail goes only to the addresses in setting mail_allow_to (empty = none)
  if (config.env !== 'prod' && !config.logMailInsteadOfSend && t && !(await allowed(db, to))) {
    // v48j (5.99zzzv): with the UAT test mailbox on, the mail is kept in full for Admins (codes and links too) – still never sent
    const held = (await testMailboxCfg(db)).on;
    await db.query(`UPDATE mail_outbox SET status='BLOCKED', error=$2, test_held=$3, test_sensitive=$4, body=CASE WHEN $3 THEN $5 ELSE body END WHERE id=$1`,
      [id, held ? 'kept in the UAT test mailbox (setting mail_test_mailbox) – not sent' : 'not on the UAT list (setting mail_allow_to)', held, held && sensitive, body + names]);
    return;
  }
  if (config.logMailInsteadOfSend || !t) {
    await db.query(`UPDATE mail_outbox SET status='LOGGED' WHERE id=$1`, [id]);
    if (config.env === 'dev') console.log(`[mail to ${to}] ${subject}\n${body}`);
    return;
  }
  try {
    await graphSend(to, subject, body, attachments, id);
    await db.query(`UPDATE mail_outbox SET status='SENT', sent_at=now() WHERE id=$1`, [id]);
  } catch (e) {
    await db.query(`UPDATE mail_outbox SET status='FAILED', error=$2 WHERE id=$1`, [id, (e as Error).message]);
    throw new Error('Mail could not be sent');
  }
}
