import { PagedRows } from '../components/Paged';
// Supporting-document checklist as in the prototype (D35): one row per expense group – its GL accounts and its documents (M / W).
import { useEffect, useState } from 'react';
import { api, has, type Me } from '../api';
import { History } from '../components/History';
import { MASTERS, Edit } from './Masters';

export function DocChecklist({ me }: { me: Me }) {
  const G = MASTERS.find(m => m.entity === 'expense_group')!; const D = MASTERS.find(m => m.entity === 'doc_checklist')!;
  const [groups, setGroups] = useState<any[]>([]); const [docs, setDocs] = useState<any[]>([]); const [pend, setPend] = useState<string[]>([]);
  const [q, setQ] = useState(''); const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const [edit, setEdit] = useState<null | { m: typeof G; action: 'CREATE' | 'UPDATE' | 'END'; row?: any }>(null);
  const [hist, setHist] = useState<null | { entity: string; key: string; title: string }>(null);
  const canEdit = has(me, 'AP_FINANCE');
  const load = () => Promise.all([api<any>('/api/masters/expense_group?limit=500'), api<any>('/api/masters/doc_checklist?limit=1000')])
    .then(([g, d]) => { setGroups(g.rows.filter((x: any) => x.active !== false)); setDocs(d.rows.filter((x: any) => x.active !== false)); setPend([...g.pending.map((k: string) => 'g' + k), ...d.pending.map((k: string) => 'd' + k)]); })
    .catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, []);
  const t = q.trim().toLowerCase();
  const shown = groups.filter(g => !t || `${g.name} ${g.accounts} ${docs.filter(d => d.expense_group_id === g.id).map(d => d.document).join(' ')}`.toLowerCase().includes(t));
  return <>
    <h1>Supporting-document checklist</h1>
    <p className="sub">D35: per expense group (by GL natural account). M blocks submit; W warns. A bill's GL account picks its group: each group is defined by its accounts (single accounts or ranges). Finance maintains it with maker-checker; every change is a request a second AP Finance user approves.</p>
    <div className="filters"><div className="fld wide"><label>Search</label><input placeholder="group, account or document" value={q} onChange={e => setQ(e.target.value)} /></div>
      <span className="small cnt">{shown.length} groups{pend.length ? ` · ${pend.length} changes waiting for approval` : ''}</span>
      {canEdit && <button className="btn" onClick={() => setEdit({ m: G, action: 'CREATE' })}>Add expense group</button>}
      {canEdit && <button className="btn ghost" onClick={() => setEdit({ m: D, action: 'CREATE' })}>Add document</button>}</div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="wrap"><table className="tbl"><thead><tr><th>Expense group</th><th>GL accounts</th><th>Documents</th></tr></thead>
      <tbody>{<PagedRows rows={shown} render={g => <tr key={g.id}>
        <td><b>{g.name}</b>{g.note && <div className="small">{g.note}</div>}
          <div className="prow" style={{ gap: 4, marginTop: 6 }}>
            {pend.includes('g' + g.id) ? <span className="tag PENDING">change waiting</span> : canEdit && <>
              <button className="btn ghost sm" onClick={() => setEdit({ m: G, action: 'UPDATE', row: g })}>Change</button>
              <button className="btn ghost sm" onClick={() => setEdit({ m: G, action: 'END', row: g })}>Remove</button></>}
            <button className="btn ghost sm" onClick={() => setHist({ entity: 'expense_group', key: String(g.id), title: g.name })}>History</button></div></td>
        <td className="mono">{String(g.accounts).split(/\s*,\s*/).join(', ')}</td>
        <td>{docs.filter(d => d.expense_group_id === g.id).map(d => <div key={d.id} className="prow" style={{ gap: 6, marginBottom: 4 }}>
          <span className={`pill ${d.level === 'M' ? 'info' : ''}`} title={d.level === 'M' ? 'Mandatory' : 'Warning'}>{d.level}</span><span>{d.document}</span>
          {pend.includes('d' + d.id) ? <span className="tag PENDING">change waiting</span> : canEdit && <>
            <button className="btn ghost sm" onClick={() => setEdit({ m: D, action: 'UPDATE', row: d })}>Change</button>
            <button className="btn ghost sm" onClick={() => setEdit({ m: D, action: 'END', row: d })}>Remove</button></>}</div>)}
          {canEdit && <button className="btn ghost sm" onClick={() => setEdit({ m: D, action: 'CREATE', row: undefined, ...{ preset: { expense_group_id: g.id } } } as any)}>+ Add document</button>}</td></tr>} />}
        {!shown.length && <tr><td colSpan={3} className="small">No expense groups.</td></tr>}</tbody></table></div>
    <p className="small" style={{ marginTop: 8 }}>Every invoice also needs the tax invoice PDF, the e-invoice QR when the supplier is above the limit, and the agreement reference where one exists. Groups not listed: invoice only, AP to review. Labour PF/ESIC challans are kept once per contractor per wage month and linked to every invoice of that month.</p>
    {hist && <History entity={hist.entity} keyValue={hist.key} title={hist.title} onClose={() => setHist(null)} />}
    {edit && <Edit m={edit.m} action={edit.action} row={edit.row} preset={(edit as any).preset} onClose={() => setEdit(null)} onSaved={s => { setEdit(null); setMsg({ t: 'ok', s }); load(); }} />}
  </>;
}
