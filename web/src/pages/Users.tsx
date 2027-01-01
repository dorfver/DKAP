import { DataTable, type Col } from '../components/DataTable';
import { PagedRows } from '../components/Paged';
import { createPortal } from 'react-dom';
import { useEffect, useState } from 'react';
import { api, fmt, has, type Me } from '../api';
import { Lov, type LovItem } from '../components/Lov';
import { History } from '../components/History';
import { ConfirmAction, Field } from '../components/Ui';
import { DraftList, useDrafts } from '../components/Drafts';

// v48j1 (5.99zzzx): EXP_ADMIN, TRAVEL_DESK, EMPLOYEE (roles of v48h) were missing from Change access
const ROLES = [['REQUESTER', 'Requester'], ['APPROVER', 'Approver'], ['AP_FINANCE', 'AP Finance'], ['MASTER_DATA', 'Master Data'], ['INDEXER', 'Indexer'], ['CFO', 'CFO'], ['DIRECT_TAX', 'Direct Tax'], ['AP_MANAGER', 'AP Manager'], ['AVP_FINANCE', 'AVP / VP Finance'], ['GST_TAX', 'Tax team (GST)'], ['AUDITOR', 'Auditor (read-only)'], ['AP_ADMIN', 'AP Admin'], ['EXIM_TEAM', 'EXIM Team'], ['BRS_PREPARER', 'BRS Preparer'], ['BRS_REVIEWER', 'BRS Reviewer'], ['AR_TEAM', 'AR team (preparer)'], ['AR_APPROVER', 'AR approver'], ['AR_HEAD', 'AR Head'], ['SALES_HOD', 'Sales HOD (KPI deductions)'], ['SUPPLY_CHAIN', 'Supply Chain (LD deductions)'], ['EXP_ADMIN', 'Expense masters (Finance)'], ['TRAVEL_DESK', 'Travel Desk'], ['EMPLOYEE', 'Employee (expenses – normally by sign-in batch)'], ['ADMIN', 'Admin'], ['SUPPLIER', 'Supplier']];
const OUS = [[722, 'Taloja / Mumbai (722)'], [102, 'Dadra (102)'], [1193, 'Dahej (1193)'], [1499, 'Filtra / Lote (1499)'], [1801, 'Mundra (1801)']] as const;
export const roleName = (c: string) => ROLES.find(r => r[0] === c)?.[1] ?? c;
export const ouShort = (o: number) => OUS.find(x => x[0] === o)?.[1].replace(/ \(\d+\)$/, '') ?? String(o);
export const ouName = (o: number | null) => o == null ? 'All OUs' : OUS.find(x => x[0] === o)?.[1] ?? String(o);

