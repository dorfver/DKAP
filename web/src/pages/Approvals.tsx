import { PagedRows } from '../components/Paged';
import { Fragment, useEffect, useState } from 'react';
import { Changes, actionName } from '../components/History';
import { api, fmt, has, type Me } from '../api';
import { ouShort, roleName } from './Users';
import { LABELS } from './Masters';
import { loadLov, type LovItem } from '../components/Lov';

type RA = { role: string; orgId: number | null };
type G = { id: number; kind: 'NEW_USER' | 'CHANGE'; userId: number; loginId: string; fullName: string; reason: string; requestedAt: string; requestedBy: string; requestedById: number;
  ouBefore: number[] | null; ouAfter: number[] | null; removed: RA[]; asked: (RA & { grantId: number })[]; holds: RA[] };
/** "AP Finance – Taloja, Dadra" per role (one line per role). */
const byRole = (xs: RA[]) => Object.entries(xs.reduce((m, x) => ({ ...m, [x.role]: [...(m[x.role] ?? []), x.orgId] }), {} as Record<string, (number | null)[]>))
  .map(([r, os]) => `${roleName(r)} – ${os.map(o => o == null ? 'all OUs' : ouShort(o)).join(', ')}`);
type CR = { id: number; entity: string; entity_key: string; action: string; payload: Record<string, unknown>; before_value: Record<string, unknown> | null;
  reason: string; status: string; requested_by: number; requested_by_login: string; requested_at: string; decided_by_login?: string; decided_at?: string; decision_note?: string };

const show = (v: unknown) => v === null || v === undefined || v === '' ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v);
// names instead of codes in the change view (Mitesh 24-Nov: employee code without name, OU id instead of OU name)
const KEYN: Record<string, string> = { org_id: 'Operating unit', employee_code: 'Employee', approver_code: 'Approver', requester_code: 'Requester', location_code: 'Location',
  supplier_number: 'Supplier', valid_from: 'Valid from', valid_to: 'Valid to', gl_account: 'GL account' };
const keyName = (k: string) => KEYN[k] ?? k.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
function useNames() {
  const [m, setM] = useState<Record<string, Record<string, string>>>({});
  useEffect(() => { Promise.all(['employee', 'ou', 'oracle_supplier'].map(s => loadLov(s).catch(() => [] as LovItem[])))
    .then(([e, o, sp]) => setM({ emp: Object.fromEntries(e.map(x => [x.code, x.meaning])), ou: Object.fromEntries(o.map(x => [x.code, x.meaning])), sup: Object.fromEntries(sp.map(x => [x.code, x.meaning])) })); }, []);
  return (k: string, v: unknown) => {
    const t = show(v); if (t === '—') return t;
    if (k === 'org_id' || k === 'orgId') return m.ou?.[t] ? `${m.ou[t]} (${t})` : t;
    if (/(^|_)(employee|approver|requester)(_code)?$|Code$/.test(k) && m.emp?.[t]) return `${t} – ${m.emp[t]}`;
    if (k === 'supplier_number' && m.sup?.[t]) return `${t} – ${m.sup[t]}`;
    return t;
  };
}

export function Diff({ cr }: { cr: CR }) {
  const name = useNames();
  const keys = cr.action === 'END' ? [] : Object.keys(cr.payload);
  if (cr.action === 'END') return <div className="msg warn">End / remove this entry</div>;
  return <table className="tbl diff"><thead><tr><th>Field</th>{cr.before_value && <th>Now</th>}<th>Requested</th></tr></thead>
    <tbody>{keys.map(k => { const changed = !cr.before_value || show(cr.before_value[k]) !== show(cr.payload[k]);
      return <tr key={k} className={cr.before_value && changed ? 'chg' : ''}><td>{keyName(k)}</td>{cr.before_value && <td>{name(k, cr.before_value[k])}</td>}<td>{name(k, cr.payload[k])}</td></tr>; })}</tbody></table>;
}

