// v44 My work (item 7, Mitesh 26-Nov): everything waiting on me with its SLA clock (working days Monday to Saturday),
// overdue items escalated to me, reassignment within the same role, and the MSME master update tasks (item 8).
import { useEffect, useState } from 'react';
import { api, fmt, has, type Me } from '../api';
import { DataTable, type Col } from '../components/DataTable';
import { Pill } from '../components/Ui';

type W = { id: number; type: string; typeLabel: string; entity: string; entityId: number; step: string; title: string; location: string | null;
  ownerId: number | null; ownerName: string | null; ownerRole: string | null; assignedBy: string | null; startedAt: string; slaDays: number | null; dueAt: string | null;
  overdue: boolean; dueToday: boolean; remindedAt: string | null; esc1At: string | null; esc1To: string | null; esc1Note: string | null;
  esc2At: string | null; esc2To: string | null; esc2Note: string | null; status: string; closedAt: string | null; canReassign: boolean };
type Sum = { open: number; overdue: number; dueToday: number; escalated: number; byType: { type: string; label: string; open: number; overdue: number; dueToday: number }[] };

const PAGE_OF: Record<string, string> = { supplier_case: 'onboarding', bank_change: 'bankchg', index_item: 'indexq', sanction_hit: 'sanctions', supplier_doc: 'docexp',
  change_request: 'approvals', role_grant: 'approvals', advance_close: 'advage' };
const state = (w: W) => w.status === 'DONE' ? ['Done', 'ok'] : w.overdue && w.esc1At ? ['Overdue – escalated', 'bad'] : w.overdue ? ['Overdue', 'bad'] : w.dueToday ? ['Due today', 'warn'] : ['On time', 'ok'];

