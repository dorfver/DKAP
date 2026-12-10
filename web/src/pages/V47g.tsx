// v47g (Decision Log 3.70 - 3.72): Approval set-up check (point 7)
import { useEffect, useState } from 'react';
import { api } from '../api';
import { type Col, DataTable } from '../components/DataTable';
import { Pill, fileToUpload, fmtDT } from '../components/Ui';

export function ApprovalSetup() {
  const [d, setD] = useState<any>(null); const [err, setErr] = useState(''); const [area, setArea] = useState('');
  const load = () => api('/api/admin/approval-setup').then(setD).catch(e => setErr(e.message));
  useEffect(() => { load(); }, []);
  const areas = d ? [...new Set<string>(d.gaps.map((g: any) => g.area))] : [];
  const rows = d ? d.gaps.filter((g: any) => !area || g.area === area) : [];
  const cols: Col<any>[] = [
    { key: 'severity', label: 'Effect', value: g => g.severity === 'STOPS' ? 'Stops approvals' : 'Weakens', render: g => <Pill k={g.severity === 'STOPS' ? 'bad' : 'warn'}>{g.severity === 'STOPS' ? 'Stops approvals' : 'Weakens'}</Pill> },
    { key: 'unit', label: 'Unit' }, { key: 'area', label: 'Area' }, { key: 'item', label: 'What', width: 220 }, { key: 'detail', label: 'Missing', width: 360 }, { key: 'where', label: 'Fix it in', width: 260 }];
  return <>
    <div className="head"><div><h1>Approval set-up check</h1>
      <p className="sub">What the approval routes still miss, per unit: roles (AP Manager, AP Finance, AVP / VP Finance, Tax team), advance requesters and their approvers, approval matrix approvers without a login, suppliers billed without a matrix row, reporting manager and e-mail for escalations, work owners and Stores contacts. Read-only: each row says where to fix it.</p></div>
      <button className="btn ghost" onClick={load}>Check again</button></div>
    {err && <div className="msg err">{err}</div>}
    {!d ? <p className="small">Checking…</p> : <>
      <div className="tiles">
        <div className={`tile ${area === '' ? 'sel' : ''}`} onClick={() => setArea('')}><span className="small">All</span><b>{d.gaps.length}</b></div>
        {areas.map(a => <div key={a} className={`tile ${area === a ? 'sel' : ''}`} onClick={() => setArea(a)}><span className="small">{a}</span><b>{d.gaps.filter((g: any) => g.area === a).length}</b></div>)}
      </div>
      <p className="small hint">{d.stops} item(s) stop approvals, {d.warns} weaken them. Checked {fmtDT(d.checkedAt)}.</p>
      <DataTable id="approval.setup" title="Approval set-up check" rows={rows} cols={cols} sticky={2} empty="Nothing missing: every unit has what its approvals need." />
    </>}
  </>;
}

/** v47g (3.70 - 3.72): suppliers of the last 12 months loaded as Oracle reference records in one batch (no logins, no e-mails).
 *  An Admin uploads RS7 (supplier numbers); the portal leaves out the exclusions; a second Admin approves; the records are made together. */
