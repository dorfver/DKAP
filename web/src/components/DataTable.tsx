// v44 common table (items 5, 12, S7, S11; mockup parts A and B approved, portal theme kept): sort on every column, a filter per
// column, advanced filter, saved views (this browser), date-range chip, Clear, column chooser, totals of the filtered rows,
// Excel download, horizontal scroll with the first columns fixed. Paging stays 50 rows at a time (Mitesh 23-Nov).
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { PAGE } from './Paged';
import { download, xlsxBlob } from '../lib/xlsx';
import { meId } from '../api';

export type Col<T> = {
  key: string; label: string;
  /** the value sorted, filtered, totalled and downloaded (defaults to row[key]) */
  value?: (r: T) => string | number | Date | null | undefined;
  render?: (r: T) => React.ReactNode;
  num?: boolean; date?: boolean; total?: boolean; hidden?: boolean; noFilter?: boolean; nowrap?: boolean; width?: number;
  /** v47f: a header band over neighbouring columns (e.g. "Portal bill" / "GSTR-2B"); its colour comes from groupTone */
  group?: string; groupTone?: 'a' | 'b' | 'c';
};
type Adv = { col: string; op: 'contains' | 'is' | 'not' | 'gt' | 'lt' | 'empty' | 'notempty'; val: string };
type View = { sort: [string, 1 | -1] | null; filters: Record<string, string>; adv: Adv[]; hide: string[]; range: { col: string; from: string; to: string } | null };
const EMPTY: View = { sort: null, filters: {}, adv: [], hide: [], range: null };
// v48a (Decision Log 4.01 / 4.02, point 8): filters, sort, date range and advanced filter are kept for the session only
// (cleared at every sign-in and sign-out); the Columns choice and the saved views are kept per user in this browser.
const store = {
  get: (k: string) => { try { return JSON.parse(localStorage.getItem(k) ?? 'null'); } catch { return null; } },
  set: (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private window */ } },
};
const session = {
  get: (k: string) => { try { return JSON.parse(sessionStorage.getItem(k) ?? 'null'); } catch { return null; } },
  set: (k: string, v: unknown) => { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* private window */ } },
};