export function MyWork({ me, go, openBill }: { me: Me; go: (id: string) => void; openBill: (id: number) => void }) {
  const boss = has(me, 'AP_MANAGER', 'ADMIN', 'CFO');
  const [scope, setScope] = useState<'mine' | 'escalated' | 'all' | 'done' | 'msme'>('mine');
  const [rows, setRows] = useState<W[] | null>(null); const [sum, setSum] = useState<Sum | null>(null);
  const [type, setType] = useState<string | null>(null);
  const [re, setRe] = useState<W | null>(null); const [err, setErr] = useState('');
  const load = () => {
    if (scope === 'msme') return;
    setRows(null);
    api<W[]>(`/api/work?scope=${scope === 'done' ? 'mine&done=1' : scope}`).then(setRows).catch(e => setErr(e.message));
    api<Sum>('/api/work/summary').then(setSum).catch(() => {});
  };
  useEffect(load, [scope]);
  // v48f (tracker row 18): a PO copy item opens the PO page whatever the PO's status (also "Requires reapproval")
  const open = (w: W) => w.entity === 'invoice' ? openBill(w.entityId) : w.entity === 'msme_task' ? setScope('msme')
    : w.entity === 'po_copy' ? (() => { try { sessionStorage.setItem('dkap.po.openCopy', String(w.entityId)); } catch { /* private mode */ } go('polook'); })()
    : w.entity === 'brs_queue' ? go('brsq') : w.entity === 'agreement' ? go('agr') : PAGE_OF[w.entity] && go(PAGE_OF[w.entity]);
  const shown = (rows ?? []).filter(w => !type || w.type === type);

  const cols: Col<W>[] = [
    { key: 'state', label: 'Status', value: w => state(w)[0], render: w => <Pill k={state(w)[1]}>{state(w)[0]}</Pill>, nowrap: true },
    { key: 'title', label: 'Item', render: w => <a href="#" onClick={e => { e.preventDefault(); open(w); }}>{w.title}</a>, width: 220 },
    { key: 'typeLabel', label: 'Work', value: w => `${w.typeLabel}${w.step ? ` ${w.step}` : ''}`, nowrap: true },
    { key: 'location', label: 'Location' },
    { key: 'ownerName', label: 'Owner', value: w => w.ownerName ?? (w.ownerRole ? `${w.ownerRole} team` : 'No owner') },
    { key: 'assignedBy', label: 'Why this owner', hidden: true },
    { key: 'startedAt', label: 'Arrived', date: true },
    { key: 'slaDays', label: 'SLA (working days)', num: false },
    { key: 'dueAt', label: 'Due', value: w => w.dueAt, render: w => w.dueAt ? fmt(w.dueAt) : '—', date: true, nowrap: true },
    { key: 'esc', label: 'Escalated to', value: w => [w.esc1At && `L1 ${w.esc1Note ?? ''} (${fmt(w.esc1At)})`, w.esc2At && `L2 ${w.esc2Note ?? ''} (${fmt(w.esc2At)})`].filter(Boolean).join(' · ') },
    { key: 'act', label: '', noFilter: true, value: () => '', render: w => w.status === 'OPEN' && w.canReassign
      ? <button className="btn ghost sm" onClick={e => { e.stopPropagation(); setRe(w); }}>Reassign</button> : null },
  ];

  return <>
    <h1>My work</h1>
    <p className="sub">Everything waiting on you, oldest due first. SLAs count working days (Monday to Saturday). You get a reminder on the due day;
      when it is missed the item goes to level 1 (usually your reporting manager) and two working days later to level 2. Items waiting on a supplier are not counted against you.</p>
    {err && <div className="msg err">{err}</div>}
    {sum && <div className="tiles">
      <div className={`tile ${!type && scope === 'mine' ? 'sel' : ''}`} onClick={() => { setScope('mine'); setType(null); }}><span className="small">My open items</span><b>{sum.open}</b></div>
      <div className="tile due" onClick={() => setScope('mine')}><span className="small">Due today</span><b>{sum.dueToday}</b></div>
      <div className="tile overdue" onClick={() => setScope('mine')}><span className="small">Overdue</span><b>{sum.overdue}</b></div>
      <div className={`tile overdue ${scope === 'escalated' ? 'sel' : ''}`} onClick={() => setScope('escalated')}><span className="small">Overdue – escalated to me</span><b>{sum.escalated}</b></div>
    </div>}
    <div className="chips" style={{ marginBottom: 10 }}>
      {([['mine', 'Mine'], ['escalated', 'Escalated to me'], ...(boss ? [['all', 'All open work']] : []), ['done', 'Closed (30 days)'],
        ...(has(me, 'MASTER_DATA', 'AP_FINANCE', 'AP_MANAGER') ? [['msme', 'MSME master updates']] : [])] as [typeof scope, string][]).map(([k, l]) =>
        <span key={k} className={`chip ${scope === k ? 'on' : ''}`} onClick={() => setScope(k)}>{l}</span>)}
      {sum && scope === 'mine' && sum.byType.map(t => <span key={t.type} className={`chip ${type === t.type ? 'on' : ''}`} onClick={() => setType(type === t.type ? null : t.type)}>
        {t.label} {t.open}{t.overdue ? ` · ${t.overdue} overdue` : ''}</span>)}
    </div>
    {scope === 'msme' ? <MsmeTasks /> : rows === null ? <p className="small">Loading…</p>
      : <DataTable id={`mywork.${scope}`} title="My work" rows={shown} cols={cols} sticky={2} rowClass={w => w.overdue ? 'overdue' : undefined}
          expand={w => <div className="small">
            <div><b>Why this owner:</b> {w.assignedBy || '—'}</div>
            <div><b>Reminder:</b> {w.remindedAt ? fmt(w.remindedAt) : 'not yet'}{w.esc1At && <> · <b>Level 1:</b> {w.esc1Note} → {w.esc1To || 'nobody found'} ({fmt(w.esc1At)})</>}
              {w.esc2At && <> · <b>Level 2:</b> {w.esc2Note} → {w.esc2To || 'nobody found'} ({fmt(w.esc2At)})</>}</div>
          </div>}
          empty={scope === 'escalated' ? 'Nothing has been escalated to you.' : 'Nothing is waiting on you.'} />}
    {re && <Reassign w={re} close={ok => { setRe(null); if (ok) load(); }} />}
  </>;
}

