import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';

export type LovItem = { code: string; meaning: string; parent: string | null; attrs: Record<string, any> };

const cache = new Map<string, Promise<LovItem[]>>();
/** Loads a list of values once per page view (lists change at most nightly). */
export function loadLov(set: string, parent?: string | null): Promise<LovItem[]> {
  const k = `${set}|${parent ?? ''}`;
  if (!cache.has(k)) cache.set(k, api<LovItem[]>(`/api/lov/${set}${parent ? `?parent=${encodeURIComponent(parent)}` : ''}`)
    .catch(e => { cache.delete(k); throw e; }));
  return cache.get(k)!;
}
export const clearLovCache = () => cache.clear();
// user-based lists (requesters, approvers, employees) change when users or roles change: reload after any change
if (typeof window !== 'undefined') window.addEventListener('dkap:changed', clearLovCache);

// what an empty list means, so the user knows where to fix it (Mitesh 21-Nov)
const EMPTY: Record<string, string> = {
  user_requester: 'No portal user has the Requester role and an employee code yet. Grant the role in Users; a user created at install links its employee code in Users › Details.',
  user_approver_email: 'No portal user has the Approver role and an employee code yet. The Admin creates the approvers in Users (linked to the employee master) and grants the Approver role.',
  supplier: 'No Oracle suppliers loaded yet. Administration › Oracle connection › run "Lists of values" (or wait for the nightly run).',
  supplier_site: 'No Oracle sites loaded for this supplier yet (nightly list from Oracle).',
  agreement: 'No active agreement yet. Add the agreement first (Agreements & rate contracts).',
  user_approver: 'No portal user has the Approver role and an employee code yet. Grant the role in Users; a user created at install links its employee code in Users › Details.',
};

export function useLov(set: string | null, parent?: string | null) {
  const [items, setItems] = useState<LovItem[]>([]); const [err, setErr] = useState(''); const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!set) { setItems([]); return; }
    let live = true; setErr(''); setLoaded(false);
    loadLov(set, parent).then(x => { if (live) { setItems(x); setLoaded(true); } }).catch(e => live && (setItems([]), setErr(e.message)));
    return () => { live = false; };
  }, [set, parent]);
  return { items, err, loaded };
}

/** Searchable list of values: the user types to filter and must pick an entry; free text is not accepted. */
export type ComboItem = { value: string; label: string };

/** Type-ahead list (used everywhere instead of drop-downs, Mitesh 21-Nov): typing filters the list; an empty
 *  field shows the whole list on click; the user must pick an entry (free text is not accepted). */