type U = { id: number; login_id: string; full_name: string; user_type: string; employee_code: string | null; status: string;
  last_login_at: string | null; roles: { id: number; role: string; orgId: number | null; status: string }[];
  mobile: string | null; ou_access: number[]; valid_until: string | null; request_ref: string | null; unit: string | null; department: string | null; location: string | null;
  created_at: string; created_by_name: string | null; supplier_number?: string | null; supplier_name?: string | null; supplier_ref?: string | null; supplier_status?: string | null };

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
  const [modal, setModal] = useState<null | { kind: 'new' } | { kind: 'end' | 'details' | 'view' | 'history'; u: U }>(null);
  const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const load = () => api<U[]>(`/api/users?q=${encodeURIComponent(q)}`).then(setRows).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [q]);
  // v48e (4.34): an error from a form shows inside that form (above Save) and the form stays open; the list shows only results
  const formErr = modal && msg?.t === 'err' ? msg.s : null;
  useEffect(() => { setMsg(null); }, [modal]);
  const act = async (f: () => Promise<unknown>, ok: string) => { try { await f(); setMsg({ t: 'ok', s: ok }); setModal(null); load(); } catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } };
  const admin = has(me, 'ADMIN'); const readOnly = !!me.readOnly; const [, setLast] = useState<any>(null);
  // v47h (3.75 / 3.76 point 6): Dorf Ketal users and supplier users on two tabs (Administration only)
  const [tab, setTab] = useState<'DK' | 'SUP'>('DK');
  const dk = rows.filter(u => u.user_type !== 'SUPPLIER'), sup = rows.filter(u => u.user_type === 'SUPPLIER');

  return <>
    <h1>Users and roles</h1><p className="sub">Each person has their own portal login. Users are created from the employee master. A new role takes effect only after a second Admin approves it.</p>
    <div className="filters"><div className="fld wide"><label>Search</label><input placeholder="name or user ID" value={q} onChange={e => setQ(e.target.value)} /></div>
      {admin && tab === 'DK' && <button className="btn" onClick={() => setModal({ kind: 'new' })}>Add user</button>}</div>
    <div className="steps" role="tablist" style={{ margin: '4px 0 12px' }}>
      <button role="tab" aria-current={tab === 'DK' ? 'step' : undefined} onClick={() => setTab('DK')}>Dorf Ketal users ({dk.length})</button>
      <button role="tab" aria-current={tab === 'SUP' ? 'step' : undefined} onClick={() => setTab('SUP')}>Supplier users ({sup.length})</button></div>
    {tab === 'SUP' && <p className="hint small">Supplier logins are created by supplier onboarding (invite), not here.</p>}
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <DataTable<U> key={tab} id={tab === 'DK' ? 'users' : 'users.sup'} title={tab === 'DK' ? 'Dorf Ketal users' : 'Supplier users'} rows={tab === 'DK' ? dk : sup} sticky={2} empty="No users." cols={[
      { key: 'status', label: 'Status', render: u => <span className={`tag ${u.status}`}>{u.status}</span> },
      { key: 'full_name', label: 'Name', value: u => `${u.full_name} ${u.employee_code ?? ''}`, render: u => <>{u.full_name}{u.employee_code && <div className="small mono">{u.employee_code}</div>}</> },
      { key: 'login_id', label: 'User ID', render: u => <span className="mono">{u.login_id}</span> },
      ...(tab === 'DK' ? [{ key: 'unit', label: 'Unit / department', value: (u: U) => [u.unit, u.department, u.location].filter(Boolean).join(' · ') }] as Col<U>[]
        : [{ key: 'supplier_name', label: 'Supplier', value: (u: U) => `${u.supplier_name ?? ''} ${u.supplier_number ?? ''}`, render: (u: U) => <>{u.supplier_name ?? '—'}{u.supplier_number && <div className="small mono">{u.supplier_number}</div>}</>, width: 220 },
           { key: 'supplier_ref', label: 'Supplier request', value: (u: U) => u.supplier_ref ?? '', render: (u: U) => <span className="mono">{u.supplier_ref ?? ''}</span> },
           { key: 'supplier_status', label: 'Request status' }] as Col<U>[]),
      // v46d (Mitesh 30-Nov): OU access and roles are not shown in the list (Change access / Details shows them); can be added back under Columns
      { key: 'ou', label: 'OU access', hidden: true, value: u => u.ou_access.map(o => ouName(o)).join(', ') },
      { key: 'valid_until', label: 'Valid until', date: true },
      { key: 'roles', label: 'Roles', hidden: true, value: u => u.roles.map(r => `${roleName(r.role)} ${r.status}`).join(' '), render: u => <>{u.roles.map(r => <span key={r.id} className={`tag ${r.status}`} title={r.status}>{roleName(r.role)} · {r.orgId ? ouShort(r.orgId) : 'all OUs'}{r.status === 'PENDING' ? ' (pending)' : ''}
          {r.status === 'ACTIVE' && <ConfirmAction className="btn ghost sm" label="×" question={`Remove ${roleName(r.role)} from ${u.full_name}?`} yesLabel="Remove"
            onConfirm={() => act(() => api(`/api/role-grants/${r.id}/revoke`, {}), r.status === 'PENDING' ? 'Role request withdrawn' : 'Removal sent to a second Admin; the role stays until approved')} />}</span>)}</>, width: 220 },
      { key: 'last_login_at', label: 'Last sign-in', date: true, render: u => <span className="small">{fmt(u.last_login_at)}</span> },
      { key: 'created_at', label: 'Added', date: true, render: u => <span className="small">{fmt(u.created_at)}<div>{u.created_by_name ?? 'install'}</div></span> },
      ...(tab === 'DK' ? [{ key: 'request_ref', label: 'Request reference' }] as Col<U>[] : []),
      { key: 'act', label: 'Actions', noFilter: true, value: () => '', render: u => <span className="nw">
          {/* v48a point 9 (Decision Log 4.03 / 4.04): View opens the same Access form, read-only, on both tabs and for ended users */}
          <button className="btn ghost sm" onClick={() => setModal({ kind: 'view', u })}>View</button>{' '}
          {!readOnly && !['ENDED', 'DISABLED'].includes(u.status) && <>
          <button className="btn ghost sm" onClick={() => setModal({ kind: 'details', u })}>Change access</button>{' '}
          {u.status === 'LOCKED' && <button className="btn ghost sm" onClick={() => act(() => api(`/api/users/${u.id}/unlock`, {}), 'Unlocked')}>Unlock</button>}{' '}
          <button className="btn ghost sm" onClick={() => act(() => api(`/api/users/${u.id}/resend-invite`, {}), 'Set-password link sent')}>Send link</button>{' '}
          {Number(u.id) !== Number(me.id) && <button className="btn ghost sm" onClick={() => setModal({ kind: 'end', u })}>End</button>}</>}{' '}
          <button className="btn ghost sm" onClick={() => setModal({ kind: 'history', u })}>History</button></span> },
    ]} />
    {modal?.kind === 'new' && <NewUser err={formErr} onClose={() => setModal(null)} onSave={b => act(() => api('/api/users', b), `User created; a set-password link has been e-mailed to ${b.loginId}${b.roles?.length ? `; ${b.roles.length} role(s) wait for a second Admin` : ''}`)} />}
    {modal?.kind === 'view' && <Details view u={modal.u} onClose={() => setModal(null)} onSave={() => setModal(null)} />}
    {modal?.kind === 'details' && <Details u={modal.u} me={me} err={formErr} onClose={() => setModal(null)} onSave={b => act(async () => { const r = await api<any>(`/api/users/${modal.u.id}/access`, b); setLast(r); },
      `Saved${b.add.length ? `; ${b.add.length} role(s) sent to a second Admin as one request` : ''}${b.remove.length ? `; ${b.remove.length} role removal(s) wait for a second Admin` : ''}`)} />}
        {modal?.kind === 'history' && <History entity="app_user" keyValue={modal.u.login_id} title={modal.u.full_name} onClose={() => setModal(null)} />}
    {modal?.kind === 'end' && <EndUser u={modal.u} err={formErr} onClose={() => setModal(null)} onSave={b => act(() => api(`/api/users/${modal.u.id}/end`, b), 'User ended; sessions closed and roles removed')} />}
  </>;
}

