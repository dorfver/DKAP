// Small building blocks shared by the vendor onboarding screens (as in the agreed prototype).
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Combo } from './Lov';

export type Check = { area: string; check: string; result: 'PASS' | 'WARN' | 'FAIL'; message: string; owner: string; recheckedAt?: string; recheckedBy?: string | null };

export const worst = (cs: Check[]) => cs.some(c => c.result === 'FAIL') ? 'FAIL' : cs.some(c => c.result === 'WARN') ? 'WARN' : 'PASS';
export const pillKind = (r: string) => r === 'PASS' ? 'ok' : r === 'WARN' ? 'warn' : r === 'FAIL' ? 'bad' : r;

export function Pill({ k, children }: { k?: string; children: React.ReactNode }) {
  return <span className={`pill ${k ?? ''}`}>{children}</span>;
}

const STATUS_KIND: Record<string, string> = { ACTIVE: 'ok', APPROVED: 'ok', SUBMITTED: 'info', CREATING: 'info', INVITED: '', DRAFT: '', PENDING_INVITE: 'warn',
  RETURNED: 'warn', ORACLE_ERROR: 'bad', REJECTED: 'bad' };
export const StatusPill = ({ s, label }: { s: string; label?: string }) => <Pill k={STATUS_KIND[s] ?? ''}>{label ?? s}</Pill>;

export function CheckTable({ checks, empty = 'No checks yet.' }: { checks: Check[]; empty?: string }) {
  if (!checks.length) return <p className="hint">{empty}</p>;
  return <div className="wrap"><table className="tbl"><thead><tr><th>Area</th><th>Check</th><th>Result</th><th>Detail</th><th>Owner</th></tr></thead>
    <tbody>{checks.map((c, i) => <tr key={i}><td>{c.area}</td><td>{c.check}</td><td><Pill k={pillKind(c.result)}>{c.result}</Pill></td><td>{c.message}{c.recheckedAt && <div className="hint small">Re-checked on {new Date(c.recheckedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}{c.recheckedBy ? ` by ${c.recheckedBy}` : ''}</div>}</td><td>{c.owner}</td></tr>)}</tbody></table></div>;
}

/** "n to review" pill of a group of checks (prototype sp()). */
export function AreaPill({ checks }: { checks: Check[] }) {
  if (!checks.length) return null;
  const w = worst(checks);
  return <Pill k={pillKind(w)}>{w === 'PASS' ? 'Checks passed' : `${checks.filter(c => c.result !== 'PASS').length} to review`}</Pill>;
}

export function Field({ label, req, err, hint, full, children }: { label: React.ReactNode; req?: boolean; err?: string; hint?: React.ReactNode; full?: boolean; children: React.ReactNode }) {
  return <div className={`f ${full ? 'full' : ''} ${err ? 'bad' : ''}`}>
    <label>{label}{req && <> <span className="req">*</span></>}</label>{children}
    {err && <span className="ferr">{err}</span>}{hint && <span className="hint">{hint}</span>}</div>;
}

/** Pick one value: a type-ahead list (Combo), never a plain drop-down (Mitesh 21-Nov). placeholder null = no empty choice. */
export function Select({ value, onChange, options, disabled, placeholder = 'Type or pick', id }: { value?: string | null; onChange: (v: string) => void;
  options: (string | { value: string; label: string })[]; disabled?: boolean; placeholder?: string | null; id?: string }) {
  const items = options.map(o => typeof o === 'string' ? { value: o, label: o } : o);
  return <Combo id={id} items={items} value={value ?? ''} disabled={disabled} allowClear={placeholder !== null}
    placeholder={placeholder ?? undefined} onPick={v => onChange(v ?? '')} />;
}

export async function fileToUpload(f: File): Promise<{ fileName: string; mime: string; base64: string }> {
  const buf = new Uint8Array(await f.arrayBuffer());
  let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  const mime = f.type || (f.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : f.name.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg');
  return { fileName: f.name, mime, base64: btoa(bin) };
}

/** Upload box (prototype ".drop"): shows the file uploaded, or a button to pick one. */
export function Upload({ label, file, onFile, disabled, docId }: { label: string; file?: string | null; onFile: (f: File) => Promise<void> | void; disabled?: boolean; docId?: number }) {
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return <div className="drop">
    {file ? <span>{docId ? <a href={`/api/suppliers/docs/${docId}`} target="_blank" rel="noreferrer">{file}</a> : file} uploaded</span> : <span>No file yet</span>}
    {!disabled && <><input ref={ref} type="file" accept=".pdf,.jpg,.jpeg,.png" aria-label={label}
      onChange={async e => { const f = e.target.files?.[0]; if (!f) return; setBusy(true); try { await onFile(f); } finally { setBusy(false); e.target.value = ''; } }} />
      <button type="button" className="btn sm ghost" disabled={busy} onClick={() => ref.current?.click()}>{busy ? 'Uploading…' : file ? 'Replace' : label}</button></>}
  </div>;
}

export function HistoryCard({ rows }: { rows: { at: string; who: string; action: string }[] }) {
  const N: Record<string, string> = { SUPPLIER_INVITED: 'Invited', SUPPLIER_SUBMITTED: 'Submitted', SUPPLIER_DK_FIELDS: 'DK-only fields set', SUPPLIER_APPROVE: 'Approved',
    SUPPLIER_RETURN: 'Sent back for changes', SUPPLIER_REJECT: 'Closed', SUPPLIER_APPROVE_INVITE: 'Invitation approved', SUPPLIER_DUPLICATE_CHECK: 'Oracle duplicate check',
    SUPPLIER_ORACLE_CREATE: 'Create in Oracle started', SUPPLIER_ORACLE_LINK: 'Link existing & add site started', SUPPLIER_ORACLE_STOP: 'Stopped at Master Data',
    SUPPLIER_CREATED_IN_ORACLE: 'Active in Oracle', SUPPLIER_ORACLE_ERROR: 'Oracle error', SUPPLIER_RETRY: 'Retry', SUPPLIER_RECHECK: 'Checks run again',
    SUPPLIER_SITE_REQUESTED: 'New GST site requested', BANK_CHANGE_REQUESTED: 'Bank change requested' };
  const name = (a: string) => N[a] ?? a.replace(/^SUPPLIER_|^BANK_CHANGE_|^SANCTION_/, '').replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase());
  return <div className="card"><h3>History</h3><div style={{ marginTop: 8 }}>
    {rows.length ? rows.map((h, i) => <div key={i} className="prow" style={{ gap: 14 }}><span className="hint mono" style={{ minWidth: 150 }}>{new Date(h.at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}</span>
      <span><b>{h.who}</b> · {name(h.action)}</span></div>) : <p className="hint">Nothing yet.</p>}</div></div>;
}

export const fmtD = (d?: string | null) => d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/ /g, '-') : '—';
export const fmtDT = (d?: string | null) => d ? `${fmtD(d)} ${new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}` : '—';

/** v47g (3.70 point 8): a search panel folded into one line – a quick search box, the filters in use as tags you can remove,
 *  and "Search ▾" to open the full panel. Each page remembers whether its panel was left open. */
export function SearchPanel({ id, quick, tags, children, onSearch }: {
  id: string; quick?: { label: string; value: string; onChange: (v: string) => void }; tags: { label: string; clear: () => void }[];
  children: React.ReactNode; onSearch?: () => void;
}) {
  const key = `dkap.panel.${id}`;
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(key) === '1'; } catch { return false; } });
  const flip = () => { setOpen(o => { try { localStorage.setItem(key, o ? '0' : '1'); } catch { /* private window */ } return !o; }); };
  return <div className="card searchpanel" data-nodirty style={{ marginBottom: 10 }} onKeyDown={e => { if (e.key === 'Enter' && onSearch) onSearch(); }}>
    <div className="prow" style={{ gap: 10, flexWrap: 'wrap' }}>
      {quick && <input aria-label={quick.label} placeholder={`${quick.label} – press Enter`} style={{ maxWidth: 280 }} value={quick.value} onChange={e => quick.onChange(e.target.value)} />}
      <button className="btn sm ghost" aria-expanded={open} onClick={flip}>{open ? 'Hide search ▴' : 'Search ▾'}</button>
      {tags.map((t, i) => <span key={i} className="ftag">{t.label}<button aria-label={`Remove ${t.label}`} onClick={t.clear}>×</button></span>)}
    </div>
    {open && <div className="filters" style={{ marginTop: 10 }}>{children}</div>}
  </div>;
}

