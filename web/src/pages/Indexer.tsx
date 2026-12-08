// v42 Indexer (prototype "Indexer queue" + split-screen workspace, v2.7 / v2.7g) and the AI service page (AI3).
// Indexers confirm fields only: they cannot approve, release or change supplier master data.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { CheckTable, Field, Pill, Select, fileToUpload, fmtD } from '../components/Ui';
import { PagedRows } from '../components/Paged';
import { ReadingPanel, SubmitInvoice, Viewer } from './Invoices';

// standard reject reasons (Mitesh 24-Nov: Dorf Ketal's own documents are raised as a Debit note on supplier, decision 10e)
const REJECTS: [string, string][] = [
  ['Dorf Ketal document', "Dorf Ketal's own document (debit note / cover sheet), not a supplier bill: raise it in the portal under Invoices › Debit notes on suppliers"],
  ['Not an invoice', 'Not an invoice (delivery challan / statement / quotation)'],
  ['Duplicate', 'Duplicate of an invoice already received'],
  ['Not addressed to Dorf Ketal', 'Not addressed to a Dorf Ketal unit in scope']];
const ST: Record<string, [string, string]> = { READING: ['Reading', ''], TO_INDEX: ['To index', 'warn'], SENT: ['Bill created', 'ok'], NOT_IN_PORTAL: ['Confirmed for AP (not a portal supplier)', 'ok'], REJECTED: ['Rejected', 'bad'] };
const SRC: Record<string, string> = { EMAIL: 'E-mail', SCAN: 'Scan', UPLOAD: 'Upload' };
const fv = (x: any, k: string) => x.fields?.find((f: any) => f.key === k)?.value || x.confirmed?.[k] || '';

