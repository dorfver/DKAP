import { PagedRows } from '../components/Paged';
// Master data › Ready for Oracle / Created / linked (prototype VIEWS.mdq / mddone / mdDetail; Module A steps 5-7)
import { useCallback, useEffect, useState } from 'react';
import { api, type Me } from '../api';
import { Field, HistoryCard, Pill, StatusPill, fmtD } from '../components/Ui';
import { OracleSites } from './VendorOnboarding';

export function MasterData({ me, view }: { me: Me; view: 'ready' | 'done' }) {
  const [rows, setRows] = useState<any[]>([]); const [sel, setSel] = useState<number | null>(null);
  const load = useCallback(() => api<any[]>(`/api/suppliers/cases?status=${view === 'ready' ? 'APPROVED,CREATING,ORACLE_ERROR' : 'ACTIVE'}`).then(r => setRows(view === 'done' ? r.filter(x => x.supplierNumber) : r)).catch(() => {}), [view]);
  useEffect(() => { load(); setSel(null); }, [load]);
  useEffect(() => { if (view !== 'ready' || sel) return; const t = setInterval(load, 15000); return () => clearInterval(t); }, [view, sel, load]);
  if (sel) return <Detail id={sel} me={me} back={() => { setSel(null); load(); }} />;
  return <>
    <div className="head"><div><h1>{view === 'ready' ? 'Ready for Oracle' : 'Created / linked'}</h1>
      {view === 'ready' && <p className="sub">Finance-approved suppliers. Run the duplicate check, then create or link in Oracle.</p>}</div></div>
    {rows.length ? <div className="wrap"><table className="tbl"><thead><tr><th>Request</th><th>Supplier</th><th>OU</th>{view === 'ready' ? <><th>Approved by</th><th>Status</th></> : <><th>Oracle no.</th><th>Route</th></>}</tr></thead>
      <tbody>{<PagedRows rows={rows} render={r => <tr key={r.id} className="click" onClick={() => setSel(r.id)}><td className="mono">{r.ref}</td><td>{r.supplier}</td><td>{r.ous.join(', ')}</td>
        {view === 'ready' ? <><td>{r.approvedBy ?? ''}</td><td><StatusPill s={r.status} label={r.statusLabel} /></td></>
          : <><td className="mono">{r.supplierNumber}</td><td>{r.kind === 'EXISTING' ? 'Linked (existing supplier)' : 'Created'}</td></>}</tr>} />}</tbody></table></div>
      : <div className="card empty">{view === 'ready' ? 'Nothing waiting.' : 'None yet.'}</div>}
  </>;
}

