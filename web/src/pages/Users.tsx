import { PagedRows } from '../components/Paged';
import { createPortal } from 'react-dom';
import { useEffect, useState } from 'react';
import { api, fmt, has, type Me } from '../api';
import { Lov, type LovItem } from '../components/Lov';
import { History } from '../components/History';
import { Field } from '../components/Ui';
import { DraftList, useDrafts } from '../components/Drafts';

const ROLES = [['REQUESTER', 'Requester'], ['APPROVER', 'Approver'], ['AP_FINANCE', 'AP Finance'], ['MASTER_DATA', 'Master Data'], ['INDEXER', 'Indexer'], ['CFO', 'CFO'], ['DIRECT_TAX', 'Direct Tax'], ['ADMIN', 'Admin'], ['SUPPLIER', 'Supplier']];
const OUS = [[722, 'Taloja (722)'], [102, 'Dadra (102)'], [1193, 'Dahej (1193)'], [1499, 'Filtra / Lote (1499)'], [1801, 'Mundra (1801)']] as const;
export const roleName = (c: string) => ROLES.find(r => r[0] === c)?.[1] ?? c;
export const ouShort = (o: number) => OUS.find(x => x[0] === o)?.[1].replace(/ \(\d+\)$/, '') ?? String(o);
export const ouName = (o: number | null) => o == null ? 'All OUs' : OUS.find(x => x[0] === o)?.[1] ?? String(o);

type U = { id: number; login_id: string; full_name: string; user_type: string; employee_code: string | null; status: string;
  last_login_at: string | null; roles: { id: number; role: string; orgId: number | null; status: string }[];
  mobile: string | null; ou_access: number[]; valid_until: string | null; request_ref: string | null; unit: string | null; department: string | null; location: string | null;
  created_at: string; created_by_name: string | null };

/** A form or detail screen shown IN the page (prototype style, Mitesh 20-Nov): it replaces the page content until
 *  Back / Cancel is pressed, so a click elsewhere never loses what was typed. Nested screens stack; the last one shows. */
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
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