function OuPick({ value, onChange }: { value: number[]; onChange: (v: number[]) => void }) {
  return <div className="chips">{OUS.map(([id, name]) => <button type="button" key={id} className={`chip ${value.includes(id) ? 'on' : ''}`}
    onClick={() => onChange(value.includes(id) ? value.filter(x => x !== id) : [...value, id])}>{name}</button>)}
    <button type="button" className="chip" onClick={() => onChange(OUS.map(o => o[0]))}>All</button></div>;
}

type Cell = { grantId?: number; status?: 'ACTIVE' | 'PENDING' | 'PENDING_REMOVE'; all?: boolean };
/** Roles × OUs (Mitesh 24-Nov): shows what the user holds (ticked), what waits for approval, and lets the Admin tick roles to add or untick to remove. */
function RoleMatrix({ ous, roles, held, add, remove, onChange, view }: { ous: number[]; roles: string[][]; view?: boolean;
  held: { id: number; role: string; orgId: number | null; status: string }[]; add: { role: string; orgId: number }[]; remove: number[];
  onChange: (add: { role: string; orgId: number }[], remove: number[]) => void }) {
  const cell = (role: string, o: number): Cell => {
    const g = held.find(h => h.role === role && (h.orgId === o || h.orgId == null));
    return g ? { grantId: g.id, status: g.status as any, all: g.orgId == null } : {};
  };
  const isAdd = (role: string, o: number) => add.some(a => a.role === role && a.orgId === o);
  const toggle = (role: string, o: number) => {
    const c = cell(role, o);
    if (view || (c.grantId && ['PENDING', 'PENDING_REMOVE'].includes(c.status ?? ''))) return;
    if (c.grantId) {
      if (remove.includes(c.grantId)) {   // undo the removal (and the OUs added to replace an all-OU grant)
        onChange(c.all ? add.filter(a => !(a.role === role && ous.includes(a.orgId))) : add, remove.filter(x => x !== c.grantId));
      } else if (c.all) {                 // an all-OU grant: remove it and ask again for the other OUs
        onChange([...add, ...ous.filter(x => x !== o).map(x => ({ role, orgId: x }))], [...remove, c.grantId]);
      } else onChange(add, [...remove, c.grantId]);
    } else onChange(isAdd(role, o) ? add.filter(a => !(a.role === role && a.orgId === o)) : [...add, { role, orgId: o }], remove);
  };
  if (!ous.length) return <p className="small">Pick the OU access first.</p>;
  return <div className="wrap"><table className="tbl compact rolemx"><thead><tr><th>Role</th>{ous.map(o => <th key={o} className="c">{ouName(o)}</th>)}{!view && <th className="c">All</th>}</tr></thead>
    <tbody>{roles.map(([code, name]) => <tr key={code}><td>{name}</td>{ous.map(o => {
      const c = cell(code, o); const rm = !!c.grantId && remove.includes(c.grantId); const ad = isAdd(code, o);
      const on = (!!c.grantId && !rm) || ad;
      return <td key={o} className={`c ${c.status === 'PENDING' ? 'pend' : c.status === 'PENDING_REMOVE' ? 'pend rm' : rm ? 'rm' : ad ? 'add' : on ? 'has' : ''}`}>
        <label className="mx"><input type="checkbox" checked={on} disabled={view || c.status === 'PENDING' || c.status === 'PENDING_REMOVE'} onChange={() => toggle(code, o)} />
          <span>{c.status === 'PENDING' ? 'waiting' : c.status === 'PENDING_REMOVE' ? 'to remove – waiting' : rm ? 'remove' : ad ? 'add' : on ? (c.all ? 'has (all)' : 'has') : ''}</span></label></td>; })}
      {!view && <td className="c"><button type="button" className="btn sm ghost" onClick={() => {
        const free = ous.filter(o => !cell(code, o).grantId && !isAdd(code, o));
        onChange([...add, ...free.map(o => ({ role: code, orgId: o }))], remove);
      }}>All</button></td>}</tr>)}</tbody></table>
    <p className="small">Ticked = held now. Tick to add (waits for a second Admin, as one request); untick to remove (at once). Waiting = already sent for approval.</p></div>;
}

