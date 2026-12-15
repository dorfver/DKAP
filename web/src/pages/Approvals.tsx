import { DataTable } from '../components/DataTable';
import { PagedRows } from '../components/Paged';
import { Fragment, useEffect, useState } from 'react';
import { Changes, actionName } from '../components/History';
import { api, fmt, has, type Me } from '../api';
import { ouShort, roleName } from './Users';
import { LABELS } from './Masters';
import { loadLov, type LovItem } from '../components/Lov';

type RA = { role: string; orgId: number | null };
type G = { id: number; kind: 'NEW_USER' | 'CHANGE'; userId: number; loginId: string; fullName: string; reason: string; requestedAt: string; requestedBy: string; requestedById: number;
  ouBefore: number[] | null; ouAfter: number[] | null; removed: (RA & { waiting?: boolean })[]; asked: (RA & { grantId: number })[]; holds: RA[]; removing?: (RA & { grantId: number })[];
  person?: { employeeCode?: string; department?: string; costCentre?: string; location?: string; unit?: string; manager?: string; managerCode?: string; managerEmail?: string;
    email?: string; mobile?: string; userType?: string; status?: string; validUntil?: string; ouAccess?: number[] }; sod?: string[] };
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

/** v48a point 11: SoD lines that block (Admin, Auditor); "Warning – …" lines only warn */
const blocking = (g: G) => (g.sod ?? []).filter(x => !x.startsWith('Warning'));
/** v46d (Mitesh 30-Nov point 17): who the user is, what is held vs asked, SoD conflicts in red; approve or reject each role on its own. */
function UserDetails({ g, mine, decide }: { g: G; mine: boolean; decide: (url: string, ok: string, body?: object) => Promise<void> }) {
  const [why, setWhy] = useState<Record<number, string>>({}); const [rej, setRej] = useState<number | null>(null);
  const p = g.person ?? {};
  const kv = (k: string, v: React.ReactNode) => <div><dt>{k}</dt><dd>{v || '—'}</dd></div>;
  return <div style={{ padding: '6px 4px' }}>
    <dl className="kv kv3">
      {kv('Employee code', <span className="mono">{p.employeeCode}</span>)}{kv('Department / cost centre', [p.department, p.costCentre].filter(Boolean).join(' · '))}
      {kv('Location / unit', [p.location, p.unit].filter(Boolean).join(' · '))}
      {kv('Reporting manager', p.manager ? <>{p.manager}{p.managerCode ? <span className="small mono"> ({p.managerCode})</span> : null}{p.managerEmail && <div className="small">{p.managerEmail}</div>}</> : null)}
      {kv('Login', <span className="mono">{g.loginId}</span>)}{kv('Valid until', p.validUntil ? fmt(p.validUntil).slice(0, 11) : 'no end date')}
      {kv('OU access', (p.ouAccess ?? g.ouAfter ?? []).map(ouShort).join(', '))}{kv('E-mail (employee master)', p.email)}{kv('User status', p.status)}
    </dl>
    {g.sod && g.sod.length > 0 && <div className={`msg ${blocking(g).length ? 'err' : 'warn'}`} style={{ marginTop: 8 }}><b>Segregation of duties</b>{g.sod.map(x => <div key={x} style={x.startsWith('Warning') ? { color: 'var(--fail)' } : undefined}>{x}</div>)}</div>}
    <div className="grid2" style={{ marginTop: 10, gap: 16 }}>
      <div><h4>Holds now</h4>{g.holds.length ? byRole(g.holds).map(t => <div key={t} className="small">{t}</div>) : <p className="small">nothing yet</p>}</div>
      <div><h4>Asked for</h4><table className="tbl"><tbody>{g.asked.map(a => <Fragment key={a.grantId}><tr>
        <td>{roleName(a.role)} – {a.orgId == null ? 'all OUs' : ouShort(a.orgId)}</td>
        <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>{mine ? <span className="small">A second Admin decides</span> : <>
          <button className="btn sm" onClick={() => decide(`/api/role-grants/${a.grantId}/approve`, `${roleName(a.role)} approved for ${g.fullName}`)}>Approve</button>{' '}
          <button className="btn ghost sm" onClick={() => setRej(rej === a.grantId ? null : a.grantId)}>Reject</button></>}</td></tr>
        {rej === a.grantId && <tr><td colSpan={2}><div className="bar"><input placeholder="Why this role is rejected (required)" value={why[a.grantId] ?? ''} onChange={e => setWhy({ ...why, [a.grantId]: e.target.value })} style={{ flex: 1 }} />
          <button className="btn sm danger" disabled={(why[a.grantId] ?? '').trim().length < 3}
            onClick={() => decide(`/api/role-grants/${a.grantId}/reject`, `${roleName(a.role)} rejected`, { note: why[a.grantId].trim() })}>Reject role</button></div></td></tr>}</Fragment>)}</tbody></table>
        {(g.removing ?? []).length > 0 && <><h4 style={{ marginTop: 10 }}>To remove (waiting)</h4><table className="tbl"><tbody>{g.removing!.map(a => <Fragment key={a.grantId}><tr>
          <td>{roleName(a.role)} – {a.orgId == null ? 'all OUs' : ouShort(a.orgId)}</td>
          <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>{mine ? <span className="small">A second Admin decides</span> : <>
            <button className="btn sm" onClick={() => decide(`/api/role-grants/${a.grantId}/approve`, `${roleName(a.role)} removed from ${g.fullName}`)}>Approve removal</button>{' '}
            <button className="btn ghost sm" onClick={() => setRej(rej === a.grantId ? null : a.grantId)}>Keep the role</button></>}</td></tr>
          {rej === a.grantId && <tr><td colSpan={2}><div className="bar"><input placeholder="Why the role stays (required)" value={why[a.grantId] ?? ''} onChange={e => setWhy({ ...why, [a.grantId]: e.target.value })} style={{ flex: 1 }} />
            <button className="btn sm danger" disabled={(why[a.grantId] ?? '').trim().length < 3}
              onClick={() => decide(`/api/role-grants/${a.grantId}/reject`, `${roleName(a.role)} stays with ${g.fullName}`, { note: why[a.grantId].trim() })}>Keep the role</button></div></td></tr>}</Fragment>)}</tbody></table></>}</div>
    </div>
    <p className="hint small" style={{ marginTop: 6 }}>Request reason: {g.reason}. The decision and any reason are kept in the audit trail.</p>
  </div>;
}