export function Approvals({ me, onCount }: { me: Me; onCount: () => void }) {
  const [grants, setGrants] = useState<G[]>([]); const [crs, setCrs] = useState<CR[]>([]);
  const [open, setOpen] = useState<number | null>(null); const [note, setNote] = useState('');
  const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const fin = has(me, 'AP_FINANCE'); const admin = has(me, 'ADMIN');
  const load = () => Promise.all([admin ? api<G[]>('/api/access-requests') : Promise.resolve([]), api<CR[]>('/api/change-requests')])
    .then(([g, c]) => { setGrants(g); setCrs(c); onCount(); }).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, []);
  const decide = async (url: string, ok: string) => { try { await api(url, { note: note || undefined }); setMsg({ t: 'ok', s: ok }); setNote(''); setOpen(null); load(); } catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } };

  return <>
    <h1>Waiting for approval</h1>
    <p className="sub">{admin ? 'Roles are approved by a second Admin: you cannot approve a role you requested, or a role for yourself. Master and setting changes are approved by AP Finance.'
      : 'Master and setting changes are approved by a second AP Finance user: you cannot approve your own request. You can withdraw your own requests.'}</p>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {admin && <><h2 style={{ fontSize: 17 }}>User access ({grants.length})</h2>
    {grants.length === 0 ? <p className="small">Nothing waiting.</p> :
      <div className="wrap"><table className="tbl"><thead><tr><th>User</th><th>Request</th><th>Roles asked for</th><th>Holds now</th><th>Reason</th><th>Requested by</th><th></th></tr></thead>
        <tbody>{grants.map(g => { const mine = g.requestedById === me.id || g.loginId === me.loginId;
          return <Fragment key={g.id}><tr><td>{g.fullName}<div className="small mono">{g.loginId}</div></td>
          <td>{g.kind === 'NEW_USER' ? 'New user' : 'Access change'}<div className="small">#{g.id}</div></td>
          <td>{byRole(g.asked).map(t => <div key={t}>{t}</div>)}
            {g.removed?.length > 0 && <div className="small" style={{ marginTop: 4 }}>Removed at once: {byRole(g.removed).join('; ')}</div>}
            {g.ouBefore && g.ouAfter && g.ouBefore.join() !== g.ouAfter.join() && <div className="small">OU access: {g.ouBefore.map(ouShort).join(', ') || '—'} → {g.ouAfter.map(ouShort).join(', ')}</div>}</td>
          <td className="small">{g.holds.length ? byRole(g.holds).map(t => <div key={t}>{t}</div>) : 'nothing yet'}</td>
          <td>{g.reason}</td><td>{g.requestedBy}<div className="small">{fmt(g.requestedAt)}</div></td>
          <td style={{ whiteSpace: 'nowrap' }}>{mine ? <span className="small">A second Admin decides</span> : <>
            <button className="btn sm" onClick={() => decide(`/api/access-requests/${g.id}/approve`, `Approved: ${g.asked.length} role(s) granted to ${g.fullName}`)}>Approve all</button>{' '}
            <button className="btn ghost sm" onClick={() => setOpen(open === -g.id ? null : -g.id)}>Reject</button></>}</td></tr>
          {open === -g.id && <tr><td colSpan={7}><div className="bar"><input placeholder="Why it is rejected (required)" value={note} onChange={e => setNote(e.target.value)} style={{ flex: 1 }} />
            <button className="btn sm danger" disabled={note.trim().length < 3} onClick={() => decide(`/api/access-requests/${g.id}/reject`, 'Access request rejected')}>Reject request</button></div></td></tr>}
          </Fragment>; })}</tbody></table></div>}</>}

    <h2 style={{ fontSize: 17, marginTop: 24 }}>Master and setting changes ({crs.length})</h2>
    {crs.length === 0 ? <p className="small">Nothing waiting.</p> :
      <div className="wrap"><table className="tbl"><thead><tr><th>#</th><th>Master</th><th>Entry</th><th>Change</th><th>Reason</th><th>Requested by</th><th></th></tr></thead>
        <tbody>{crs.map(c => <Fragment key={c.id}>
          <tr><td>{c.id}</td><td>{LABELS[c.entity] ?? c.entity}</td><td className="mono">{c.entity_key}</td><td><span className="tag">{c.action}</span></td>
            <td>{c.reason}</td><td>{c.requested_by_login}<div className="small">{fmt(c.requested_at)}</div></td>
            <td style={{ whiteSpace: 'nowrap' }}><button className="btn ghost sm" onClick={() => setOpen(open === c.id ? null : c.id)}>{open === c.id ? 'Hide' : 'View'}</button>{' '}
              {Number(c.requested_by) === me.id && <button className="btn ghost sm" onClick={() => decide(`/api/change-requests/${c.id}/withdraw`, 'Withdrawn')}>Withdraw</button>}</td></tr>
          {open === c.id && <tr><td colSpan={7}><Diff cr={c} />
            {fin && Number(c.requested_by) !== me.id && <div className="bar" style={{ marginTop: 10 }}>
              <input placeholder="Note (optional)" value={note} onChange={e => setNote(e.target.value)} />
              <button className="btn sm" onClick={() => decide(`/api/change-requests/${c.id}/approve`, 'Approved and applied')}>Approve</button>
              <button className="btn ghost sm" onClick={() => decide(`/api/change-requests/${c.id}/reject`, 'Rejected')}>Reject</button></div>}</td></tr>}
        </Fragment>)}</tbody></table></div>}
  </>;
}

