import { setDirty } from './components/Dirty';
export class ApiError extends Error { constructor(public status: number, msg: string, public code?: string, public data?: any) { super(msg); } }

// v44 item 3: while AP fills a foreign supplier's form, the supplier calls go for that case
let actingCase = 0;
export const setActingCase = (id: number) => { actingCase = id; };
export async function api<T = any>(path: string, body?: unknown, method?: string): Promise<T> {
  const h: Record<string, string> = body === undefined ? {} : { 'Content-Type': 'application/json' };
  if (actingCase && path.startsWith('/api/supplier/')) h['x-dk-case'] = String(actingCase);
  const r = await fetch(path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401 && path !== '/api/auth/me' && !path.startsWith('/api/auth/')) window.dispatchEvent(new Event('dkap:signedout'));
    if (r.status === 403 && j.code === 'PASSWORD_CHANGE') window.dispatchEvent(new Event('dkap:pwchange'));
    if (r.status === 403 && j.code === 'READ_ONLY') throw new ApiError(r.status, 'View only: your Auditor access cannot change anything', j.code);
    throw new ApiError(r.status, j.error ?? `Error ${r.status}`, j.code, j);
  }
  // anything that changed data may change a menu count: the shell refreshes them (no page switch needed)
  if ((method ?? (body === undefined ? 'GET' : 'POST')) !== 'GET' && !path.startsWith('/api/auth/')) {
    window.dispatchEvent(new Event('dkap:changed'));
    if (!/\/preview$/.test(path)) setDirty(false);       // saved (live checks while typing are not a save)
  }
  return j as T;
}

export type Me = { id: number; loginId: string; fullName: string; userType: 'STAFF' | 'SUPPLIER';
  roles: { role: string; orgId: number | null }[]; mustChangePassword: boolean; theme?: 'GREEN' | 'BLUE';
  /** v47 (ITGC A8): Auditor - sees every Dorf Ketal page, changes nothing; grantedRoles = the roles really granted */
  readOnly?: boolean; grantedRoles?: { role: string; orgId: number | null }[] };

export const has = (me: Me | null, ...r: string[]) => !!me && me.roles.some(x => r.includes(x.role));
export const fmt = (d?: string | null) => d ? new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '';

// v46i (Decision Log 3.42 pt 6): units by name; Oracle ids (ORG_ID, vendor / site / request ids) only for Admin and Master Data
export const OU_NAMES: Record<string, string> = { '722': 'Taloja / Mumbai', '102': 'Dadra', '1193': 'Dahej', '1499': 'Lote', '1801': 'Mundra' };
export const ouName = (id: unknown) => OU_NAMES[String(id ?? '')] ?? (id == null || id === '' ? '' : 'another unit');
let currentMe: Me | null = null;
export const setCurrentMe = (m: Me | null) => { currentMe = m; };
export const showIds = () => has(currentMe, 'ADMIN', 'MASTER_DATA');
/** v48a (Decision Log 3.97 - 4.02): id of the signed-in user, for what the browser keeps per user */
export const meId = () => currentMe?.id ?? 0;
/** v48a points 6 - 8: a new sign-in (or a sign-out) starts clean - list filters, sort, date range, advanced filter,
 *  the menu search and other page state kept for the session are dropped. Columns and saved views stay (per user). */
export function clearSessionState() {
  try { for (const k of Object.keys(sessionStorage)) if (k.startsWith('dkap')) sessionStorage.removeItem(k); } catch { /* private window */ }
}
/** v48a point 5 (Decision Log 3.96 / 3.97): today and day counts on the India calendar (not UTC) */
export const todayIst = (plusDays = 0) => new Date(Date.now() + 19_800_000 + plusDays * 86_400_000).toISOString().slice(0, 10);
export const daysFromToday = (d?: string | null) => d ? Math.round((Date.parse(String(d).slice(0, 10)) - Date.parse(todayIst())) / 86_400_000) : null;