function NewUser({ onClose, onSave, err }: { onClose: () => void; onSave: (b: any) => void; err?: string | null }) {
  const [emp, setEmp] = useState<LovItem | null>(null);
  const [b, setB] = useState({ loginId: '', mobile: '', ouAccess: [] as number[], validUntil: '', requestRef: '' });
  const [add, setAdd] = useState<{ role: string; orgId: number }[]>([]); const [test, setTest] = useState(false);
  const dr = useDrafts<{ emp: LovItem | null; b: typeof b; add: typeof add }>('new_user');
  const staffRoles = ROLES.filter(r => r[0] !== 'SUPPLIER');
  // why Create is greyed out (Mitesh 24-Nov: the button stayed disabled with no reason shown)
  // v48k (review E1): the user ID and mobile come from the employee master; typing only for a test login (…test@dorfketal.com)
  const empMail = String(emp?.attrs.email ?? ''); const dkMail = /@dorfketal\.com$/i.test(empMail);
  const why = !emp ? 'pick the employee' : test ? (!/test\d*@dorfketal\.com$/i.test(b.loginId) ? 'a test login ends with test@dorfketal.com (e.g. sharda.test@dorfketal.com – mail goes to the test mailbox)' : '')
      || (!b.ouAccess.length ? 'pick at least one OU' : b.requestRef.trim().length < 3 ? 'give the request reference' : '')
    : !dkMail ? `the employee master has no Dorf Ketal e-mail for this employee (${empMail || 'empty'}) – Master Data updates the employee master first`
    : !b.ouAccess.length ? 'pick at least one OU' : b.requestRef.trim().length < 3 ? 'give the request reference' : '';
  const ok = !why;
  const roles = Object.entries(add.filter(a => b.ouAccess.includes(a.orgId)).reduce((m, a) => ({ ...m, [a.role]: [...(m[a.role] ?? []), a.orgId] }), {} as Record<string, number[]>))
    .map(([role, orgIds]) => ({ role, orgIds }));
  return <Modal title="Add user (Dorf Ketal staff)" onClose={onClose}>
    <div className="form4">
      <div className="span2"><Field label="Employee" req><Lov set="employee" value={emp?.code ?? null} placeholder="Type the employee code or name"
        onPick={(_c, i) => { setEmp(i); setTest(false); setB({ ...b, loginId: /@dorfketal\.com$/i.test(String(i?.attrs.email ?? '')) ? String(i?.attrs.email) : '', mobile: String(i?.attrs.mobile ?? '') }); }} /></Field></div>
      <Field label="Full name"><input className="ro" disabled value={emp?.meaning ?? ''} /></Field>
      <Field label="Unit"><input className="ro" disabled value={emp?.attrs.unit ?? ''} /></Field>
      <Field label="Department"><input className="ro" disabled value={emp?.attrs.department ?? ''} /></Field>
      <Field label="Location"><input className="ro" disabled value={emp?.attrs.location ?? ''} /></Field>
      <Field label="User ID (e-mail, employee master)" req hint={<label className="chk small" style={{ minHeight: 0, margin: 0 }}><input type="checkbox" checked={test} onChange={e => { setTest(e.target.checked); setB({ ...b, loginId: e.target.checked ? '' : (dkMail ? empMail : '') }); }} /> Test login (…test@dorfketal.com)</label>}>
        {test ? <input value={b.loginId} onChange={e => setB({ ...b, loginId: e.target.value.trim() })} placeholder="name.test@dorfketal.com" />
          : <input className="ro" readOnly value={b.loginId} placeholder="From the employee master" />}</Field>
      <Field label="Mobile (employee master)"><input className="ro" readOnly value={b.mobile} placeholder="Not in the employee master" /></Field>
      <div className="span4"><Field label="OU access (operating units this user may work in)" req><OuPick value={b.ouAccess} onChange={ouAccess => setB({ ...b, ouAccess })} /></Field></div>
      <Field label="Valid until"><input type="date" value={b.validUntil} onChange={e => setB({ ...b, validUntil: e.target.value })} /></Field>
      <div className="span2"><Field label="Request reference" req><input value={b.requestRef} onChange={e => setB({ ...b, requestRef: e.target.value })} placeholder="Who asked, e-mail or ticket no." /></Field></div>
    </div>
    <h3 style={{ marginTop: 16 }}>Roles</h3>
    <RoleMatrix ous={OUS.map(o => o[0] as number).filter(o => b.ouAccess.includes(o))} roles={staffRoles} held={[]} add={add} remove={[]} onChange={a => setAdd(a)} />
    <p className="small">Name, unit, department, location, user ID (e-mail) and mobile come from the employee master. The person gets an e-mail with a single-use link (24 hours) to set their password. Admin cannot be held together with Approver or Master Data. Supplier users are created by supplier onboarding.</p>
    {why && <div className="small" style={{ color: 'var(--warn)' }}>To create: {why}.</div>}
    {err && <div className="msg err" role="alert">{err}</div>}
    <div className="row"><button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn ghost" onClick={() => dr.save(`${emp?.meaning ?? 'No employee yet'}${b.loginId ? ` · ${b.loginId}` : ''}`, { emp, b, add })}>Save</button>
      <button className="btn" disabled={!ok} onClick={async () => { await dr.done(); onSave({ ...b, loginId: test ? b.loginId : '', employeeCode: emp!.code, mobile: b.mobile || undefined, validUntil: b.validUntil || undefined, roles }); }}>Create</button></div>
    {dr.note && <div className="small">{dr.note}</div>}
    <DraftList d={dr} what="user" onOpen={x => { setEmp(x.emp); setB(x.b); setAdd(x.add); }} />
  </Modal>;
}