function Detail({ id, me, back }: { id: number; me: Me; back: () => void }) {
  const [v, setV] = useState<any>(null); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const [stop, setStop] = useState(''); const [showStop, setShowStop] = useState(false);
  const load = useCallback(() => api(`/api/suppliers/cases/${id}`).then(setV).catch(e => setMsg({ t: 'err', s: e.message })), [id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (v?.status !== 'CREATING') return; const t = setInterval(load, 5000); return () => clearInterval(t); }, [v?.status, load]);
  if (!v) return msg ? <div className="msg err">{msg.s}</div> : null;
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg({ t: 'ok', s: ok }); await load(); } catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } finally { setBusy(false); }
  };
  const dups: any[] = v.dup?.rows ?? [];
  const bank = dups.filter(x => x.rule.startsWith('Same bank'));
  const hard = dups.filter(x => x.result === 'FAIL' && !x.rule.startsWith('Same bank'));
  const link = v.vendorId ? { vendorName: v.legalName, supplierNumber: v.supplierNumber } : hard[0];
  const sod = [v.invitedById].includes(me.id) || v.approvedBy === me.fullName;
  return <>
    <div className="prow"><button className="btn sm ghost" onClick={back}>← Back</button></div>
    <div className="head" style={{ marginTop: 10 }}><div><h1>{v.d.legalName || v.legalName}</h1>
      <p className="sub">{v.ref} · {v.ous.join(', ')} · approved by {v.approvedBy ?? '—'} · <StatusPill s={v.status} label={v.statusLabel} />{v.supplierNumber ? ` · supplier ${v.supplierNumber}` : ''}</p></div></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="card"><div className="sec-title"><h3>Oracle duplicate check (read-only)</h3>
      <div className="prow">{v.dup && <Pill k={bank.length || hard.length ? 'bad' : dups.length ? 'warn' : v.dup.ran ? 'ok' : 'warn'}>{bank.length ? 'Bank account on another supplier' : hard.length ? 'Existing supplier found' : dups.length ? 'Similar name' : v.dup.ran ? 'No match' : 'Not run'}</Pill>}
        {v.status === 'APPROVED' && <button className="btn sm ghost" disabled={busy} onClick={() => run(() => api(`/api/suppliers/cases/${id}/duplicates`, {}), 'Duplicate check done')}>{v.dup ? 'Run again' : 'Run duplicate check'}</button>}</div></div>
      {!v.dup ? <p className="hint">Search Oracle by PAN, each GSTIN, bank account + IFSC and normalised name (V11, V12).</p>
        : !v.dup.ran ? <p className="hint">{v.dup.message}</p>
        : dups.length ? <div className="wrap"><table className="tbl"><thead><tr><th>Rule</th><th>Result</th><th>Oracle supplier</th><th>Action</th></tr></thead>
          <tbody>{dups.map((x, i) => <tr key={i}><td>{x.rule}</td><td><Pill k={x.result === 'FAIL' ? 'bad' : 'warn'}>{x.result}</Pill></td><td>{x.vendorName} <span className="mono">{x.supplierNumber}</span></td><td>{x.action}</td></tr>)}</tbody></table></div>
        : <p className="hint">No supplier in Oracle with the same PAN, GSTIN, bank account or normalised name.</p>}
      {v.dup && <p className="hint">Checked {fmtD(v.dup.at)}.</p>}</div>
    {v.status === 'APPROVED' && v.dup && <div className="card"><div className="prow between">
      <span className="hint">{bank.length ? 'The same bank account sits on a different Oracle supplier: stop and send it to Finance (possible fraud).'
        : link ? `Link to ${link.vendorName} (${link.supplierNumber}) and add the ${v.ous.join(', ')} site, instead of creating a duplicate.` : 'Create the supplier, one site per GSTIN per OU, contacts, bank and tax registrations.'}</span>
      <div className="prow">{!bank.length && <button className="btn" disabled={busy || sod} onClick={() => run(() => api(`/api/suppliers/cases/${id}/oracle`, { action: link ? 'LINK' : 'CREATE' }), link ? 'Linking and adding the site(s) in Oracle' : 'Creating in Oracle')}>
        {link ? 'Link existing & add site' : 'Create in Oracle'}</button>}
        <button className="btn ghost danger" disabled={busy} onClick={() => setShowStop(!showStop)}>Stop</button></div></div>
      {sod && <p className="small" style={{ color: 'var(--fail)' }}>You invited or approved this supplier: another Master Data user loads it (segregation of duties).</p>}
      {showStop && <div className="form" style={{ marginTop: 10 }}><Field label="Why it stops (goes back to Finance)" req full><textarea rows={2} value={stop} onChange={e => setStop(e.target.value)} /></Field>
        <div className="f full"><button className="btn danger" disabled={busy || stop.trim().length < 3} onClick={() => run(() => api(`/api/suppliers/cases/${id}/oracle`, { action: 'STOP', note: stop }), 'Sent back to Finance')}>Stop and send to Finance</button></div></div>}</div>}
    {v.oracleSites.length > 0 && <div className="card"><h3>Oracle sites</h3><div style={{ marginTop: 8 }}><OracleSites sites={v.oracleSites} /></div></div>}
    {(v.oracleLog.length > 0 || v.status === 'ORACLE_ERROR') && <div className="card"><div className="sec-title"><h3>Oracle integration log</h3>
      {v.status === 'ORACLE_ERROR' && <button className="btn sm" disabled={busy} onClick={() => run(() => api(`/api/suppliers/cases/${id}/retry`, {}), 'Retrying the failed step')}>Retry {v.oracleStep}</button>}
      {v.status === 'CREATING' && <Pill k="info">Running: {v.oracleStep}</Pill>}</div>
      <div className="log">{v.oracleLog.map((x: any, i: number) => <div key={i} style={{ color: x.status === 'ERROR' ? 'var(--fail)' : undefined }}>{new Date(x.at).toLocaleString('en-IN')} · {x.step} · {x.status} · {x.message}{x.requestId ? ` (request ${x.requestId})` : ''}</div>)}</div></div>}
    <HistoryCard rows={v.history} />
  </>;
}