export function IndexerQueue() {
  const [data, setData] = useState<any>(null); const [st, setSt] = useState('TO_INDEX'); const [q, setQ] = useState(''); const [open, setOpen] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const [up, setUp] = useState({ source: 'EMAIL', mailFrom: '', mailSubject: '' });
  const load = useCallback(() => api('/api/indexer/items').then(setData).catch(e => setMsg({ t: 'err', s: e.message })), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {                                             // refresh while files are being read
    if (!data?.items?.some((x: any) => x.status === 'READING')) return;
    const t = setTimeout(load, 3000); return () => clearTimeout(t);
  }, [data, load]);
  if (open) return <IndexerWork id={open} go={setOpen} back={() => { setOpen(null); load(); }} />;
  const items: any[] = data?.items ?? [];
  const list = items.filter(x => (!st || x.status === st) && (!q || [x.ref, x.fileName, x.mailFrom, x.mailSubject, x.why, ...x.fields.map((f: any) => f.value)].join(' ').toLowerCase().includes(q.toLowerCase())));
  const to = items.filter(x => x.status === 'TO_INDEX');
  const add = async (files: FileList) => {
    setBusy(true); setMsg(null); const errs: string[] = []; let n = 0;
    for (const f of Array.from(files)) {
      try { const u = await fileToUpload(f); await api('/api/indexer/items', { file: { fileName: u.fileName, mime: u.mime, base64: u.base64 }, source: up.source, mailFrom: up.mailFrom || null, mailSubject: up.mailSubject || null }); n++; }
      catch (e: any) { errs.push(`${f.name}: ${e.message}`); }
    }
    setBusy(false); setMsg(errs.length ? { t: 'err', s: errs.join(' · ') } : { t: 'ok', s: `${n} file(s) added; the portal is reading them.` }); load();
  };
  return <>
    <div className="head"><div><h1>Indexer queue</h1><p className="sub">Invoices that come by e-mail or as scans. The portal reads each file (e-invoice QR, PDF text, then AI for scans); the indexer checks the main fields against the image, links the supplier and sends it on. Portal suppliers get a bill through the normal checks and approval route; import suppliers (no GSTIN, e-mail only) are confirmed for AP. Indexers confirm fields only: they cannot approve, release or change supplier master data.</p></div>
      {to.length > 0 && <button className="btn" onClick={() => setOpen(to[0].id)}>Start indexing ({to.length})</button>}</div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="tiles" style={{ marginBottom: 12 }}>
      <div className="tile"><span className="small">To index</span><b>{data?.counts?.TO_INDEX ?? 0}</b></div>
      <div className="tile"><span className="small">Being read</span><b>{data?.counts?.READING ?? 0}</b></div>
      <div className="tile"><span className="small">Bills created</span><b>{data?.counts?.SENT ?? 0}</b></div>
      <div className="tile"><span className="small">Confirmed for AP (imports / not in portal)</span><b>{data?.counts?.NOT_IN_PORTAL ?? 0}</b></div>
      <div className="tile"><span className="small">Fields to check</span><b>{to.reduce((a, x) => a + x.toLook, 0)}</b><span className="hint small">only these need a look</span></div></div>
    <div className="card"><h3>Add e-mailed or scanned invoices</h3>
      <div className="form" style={{ marginTop: 8, gridTemplateColumns: 'repeat(3, minmax(0,1fr))' }}>
        <Field label="Came by"><Select placeholder={null} value={up.source} onChange={v => setUp({ ...up, source: v })} options={[{ value: 'EMAIL', label: 'E-mail' }, { value: 'SCAN', label: 'Scan / courier' }, { value: 'UPLOAD', label: 'Other upload' }]} /></Field>
        <Field label="From (e-mail)"><input value={up.mailFrom} maxLength={200} onChange={e => setUp({ ...up, mailFrom: e.target.value })} /></Field>
        <Field label="Subject"><input value={up.mailSubject} maxLength={300} onChange={e => setUp({ ...up, mailSubject: e.target.value })} /></Field></div>
      <label className={`btn ${busy ? 'disabled' : ''}`} style={{ marginTop: 8 }}>{busy ? 'Adding…' : 'Choose files'}<input type="file" hidden multiple disabled={busy} accept=".pdf,.jpg,.jpeg,.png" onChange={e => { if (e.target.files) add(e.target.files); e.target.value = ''; }} /></label>
      <p className="hint small">One file per invoice. Reading the six location mailboxes directly (Microsoft Graph, D30) comes with Email intake; until then files are added here.</p></div>
    <div className="card"><div className="fbar prow" style={{ gap: 8, flexWrap: 'wrap' }}>
      <input placeholder="Search: supplier, invoice number, file, reason" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1, minWidth: 220 }} />
      <Select placeholder="All statuses" value={st} onChange={setSt} options={Object.entries(ST).map(([k, [l]]) => ({ value: k, label: l }))} /></div>
      <p className="small hint" style={{ margin: '8px 0' }}>{list.length} of {items.length} documents</p>
      <div className="wrap"><table className="tbl compact"><thead><tr><th>Document</th><th>Received</th><th>Came by</th><th>Supplier (read)</th><th>Invoice no.</th><th className="num">Total</th><th>Needs a look</th><th>Status</th></tr></thead>
        <tbody>{list.length ? <PagedRows rows={list} render={x => <tr key={x.id} className="click" tabIndex={0} onClick={() => setOpen(x.id)} onKeyDown={e => e.key === 'Enter' && setOpen(x.id)}>
          <td className="mono small">{x.ref}<div className="hint">{x.fileName}</div></td><td className="small">{fmtD(x.createdAt)}</td><td className="small">{SRC[x.source]}{x.mailFrom ? ` · ${x.mailFrom}` : ''}</td>
          <td className="small">{x.supplier ?? (fv(x, 'supplierName') || fv(x, 'supplierGstin') || <span className="hint">not read</span>)}</td>
          <td className="mono small">{fv(x, 'invoiceNum') || <span className="hint">not read</span>}</td><td className="num small">{fv(x, 'total') ? `${fv(x, 'currency') || 'INR'} ${fv(x, 'total')}` : <span className="hint">not read</span>}</td>
          <td className="small">{x.status === 'TO_INDEX' && x.toLook > 0 && <Pill k="warn">{x.toLook} field{x.toLook > 1 ? 's' : ''}</Pill>} {x.why}</td>
          <td><Pill k={ST[x.status]?.[1]}>{ST[x.status]?.[0] ?? x.status}</Pill>{x.portalRef && <span className="small mono"> {x.portalRef}</span>}{x.skipped && <span className="small hint"> · skipped</span>}</td></tr>} />
          : <tr><td colSpan={8} className="empty">Nothing here.</td></tr>}</tbody></table></div></div>
  </>;
}

