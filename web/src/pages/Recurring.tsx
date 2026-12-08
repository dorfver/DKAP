// Recurring bills as in the prototype (point 15): schedules set up from agreements, this month's status, Generate bill.
import { useEffect, useState } from 'react';
import { api, has, type Me } from '../api';
import { MASTERS, Edit } from './Masters';
import { Bills } from './Invoices';
import { DraftList, useDrafts } from '../components/Drafts';

const inr = (n: number) => '₹' + Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const monthName = (p: string) => new Date(p + '-01T00:00:00').toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }).replace(' ', '-');

export function Recurring({ me }: { me: Me }) {
  const M = MASTERS.find(m => m.entity === 'recurring_schedule')!;
  const [d, setD] = useState<{ period: string; due: number; rows: any[] } | null>(null);
  const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null); const [busy, setBusy] = useState<number | null>(null);
  const [edit, setEdit] = useState<null | { action: 'CREATE' | 'UPDATE' | 'END'; row?: any; preset?: any; reason0?: string }>(null);
  const dr = useDrafts<{ v: any; reason: string }>('master:recurring_schedule');
  const ap = has(me, 'AP_FINANCE');
  const load = () => api<any>('/api/recurring').then(setD).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, []);
  const gen = async (id: number) => { setBusy(id); setMsg(null); try { await api(`/api/recurring/${id}/generate`, {}); setMsg({ t: 'ok', s: 'Bill generated; it is in the AP review queue' }); load(); } catch (e: any) { setMsg({ t: 'err', s: e.message }); } finally { setBusy(null); } };
  const STATE: Record<string, [string, string]> = { GENERATED: ['ok', 'Generated'], DUE: ['bad', 'Due – not generated'], UPCOMING: ['', 'Later this month'], OUTSIDE: ['', 'Outside the schedule dates'] };
  return <>
    <div className="head"><div><h1>Recurring bills</h1><p className="sub">Fixed monthly charges where the party sends no invoice (rent, leases). Each schedule is set up from an agreement (D31) and approved by a second Finance user. On the set day the portal prepares the bill and tells AP; after AP approves, it is posted to Oracle like any non-PO bill.</p></div>
      {ap && <button className="btn" onClick={() => { dr.setId(null); setEdit({ action: 'CREATE' }); }}>+ New schedule</button>}</div>
    {ap && <DraftList d={dr} what="schedule" onOpen={x => setEdit({ action: 'CREATE', preset: x.v, reason0: x.reason })} />}
    {d && d.due > 0 && <div className="msg warn"><b>{d.due} bill(s) due this month not generated yet.</b> Generate them below; AP is reminded daily until done.</div>}
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="wrap"><table className="tbl"><thead><tr><th>Schedule</th><th>Party / charge</th><th>Location</th><th className="num">Monthly amount</th><th>GL</th><th>TDS</th><th>GST</th><th>Day</th><th>{d ? monthName(d.period) : ''}</th><th /></tr></thead>
      <tbody>{d?.rows.map(r => { const [k, l] = STATE[r.state]; return <tr key={r.id}>
        <td className="mono">RB-{String(r.id).padStart(2, '0')}<div className="small">{r.agreement_no ?? 'no agreement'}</div></td>
        <td>{r.description}<div className="small">{r.supplier_name}</div>{r.agreement_title && <div className="small">{r.agreement_title}</div>}</td>
        <td>{r.dashboard_location ?? '—'}<div className="small">{r.location_code}</div></td>
        <td className="num">{inr(r.amount)}</td><td className="mono small">{r.gl_account}</td>
        <td className="small">{r.tds_section ?? 'From the Oracle site'}</td>
        <td className="small">{r.reverse_charge ? <>RCM {Number(r.gst_rate)}% – party not GST registered<div><b>RCM {inr(r.rcm)}</b></div></> : r.gst_type === 'NONE' ? 'No GST' : `${r.gst_type} ${Number(r.gst_rate)}% charged by the party`}</td>
        <td>{r.day_of_month}</td>
        <td><span className={`pill ${k}`}>{l}</span>{r.bill_ref && <div className="small mono">{r.bill_ref} · {r.bill_status}</div>}</td>
        <td style={{ whiteSpace: 'nowrap' }}>{ap && r.state === 'DUE' && <button className="btn sm" disabled={busy === r.id || !r.canGenerate} title={r.canGenerate ? '' : 'Supplier not linked on the portal yet'} onClick={() => gen(r.id)}>Generate bill</button>}
          {ap && <> <button className="btn ghost sm" onClick={() => setEdit({ action: 'UPDATE', row: r })}>Change</button> <button className="btn ghost sm" onClick={() => setEdit({ action: 'END', row: r })}>End</button></>}</td></tr>; })}
        {d && !d.rows.length && <tr><td colSpan={10} className="small">No schedules yet. Add the agreement first (Invoices › Agreements & rate contracts), then + New schedule.</td></tr>}</tbody></table></div>
    <p className="small" style={{ marginTop: 8 }}>The generated bill carries a portal reference and the agreement as its document. GST: when the landlord is not GST registered, Dorf Ketal pays GST under reverse charge (Mitesh, 13-Nov); the bill carries the RCM tax lines (self-assessed, recoverable) through the JAI interface.</p>
    <h2 style={{ marginTop: 18 }}>Bills prepared from the schedules</h2>
    <Bills me={me} scope="all" kind="RECURRING" title={['', '']} />
    {edit && <Edit m={M} action={edit.action} row={edit.row} preset={edit.preset} reason0={edit.reason0} drafts={edit.action === 'CREATE' ? dr : undefined} onClose={() => setEdit(null)}
      onSaved={async s => { if (edit.action === 'CREATE') await dr.done(); setEdit(null); setMsg({ t: 'ok', s }); load(); }} />}
  </>;
}