/** v47i (3.78 point 8): a Refresh button that shows it is working ("Refreshing…", greyed out) and when the data was last updated. */
export function RefreshButton({ onRefresh, label = 'Refresh', className = 'btn ghost' }: { onRefresh: () => Promise<unknown> | unknown; label?: string; className?: string }) {
  const [busy, setBusy] = useState(false); const [at, setAt] = useState<Date | null>(null); const [err, setErr] = useState('');
  const go = async () => {
    setBusy(true); setErr('');
    const t0 = Date.now();
    try { await onRefresh(); setAt(new Date()); } catch (e: any) { setErr(e?.message ?? 'Could not refresh'); }
    finally { await new Promise(r => setTimeout(r, Math.max(0, 400 - (Date.now() - t0)))); setBusy(false); }   // long enough to be seen
  };
  return <span className="refreshbtn"><button className={className} disabled={busy} onClick={go} aria-busy={busy}>{busy ? <><span className="spin" aria-hidden /> Refreshing…</> : label}</button>
    {err ? <span className="small" style={{ color: 'var(--fail)' }}>{err}</span>
      : at && !busy && <span className="small hint flash-ok">Updated {at.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>}</span>;
}

// ------------------------------------------------------------------ v48k (review P1 / P2): no browser boxes
/** A button that asks for a reason ON THE PAGE (under the button), never in a browser box (standing rule 20-Nov, review P1).
 *  The reason is required (at least `min` characters); Confirm sends it, Cancel closes the box. */
export function ReasonAction({ label, ask, onConfirm, className = 'btn ghost', min = 5, confirmLabel = 'Confirm', disabled, placeholder, type = 'text', second }: {
  label: React.ReactNode; ask: string; onConfirm: (reason: string, second?: string) => Promise<unknown> | unknown; className?: string; min?: number;
  confirmLabel?: string; disabled?: boolean; placeholder?: string; type?: 'text' | 'date';
  /** a second required field in the same box (e.g. new GL date + reason) */
  second?: { ask: string; min?: number };
}) {
  const [open, setOpen] = useState(false); const [v, setV] = useState(''); const [v2, setV2] = useState(''); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const ok = (type === 'date' ? /^\d{4}-\d{2}-\d{2}$/.test(v) : v.trim().length >= min) && (!second || v2.trim().length >= (second.min ?? 5));
  const go = async () => { if (!ok || busy) return; setBusy(true); setErr('');
    try { await onConfirm(v.trim(), second ? v2.trim() : undefined); setOpen(false); setV(''); setV2(''); } catch (e: any) { setErr(e?.message ?? String(e)); } finally { setBusy(false); } };
  if (!open) return <button className={className} disabled={disabled} onClick={e => { e.stopPropagation(); setOpen(true); }}>{label}</button>;
  return <span className="reasonbox" onClick={e => e.stopPropagation()} role="group" aria-label={typeof label === 'string' ? label : ask}>
    <label className="small">{ask}{type === 'date' ? '' : ` (at least ${min} characters, logged)`}</label>
    <input autoFocus type={type} value={v} placeholder={placeholder} onChange={e => setV(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !second) go(); if (e.key === 'Escape') setOpen(false); }} />
    {second && <><label className="small">{second.ask} (logged)</label><input value={v2} onChange={e => setV2(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') go(); if (e.key === 'Escape') setOpen(false); }} /></>}
    <span className="prow" style={{ gap: 6 }}><button className="btn primary sm" disabled={!ok || busy} onClick={go}>{busy ? 'Sending…' : confirmLabel}</button>
      <button className="btn ghost sm" onClick={() => { setOpen(false); setV(''); setV2(''); setErr(''); }}>Cancel</button></span>
    {err && <span className="msg bad">{err}</span>}</span>;
}

/** A button whose action needs a second click on the page ("Sure? Yes / No"), never a browser confirm box (review P2). */
export function ConfirmAction({ label, question, onConfirm, className = 'btn ghost', yesLabel = 'Yes', disabled }: {
  label: React.ReactNode; question: string; onConfirm: () => Promise<unknown> | unknown; className?: string; yesLabel?: string; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  if (!open) return <button className={className} disabled={disabled} onClick={e => { e.stopPropagation(); setOpen(true); }}>{label}</button>;
  return <span className="confirmbar" onClick={e => e.stopPropagation()} role="group" aria-label={question}><span className="small">{question}</span>
    <button className="btn primary sm" disabled={busy} onClick={async () => { setBusy(true); setErr(''); try { await onConfirm(); setOpen(false); } catch (e: any) { setErr(e?.message ?? String(e)); } finally { setBusy(false); } }}>{yesLabel}</button>
    <button className="btn ghost sm" onClick={() => { setOpen(false); setErr(''); }}>No</button>{err && <span className="msg bad">{err}</span>}</span>;
}

/** A form or detail screen shown IN the page (prototype style, Mitesh 20-Nov): it replaces the page content until ← Back.
 *  Same as Users' Modal (kept under that name for the older pages). */
export function InPage({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const host = document.getElementById('main');
  useEffect(() => {
    host?.classList.add('paneled'); window.scrollTo(0, 0);
    return () => { setTimeout(() => { if (host && !host.querySelector(':scope > .inpage')) host.classList.remove('paneled'); }); };
  }, [host]);
  const body = <section className="inpage" aria-label={title}>
    <div className="crumb"><button className="btn ghost sm" onClick={onClose}>← Back</button></div>
    <h1>{title}</h1><div className="card">{children}</div></section>;
  return host ? createPortal(body, host) : body;
}

/** v48k (review U3): an upload button of normal size (the file box itself is hidden), as on the older pages. */
export function FileButton({ label, accept, onFile, className = 'btn', disabled, multiple }: { label: React.ReactNode; accept?: string; onFile: (f: File) => unknown; className?: string; disabled?: boolean; multiple?: boolean }) {
  const [busy, setBusy] = useState(false);
  return <label className={`${className}${disabled || busy ? ' disabled' : ''}`} aria-disabled={disabled || busy}>{busy ? 'Working…' : label}
    <input type="file" hidden accept={accept} multiple={multiple} disabled={disabled || busy} onChange={async e => { const fs = [...(e.target.files ?? [])]; e.target.value = '';
      if (!fs.length) return; setBusy(true); try { for (const f of fs) await onFile(f); } finally { setBusy(false); } }} /></label>;
}