function IndexerWork({ id, go, back }: { id: number; go: (id: number) => void; back: () => void }) {
  const [v, setV] = useState<any>(null); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const [vals, setVals] = useState<Record<string, string>>({}); const [note, setNote] = useState(''); const [bill, setBill] = useState(false); const [showRead, setShowRead] = useState(false);
  const load = useCallback(() => api(`/api/indexer/items/${id}`).then(x => { setV(x); setVals(Object.fromEntries(x.fields.map((f: any) => [f.key, x.confirmed?.[f.key] ?? f.value]))); })
    .catch(e => setMsg({ t: 'err', s: e.message })), [id]);
  useEffect(() => { setBill(false); setMsg(null); setNote(''); load(); }, [load]);
  useEffect(() => { if (v?.status !== 'READING') return; const t = setTimeout(load, 2000); return () => clearTimeout(t); }, [v, load]);
  if (!v) return msg ? <div className="msg err">{msg.s}</div> : null;
  const editable = v.status === 'TO_INDEX';
  const pos = v.queue.indexOf(v.id); const nxt = v.queue.find((q: number) => q !== v.id && v.queue.indexOf(q) > pos) ?? v.queue.find((q: number) => q !== v.id); const prev = pos > 0 ? v.queue[pos - 1] : null;
  const run = async (fn: () => Promise<any>, ok: string, next = false) => {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg({ t: 'ok', s: ok }); if (next && nxt) go(nxt); else if (next) back(); else await load(); }
    catch (e: any) { setMsg({ t: 'err', s: e.message }); } finally { setBusy(false); }
  };
  const file = { fileName: v.fileName, mime: v.mime, base64: '', url: `/api/indexer/items/${v.id}/file`, readingId: v.readingId };
  if (bill && v.caseId) return <SubmitInvoice key={`b${v.id}`} via={`/api/indexer/items/${v.id}`} preset={file} onBack={() => setBill(false)}
    done={() => { if (nxt) go(nxt); else back(); }} />;
  const look = v.fields.filter((f: any) => f.needs || f.missing), rest = v.fields.filter((f: any) => !(f.needs || f.missing));
  const fld = (f: any) => <Field key={f.key} label={<>{f.label} {f.source === 'QR' ? <span className="verified">VERIFIED · QR</span> : f.value ? <span className="hint small">read by {f.source === 'TEXT' ? 'PDF text' : 'AI'}</span> : <span className="hint small">not found – type it from the image</span>}</>}
    req={f.required} hint={(f.needs || f.missing) ? f.hint : undefined}>
    <input value={vals[f.key] ?? ''} readOnly={!editable || f.source === 'QR'} className={f.source === 'QR' ? 'ro' : undefined} type={f.key === 'invoiceDate' ? 'date' : 'text'}
      style={(f.needs || f.missing) && editable && f.source !== 'QR' ? { borderColor: 'var(--warn, #d68910)' } : undefined} onChange={e => setVals({ ...vals, [f.key]: e.target.value })} /></Field>;
  return <>
    <div className="card sumbar"><div className="prow between" style={{ flexWrap: 'wrap', gap: 8 }}>
      <div className="prow" style={{ gap: 8 }}><button className="btn sm ghost" onClick={back}>←</button><div><span className="small hint">Indexer queue › {SRC[v.source]}{v.mailFrom ? ` · ${v.mailFrom}` : ''}{v.mailSubject ? ` · "${v.mailSubject}"` : ''}</span>
        <h2 style={{ margin: 0 }}>{v.ref} <Pill k={ST[v.status]?.[1]}>{ST[v.status]?.[0]}</Pill>{v.portalRef && <span className="mono small"> → {v.portalRef}</span>}</h2></div></div>
      <div className="prow" style={{ gap: 6 }}>{pos >= 0 && <span className="hint small">{pos + 1} of {v.queue.length} to index</span>}
        {prev && <button className="btn sm ghost" onClick={() => go(prev)}>‹ Previous</button>}{nxt && <button className="btn sm ghost" onClick={() => go(nxt)}>Next ›</button>}</div></div></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="split inv">
      <div className="side-col"><Viewer src={file.url} mime={v.mime} name={v.fileName} /></div>
      <div className="side-col">
        {v.status === 'READING' && <div className="card proc"><div className="orb" aria-hidden="true" /><div><b>Reading the file…</b><div className="hint small">The fields appear when the reading is done.</div></div></div>}
        {v.why && <div className="note"><b>Why it is here:</b> {v.why}</div>}
        {v.reading?.status === 'DONE' && (showRead ? <ReadingPanel r={v.reading} onClose={() => setShowRead(false)} /> : <button className="btn sm ghost" onClick={() => setShowRead(true)}>Show the full reading</button>)}
        {v.status !== 'READING' && <div className="card">
          {look.length > 0 && <><h3>{editable ? `Check ${look.length === 1 ? 'this field' : `these ${look.length} fields`} against the image` : 'Fields'}</h3>
            <p className="hint small">Main fields (R4) are checked by a person unless they come from the signed e-invoice QR{v.isImport ? '; import invoices: supplier, country, invoice number, date, currency, total and PO number (R7)' : ''}.</p>
            <div className="form" style={{ marginTop: 8 }}>{look.map(fld)}</div></>}
          <details open={!look.length} style={{ marginTop: 10 }}><summary className="small"><b>Other fields read ({rest.length})</b> – open to change any of them</summary><div className="form" style={{ marginTop: 8 }}>{rest.map(fld)}</div></details></div>}
        {v.status !== 'READING' && <div className="card"><h3>Checks before it goes on</h3><div style={{ marginTop: 8 }}><CheckTable checks={v.checks} /></div></div>}
        {editable && <div className="card"><h3>Supplier</h3>
          {v.caseId ? <p>Linked: <b>{v.supplier}</b> ({v.supplierNumber}) <button className="btn sm ghost" disabled={busy} onClick={() => run(() => api(`/api/indexer/items/${v.id}/supplier`, { caseId: null }, 'PUT'), 'Supplier unlinked')}>Change</button></p>
            : v.candidates.length ? <div className="prow" style={{ gap: 6, flexWrap: 'wrap', marginTop: 6 }}>{v.candidates.map((c: any) =>
                <button key={c.id} className="btn sm" disabled={busy} onClick={() => run(() => api(`/api/indexer/items/${v.id}/supplier`, { caseId: c.id }, 'PUT'), `Linked to ${c.name}`)}>Link {c.name} ({c.supplierNumber}) · by {c.how === 'GSTIN' ? 'GSTIN' : 'name'}</button>)}</div>
            : <p className="hint">No portal supplier matches. {v.isImport ? 'Import supplier: confirm the fields below for AP.' : 'Ask Master Data to onboard or map the supplier, or confirm the fields for AP.'}</p>}</div>}
        {editable && <div className="card" style={{ position: 'sticky', bottom: 0 }}>
          <Field label="Note (needed to reject)"><input value={note} maxLength={500} onChange={e => setNote(e.target.value)} placeholder="e.g. Not an invoice: delivery challan / duplicate of …" />
            <div className="prow" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }}>{REJECTS.map(([k, t]) => <button key={k} type="button" className="btn sm ghost" onClick={() => setNote(t)}>{k}</button>)}</div></Field>
          <div className="prow between" style={{ marginTop: 8, flexWrap: 'wrap', gap: 8 }}>
            <div className="prow" style={{ gap: 6 }}>
              <button className="btn ghost danger" disabled={busy || !note.trim()} onClick={() => run(() => api(`/api/indexer/items/${v.id}/reject`, { note }), 'Rejected', true)}>Not an invoice / reject</button>
              <button className="btn ghost" disabled={busy} onClick={() => run(() => api(`/api/indexer/items/${v.id}/skip`, {}), 'Skipped for 4 hours', true)}>Skip for now</button></div>
            {v.caseId ? <button className="btn" disabled={busy} onClick={() => setBill(true)}>Continue to the bill ›</button>
              : <button className="btn" disabled={busy} onClick={() => run(() => api(`/api/indexer/items/${v.id}/confirm`, { fields: Object.fromEntries(Object.entries(vals).map(([k, x]) => [k, String(x ?? '')])), note }), 'Confirmed for AP', true)}>Confirm for AP &amp; next ›</button>}</div>
          {v.caseId && <p className="hint small" style={{ marginTop: 6 }}>Next: the bill form for this supplier, filled from the reading, with its lines, references and the normal checks. The fields you confirm there (tick CONFIRM) are logged.</p>}</div>}
        {v.status === 'NOT_IN_PORTAL' && <div className="card"><h3>Confirmed for AP</h3><dl className="kv kv2">{Object.entries(v.confirmed).map(([k, x]) => <div key={k}><dt>{v.fields.find((f: any) => f.key === k)?.label ?? k}</dt><dd className="mono small">{String(x)}</dd></div>)}</dl>
          <p className="hint small">By {v.indexedBy} on {fmtD(v.indexedAt)}. AP books import invoices in Oracle until the import flow (v44).</p></div>}
      </div></div>
  </>;
}