export function SupplierPreload(_p: { meId: number }) {
  const [rows, setRows] = useState<any[] | null>(null); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<'up' | 'sup'>('up');
  const load = () => api<any[]>('/api/preload').then(setRows).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, []);
  const upload = async (file: File) => {
    setBusy(true); setMsg(null);
    try { const u = await fileToUpload(file); const r = await api('/api/preload', { file: { fileName: u.fileName, base64: u.base64 } });
      setMsg({ t: 'ok', s: `${r.ref}: ${r.counts.total} supplier numbers – ${r.counts.load} to load, ${r.counts.excluded} left out (exclusions), ${r.counts.notActive} not active in Oracle, ${r.counts.already} already in the portal. A second Admin approves it below.` }); load(); }
    catch (e: any) { setMsg({ t: 'err', s: e.message }); } finally { setBusy(false); }
  };
  const decide = (id: number, approve: boolean) => { setBusy(true); setMsg(null);
    api(`/api/preload/${id}/decide`, { approve, note: '' }).then((r: any) => { setMsg({ t: 'ok', s: approve ? `Loaded ${r.loaded} supplier(s) as Oracle reference records.` : 'Rejected.' }); load(); })
      .catch(e => setMsg({ t: 'err', s: e.message })).finally(() => setBusy(false)); };
  const cols: Col<any>[] = [
    { key: 'ref', label: 'Ref' }, { key: 'status', label: 'Status', render: (r: any) => <Pill k={r.status === 'LOADED' ? 'ok' : r.status === 'REJECTED' ? 'bad' : 'warn'}>{r.status}</Pill> },
    { key: 'file_name', label: 'File' }, { key: 'total', label: 'In file', num: true, value: (r: any) => r.counts?.total }, { key: 'load', label: 'To load', num: true, value: (r: any) => r.counts?.load },
    { key: 'excluded', label: 'Left out', num: true, value: (r: any) => r.counts?.excluded }, { key: 'notActive', label: 'Not active', num: true, value: (r: any) => r.counts?.notActive },
    { key: 'already', label: 'Already in portal', num: true, value: (r: any) => r.counts?.already },
    { key: 'byOu', label: 'By unit', value: (r: any) => Object.entries(r.by_ou ?? {}).map(([k, v]) => `${k} ${v}`).join(', ') },
    { key: 'requested_by', label: 'Uploaded by' }, { key: 'requested_at', label: 'On', date: true }, { key: 'decided_by', label: 'Decided by' }, { key: 'loaded', label: 'Loaded', num: true },
    { key: 'act', label: '', noFilter: true, value: () => '', render: (r: any) => r.status === 'PROPOSED' && <span className="prow" style={{ gap: 6 }}>
      <button className="btn xs" disabled={busy} onClick={() => decide(Number(r.id), true)}>Approve and load</button><button className="btn xs ghost" disabled={busy} onClick={() => decide(Number(r.id), false)}>Reject</button></span> }];
  return <>
    <div className="head"><div><h1>Supplier pre-load</h1>
      <p className="sub">Suppliers Dorf Ketal dealt with in the last 12 months become Oracle reference records (no portal login, no e-mails), so bills e-mailed by them link by themselves and the approval matrix can be set up before go-live. Upload the result of RS7 in DK_AP_v47g_Recent_Suppliers_Count_v1.2.sql (a SUPPLIER_NUMBER column); the portal leaves out the suppliers in the exclusion setting (supplier_preload) and those not active in Oracle; a second Admin approves. The records follow Oracle every night.</p></div></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {/* v48a point 25 (Decision Log 4.05 - 4.08): a second tab lists every supplier added by any pre-load */}
    <div className="chips" style={{ marginBottom: 10 }}>{([['up', 'Uploads'], ['sup', 'Pre-loaded suppliers']] as const).map(([k, l]) =>
      <span key={k} className={`chip ${tab === k ? 'on' : ''}`} onClick={() => setTab(k)}>{l}</span>)}</div>
    {tab === 'sup' ? <PreloadedSuppliers /> : <>
    <div className="card"><label className="btn" style={{ cursor: 'pointer' }}>{busy ? 'Working…' : 'Upload supplier numbers (.xlsx or .csv)'}<input type="file" hidden accept=".xlsx,.csv" disabled={busy} onChange={e => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ''; }} /></label>
      <span className="small hint" style={{ marginLeft: 10 }}>The Admin who uploads cannot approve the same load.</span></div>
    {rows === null ? <p className="small">Loading…</p> : <DataTable id="preload" title="Supplier pre-loads" rows={rows} cols={cols} sticky={1} empty="No pre-load yet." />}
    </>}
  </>;
}

/** v48a point 25: every supplier added by any pre-load - minimum Oracle data refreshed every hour (25a), last transaction date (25c) */
function PreloadedSuppliers() {
  const [d, setD] = useState<{ asOf: string | null; lastTxnAsOf: string | null; rows: any[] } | null>(null); const [err, setErr] = useState('');
  useEffect(() => { api<any>('/api/preload/suppliers').then(setD).catch(e => setErr(e.message)); }, []);
  if (err) return <div className="msg err">{err}</div>;
  if (!d) return <p className="small">Loading…</p>;
  const t = (x: string | null) => x ? new Date(x).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'not yet';
  return <>
    <p className="hint small">{d.rows.length} supplier(s) added by pre-loads. Oracle data as of {t(d.asOf)} (refreshed every hour from the portal's copy of Oracle);
      last transaction = latest AP invoice date in Oracle (any portal unit, not cancelled), read {t(d.lastTxnAsOf)}. PAN and GSTIN masked.</p>
    <DataTable id="preload.suppliers" title="Pre-loaded suppliers" rows={d.rows} sticky={2} rowKey={r => r.id} empty="No supplier pre-loaded yet." cols={[
      { key: 'supplierNumber', label: 'Supplier no.', render: (r: any) => <span className="mono">{r.supplierNumber}</span> },
      { key: 'name', label: 'Supplier', width: 240 }, { key: 'units', label: 'Units' }, { key: 'activeSites', label: 'Active sites', num: true },
      { key: 'pan', label: 'PAN', render: (r: any) => <span className="mono">{r.pan}</span> }, { key: 'gstins', label: 'GSTIN', render: (r: any) => <span className="mono small">{r.gstins}</span> },
      { key: 'oracleStatus', label: 'Oracle status', render: (r: any) => <Pill k={r.oracleStatus === 'Active' ? 'ok' : r.oracleStatus === 'Inactive' ? 'bad' : ''}>{r.oracleStatus}</Pill> },
      { key: 'lastTxnDate', label: 'Last transaction', date: true },
      { key: 'portalStatus', label: 'Portal status' }, { key: 'preloadRef', label: 'Pre-load' }, { key: 'loadedAt', label: 'Loaded on', date: true }]} />
  </>;
}