export function Approvals({ me, onCount }: { me: Me; onCount: () => void }) {
  const [grants, setGrants] = useState<G[]>([]); const [crs, setCrs] = useState<CR[]>([]);
  const [open, setOpen] = useState<number | null>(null); const [note, setNote] = useState('');
  const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const admin = has(me, 'ADMIN');
  const load = () => Promise.all([admin ? api<G[]>('/api/access-requests') : Promise.resolve([]), api<CR[]>('/api/change-requests')])
    .then(([g, c]) => { setGrants(g); setCrs(c); onCount(); }).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, []);
  const decide = async (url: string, ok: string, body?: object) => { try { await api(url, body ?? { note: note || undefined }); setMsg({ t: 'ok', s: ok }); setNote(''); if (!body && !url.includes('/role-grants/')) setOpen(null); load(); } catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } };

  return <>
    <h1>Waiting for approval</h1>
    <p className="sub">{admin ? 'Roles are approved by a second Admin: you cannot approve a role you requested, or a role for yourself. An Admin may ask for a change to their own access ("Self-request"); the other Admin decides. ' : ''}
      Master and setting changes are approved by a second user of the role that owns them (AP Finance, AP Admin, or Admin for IT settings): you cannot approve your own request. You can withdraw your own requests.</p>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {admin && <><h2 style={{ fontSize: 17 }}>User access ({grants.length})</h2>
    {grants.length === 0 ? <p className="small">Nothing waiting.</p> :
      <div className="wrap"><table className="tbl"><thead><tr><th>User</th><th>Request</th><th>Roles asked for</th><th>Holds now</th><th>Reason</th><th>Requested by</th><th></th></tr></thead>
        <tbody>{grants.map(g => { const mine = g.requestedById === me.id || g.loginId === me.loginId;
          return <Fragment key={g.id}><tr><td>{g.fullName}<div className="small mono">{g.loginId}</div></td>
          <td>{g.kind === 'NEW_USER' ? 'New user' : 'Access change'}{(g as any).self && <div><span className="tag WARN" title="The Admin asked for a change to their own access (Decision Log 4.34)">Self-request</span></div>}<div className="small mono">{(g as any).ref ?? `#${g.id}`}</div></td>
          <td>{byRole(g.asked).map(t => <div key={t}>{t}</div>)}
            {(g.removing ?? []).length > 0 && <div className="small" style={{ marginTop: 4, color: 'var(--fail)' }}>To remove (waiting): {byRole(g.removing!).join('; ')}</div>}
            {g.removed?.filter(x => !x.waiting).length > 0 && <div className="small" style={{ marginTop: 4 }}>Removed at once: {byRole(g.removed.filter(x => !x.waiting)).join('; ')}</div>}
            {g.ouBefore && g.ouAfter && g.ouBefore.join() !== g.ouAfter.join() && <div className="small">OU access: {g.ouBefore.map(ouShort).join(', ') || '—'} → {g.ouAfter.map(ouShort).join(', ')}</div>}</td>
          <td className="small">{g.holds.length ? byRole(g.holds).map(t => <div key={t}>{t}</div>) : 'nothing yet'}</td>
          <td>{g.reason}</td><td>{g.requestedBy}<div className="small">{fmt(g.requestedAt)}</div></td>
          <td style={{ whiteSpace: 'nowrap' }}><button className="btn ghost sm" onClick={() => setOpen(open === g.id + 1e6 ? null : g.id + 1e6)}>{open === g.id + 1e6 ? 'Hide details' : 'Details'}</button>{' '}
            {mine ? <span className="small">A second Admin decides</span> : <>
            <button className="btn sm" disabled={!!blocking(g).length} title={blocking(g).length ? 'Resolve the segregation-of-duties conflict first (reject one role)' : undefined}
              onClick={() => decide(`/api/access-requests/${g.id}/approve`, `Approved: ${g.asked.length} role(s) granted${(g.removing ?? []).length ? `, ${g.removing!.length} removed` : ''} – ${g.fullName}`)}>Approve all</button>{' '}
            <button className="btn ghost sm" onClick={() => setOpen(open === -g.id ? null : -g.id)}>Reject</button></>}
            {g.sod && g.sod.length > 0 && <div className="small" style={{ color: 'var(--fail)', marginTop: 4 }}>{blocking(g).length ? 'SoD conflict' : 'SoD warning'}</div>}</td></tr>
          {open === -g.id && <tr><td colSpan={7}><div className="bar"><input placeholder="Why it is rejected (required)" value={note} onChange={e => setNote(e.target.value)} style={{ flex: 1 }} />
            <button className="btn sm danger" disabled={note.trim().length < 3} onClick={() => decide(`/api/access-requests/${g.id}/reject`, 'Access request rejected')}>Reject request</button></div></td></tr>}
          {open === g.id + 1e6 && <tr><td colSpan={7}><UserDetails g={g} mine={mine} decide={decide} /></td></tr>}
          </Fragment>; })}</tbody></table></div>}</>}

    <h2 style={{ fontSize: 17, marginTop: 24 }}>Master and setting changes ({crs.length})</h2>
    {crs.length === 0 ? <p className="small">Nothing waiting.</p> :
      <div className="wrap"><table className="tbl"><thead><tr><th>Reference</th><th>Master</th><th>Entry</th><th>Change</th><th>Reason</th><th>Requested by</th><th></th></tr></thead>
        <tbody>{crs.map(c => <Fragment key={c.id}>
          <tr><td className="mono">{(c as any).ref ?? c.id}</td><td>{LABELS[c.entity] ?? c.entity}</td><td className="mono">{c.entity_key}</td><td><span className="tag">{c.action}</span></td>
            <td>{c.reason}</td><td>{c.requested_by_login}<div className="small">{fmt(c.requested_at)}</div></td>
            <td style={{ whiteSpace: 'nowrap' }}><button className="btn ghost sm" onClick={() => setOpen(open === c.id ? null : c.id)}>{open === c.id ? 'Hide' : 'View'}</button>{' '}
              {Number(c.requested_by) === me.id && <button className="btn ghost sm" onClick={() => decide(`/api/change-requests/${c.id}/withdraw`, 'Withdrawn')}>Withdraw</button>}</td></tr>
          {open === c.id && <tr><td colSpan={7}><Diff cr={c} />
            {!(c as any).can_decide && Number(c.requested_by) !== me.id && <p className="small">Decided by a {(c as any).approver_role ?? 'second user'}.</p>}
            {(c as any).can_decide && <div className="bar" style={{ marginTop: 10 }}>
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
  useEffect(() => { const t = setTimeout(() => api<{ rows: any[]; total: number }>(`/api/audit?${new URLSearchParams({ ...f, limit: '200', offset: String(page * 200) })}`)
    .then(d => { setData(d); setErr(''); }).catch(e => setErr(e.message)), 250); return () => clearTimeout(t); }, [f, page]);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => { setF({ ...f, [k]: e.target.value }); setPage(0); };
  const pages = Math.max(1, Math.ceil(data.total / 200));
  return <>
    <h1>Audit trail</h1>
    <AuditVerify /><p className="sub">Every sign-in, user, role and master change, with what changed. Entries cannot be edited. Each master row and each user also has a History button.</p>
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
    <DataTable id="audit" title="Audit trail" rows={data.rows} sticky={1} pageSize={200} empty="No entries." cols={[
      { key: 'at', label: 'When', date: true, render: r => <span className="small nw">{fmt(r.at)}</span> },
      { key: 'actor', label: 'Who', value: r => r.actor ?? 'system' },
      { key: 'action', label: 'Action', value: r => actionName(r.action), render: r => <span className="tag" title={r.action}>{actionName(r.action)}</span> },
      { key: 'entity', label: 'Table' }, { key: 'entity_key', label: 'Key', render: r => <span className="mono">{r.entity_key}</span> },
      { key: 'changes', label: 'What changed', value: r => JSON.stringify(r.new_value ?? r.newValue ?? ''), render: r => <Changes r={r} />, width: 260 },
      { key: 'ip', label: 'IP' }]} />
    <p className="small">The server filters above search the whole trail ({data.total} entries, 200 per page); the column filters work on this page.</p>
    <div className="bar" style={{ marginTop: 10 }}>
      <button className="btn ghost sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Newer 200</button>
      <span className="small">Page {page + 1} of {pages}</span>
      <button className="btn ghost sm" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Older 200</button></div>
  </>;
}


/** v45 ITGC A1: the audit trail is sealed into a hash chain; anyone with access checks it is intact. */
function AuditVerify() {
  const [r, setR] = useState<any>(null); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const run = async () => { setBusy(true); setErr(''); try { setR(await api('/api/audit/verify', {})); } catch (e: any) { setErr(e.message); } finally { setBusy(false); } };
  return <div className="card" style={{ margin: '8px 0 14px', padding: 14 }}>
    <div className="bar" style={{ margin: 0 }}>
      <b>Audit trail lock</b><span className="small">Entries cannot be changed or deleted, even in the database; each one is sealed into a SHA-256 chain, so any change would show here.</span>
      <span style={{ flex: 1 }} /><button className="btn ghost sm" disabled={busy} onClick={run}>{busy ? 'Checking…' : 'Verify audit trail'}</button></div>
    {err && <div className="msg err">{err}</div>}
    {r && <div className={`msg ${r.ok ? 'ok' : 'err'}`}>{r.ok ? `Intact: ${r.sealed} entries checked (chain from ${fmt(r.chainStart)}), ${r.waiting} waiting to be sealed.`
      : `${r.breaks.length} break(s) found: ` + r.breaks.slice(0, 5).map((b: any) => `#${b.sealNo} (entry ${b.auditId}) ${b.problem}`).join('; ')}</div>}
  </div>;
}