export function Users({ me }: { me: Me }) {
  const [rows, setRows] = useState<U[]>([]); const [q, setQ] = useState('');
  const [modal, setModal] = useState<null | { kind: 'new' } | { kind: 'end' | 'details' | 'history'; u: U }>(null);
  const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const load = () => api<U[]>(`/api/users?q=${encodeURIComponent(q)}`).then(setRows).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [q]);
  const act = async (f: () => Promise<unknown>, ok: string) => { try { await f(); setMsg({ t: 'ok', s: ok }); setModal(null); load(); } catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } };
  const admin = has(me, 'ADMIN'); const [, setLast] = useState<any>(null);

  return <>
    <h1>Users and roles</h1><p className="sub">Each person has their own portal login. Users are created from the employee master. A new role takes effect only after a second Admin approves it.</p>
    <div className="filters"><div className="fld wide"><label>Search</label><input placeholder="name or user ID" value={q} onChange={e => setQ(e.target.value)} /></div>
      {admin && <button className="btn" onClick={() => setModal({ kind: 'new' })}>Add user</button>}</div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="wrap"><table className="tbl"><thead><tr><th></th><th>Name</th><th>User ID</th><th>Unit / department</th><th>OU access</th><th>Valid until</th><th>Status</th><th>Roles</th><th>Last sign-in</th><th>Added</th><th>Request reference</th></tr></thead>
      <tbody>{<PagedRows rows={rows} render={u => <tr key={u.id}>
        <td style={{ whiteSpace: 'nowrap' }}>{!['ENDED', 'DISABLED'].includes(u.status) && <>
          <button className="btn ghost sm" onClick={() => setModal({ kind: 'details', u })}>Change access</button>{' '}
          {u.status === 'LOCKED' && <button className="btn ghost sm" onClick={() => act(() => api(`/api/users/${u.id}/unlock`, {}), 'Unlocked')}>Unlock</button>}{' '}
          <button className="btn ghost sm" onClick={() => act(() => api(`/api/users/${u.id}/resend-invite`, {}), 'Set-password link sent')}>Send link</button>{' '}
          {u.id !== me.id && <button className="btn ghost sm" onClick={() => setModal({ kind: 'end', u })}>End</button>}</>}{' '}
          <button className="btn ghost sm" onClick={() => setModal({ kind: 'history', u })}>History</button></td>
        <td>{u.full_name}{u.employee_code && <div className="small mono">{u.employee_code}</div>}</td><td className="mono">{u.login_id}</td>
        <td className="small">{[u.unit, u.department].filter(Boolean).join(' · ')}{u.location && <div>{u.location}</div>}</td>
        <td className="small">{u.ou_access.map(o => ouName(o)).join(', ')}</td>
        <td className="small">{u.valid_until ? String(u.valid_until).slice(0, 10) : ''}</td>
        <td><span className={`tag ${u.status}`}>{u.status}</span></td>
        <td>{u.roles.map(r => <span key={r.id} className={`tag ${r.status}`} title={r.status}>{roleName(r.role)} · {r.orgId ? ouShort(r.orgId) : 'all OUs'}{r.status === 'PENDING' ? ' (pending)' : ''}
          {r.status === 'ACTIVE' && <button className="btn ghost sm" style={{ border: 0, padding: '0 0 0 4px' }} title="Remove role"
            onClick={() => confirm(`Remove ${roleName(r.role)} from ${u.full_name}?`) && act(() => api(`/api/role-grants/${r.id}/revoke`, {}), 'Role removed')}>×</button>}</span>)}</td>
        <td className="small">{fmt(u.last_login_at)}</td>
        <td className="small">{fmt(u.created_at)}<div>{u.created_by_name ?? 'install'}</div></td>
        <td className="small">{u.request_ref}</td>
      </tr>} />}</tbody></table></div>
    {modal?.kind === 'new' && <NewUser onClose={() => setModal(null)} onSave={b => act(() => api('/api/users', b), `User created; a set-password link has been e-mailed to ${b.loginId}${b.roles?.length ? `; ${b.roles.length} role(s) wait for a second Admin` : ''}`)} />}
    {modal?.kind === 'details' && <Details u={modal.u} onClose={() => setModal(null)} onSave={b => act(async () => { const r = await api<any>(`/api/users/${modal.u.id}/access`, b); setLast(r); },
      `Saved${b.add.length ? `; ${b.add.length} role(s) sent to a second Admin as one request` : ''}${b.remove.length ? `; ${b.remove.length} role(s) removed` : ''}`)} />}
        {modal?.kind === 'history' && <History entity="app_user" keyValue={modal.u.login_id} title={modal.u.full_name} onClose={() => setModal(null)} />}
    {modal?.kind === 'end' && <EndUser u={modal.u} onClose={() => setModal(null)} onSave={b => act(() => api(`/api/users/${modal.u.id}/end`, b), 'User ended; sessions closed and roles removed')} />}
  </>;
}

function OuPick({ value, onChange }: { value: number[]; onChange: (v: number[]) => void }) {
  return <div className="chips">{OUS.map(([id, name]) => <button type="button" key={id} className={`chip ${value.includes(id) ? 'on' : ''}`}
    onClick={() => onChange(value.includes(id) ? value.filter(x => x !== id) : [...value, id])}>{name}</button>)}
    <button type="button" className="chip" onClick={() => onChange(OUS.map(o => o[0]))}>All</button></div>;
}