/** AI service (AI3): key present, monthly cap and spend, models, call log. Settings are changed in Masters › Settings (ai_reading). */
export function AiService() {
  const [s, setS] = useState<any>(null); const [calls, setCalls] = useState<any>(null); const [page, setPage] = useState(1); const [err, setErr] = useState('');
  useEffect(() => { api('/api/ai/status').then(setS).catch(e => setErr(e.message)); }, []);
  useEffect(() => { api(`/api/ai/calls?page=${page}`).then(setCalls).catch(e => setErr(e.message)); }, [page]);
  if (err) return <div className="msg err">{err}</div>;
  if (!s) return null;
  const usd = (n: number) => `$${Number(n || 0) > 0 && Number(n) < 1 ? Number(n).toFixed(4) : Number(n || 0).toFixed(2)}`;   // small calls show to 4 decimals (Mitesh 24-Nov: $0.00 for a Haiku call)
  return <>
    <div className="head"><div><h1>AI reading service</h1><p className="sub">Invoice and agreement reading through the Claude API (decision R2). Order: signed e-invoice QR, then PDF text, then AI for scans; Haiku first, Sonnet only when a rule check fails. Spend stops at the monthly cap.
      The cost here is an <b>estimate</b>: tokens of each call × the price list in Masters › Settings › ai_prices (USD, before tax). The Claude Console bill is the actual amount: it
      also counts every other use of the same API key (tests, other tools), long-prompt and cache rates, and is invoiced with tax. Reconcile monthly against Console › Cost, or use a
      separate API key only for the portal.</p></div></div>
    {!s.keySet && <div className="msg err">ANTHROPIC_API_KEY is not set on the server: files are read from the QR and PDF text only.</div>}
    {!s.settings.enabled && <div className="msg warn">AI reading is switched off (Masters › Settings › ai_reading). QR and PDF text still work.</div>}
    <div className="tiles" style={{ marginBottom: 12 }}>
      <div className="tile"><span className="small">This month</span><b>{usd(s.monthSpendUsd)}</b><span className="hint small">cap {usd(s.settings.monthlyCapUsd)} · left {usd(s.capLeftUsd)}</span></div>
      <div className="tile"><span className="small">Calls (30 days)</span><b>{s.last30.calls}</b><span className="hint small">{s.last30.errors} error(s) · avg {s.last30.avgSeconds} s</span></div>
      <div className="tile"><span className="small">Readings (30 days)</span><b>{Object.values(s.readings30 as Record<string, number>).reduce((a, n) => a + n, 0)}</b>
        <span className="hint small">{['PASS', 'WARN', 'FAIL'].map(k => `${k} ${s.readings30[k] ?? 0}`).join(' · ')}</span></div>
      <div className="tile"><span className="small">Models</span><b style={{ fontSize: 14 }}>{s.settings.primaryModel}</b><span className="hint small">second reading: {s.settings.fallbackModel}</span></div></div>
    <div className="card"><h3>Settings in use</h3><dl className="kv kv2" style={{ marginTop: 8 }}>
      {[['Switched on', s.settings.enabled ? 'Yes' : 'No'], ['API key on the server', s.keySet ? 'Set' : 'Not set – add ANTHROPIC_API_KEY to deploy\\.env and restart'], ['Time limit per call', `${s.settings.timeoutSeconds} s`], ['Text pages sent', s.settings.maxTextPages], ['Image pages sent', s.settings.maxImagePages],
        ['Image resolution', `${s.settings.imageDpi} dpi, JPEG ${s.settings.jpegQuality}`]].map(([k, x]) => <div key={String(k)}><dt>{k}</dt><dd>{String(x)}</dd></div>)}</dl></div>
    <div className="card"><div className="sec-title"><h3>Call log</h3><span className="small">{calls?.total ?? 0} calls</span></div>
      <div className="wrap"><table className="tbl compact"><thead><tr><th>When</th><th>File</th><th>Model</th><th className="num">Tokens in / out</th><th className="num">Cost</th><th className="num">Seconds</th><th>Result</th></tr></thead>
        <tbody>{calls?.rows?.length ? calls.rows.map((c: any) => <tr key={c.id}><td className="small">{new Date(c.created_at).toLocaleString('en-IN')}</td><td className="small">{c.purpose === 'AGREEMENT' ? 'Agreement · ' : ''}{c.file_name}</td>
          <td className="small mono">{c.model}</td><td className="num small">{c.input_tokens ?? '—'} / {c.output_tokens ?? '—'}</td><td className="num small">{usd(c.cost_usd)}</td><td className="num small">{c.seconds ?? '—'}</td>
          <td className="small">{String(c.result ?? '').startsWith('error') ? <Pill k="bad">{c.result}</Pill> : c.result}</td></tr>) : <tr><td colSpan={7} className="empty">No calls yet.</td></tr>}</tbody></table></div>
      {calls?.total > 50 && <div className="prow" style={{ gap: 6, marginTop: 8 }}><button className="btn sm ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹ Newer</button>
        <button className="btn sm ghost" disabled={page * 50 >= calls.total} onClick={() => setPage(page + 1)}>Older ›</button></div>}</div>
  </>;
}
