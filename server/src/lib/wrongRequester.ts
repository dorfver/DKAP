// v46e (Mitesh 30-Nov 22:43 "Finalized"; Decision Log 3.33) – point 4: the supplier named the wrong Dorf Ketal requester / 1st approver.
// 4.1 the approver returns the bill to AP Finance ("Not mine") – the supplier is told, the case is counted.
// 4.2 at submission the usual requester is proposed and an unusual pick is warned about (see invoice-setup).
// 4.3 within `days`: the `warnAt`-th time a warning e-mail; from the `returnAt`-th time AP may return the bill to the supplier.
//     MSME (Micro / Small) suppliers are never returned unless flagged "Return like non-MSME" (supplier_return_flag, maker-checker).
import type { PoolClient } from 'pg';
import { pool } from '../db.js';
import { todayIst } from './advances.js';

type Q = Pick<PoolClient, 'query'> | typeof pool;
export type WrCfg = { warnAt: number; returnAt: number; days: number };

export async function wrCfg(db: Q): Promise<WrCfg> {
  const v = ((await db.query(`SELECT value FROM setting WHERE key='wrong_requester'`)).rows[0]?.value ?? {}) as Partial<WrCfg>;
  return { warnAt: Number(v.warnAt ?? 2), returnAt: Number(v.returnAt ?? 3), days: Number(v.days ?? 90) };
}

/** How the policy stands for this bill's supplier: count in the window, MSME, the flag, and whether AP may return it now. */
export async function wrPolicy(db: Q, invoiceId: number) {
  const i = (await db.query(`SELECT i.case_id, i.msme, i.msme_due, c.supplier_number FROM invoice i JOIN supplier_case c ON c.id=i.case_id WHERE i.id=$1`, [invoiceId])).rows[0];
  if (!i) return null;
  const cfg = await wrCfg(db);
  const count = Number((await db.query(`SELECT count(*) n FROM wrong_requester WHERE case_id=$1 AND created_at > now() - make_interval(days => $2)`, [i.case_id, cfg.days])).rows[0].n);
  const flagged = !!i.supplier_number && !!(await db.query(`SELECT 1 FROM supplier_return_flag WHERE supplier_number=$1 AND status='ACTIVE'`, [i.supplier_number])).rowCount;
  const msme = !!i.msme;
  const mayReturn = count >= cfg.returnAt && (!msme || flagged);
  // v48a point 5 (Decision Log 3.96 / 3.97): days counted on the India calendar (was UTC: one day more between 00:00 and 05:30 IST)
  const due = i.msme_due instanceof Date ? new Date(i.msme_due.getTime() - i.msme_due.getTimezoneOffset() * 60_000).toISOString().slice(0, 10) : String(i.msme_due ?? '').slice(0, 10);
  const daysLeft = msme && i.msme_due ? Math.round((Date.parse(due) - Date.parse(todayIst())) / 86_400_000) : null;
  return { ...cfg, count, msme, flagged, mayReturn, msmeDue: i.msme_due ?? null, daysLeft };
}

/** The e-mail to the supplier after an approver returned the bill (every time). */
export function wrMail(p: { invoiceNum: string; ref: string; named: string; suggested?: string | null; count: number; cfg: WrCfg; neverReturned: boolean }) {
  const lines = [
    `Your bill ${p.invoiceNum} (${p.ref}) named ${p.named} as the Dorf Ketal person who used the service. ${p.named} has told us the bill is not theirs.`,
    `Dorf Ketal Accounts Payable will pass it to the right person${p.suggested ? ` (${p.suggested})` : ''}; you need not do anything for this bill.`,
    `When you submit similar bills, please name the right Dorf Ketal person – the bill then reaches them without delay.`,
  ];
  if (p.count >= p.cfg.warnAt) lines.push('', `This is the ${ord(p.count)} time in ${p.cfg.days} days that a bill of yours named the wrong person.`
    + (p.neverReturned ? '' : ` From the ${ord(p.cfg.returnAt)} time, Dorf Ketal may return the bill to you to pick the right person and submit it again, which delays its payment.`));
  return lines.join('\n');
}

const ord = (n: number) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