export function Audit() {
  // Mitesh 20-Nov: 20 newest first, every box matches part of the text in any case, date filter, paging
  const [f, setF] = useState({ q: '', entity: '', key: '', action: '', who: '', from: '', to: '' });
  const [page, setPage] = useState(0); const [data, setData] = useState<{ rows: any[]; total: number }>({ rows: [], total: 0 });
  const [err, setErr] = useState('');
  useEffect(() => { const t = setTimeout(() => api<{ rows: any[]; total: number }>(`/api/audit?${new URLSearchParams({ ...f, limit: '20', offset: String(page * 20) })}`)
    .then(d => { setData(d); setErr(''); }).catch(e => setErr(e.message)), 250); return () => clearTimeout(t); }, [f, page]);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => { setF({ ...f, [k]: e.target.value }); setPage(0); };
  const pages = Math.max(1, Math.ceil(data.total / 20));
  return <>
    <h1>Audit trail</h1><p className="sub">Every sign-in, user, role and master change, with what changed. Entries cannot be edited. Each master row and each user also has a History button.</p>
    <div className="filters">
      <div className="fld wide"><label>Search anything</label><input value={f.q} onChange={set('q')} placeholder="any part of a name, key or value" /></div>
      <div className="fld"><label>Table</label><input value={f.entity} onChange={set('entity')} placeholder="e.g. empl" /></div>
      <div className="fld"><label>Key</label><input value={f.key} onChange={set('key')} placeholder="e.g. P013" /></div>
      <div className="fld"><label>Action</label><input value={f.action} onChange={set('action')} placeholder="e.g. role" /></div>
      <div className="fld"><label>Who</label><input value={f.who} onChange={set('who')} placeholder="user ID" /></div>
      <div className="fld"><label>From date</label><input type="date" value={f.from} onChange={set('from')} /></div>
      <div className="fld"><label>To date</label><input type="date" value={f.to} onChange={set('to')} /></div>
      <button className="btn ghost sm" onClick={() => { setF({ q: '', entity: '', key: '', action: '', who: '', from: '', to: '' }); setPage(0); }}>Clear</button>
      <span className="small cnt">{data.total} entries</span></div>
    {err && <div className="msg err">{err}</div>}
    <div className="wrap"><table className="tbl"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Table</th><th>Key</th><th>What changed</th><th>IP</th></tr></thead>
      <tbody>{<PagedRows rows={data.rows} render={r => <tr key={r.id}><td className="small" style={{ whiteSpace: 'nowrap' }}>{fmt(r.at)}</td><td className="small">{r.actor ?? 'system'}</td>
        <td><span className="tag" title={r.action}>{actionName(r.action)}</span></td>
        <td>{r.entity}</td><td className="mono">{r.entity_key}</td><td><Changes r={r} /></td><td className="small">{r.ip}</td></tr>} />}</tbody></table></div>
    <div className="bar" style={{ marginTop: 10 }}>
      <button className="btn ghost sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Newer</button>
      <span className="small">Page {page + 1} of {pages}</span>
      <button className="btn ghost sm" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Older</button></div>
  </>;
}