export function Combo({ items, value, onPick, disabled, placeholder, emptyText, clearLabel, allowClear = true, id }: {
  items: ComboItem[]; value: string | null | undefined; onPick: (value: string | null) => void; disabled?: boolean;
  placeholder?: string; emptyText?: string; clearLabel?: string | null; allowClear?: boolean; id?: string;
}) {
  const [open, setOpen] = useState(false); const [q, setQ] = useState(''); const [hi, setHi] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  // v48d (4.18 point 3): near the bottom of the screen (or above a sticky Back / Next bar) the list opens upwards, over the bar
  const [up, setUp] = useState(false);
  useEffect(() => {
    if (!open || !box.current) return;
    const r = box.current.getBoundingClientRect();
    let bottom = window.innerHeight;
    document.querySelectorAll('.submitbar').forEach(b => { const t = b.getBoundingClientRect().top; if (t > r.bottom && t < bottom) bottom = t; });
    setUp(bottom - r.bottom < 270 && r.top > bottom - r.bottom);
  }, [open]);
  const cur = items.find(i => i.value === String(value ?? ''));
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!t) return items.slice(0, 300);
    const hit = items.filter(i => i.label.toLowerCase().includes(t));   // those starting with what was typed first (6121 → 612101 before 436121)
    return [...hit.filter(i => i.label.toLowerCase().startsWith(t)), ...hit.filter(i => !i.label.toLowerCase().startsWith(t))].slice(0, 300);
  }, [items, q]);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) { setOpen(false); setQ(''); } };
    document.addEventListener('mousedown', close); return () => document.removeEventListener('mousedown', close);
  }, []);
  const pick = (v: string | null) => { onPick(v); setOpen(false); setQ(''); box.current?.dispatchEvent(new CustomEvent('dkap:edit', { bubbles: true })); };
  return <div className={`lov ${disabled ? 'locked' : ''}`} ref={box}>
    <input id={id} value={open ? q : cur ? cur.label : (value ?? '')} disabled={disabled} autoComplete="off"
      placeholder={disabled ? '' : open && cur ? cur.label : placeholder ?? `Type to search ${items.length || ''} values`}
      onFocus={() => { setOpen(true); setHi(0); }} onClick={() => setOpen(true)}
      onChange={e => { setQ(e.target.value); setOpen(true); setHi(0); }}
      onKeyDown={e => {
        if (e.key === 'ArrowDown') { setOpen(true); setHi(Math.min(hi + 1, shown.length - 1)); e.preventDefault(); }
        else if (e.key === 'ArrowUp') { setHi(Math.max(hi - 1, 0)); e.preventDefault(); }
        else if (e.key === 'Enter' && open && shown[hi]) { pick(shown[hi].value); e.preventDefault(); }
        // Tab takes the highlighted value when something was typed, then moves on (Mitesh 25-Nov), like Oracle LOVs
        else if (e.key === 'Tab') { if (open && q.trim() && shown[hi]) pick(shown[hi].value); else { setOpen(false); setQ(''); } }
        else if (e.key === 'Escape') { setOpen(false); setQ(''); }
      }} />
    <span className="lov-caret" aria-hidden onMouseDown={e => { e.preventDefault(); if (!disabled) { setOpen(!open); box.current?.querySelector('input')?.focus(); } }}>▾</span>
    {value && !cur && items.length > 0 && !open && <div className="small" style={{ color: 'var(--warn)' }}>Current value is not in the list</div>}
    {open && !disabled && <div className={`lov-list${up ? ' up' : ''}`} role="listbox">
      {allowClear && value && clearLabel !== null && <div className="lov-opt small" onMouseDown={e => { e.preventDefault(); pick(null); }}>{clearLabel ?? '— clear —'}</div>}
      {shown.map((i, n) => <div key={i.value} role="option" aria-selected={n === hi} className={`lov-opt ${n === hi ? 'hi' : ''} ${i.value === cur?.value ? 'sel' : ''}`}
        onMouseEnter={() => setHi(n)} onMouseDown={e => { e.preventDefault(); pick(i.value); }}>{i.label}</div>)}
      {shown.length === 0 && <div className="lov-opt small" style={{ whiteSpace: 'normal' }}>{q ? 'No match' : emptyText || 'No values in this list yet'}</div>}
      {items.length > 300 && shown.length === 300 && <div className="lov-opt small">Type more to narrow the list…</div>}
    </div>}
  </div>;
}

export function Lov({ set, parent, value, onPick, disabled, placeholder, showCode = true, filter, first, firstNote }: {
  set: string | null; parent?: string | null; value: string | null | undefined; disabled?: boolean; placeholder?: string;
  showCode?: boolean; filter?: (i: LovItem) => boolean; onPick: (code: string | null, item: LovItem | null) => void;
  first?: string | null; firstNote?: string;   // v46d: this code at the top of the list (e.g. the approver's cost centre)
}) {
  const { items: all, err, loaded } = useLov(set, parent);
  const none = loaded && !err && all.length === 0 ? (set && EMPTY[set]) || 'No values in this list yet' : '';
  const items = useMemo(() => { const x = filter ? all.filter(filter) : all; const f = first ? x.find(i => i.code === first) : undefined; return f ? [f, ...x.filter(i => i !== f)] : x; }, [all, filter, first]);
  const opts = useMemo(() => items.map(i => ({ value: i.code, label: (showCode && i.code !== i.meaning ? `${i.code} – ${i.meaning}` : i.meaning) + (first && i.code === first && firstNote ? ` (${firstNote})` : '') })), [items, showCode, first, firstNote]);
  return <Combo items={opts} value={value} disabled={disabled} emptyText={err || none}
    placeholder={placeholder ?? (err ? err : none ? 'No values yet – click for why' : undefined)}
    onPick={v => onPick(v, v == null ? null : items.find(i => i.code === v) ?? null)} />;
}