type Cell = { grantId?: number; status?: 'ACTIVE' | 'PENDING'; all?: boolean };
/** Roles × OUs (Mitesh 24-Nov): shows what the user holds (ticked), what waits for approval, and lets the Admin tick roles to add or untick to remove. */
function RoleMatrix({ ous, roles, held, add, remove, onChange }: { ous: number[]; roles: string[][];
  held: { id: number; role: string; orgId: number | null; status: string }[]; add: { role: string; orgId: number }[]; remove: number[];
  onChange: (add: { role: string; orgId: number }[], remove: number[]) => void }) {
  const cell = (role: string, o: number): Cell => {
    const g = held.find(h => h.role === role && (h.orgId === o || h.orgId == null));
    return g ? { grantId: g.id, status: g.status as any, all: g.orgId == null } : {};
  };
  const isAdd = (role: string, o: number) => add.some(a => a.role === role && a.orgId === o);
  const toggle = (role: string, o: number) => {
    const c = cell(role, o);
    if (c.grantId && c.status === 'PENDING') return;
    if (c.grantId) {
      if (remove.includes(c.grantId)) {   // undo the removal (and the OUs added to replace an all-OU grant)
        onChange(c.all ? add.filter(a => !(a.role === role && ous.includes(a.orgId))) : add, remove.filter(x => x !== c.grantId));
      } else if (c.all) {                 // an all-OU grant: remove it and ask again for the other OUs
        onChange([...add, ...ous.filter(x => x !== o).map(x => ({ role, orgId: x }))], [...remove, c.grantId]);
      } else onChange(add, [...remove, c.grantId]);
    } else onChange(isAdd(role, o) ? add.filter(a => !(a.role === role && a.orgId === o)) : [...add, { role, orgId: o }], remove);
  };
  if (!ous.length) return <p className="small">Pick the OU access first.</p>;
  return <div className="wrap"><table className="tbl compact rolemx"><thead><tr><th>Role</th>{ous.map(o => <th key={o} className="c">{ouName(o)}</th>)}<th className="c">All</th></tr></thead>
    <tbody>{roles.map(([code, name]) => <tr key={code}><td>{name}</td>{ous.map(o => {
      const c = cell(code, o); const rm = !!c.grantId && remove.includes(c.grantId); const ad = isAdd(code, o);
      const on = (!!c.grantId && !rm) || ad;
      return <td key={o} className={`c ${c.status === 'PENDING' ? 'pend' : rm ? 'rm' : ad ? 'add' : on ? 'has' : ''}`}>
        <label className="mx"><input type="checkbox" checked={on} disabled={c.status === 'PENDING'} onChange={() => toggle(code, o)} />
          <span>{c.status === 'PENDING' ? 'waiting' : rm ? 'remove' : ad ? 'add' : on ? (c.all ? 'has (all)' : 'has') : ''}</span></label></td>; })}
      <td className="c"><button type="button" className="btn sm ghost" onClick={() => {
        const free = ous.filter(o => !cell(code, o).grantId && !isAdd(code, o));
        onChange([...add, ...free.map(o => ({ role: code, orgId: o }))], remove);
      }}>All</button></td></tr>)}</tbody></table>
    <p className="small">Ticked = held now. Tick to add (waits for a second Admin, as one request); untick to remove (at once). Waiting = already sent for approval.</p></div>;
}