const asDate = (v: unknown): Date | null => {
  if (v instanceof Date) return v;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return null;
  const d = new Date(v.length === 10 ? `${v}T00:00:00` : v); return isNaN(+d) ? null : d;
};
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtD = (d: Date) => `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
const inr = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** v46d (Mitesh 30-Nov): a date typed as dd-mm-yyyy (one day), mm-yyyy (a month) or yyyy (a year) - also yyyy-mm(-dd) - as [first day, last day]. */
function dateSpan(t: string): [string, string] | null {
  const p = (n: string) => n.padStart(2, '0'); let m;
  if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(t))) { const v = `${m[3]}-${p(m[2])}-${p(m[1])}`; return [v, v]; }
  if ((m = /^(\d{1,2})[-/.](\d{4})$/.exec(t))) return [`${m[2]}-${p(m[1])}-01`, `${m[2]}-${p(m[1])}-31`];
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t))) return [t, t];
  if ((m = /^(\d{4})-(\d{2})$/.exec(t))) return [`${t}-01`, `${t}-31`];
  if ((m = /^(\d{4})$/.exec(t))) return [`${t}-01-01`, `${t}-12-31`];
  return null;
}
/** Column filter text: "abc" contains; "=abc" exact; "!abc" not containing; numbers ">100", "<50", "10..20";
 *  dates "30-11-2026", "11-2026", "2026", ">01-11-2026", "<=15-11-2026", "01-11-2026..15-11-2026". */
function matches(raw: unknown, f: string, c: { num?: boolean; date?: boolean }) {
  const t = f.trim(); if (!t) return true;
  const d = asDate(raw);
  if ((c.date || d) && d) {
    const s = ymd(d);
    const r = /^(.+?)\s*\.\.\s*(.+)$/.exec(t);
    if (r) { const a = dateSpan(r[1].trim()), b = dateSpan(r[2].trim()); if (a && b) return s >= a[0] && s <= b[1]; }
    const m = /^([<>]=?)?\s*(.+)$/.exec(t); const sp = m ? dateSpan(m[2].trim()) : null;
    if (m && sp) return !m[1] ? s >= sp[0] && s <= sp[1] : m[1] === '>' ? s > sp[1] : m[1] === '>=' ? s >= sp[0] : m[1] === '<' ? s < sp[0] : s <= sp[1];
    return fmtD(d).includes(t);
  }
  if (c.num || typeof raw === 'number') {
    const n = Number(raw); const r = /^(-?[\d.]+)\s*\.\.\s*(-?[\d.]+)$/.exec(t); if (r) return n >= Number(r[1]) && n <= Number(r[2]);
    const m = /^([<>]=?|=)\s*(-?[\d.]+)$/.exec(t);
    if (m) { const v = Number(m[2]); return m[1] === '>' ? n > v : m[1] === '>=' ? n >= v : m[1] === '<' ? n < v : m[1] === '<=' ? n <= v : n === v; }
  }
  const s = String(raw ?? '').toLowerCase();
  if (t.startsWith('=')) return s === t.slice(1).toLowerCase();
  if (t.startsWith('!')) return !s.includes(t.slice(1).toLowerCase());
  return s.includes(t.toLowerCase());
}
function advOk(raw: unknown, a: Adv) {
  const d = raw instanceof Date ? raw : asDate(raw); const sp = d ? dateSpan(a.val.trim()) : null;
  if (d && sp) { const x = ymd(d);
    if (a.op === 'is') return x >= sp[0] && x <= sp[1]; if (a.op === 'not') return !(x >= sp[0] && x <= sp[1]);
    if (a.op === 'gt') return x > sp[1]; if (a.op === 'lt') return x < sp[0]; }
  const s = String(raw instanceof Date ? ymd(raw) : raw ?? '').toLowerCase(); const v = a.val.toLowerCase();
  switch (a.op) {
    case 'contains': return s.includes(v);
    case 'is': return s === v;
    case 'not': return s !== v;
    case 'gt': return isNaN(Number(raw)) || raw instanceof Date || asDate(raw) ? s > v : Number(raw) > Number(a.val);
    case 'lt': return isNaN(Number(raw)) || raw instanceof Date || asDate(raw) ? s < v : Number(raw) < Number(a.val);
    case 'empty': return s === '';
    case 'notempty': return s !== '';
  }
}
const OPS: [Adv['op'], string][] = [['contains', 'contains'], ['is', 'is'], ['not', 'is not'], ['gt', 'greater / after'], ['lt', 'less / before'], ['empty', 'is empty'], ['notempty', 'is not empty']];

export function DataTable<T>({ id, rows, cols, sticky = 1, rowKey, onRow, rowClass, expand, empty = 'Nothing to show.', title, tools, pageSize = PAGE }: {
  id: string; rows: T[]; cols: Col<T>[]; sticky?: number;
  rowKey?: (r: T, i: number) => string | number; onRow?: (r: T) => void; rowClass?: (r: T) => string | undefined;
  /** grey row shown under a row when it is opened (S9) */
  expand?: (r: T) => React.ReactNode | null;
  empty?: string; /** file name of the Excel download */ title?: string; tools?: React.ReactNode; pageSize?: number;
}) {
  const sk = `dkap.u${meId()}.table.${id}`;
  const [v, setV] = useState<View>(() => ({ ...EMPTY, ...(session.get(`${sk}.last`) ?? {}), hide: store.get(`${sk}.cols`) ?? [] }));
  const [views, setViews] = useState<Record<string, View>>(() => store.get(`${sk}.views`) ?? {});
  const [panel, setPanel] = useState<'' | 'adv' | 'cols' | 'views' | 'range'>('');
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<Set<string | number>>(new Set());
  const [lefts, setLefts] = useState<number[]>([]);
  const headRef = useRef<HTMLTableRowElement>(null);
  useEffect(() => { const { hide, ...rest } = v; session.set(`${sk}.last`, rest); store.set(`${sk}.cols`, hide); setPage(0); }, [v, sk]);

  const val = (c: Col<T>, r: T) => c.value ? c.value(r) : (r as any)[c.key];
  const shown = cols.filter(c => !v.hide.includes(c.key) && !(c.hidden && !v.hide.includes(`+${c.key}`)));
  const dateCols = cols.filter(c => c.date);
  const out = useMemo(() => {
    let x = rows.filter(r => cols.every(c => !v.filters[c.key] || matches(val(c, r), v.filters[c.key], c))
      && v.adv.every(a => !cols.find(c => c.key === a.col) || advOk(val(cols.find(c => c.key === a.col)!, r), a)));
    if (v.range) {
      const c = cols.find(k => k.key === v.range!.col);
      if (c) x = x.filter(r => { const d = asDate(val(c, r)); if (!d) return false; const s = ymd(d); return (!v.range!.from || s >= v.range!.from) && (!v.range!.to || s <= v.range!.to); });
    }
    if (v.sort) {
      const c = cols.find(k => k.key === v.sort![0]); const dir = v.sort[1];
      if (c) x = [...x].sort((a, b) => {
        const p = val(c, a), q = val(c, b);
        if (p == null || p === '') return 1; if (q == null || q === '') return -1;
        const dp = asDate(p), dq = asDate(q);
        if (dp && dq) return (+dp - +dq) * dir;
        if (typeof p === 'number' || typeof q === 'number' || (c.num && !isNaN(Number(p)) && !isNaN(Number(q)))) return (Number(p) - Number(q)) * dir;
        return String(p).localeCompare(String(q), 'en-IN', { numeric: true }) * dir;
      });
    }
    return x;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, v, cols]);

  // fixed first columns: measure the header cells once the table is drawn
  useEffect(() => {
    const ths = headRef.current ? [...headRef.current.children] as HTMLElement[] : [];
    const off = expand ? 1 : 0; const l: number[] = []; let acc = off ? ths[0]?.getBoundingClientRect().width ?? 0 : 0;
    for (let i = 0; i < Math.min(sticky, ths.length - off); i++) { l.push(acc); acc += ths[i + off].getBoundingClientRect().width; }
    if (l.join() !== lefts.join()) setLefts(l);
  });

  const pages = Math.max(1, Math.ceil(out.length / pageSize)); const from = Math.min(page, pages - 1) * pageSize;
  const pageRows = out.slice(from, from + pageSize);
  const totals = shown.map(c => c.total ? out.reduce((a, r) => a + (Number(val(c, r)) || 0), 0) : null);
  const pageTotals = shown.map(c => c.total ? pageRows.reduce((a, r) => a + (Number(val(c, r)) || 0), 0) : null);
  const anyTotal = totals.some(t => t !== null);
  const active = Object.values(v.filters).filter(Boolean).length + v.adv.length + (v.range ? 1 : 0) + (v.sort ? 1 : 0);
  // v46d: a sticky header cell sits above the sticky body cells, so rows never slide over the headings when scrolled
  const stickyStyle = (i: number, head = false): React.CSSProperties | undefined => i < sticky && lefts[i] !== undefined ? { position: 'sticky', left: lefts[i], zIndex: head ? 4 : 1 } : undefined;
  const sortBy = (k: string) => setV(s => ({ ...s, sort: !s.sort || s.sort[0] !== k ? [k, 1] : s.sort[1] === 1 ? [k, -1] : null }));
  const keyOf = (r: T, i: number) => rowKey ? rowKey(r, i) : (r as any).id ?? i;

  const excel = () => {
    const head = shown.map(c => c.group ? `${c.group} – ${c.label}` : c.label);
    const data: (string | number | Date | null)[][] = out.map(r => shown.map(c => { const x = val(c, r); const d = asDate(x); return d && (c.date || typeof x === 'string') ? d : typeof x === 'number' ? x : c.num && x != null && x !== '' && !isNaN(Number(x)) ? Number(x) : x == null ? '' : String(x); }));
    if (anyTotal) data.push(shown.map((c, i) => i === 0 ? 'Total' : totals[i]));
    download(xlsxBlob(title ?? id, head, data), `${(title ?? id).replace(/[^\w-]+/g, '_')}_${ymd(new Date())}.xlsx`);
  };
  const preset = (p: string) => {
    const now = new Date(); const t = ymd(now); const col = v.range?.col ?? dateCols[0]?.key; if (!col) return;
    const fyStart = new Date(now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1, 3, 1);
    const r = p === 'today' ? { from: t, to: t } : p === '7' ? { from: ymd(new Date(+now - 6 * 86_400_000)), to: t }
      : p === '30' ? { from: ymd(new Date(+now - 29 * 86_400_000)), to: t } : p === 'month' ? { from: ymd(new Date(now.getFullYear(), now.getMonth(), 1)), to: t }
      : { from: ymd(fyStart), to: t };
    setV(s => ({ ...s, range: { col, ...r } }));
  };
  // v48k (review P2): the view name is typed on the page, not in a browser box
  const [naming, setNaming] = useState<string | null>(null);
  const saveView = () => {
    const n = (naming ?? '').trim(); if (!n) return;
    const next = { ...views, [n]: v }; setViews(next); store.set(`${sk}.views`, next); setNaming(null);
  };

  return <div className="dt">
    <div className="dt-bar">
      <span className="small">{out.length === rows.length ? `${rows.length} row${rows.length === 1 ? '' : 's'}` : `${out.length} of ${rows.length} rows`}</span>
      {dateCols.length > 0 && <button className={`chip ${v.range ? 'on' : ''}`} onClick={() => setPanel(panel === 'range' ? '' : 'range')}>
        📅 {v.range ? `${cols.find(c => c.key === v.range!.col)?.label}: ${v.range.from ? fmtD(asDate(v.range.from)!) : '…'} – ${v.range.to ? fmtD(asDate(v.range.to)!) : '…'}` : 'Date range'}</button>}
      <button className={`chip ${v.adv.length ? 'on' : ''}`} onClick={() => setPanel(panel === 'adv' ? '' : 'adv')}>Advanced filter{v.adv.length ? ` (${v.adv.length})` : ''}</button>
      <button className="chip" onClick={() => setPanel(panel === 'views' ? '' : 'views')}>Saved views{Object.keys(views).length ? ` (${Object.keys(views).length})` : ''}</button>
      <button className="chip" onClick={() => setPanel(panel === 'cols' ? '' : 'cols')}>Columns</button>
      {active > 0 && <button className="chip" onClick={() => setV(s => ({ ...EMPTY, hide: s.hide }))}>✕ Clear</button>}
      <span style={{ flex: 1 }} />
      {tools}
      <button className="btn ghost sm" onClick={excel} disabled={!out.length} title="Download the filtered rows and the shown columns">⬇ Excel</button>
    </div>

    {panel === 'range' && <div className="dt-panel">
      <div className="bar" style={{ margin: 0 }}>
        {dateCols.length > 1 && <select style={{ maxWidth: 200 }} value={v.range?.col ?? dateCols[0].key} onChange={e => setV(s => ({ ...s, range: { from: '', to: '', ...(s.range ?? {}), col: e.target.value } }))}>
          {dateCols.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}</select>}
        <input type="date" style={{ maxWidth: 160 }} value={v.range?.from ?? ''} onChange={e => setV(s => ({ ...s, range: { col: s.range?.col ?? dateCols[0].key, to: s.range?.to ?? '', from: e.target.value } }))} />
        <span className="small">to</span>
        <input type="date" style={{ maxWidth: 160 }} value={v.range?.to ?? ''} onChange={e => setV(s => ({ ...s, range: { col: s.range?.col ?? dateCols[0].key, from: s.range?.from ?? '', to: e.target.value } }))} />
        {[['today', 'Today'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['month', 'This month'], ['fy', 'This financial year']].map(([k, l]) =>
          <button key={k} className="chip" onClick={() => preset(k)}>{l}</button>)}
        {v.range && <button className="chip" onClick={() => setV(s => ({ ...s, range: null }))}>No date range</button>}
      </div></div>}

    {panel === 'adv' && <div className="dt-panel">
      <div className="small" style={{ marginBottom: 6 }}>Every condition must be true.</div>
      {v.adv.map((a, i) => <div key={i} className="bar" style={{ margin: '0 0 6px' }}>
        <select style={{ maxWidth: 200 }} value={a.col} onChange={e => setV(s => ({ ...s, adv: s.adv.map((x, j) => j === i ? { ...x, col: e.target.value } : x) }))}>
          {cols.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}</select>
        <select style={{ maxWidth: 170 }} value={a.op} onChange={e => setV(s => ({ ...s, adv: s.adv.map((x, j) => j === i ? { ...x, op: e.target.value as Adv['op'] } : x) }))}>
          {OPS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        {!['empty', 'notempty'].includes(a.op) && <input style={{ maxWidth: 220 }} value={a.val} placeholder={cols.find(c => c.key === a.col)?.date ? 'dd-mm-yyyy' : 'value'}
          onChange={e => setV(s => ({ ...s, adv: s.adv.map((x, j) => j === i ? { ...x, val: e.target.value } : x) }))} />}
        <button className="btn ghost sm" onClick={() => setV(s => ({ ...s, adv: s.adv.filter((_, j) => j !== i) }))}>Remove</button>
      </div>)}
      <button className="btn ghost sm" onClick={() => setV(s => ({ ...s, adv: [...s.adv, { col: cols[0].key, op: 'contains', val: '' }] }))}>+ Add a condition</button>
    </div>}

    {panel === 'views' && <div className="dt-panel">
      <div className="chips">
        {Object.keys(views).length === 0 && <span className="small">No saved views yet. Set the filters, sort and columns, then save them under a name (kept in this browser).</span>}
        {Object.entries(views).map(([n, x]) => <span key={n} className="chip" onClick={() => { setV({ ...EMPTY, ...x }); setPanel(''); }}>{n}
          <span title="Delete this view" style={{ marginLeft: 6, color: 'var(--fail)' }} onClick={e => { e.stopPropagation(); const next = { ...views }; delete next[n]; setViews(next); store.set(`${sk}.views`, next); }}>✕</span></span>)}
      </div>
      {naming === null ? <button className="btn ghost sm" style={{ marginTop: 8 }} onClick={() => setNaming('')}>Save the current view…</button>
        : <span className="reasonbox" style={{ marginTop: 8 }}><label className="small">Name of this view (filters, sort and columns)</label>
          <input autoFocus value={naming} onChange={e => setNaming(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') saveView(); if (e.key === 'Escape') setNaming(null); }} />
          <span className="prow" style={{ gap: 6 }}><button className="btn primary sm" disabled={!naming.trim()} onClick={saveView}>Save view</button><button className="btn ghost sm" onClick={() => setNaming(null)}>Cancel</button></span></span>}
    </div>}

    {panel === 'cols' && <div className="dt-panel"><div className="chips">
      {cols.map(c => { const on = shown.includes(c); return <label key={c.key} className={`chip ${on ? 'on' : ''}`} style={{ margin: 0 }}>
        <input type="checkbox" style={{ width: 'auto', marginRight: 6 }} checked={on}
          onChange={() => setV(s => ({ ...s, hide: c.hidden ? (on ? s.hide.filter(h => h !== `+${c.key}`) : [...s.hide, `+${c.key}`]) : on ? [...s.hide, c.key] : s.hide.filter(h => h !== c.key) }))} />{c.label}</label>; })}
    </div></div>}

    <div className="wrap dt-scroll">
      <table className={`tbl dt-tbl ${shown.some(c => c.group) ? 'dt-grouped' : ''}`}>
        <thead>
          {shown.some(c => c.group) && <tr className="dt-g">{expand && <th className="dt-x" />}{(() => {
            const out: { g: string; tone?: string; n: number }[] = [];
            for (const c of shown) { const g = c.group ?? ''; const last = out[out.length - 1]; if (last && last.g === g) last.n++; else out.push({ g, tone: c.groupTone, n: 1 }); }
            return out.map((x, i) => <th key={i} colSpan={x.n} className={x.g ? `dt-g-${x.tone ?? 'a'}` : ''}>{x.g}</th>); })()}</tr>}
          <tr ref={headRef}>{expand && <th className="dt-x" />}{shown.map((c, i) => <th key={c.key} style={{ ...stickyStyle(i, true), minWidth: c.width }} className={`${c.num ? 'num' : ''} ${i === sticky - 1 ? 'dt-edge' : ''} ${c.group ? `dt-g-${c.groupTone ?? 'a'}` : ''}`}
            onClick={() => sortBy(c.key)} title="Sort">{c.label}<span className="dt-sort">{v.sort?.[0] === c.key ? (v.sort[1] === 1 ? ' ▲' : ' ▼') : ' ↕'}</span></th>)}</tr>
          <tr className="dt-f">{expand && <th className="dt-x" />}{shown.map((c, i) => <th key={c.key} style={stickyStyle(i, true)} className={i === sticky - 1 ? 'dt-edge' : ''}>
            {!c.noFilter && <input aria-label={`Filter ${c.label}`} value={v.filters[c.key] ?? ''} placeholder={c.num ? '>0, 10..20' : c.date ? 'dd-mm-yyyy' : 'Filter'}
              onChange={e => setV(s => ({ ...s, filters: { ...s.filters, [c.key]: e.target.value } }))} />}</th>)}</tr>
        </thead>
        <tbody>
          {!out.length && <tr><td colSpan={99} className="small">{rows.length ? 'No row matches the filters.' : empty}</td></tr>}
          {pageRows.map((r, i) => { const k = keyOf(r, from + i); const isOpen = open.has(k); const ex = expand && isOpen ? expand(r) : null;
            return <Fragment key={k}>
              <tr className={`${onRow ? 'click' : ''} ${rowClass?.(r) ?? ''}`} onClick={onRow ? () => onRow(r) : undefined}>
                {expand && <td className="dt-x"><button className="dt-tog" aria-expanded={isOpen} onClick={e => { e.stopPropagation(); setOpen(s => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; }); }}>{isOpen ? '▾' : '▸'}</button></td>}
                {shown.map((c, j) => { const x = val(c, r); const d = c.date ? asDate(x) : null;
                  return <td key={c.key} style={stickyStyle(j)} className={`${c.num ? 'num' : ''} ${c.nowrap ? 'nw' : ''} ${j === sticky - 1 ? 'dt-edge' : ''}`}>
                    {c.render ? c.render(r) : d ? fmtD(d) : c.num && x != null && x !== '' ? inr(Number(x)) : String(x ?? '')}</td>; })}
              </tr>
              {ex && <tr className="dt-sub"><td colSpan={99}>{ex}</td></tr>}
            </Fragment>; })}
        </tbody>
        {anyTotal && out.length > 0 && <tfoot>
          {pages > 1 && <tr className="dt-tot">{expand && <td className="dt-x" />}{shown.map((c, i) => <td key={c.key} style={stickyStyle(i)} className={`${c.num ? 'num' : ''} ${i === sticky - 1 ? 'dt-edge' : ''}`}>{i === 0 ? 'This page' : pageTotals[i] !== null ? inr(pageTotals[i]!) : ''}</td>)}</tr>}
          <tr className="dt-tot">{expand && <td className="dt-x" />}{shown.map((c, i) => <td key={c.key} style={stickyStyle(i)} className={`${c.num ? 'num' : ''} ${i === sticky - 1 ? 'dt-edge' : ''}`}>{i === 0 ? (out.length === rows.length ? 'Total' : 'Total (filtered)') : totals[i] !== null ? inr(totals[i]!) : ''}</td>)}</tr>
        </tfoot>}
      </table>
    </div>
    {pages > 1 && <div className="dt-pager">
      <button className="btn ghost sm" disabled={from === 0} onClick={() => setPage(0)}>First</button>
      <button className="btn ghost sm" disabled={from === 0} onClick={() => setPage(p => p - 1)}>Previous</button>
      <span className="small">Page {from / pageSize + 1} of {pages} · rows {from + 1}–{Math.min(from + pageSize, out.length)} of {out.length}</span>
      <button className="btn ghost sm" disabled={from / pageSize >= pages - 1} onClick={() => setPage(p => p + 1)}>Next</button>
      <button className="btn ghost sm" disabled={from / pageSize >= pages - 1} onClick={() => setPage(pages - 1)}>Last</button>
    </div>}
  </div>;
}
