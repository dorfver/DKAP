import { useEffect, useState } from 'react';
import { api, fmt, has, type Me } from '../api';
import { Select } from '../components/Ui';

type Run = { id: number; job: string; started_at: string; finished_at: string | null; status: string; rows_read: number; detail: Record<string, unknown>; error: string | null; started_by: string | null };
type Status = { configured: boolean; connect: string; user: string; runs: Run[]; runsTotal: number; latest: { job: string; started_at: string; status: string; rows_read: number }[];
  copies: { invoices: number; holds: number; payments: number; payments_with_utr: number };
  lists: { set_code: string; values: number; source: string; loaded_at: string }[] };
type Tds = { status: string; canLoad: boolean; message: string; expected?: { section: string; rate: number; vendorType: string; setup: string; lowerDeduction: boolean; certificate: string | null } };

const JOBS: Record<string, string> = { STATUS: 'Invoice, hold and payment status (every 30 min)', UTR: 'UTR for payments (daily, after bank reconciliation)', LOV: 'Lists of values (nightly)' };

/** Oracle connection (Release 2 part 1): read-back jobs, copies and the TDS check. Read-only towards Oracle. */
export function OracleSync({ me }: { me: Me }) {
  const [s, setS] = useState<Status | null>(null);
  const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const [busy, setBusy] = useState('');
  const admin = has(me, 'ADMIN'); const fin = has(me, 'AP_FINANCE');
  // last runs: 20 a page with filters (Mitesh 20-Nov, same as the audit trail)
  const [f, setF] = useState({ job: '', result: '', q: '', from: '', to: '' }); const [page, setPage] = useState(0);
  const load = () => api<Status>(`/api/oracle/status?${new URLSearchParams({ ...f, offset: String(page * 20) })}`).then(setS).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [f, page]);
  const setFi = (k: keyof typeof f) => (e: { target: { value: string } }) => { setF({ ...f, [k]: e.target.value }); setPage(0); };
  const run = async (job: string) => {
    setBusy(job); setMsg(null);
    try {
      const r = await api<{ status: string; error?: string; rowsRead?: number }>(`/api/oracle/run/${job.toLowerCase()}`, {});
      setMsg(r.status === 'OK' ? { t: 'ok', s: `${JOBS[job]}: read ${r.rowsRead} rows from Oracle.` }
        : r.status === 'ALREADY_RUNNING' ? { t: 'ok', s: 'That job is already running.' } : { t: 'err', s: `Failed: ${r.error}` });
    } catch (e) { setMsg({ t: 'err', s: (e as Error).message }); }
    setBusy(''); load();
  };
  if (!s) return <><h1>Oracle connection</h1>{msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}</>;
  const last = (job: string) => s.latest.find(r => r.job === job);
  const pages = Math.max(1, Math.ceil(s.runsTotal / 20));

  return <>
    <h1>Oracle connection</h1>
    <p className="sub">The portal reads Oracle EBS through the read-only XXDK_AP_PORTAL views ({s.user} @ {s.connect}). Status is read every 30 minutes, the UTR once a day after the morning bank reconciliation, and the lists of values every night; the times are settings in Masters › Settings.</p>
    {!s.configured && <div className="msg warn">Oracle is not configured on this server (no ORACLE_PASSWORD in the server settings). IT sets it; the portal works without it, using the lists loaded at install.</div>}
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}

    {/* equal cards, same rows: job name / status / last run / Run now at the bottom (Mitesh 21-Nov) */}
    <div className="tiles jobs">{Object.keys(JOBS).map(job => { const r = last(job); return <div className="tile job" key={job}>
      <span className="small jname">{JOBS[job]}</span>
      <b className={r?.status === 'FAILED' ? 'bad' : ''}>{r ? (r.status === 'OK' ? 'OK' : r.status === 'FAILED' ? 'Failed' : 'Running') : 'Not run yet'}</b>
      <span className="small jlast">{r ? <>{fmt(r.started_at)}<br />{r.rows_read} rows</> : '—'}</span>
      {admin && s.configured && <button className="btn ghost" disabled={!!busy} onClick={() => run(job)}>{busy === job ? 'Reading…' : 'Run now'}</button>}
    </div>; })}</div>

    <h2 style={{ fontSize: 17 }}>Copies kept in the portal</h2>
    <p className="small">Invoices {s.copies.invoices} · holds {s.copies.holds} · payments {s.copies.payments} (with UTR {s.copies.payments_with_utr})</p>

    <h2 style={{ fontSize: 17 }}>Last runs</h2>
    <div className="filters">
      <div className="fld"><label>Job</label><Select placeholder="All jobs" value={f.job} onChange={x => setFi('job')({ target: { value: x } })} options={Object.keys(JOBS)} /></div>
      <div className="fld"><label>Result</label><Select placeholder="All results" value={f.result} onChange={x => setFi('result')({ target: { value: x } })} options={['OK', 'FAILED', 'RUNNING']} /></div>
      <div className="fld wide"><label>Search</label><input placeholder="details, error or who" value={f.q} onChange={setFi('q')} /></div>
      <div className="fld"><label>From date</label><input type="date" value={f.from} onChange={setFi('from')} /></div>
      <div className="fld"><label>To date</label><input type="date" value={f.to} onChange={setFi('to')} /></div>
      <span className="small cnt">{s.runsTotal} runs</span></div>
    <div className="wrap"><table className="tbl"><thead><tr><th>Job</th><th>Started</th><th>Result</th><th>Rows</th><th>Details</th><th>By</th></tr></thead>
      <tbody>{s.runs.length === 0 ? <tr><td colSpan={6} className="small">No runs yet.</td></tr> : s.runs.map(r => <tr key={r.id}>
        <td>{r.job}</td><td>{fmt(r.started_at)}</td><td className={r.status === 'FAILED' ? 'bad' : ''}>{r.status}</td><td>{r.rows_read}</td>
        <td className="small">{r.error ?? Object.entries(r.detail ?? {}).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${Array.isArray(v) ? v.join(', ') : v}`).join(' · ')}</td>
        <td className="small">{r.started_by ?? 'scheduler'}</td></tr>)}</tbody></table></div>
    {s.runsTotal > 20 && <div className="bar" style={{ marginTop: 10 }}>
      <button className="btn ghost sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Newer</button>
      <span className="small">Page {page + 1} of {pages}</span>
      <button className="btn ghost sm" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Older</button></div>}

    {s.lists.length > 0 && <><h2 style={{ fontSize: 17 }}>Lists refreshed from Oracle</h2>
      <p className="small">{s.lists.map(l => `${l.set_code} (${l.values})`).join(' · ')}</p></>}

    {fin && s.configured && <TdsCheck />}
  </>;
}

type Site = { vendor_id: number; supplier_number: string; vendor_name: string; vendor_site_id: number; vendor_site_code: string; org_id: number; gstin: string | null; tds_section: string | null; city: string | null };
const OU: Record<number, string> = { 722: 'Taloja', 102: 'Dadra', 1193: 'Dahej', 1499: 'Filtra / Lote', 1801: 'Mundra' };

function TdsCheck() {
  // finance users pick the supplier by name or number and then the site; nobody types a site ID (Mitesh 20-Nov)
  const [q, setQ] = useState(''); const [sites, setSites] = useState<Site[] | null>(null); const [site, setSite] = useState<Site | null>(null);
  const [f, setF] = useState({ invoiceDate: new Date().toISOString().slice(0, 10), section: '', rate: '' });
  const [r, setR] = useState<Tds | null>(null); const [err, setErr] = useState('');
  useEffect(() => {
    if (q.trim().length < 3 || (site && q === site.vendor_name)) { setSites(null); return; }
    const t = setTimeout(() => api<Site[]>(`/api/oracle/suppliers?q=${encodeURIComponent(q.trim())}`).then(x => { setSites(x); setErr(''); }).catch(e => setErr(e.message)), 400);
    return () => clearTimeout(t);
  }, [q]);
  const check = async () => {
    if (!site) return;
    setErr(''); setR(null);
    const p = new URLSearchParams({ siteId: String(site.vendor_site_id), invoiceDate: f.invoiceDate, ...(f.section ? { section: f.section } : {}), ...(f.rate ? { rate: f.rate } : {}) });
    try { setR(await api<Tds>(`/api/oracle/tds-check?${p}`)); } catch (e) { setErr((e as Error).message); }
  };
  return <>
    <h2 style={{ fontSize: 17 }}>TDS check</h2>
    <p className="small">What Oracle will deduct for a supplier site, and whether an invoice's TDS matches it (D15). Leave section and rate empty to see Oracle's TDS only.</p>
    <label>Supplier (name or supplier number)</label>
    <input value={q} onChange={e => { setQ(e.target.value); setSite(null); setR(null); }} placeholder="Type at least 3 letters" />
    {sites && !site && <div className="wrap" style={{ maxHeight: 260, overflow: 'auto' }}><table className="tbl"><thead><tr><th>Supplier</th><th>No.</th><th>Site</th><th>OU</th><th>GSTIN</th><th>TDS section</th></tr></thead>
      <tbody>{sites.length === 0 ? <tr><td colSpan={6} className="small">No active supplier site found in your operating units.</td></tr>
        : sites.map(x => <tr key={x.vendor_site_id} style={{ cursor: 'pointer' }} onClick={() => { setSite(x); setQ(x.vendor_name); setSites(null); }}>
          <td>{x.vendor_name}</td><td className="mono">{x.supplier_number}</td><td>{x.vendor_site_code}{x.city ? <div className="small">{x.city}</div> : null}</td>
          <td className="small">{OU[x.org_id] ?? x.org_id}</td><td className="mono small">{x.gstin}</td><td className="small">{x.tds_section ?? '–'}</td></tr>)}</tbody></table></div>}
    {site && <p className="small">Site <b>{site.vendor_site_code}</b> · {OU[site.org_id] ?? site.org_id} · supplier {site.supplier_number}{site.gstin ? ` · GSTIN ${site.gstin}` : ''} · TDS section on the site: {site.tds_section ?? 'none'}</p>}
    <div className="grid2">
      <div><label>Invoice date</label><input type="date" value={f.invoiceDate} onChange={e => setF({ ...f, invoiceDate: e.target.value })} /></div>
      <div><label>TDS section on the invoice</label><input value={f.section} onChange={e => setF({ ...f, section: e.target.value })} placeholder="e.g. Sec. 194(C)" /></div>
      <div><label>TDS rate % on the invoice</label><input value={f.rate} onChange={e => setF({ ...f, rate: e.target.value.replace(/[^\d.]/g, '') })} placeholder="e.g. 2" /></div>
    </div>
    <div className="row"><button className="btn" disabled={!site} onClick={check}>Check</button></div>
    {err && <div className="msg err">{err}</div>}
    {r && <div className={`msg ${r.canLoad ? 'ok' : 'err'}`}><b>{r.canLoad ? 'Can be loaded' : 'Stopped'}</b> — {r.message}
      {r.expected && <div className="small">Oracle: {r.expected.section} at {r.expected.rate}% · {r.expected.setup} · vendor type {r.expected.vendorType}{r.expected.lowerDeduction ? ` · lower-deduction certificate ${r.expected.certificate ?? ''}` : ''}</div>}</div>}
  </>;
}