function NewUser({ onClose, onSave }: { onClose: () => void; onSave: (b: any) => void }) {
  const [emp, setEmp] = useState<LovItem | null>(null);
  const [b, setB] = useState({ loginId: '', mobile: '', ouAccess: [] as number[], validUntil: '', requestRef: '' });
  const [add, setAdd] = useState<{ role: string; orgId: number }[]>([]);
  const dr = useDrafts<{ emp: LovItem | null; b: typeof b; add: typeof add }>('new_user');
  const staffRoles = ROLES.filter(r => r[0] !== 'SUPPLIER');
  // why Create is greyed out (Mitesh 24-Nov: the button stayed disabled with no reason shown)
  const why = !emp ? 'pick the employee' : !/@dorfketal\.com$/i.test(b.loginId) ? 'the user ID must be a @dorfketal.com address (for testing e.g. sharda.test@dorfketal.com – mail goes to the test mailbox)'
    : !b.ouAccess.length ? 'pick at least one OU' : b.requestRef.trim().length < 3 ? 'give the request reference' : '';
  const ok = !why;
  const roles = Object.entries(add.filter(a => b.ouAccess.includes(a.orgId)).reduce((m, a) => ({ ...m, [a.role]: [...(m[a.role] ?? []), a.orgId] }), {} as Record<string, number[]>))
    .map(([role, orgIds]) => ({ role, orgIds }));
  return <Modal title="Add user (Dorf Ketal staff)" onClose={onClose}>
    <div className="form4">
      <div className="span2"><Field label="Employee" req><Lov set="employee" value={emp?.code ?? null} onPick={(_c, i) => setEmp(i)} placeholder="Type the employee code or name" /></Field></div>
      <Field label="Full name"><input className="ro" disabled value={emp?.meaning ?? ''} /></Field>
      <Field label="Unit"><input className="ro" disabled value={emp?.attrs.unit ?? ''} /></Field>
      <Field label="Department"><input className="ro" disabled value={emp?.attrs.department ?? ''} /></Field>
      <Field label="Location"><input className="ro" disabled value={emp?.attrs.location ?? ''} /></Field>
      <Field label="User ID (DK e-mail)" req><input value={b.loginId} onChange={e => setB({ ...b, loginId: e.target.value.trim() })} placeholder="name.surname@dorfketal.com" /></Field>
      <Field label="Mobile"><input value={b.mobile} onChange={e => setB({ ...b, mobile: e.target.value })} placeholder="Optional" /></Field>
      <div className="span4"><Field label="OU access (operating units this user may work in)" req><OuPick value={b.ouAccess} onChange={ouAccess => setB({ ...b, ouAccess })} /></Field></div>
      <Field label="Valid until"><input type="date" value={b.validUntil} onChange={e => setB({ ...b, validUntil: e.target.value })} /></Field>
      <div className="span2"><Field label="Request reference" req><input value={b.requestRef} onChange={e => setB({ ...b, requestRef: e.target.value })} placeholder="Who asked, e-mail or ticket no." /></Field></div>
    </div>
    <h3 style={{ marginTop: 16 }}>Roles</h3>
    <RoleMatrix ous={OUS.map(o => o[0] as number).filter(o => b.ouAccess.includes(o))} roles={staffRoles} held={[]} add={add} remove={[]} onChange={a => setAdd(a)} />
    <p className="small">Name, unit, department and location come from the employee master. The person gets an e-mail with a single-use link (24 hours) to set their password. Admin cannot be held together with Approver or Master Data. Supplier users are created by supplier onboarding.</p>
    {why && <div className="small" style={{ color: 'var(--warn)' }}>To create: {why}.</div>}
    <div className="row"><button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn ghost" onClick={() => dr.save(`${emp?.meaning ?? 'No employee yet'}${b.loginId ? ` · ${b.loginId}` : ''}`, { emp, b, add })}>Save</button>
      <button className="btn" disabled={!ok} onClick={async () => { await dr.done(); onSave({ ...b, employeeCode: emp!.code, mobile: b.mobile || undefined, validUntil: b.validUntil || undefined, roles }); }}>Create</button></div>
    {dr.note && <div className="small">{dr.note}</div>}
    <DraftList d={dr} what="user" onOpen={x => { setEmp(x.emp); setB(x.b); setAdd(x.add); }} />
  </Modal>;
}

