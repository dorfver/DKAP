// v48j (Decision Log 5.99zzzv, Mitesh 29-Dec 17:17): UAT test mailbox. Outside PROD, mail to an address that is not on
// mail_allow_to is never sent; with setting mail_test_mailbox.enabled it is kept in full (login codes and set-password links too)
// for Admins on Administration › Test mailbox (UAT). Codes / links are wiped after keepDays, or as soon as the setting is off.
import { config } from '../config.js';
import type { Q } from '../db.js';

export const REMOVED = '[content removed – UAT test mailbox]';
export async function testMailboxCfg(db: Q): Promise<{ on: boolean; keepDays: number }> {
  if (config.env === 'prod') return { on: false, keepDays: 0 };
  const v = (await db.query(`SELECT value FROM setting WHERE key='mail_test_mailbox'`)).rows[0]?.value ?? {};
  const keepDays = Math.min(Math.max(Number(v.keepDays) || 7, 1), 30);
  return { on: v.enabled === true, keepDays };
}

/** Hourly: wipe kept login codes / links that are older than keepDays, or all of them when the test mailbox is off (or in PROD). */
export async function purgeTestMailbox(db: Q): Promise<number> {
  const c = await testMailboxCfg(db);
  const r = c.on
    ? await db.query(`UPDATE mail_outbox SET body=$1 WHERE test_held AND test_sensitive AND body <> $1 AND created_at < now() - make_interval(days => $2)`, [REMOVED, c.keepDays])
    : await db.query(`UPDATE mail_outbox SET body=$1 WHERE test_held AND test_sensitive AND body <> $1`, [REMOVED]);
  return r.rowCount ?? 0;
}
