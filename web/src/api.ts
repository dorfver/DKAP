import { setDirty } from './components/Dirty';
export class ApiError extends Error { constructor(public status: number, msg: string, public code?: string) { super(msg); } }

export async function api<T = any>(path: string, body?: unknown, method?: string): Promise<T> {
  const r = await fetch(path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401 && path !== '/api/auth/me' && !path.startsWith('/api/auth/')) window.dispatchEvent(new Event('dkap:signedout'));
    if (r.status === 403 && j.code === 'PASSWORD_CHANGE') window.dispatchEvent(new Event('dkap:pwchange'));
    throw new ApiError(r.status, j.error ?? `Error ${r.status}`, j.code);
  }
  // anything that changed data may change a menu count: the shell refreshes them (no page switch needed)
  if ((method ?? (body === undefined ? 'GET' : 'POST')) !== 'GET' && !path.startsWith('/api/auth/')) {
    window.dispatchEvent(new Event('dkap:changed'));
    if (!/\/preview$/.test(path)) setDirty(false);       // saved (live checks while typing are not a save)
  }
  return j as T;
}

export type Me = { id: number; loginId: string; fullName: string; userType: 'STAFF' | 'SUPPLIER';
  roles: { role: string; orgId: number | null }[]; mustChangePassword: boolean };

export const has = (me: Me | null, ...r: string[]) => !!me && me.roles.some(x => r.includes(x.role));
export const fmt = (d?: string | null) => d ? new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '';