function Details({ u, onClose, onSave }: { u: U; onClose: () => void; onSave: (b: any) => void }) {
  // one form for details, OU access and roles (Mitesh 24-Nov); name, unit, department and location come from the employee master
  const [b, setB] = useState({ mobile: u.mobile ?? '', ouAccess: u.ou_access, validUntil: u.valid_until ? String(u.valid_until).slice(0, 10) : '', reason: '', employeeCode: '' });
  const [add, setAdd] = useState<{ role: string; orgId: number }[]>([]); const [remove, setRemove] = useState<number[]>([]);
  const link = !u.employee_code && u.user_type === 'STAFF';
  const opts = ROLES.filter(r => (u.user_type === 'SUPPLIER') === (r[0] === 'SUPPLIER'));
  const lost = u.roles.filter(r => r.orgId != null && !b.ouAccess.includes(r.orgId) && !remove.includes(r.id));
  return <Modal title={`Access – ${u.full_name}`} onClose={onClose}>
    <div className="form4">
      <div className="span2"><Field label={`Employee${link ? ' (link once)' : ''}`} hint={link ? 'Created at install without an employee code: link the employee master row once.' : undefined}>{link
        ? <Lov set="employee" value={b.employeeCode || null} onPick={c => setB({ ...b, employeeCode: c ?? '' })} placeholder="Type the employee code or name" />
        : <input className="ro" disabled value={u.employee_code ? `${u.employee_code} – ${u.full_name}` : u.full_name} />}</Field></div>
      <Field label="Unit"><input className="ro" disabled value={u.unit ?? ''} /></Field>
      <Field label="Department"><input className="ro" disabled value={u.department ?? ''} /></Field>
      <Field label="User ID (DK e-mail)"><input className="ro" disabled value={u.login_id} /></Field>
      <Field label="Location"><input className="ro" disabled value={u.location ?? ''} /></Field>
      <Field label="Mobile"><input value={b.mobile} onChange={e => setB({ ...b, mobile: e.target.value })} placeholder="Optional" /></Field>
      <Field label="Valid until"><input type="date" value={b.validUntil} onChange={e => setB({ ...b, validUntil: e.target.value })} /></Field>
      <div className="span4"><Field label="OU access (operating units this user may work in)" req><OuPick value={b.ouAccess} onChange={ouAccess => setB({ ...b, ouAccess })} /></Field></div>
    </div>
    <h3 style={{ marginTop: 16 }}>Roles by OU</h3>
    <RoleMatrix ous={OUS.map(o => o[0] as number).filter(o => b.ouAccess.includes(o))} roles={opts} held={u.roles} add={add.filter(a => b.ouAccess.includes(a.orgId))} remove={remove}
      onChange={(a, r) => { setAdd(a); setRemove(r); }} />
    {lost.length > 0 && <div className="msg warn">Taking away the OU also removes: {lost.map(r => `${roleName(r.role)} · ${ouShort(r.orgId!)}`).join(', ')}.</div>}
    <div className="form4" style={{ marginTop: 10 }}><div className="span4"><Field label="Request reference for this change" req>
      <input value={b.reason} onChange={e => setB({ ...b, reason: e.target.value })} placeholder="Who asked, e-mail or ticket no." /></Field></div></div>
    <p className="small">Added {fmt(u.created_at)} by {u.created_by_name ?? 'install'}{u.request_ref ? ` · original request: ${u.request_ref}` : ''}. The user ID cannot be changed; end the user and add a new one if needed. Admin cannot be held together with Approver or Master Data.</p>
    <div className="row"><button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn" disabled={!b.ouAccess.length || b.reason.trim().length < 3} onClick={() => onSave({ ...b, add: add.filter(a => b.ouAccess.includes(a.orgId)), remove })}>
        {add.length ? 'Save and send for approval' : 'Save'}</button></div>
  </Modal>;
}

function EndUser({ u, onClose, onSave }: { u: U; onClose: () => void; onSave: (b: any) => void }) {
  const [d, setD] = useState(new Date().toISOString().slice(0, 10)); const [reason, setReason] = useState('');
  return <Modal title={`End ${u.full_name}`} onClose={onClose}>
    <p>The login stops working at once, open sessions end and all roles are removed. The user and history stay for audit.</p>
    <div className="grid2"><div><label>End date</label><input type="date" value={d} onChange={e => setD(e.target.value)} /></div>
      <div><label>Reason</label><input value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. Left the company" /></div></div>
    <div className="row"><button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn danger" disabled={reason.trim().length < 3} onClick={() => onSave({ endDate: d, reason })}>End user</button></div>
  </Modal>;
}