function Reassign({ w, close }: { w: W; close: (ok: boolean) => void }) {
  const [list, setList] = useState<{ id: number; name: string; login: string }[]>([]);
  const [to, setTo] = useState(''); const [why, setWhy] = useState(''); const [err, setErr] = useState('');
  useEffect(() => { api<typeof list>(`/api/work/${w.id}/candidates`).then(setList).catch(e => setErr(e.message)); }, [w.id]);
  const save = async () => {
    setErr('');
    try { await api(`/api/work/${w.id}/reassign`, { userId: Number(to), reason: why }); close(true); } catch (e: any) { setErr(e.message); }
  };
  return <div className="modal-bg"><div className="modal">
    <h2 style={{ marginTop: 0 }}>Reassign: {w.title}</h2>
    <p className="small">{w.typeLabel} · now with {w.ownerName ?? 'the team'}. The new owner must hold the same role; the change is kept in the audit trail.</p>
    {err && <div className="msg err">{err}</div>}
    <label>New owner</label>
    <select value={to} onChange={e => setTo(e.target.value)}><option value="">Pick a user</option>{list.map(u => <option key={u.id} value={u.id}>{u.name} ({u.login})</option>)}</select>
    <label>Reason</label><input value={why} onChange={e => setWhy(e.target.value)} placeholder="e.g. Vaibhav is on leave this week" />
    <div className="row"><button className="btn ghost" onClick={() => close(false)}>Cancel</button><button className="btn" disabled={!to || why.trim().length < 3} onClick={save}>Reassign</button></div>
  </div></div>;
}

type M = { id: number; legal_name: string; supplier_number: string | null; portal_ref: string | null; invoice_num: string | null; msme_due: string | null;
  portal_msme: string; oracle_msme: string; status: string; created_at: string; done_at: string | null; note: string | null };
function MsmeTasks() {
  const [rows, setRows] = useState<M[] | null>(null); const [err, setErr] = useState(''); const [done, setDone] = useState<M | null>(null); const [note, setNote] = useState('');
  const load = () => api<M[]>('/api/work/msme').then(setRows).catch(e => setErr(e.message));
  useEffect(() => { load(); }, []);
  const cols: Col<M>[] = [
    { key: 'status', label: 'Status', render: m => <Pill k={m.status === 'OPEN' ? 'warn' : 'ok'}>{m.status === 'OPEN' ? 'To update in Oracle' : 'Done'}</Pill> },
    { key: 'ref', label: 'Reference', render: m => <span className="mono">{(m as any).ref}</span> },
    { key: 'legal_name', label: 'Supplier', value: m => `${m.legal_name}${m.supplier_number ? ` (${m.supplier_number})` : ''}` },
    { key: 'portal_msme', label: 'Portal says' }, { key: 'oracle_msme', label: 'Oracle says' },
    { key: 'bill', label: 'First bill', value: m => [m.portal_ref, m.invoice_num].filter(Boolean).join(' · ') },
    { key: 'msme_due', label: '45-day due', date: true }, { key: 'created_at', label: 'Raised', date: true },
    { key: 'note', label: 'Note' },
    { key: 'act', label: '', noFilter: true, value: () => '', render: m => m.status === 'OPEN' ? <button className="btn ghost sm" onClick={() => { setDone(m); setNote(''); }}>Mark done</button> : null },
  ];
  return <>
    <div className="msg info">The supplier is Micro / Small in the portal but Oracle's MSME field does not say so. The bill carries on (45-day clock).
      Update the supplier's MSME details in Oracle; the task closes by itself at the next check once Oracle shows it, or mark it done here.</div>
    {err && <div className="msg err">{err}</div>}
    {rows && <DataTable id="mywork.msme" title="MSME master updates" rows={rows} cols={cols} sticky={2} empty="No MSME master updates." />}
    {done && <div className="modal-bg"><div className="modal">
      <h2 style={{ marginTop: 0 }}>MSME updated in Oracle: {done.legal_name}</h2>
      <label>What was updated</label><input value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. MSME DFF set to Yes / Micro on the supplier" />
      <div className="row"><button className="btn ghost" onClick={() => setDone(null)}>Cancel</button>
        <button className="btn" disabled={note.trim().length < 3} onClick={async () => { try { await api(`/api/work/msme/${done.id}/done`, { note }); setDone(null); load(); } catch (e: any) { setErr(e.message); } }}>Mark done</button></div>
    </div></div>}
  </>;
}
