// Small building blocks shared by the vendor onboarding screens (as in the agreed prototype).
import { useRef, useState } from 'react';
import { Combo } from './Lov';

export type Check = { area: string; check: string; result: 'PASS' | 'WARN' | 'FAIL'; message: string; owner: string };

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
    <tbody>{checks.map((c, i) => <tr key={i}><td>{c.area}</td><td>{c.check}</td><td><Pill k={pillKind(c.result)}>{c.result}</Pill></td><td>{c.message}</td><td>{c.owner}</td></tr>)}</tbody></table></div>;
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
