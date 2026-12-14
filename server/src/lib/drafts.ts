// v46g point 8 (Mitesh 01-Dec): saved, not sent invoices. They show on the Submit invoice page and as a tab in My invoices;
// the attached file is kept with the saved invoice (its reading, or the file itself); a reminder goes after remindDays (30)
// and the saved invoice is removed after removeDays (60). Saved forms are the user's own: nothing in them is sent anywhere.
import type { Q } from '../db.js';
import { audit } from './audit.js';
import { sendMail } from './mail.js';
import { dmy } from './mailText.js';

export const INVOICE_FORMS = ['invoice', 'bill_entry'];
export async function draftCfg(db: Q) {
  const v = ((await db.query(`SELECT value FROM setting WHERE key='draft_keep'`)).rows[0]?.value ?? {}) as { remindDays?: number; removeDays?: number };
  return { remindDays: Number(v.remindDays ?? 30), removeDays: Number(v.removeDays ?? 60) };
}

/** Daily: remind once at remindDays, remove at removeDays (counted from the last save). Returns [reminded, removed]. */
export async function draftHousekeeping(db: Q): Promise<[number, number]> {
  const c = await draftCfg(db);
  // v48d (4.19 E44, Mitesh: "If invoice is saved by supplier, it can be removed. But if invoice is saved by indexer, it cannot be removed."):
  // only suppliers' saved invoices are removed; Dorf Ketal users' (indexer / AP) saved invoices stay
  const old = (await db.query(`DELETE FROM form_draft WHERE form = ANY($1) AND updated_at < now() - make_interval(days => $2)
                                 AND app_user_id IN (SELECT id FROM app_user WHERE user_type = 'SUPPLIER') RETURNING id, app_user_id, title`,
    [INVOICE_FORMS, c.removeDays])).rows;
  for (const r of old) await audit(db, { actorId: null, action: 'FORM_DRAFT_REMOVED', entity: 'form_draft', entityKey: String(r.id), newValue: { title: r.title, afterDays: c.removeDays } });
  const due = (await db.query(`SELECT f.id, f.title, f.updated_at, u.login_id AS email, u.full_name, u.user_type FROM form_draft f JOIN app_user u ON u.id=f.app_user_id
                               WHERE f.form = ANY($1) AND f.reminded_at IS NULL AND f.updated_at < now() - make_interval(days => $2) AND u.status = 'ACTIVE'`,
    [INVOICE_FORMS, c.remindDays])).rows;
  for (const r of due) {
    const left = c.removeDays - c.remindDays;
    await sendMail(db, r.email, `Saved invoice not sent: ${r.title}`,
      `Please note: you saved the invoice "${r.title}" on the Dorf Ketal AP portal on ${dmy(r.updated_at)} but have not sent it.\n`
      + `Please open it under Invoices › Submit invoice (or My invoices › Saved, not sent) to finish and send it, or delete it.`
      + (r.user_type === 'SUPPLIER' ? `\nIf it is not opened and saved again, it is removed in ${left} days.` : ''));   // v48d (4.19 E44 / E46)
    await db.query('UPDATE form_draft SET reminded_at=now() WHERE id=$1', [r.id]);
    await audit(db, { actorId: null, action: 'FORM_DRAFT_REMINDED', entity: 'form_draft', entityKey: String(r.id), newValue: { title: r.title } });
  }
  return [due.length, old.length];
}
