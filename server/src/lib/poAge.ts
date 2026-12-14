// v46h (Mitesh 01-Dec, Decision Log 3.36 v46h): no PO older than po_months (24) from its PO date shows on the portal, open or not,
// for anyone. Exception (point 6): a PO that already has an open portal bill stays available for that bill only (not in PO lists).
import type { Q } from '../db.js';

export async function poMonths(db: Q): Promise<number> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='po_months'`)).rows[0]?.value;
  const n = Number(v ?? 24);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 24;
}
/** first PO date still shown (today less po_months) */
export function cutoff(months: number, now = new Date()): Date {
  const d = new Date(now.getFullYear(), now.getMonth() - months, now.getDate());
  return d;
}
export function tooOld(poDate: unknown, months: number, now = new Date()): boolean {
  if (!poDate) return false;
  return new Date(poDate as string) < cutoff(months, now);
}
/** the day a PO leaves the portal (PO date + po_months) */
export function leavesOn(poDate: unknown, months: number): Date {
  const d = new Date(poDate as string);
  return new Date(d.getFullYear(), d.getMonth() + months, d.getDate());
}
export const OPEN_BILL = `('DRAFT','AP_REVIEW','RELEASED','POSTING','QUERY','SUPPLIER_CONFIRM','ORACLE_ERROR','ROUTING_FIX','PENDING_APPROVAL')`;
/** POs with an open portal bill (they stay available for that bill). */
export async function openBillPos(db: Q, poIds?: number[]): Promise<Set<number>> {
  const r = await db.query(`SELECT DISTINCT po_header_id FROM invoice WHERE po_header_id IS NOT NULL AND status IN ${OPEN_BILL}
                            ${poIds ? 'AND po_header_id = ANY($1)' : ''}`, poIds ? [poIds] : []);
  return new Set(r.rows.map(x => Number(x.po_header_id)));
}

/** v48d (Decision Log 4.21 points 5 / 6, Mitesh 14-Dec): suppliers see nothing from Oracle dated before supplier_visible_from
 *  (2026-04-01) – invoices, advances, POs – even when still open. A payment made on / after that day shows every invoice it
 *  settled, also older ones (point 5a: "we can show the invoice details on payment screen only"). Dorf Ketal users see everything. */
export async function supplierVisibleFrom(db: Q): Promise<string> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='supplier_visible_from'`)).rows[0]?.value;
  const s = typeof v === 'string' ? v : '2026-04-01';
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '2026-04-01';
}
/** true when the date is before supplier_visible_from (no date = shown) */
export const beforeVisible = (d: unknown, from: string) => !!d && new Date(d as string).toISOString().slice(0, 10) < from;