function Details({ u, onClose, onSave, view, me, err }: { u: U; onClose: () => void; onSave: (b: any) => void; view?: boolean; me?: Me; err?: string | null }) {
  // one form for details, OU access and roles (Mitesh 24-Nov); name, unit, department and location come from the employee master
  const [b, setB] = useState({ mobile: u.mobile ?? '', ouAccess: u.ou_access, validUntil: u.valid_until ? String(u.valid_until).slice(0, 10) : '', reason: '', employeeCode: '' });
  const [add, setAdd] = useState<{ role: string; orgId: number }[]>([]); const [remove, setRemove] = useState<number[]>([]);
  const link = !view && !u.employee_code && u.user_type === 'STAFF';
  const [picked, setPicked] = useState<any>(null);
  const opts = ROLES.filter(r => (u.user_type === 'SUPPLIER') === (r[0] === 'SUPPLIER'));
  const lost = u.roles.filter(r => r.orgId != null && !b.ouAccess.includes(r.orgId) && !remove.includes(r.id));
  return <Modal title={`${view ? 'View access' : 'Access'} – ${u.full_name}`} onClose={onClose}>
    {!view && me && Number(u.id) === Number(me.id) && <div className="msg info">Change to your own access – the other Admin approves it (you cannot approve it yourself).</div>}
    {view && <div className="msg info">View only – {u.status}. Nothing can be changed here{u.status === 'ENDED' || u.status === 'DISABLED' ? '' : '; use Change access to ask for a change'}.</div>}
    <div className="form4">
      <div className="span2"><Field label={`Employee${link ? ' (link once)' : ''}`} hint={link ? 'Created at install without an employee code: link the employee master row once.' : undefined}>{link
        ? <Lov set="employee" value={b.employeeCode || null} onPick={(c, i) => { setB({ ...b, employeeCode: c ?? '' }); setPicked(i); }} placeholder="Type the employee code or name" />
        : <input className="ro" disabled value={u.employee_code ? `${u.employee_code} – ${u.full_name}` : u.full_name} />}</Field></div>
      {/* v48f (tracker row 24): link once - unit, department and location show as soon as the employee is picked */}
      <Field label="Unit"><input className="ro" disabled value={picked?.attrs?.unit ?? u.unit ?? ''} /></Field>
      <Field label="Department"><input className="ro" disabled value={picked?.attrs?.department ?? u.department ?? ''} /></Field>
      <Field label="User ID (DK e-mail)"><input className="ro" disabled value={u.login_id} /></Field>
      <Field label="Location"><input className="ro" disabled value={picked?.attrs?.location ?? u.location ?? ''} /></Field>
      <Field label="Mobile"><input value={b.mobile} disabled={view} className={view ? 'ro' : undefined} onChange={e => setB({ ...b, mobile: e.target.value })} placeholder={view ? '' : 'Optional'} /></Field>
      <Field label="Valid until"><input type="date" value={b.validUntil} disabled={view} className={view ? 'ro' : undefined} onChange={e => setB({ ...b, validUntil: e.target.value })} /></Field>
      <div className="span4"><Field label="OU access (operating units this user may work in)" req>{view ? <input className="ro" disabled value={b.ouAccess.map(o => ouName(o)).join(', ') || 'None'} /> : <OuPick value={b.ouAccess} onChange={ouAccess => setB({ ...b, ouAccess })} />}</Field></div>
    </div>
    <h3 style={{ marginTop: 16 }}>Roles by OU</h3>
    <RoleMatrix ous={OUS.map(o => o[0] as number).filter(o => b.ouAccess.includes(o) || (view && u.roles.some(r => r.orgId === o || r.orgId == null)))} roles={opts} held={u.roles} add={add.filter(a => b.ouAccess.includes(a.orgId))} remove={remove} view={view}
      onChange={(a, r) => { setAdd(a); setRemove(r); }} />
    {lost.length > 0 && <div className="msg warn">Taking away the OU also removes: {lost.map(r => `${roleName(r.role)} · ${ouShort(r.orgId!)}`).join(', ')}.</div>}
    {!view && <div className="form4" style={{ marginTop: 10 }}><div className="span4"><Field label="Request reference for this change" req>
      <input value={b.reason} onChange={e => setB({ ...b, reason: e.target.value })} placeholder="Who asked, e-mail or ticket no." /></Field></div></div>}
    <p className="small">Added {fmt(u.created_at)} by {u.created_by_name ?? 'install'}{u.request_ref ? ` · original request: ${u.request_ref}` : ''}. The user ID cannot be changed; end the user and add a new one if needed. Admin cannot be held together with Approver or Master Data.</p>
    {err && <div className="msg err" role="alert">{err}</div>}
    {view ? <div className="row"><button className="btn" onClick={onClose}>Close</button></div> : <div className="row"><button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn" disabled={!b.ouAccess.length || b.reason.trim().length < 3} onClick={() => onSave({ ...b, add: add.filter(a => b.ouAccess.includes(a.orgId)), remove })}>
        {add.length || remove.length ? 'Save and send for approval' : 'Save'}</button></div>}
  </Modal>;
}

function EndUser({ u, onClose, onSave, err }: { u: U; onClose: () => void; onSave: (b: any) => void; err?: string | null }) {
  const [d, setD] = useState(new Date().toISOString().slice(0, 10)); const [reason, setReason] = useState('');
  return <Modal title={`End ${u.full_name}`} onClose={onClose}>
    <p>The login stops working at once, open sessions end and all roles are removed. The user and history stay for audit.</p>
    <div className="grid2"><div><label>End date</label><input type="date" value={d} onChange={e => setD(e.target.value)} /></div>
      <div><label>Reason</label><input value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. Left the company" /></div></div>
    {err && <div className="msg err" role="alert">{err}</div>}
    <div className="row"><button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn danger" disabled={reason.trim().length < 3} onClick={() => onSave({ endDate: d, reason })}>End user</button></div>
  </Modal>;
}
