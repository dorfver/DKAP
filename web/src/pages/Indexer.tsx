import { DataTable } from '../components/DataTable';
// v42 Indexer (prototype "Indexer queue" + split-screen workspace, v2.7 / v2.7g) and the AI service page (AI3).
// Indexers confirm fields only: they cannot approve, release or change supplier master data.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { CheckTable, Field, Pill, Select, fileToUpload, fmtD } from '../components/Ui';
import { PagedRows } from '../components/Paged';
import { ReadingPanel, SrcKey, SubmitInvoice, Viewer } from './Invoices';

// standard reject reasons (Mitesh 24-Nov: Dorf Ketal's own documents are raised as a Debit note on supplier, decision 10e)
const REJECTS: [string, string][] = [
  ['Dorf Ketal document', "Dorf Ketal's own document (debit note / cover sheet), not a supplier bill: raise it in the portal under Invoices › Debit notes on suppliers"],
  ['Not an invoice', 'Not an invoice (delivery challan / statement / quotation)'],
  ['Duplicate', 'Duplicate of an invoice already received'],
  ['Not addressed to Dorf Ketal', 'Not addressed to a Dorf Ketal unit in scope']];
const ST: Record<string, [string, string]> = { READING: ['Reading', ''], TO_INDEX: ['To index', 'warn'], SAVED: ['Saved – in progress', 'info'], SENT: ['Bill created', 'ok'], NOT_IN_PORTAL: ['Confirmed for AP (not a portal supplier)', 'ok'], REJECTED: ['Rejected', 'bad'] };
const SRC: Record<string, string> = { EMAIL: 'E-mail', SCAN: 'Scanned', UPLOAD: 'Digital' };   // v46j (3.44 point 8)
const fv = (x: any, k: string) => x.fields?.find((f: any) => f.key === k)?.value || x.confirmed?.[k] || '';

/** v48d (4.21 point 1): every tile opens its list; a row whose bill is created opens the bill for users who may see bills. */
export function IndexerQueue({ openBill }: { openBill?: (id: number) => void } = {}) {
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
  // v47e (3.68 point 6): a saved item is "Saved – in progress (by …)", no longer "To index"
  const est = (x: any) => x.status === 'TO_INDEX' && x.savedAt ? 'SAVED' : x.status;
  const items: any[] = data?.items ?? [];
  const list = items.filter(x => (!st || est(x) === st) && (!q || [x.ref, x.fileName, x.mailFrom, x.mailSubject, x.why, ...x.fields.map((f: any) => f.value)].join(' ').toLowerCase().includes(q.toLowerCase())));
  const to = items.filter(x => x.status === 'TO_INDEX');
  const add = async (files: FileList) => {
    setBusy(true); setMsg(null); const errs: string[] = []; let n = 0;
    for (const f of Array.from(files)) {
      try { const u = await fileToUpload(f); const r = await api('/api/indexer/items', { file: { fileName: u.fileName, mime: u.mime, base64: u.base64 }, source: up.source, mailFrom: up.mailFrom || null, mailSubject: up.mailSubject || null });
        n += r?.items ? r.items.length : 1; if (r?.skipped?.length) errs.push(...r.skipped); }
      catch (e: any) { errs.push(`${f.name}: ${e.message}`); }
    }
    setBusy(false); setMsg(errs.length ? { t: 'err', s: errs.join(' · ') } : { t: 'ok', s: `${n} invoice file(s) added; the portal is reading them.` }); load();
  };
  return <>
    <div className="head"><div><h1>Indexer queue</h1><p className="sub">Invoices that come by e-mail or as scans. The portal reads each file (e-invoice QR, PDF text, then AI for scans); the indexer checks the main fields against the image, links the supplier and sends it on. Portal suppliers get a bill through the normal checks and approval route; import suppliers (no GSTIN, e-mail only) are confirmed for AP. Indexers confirm fields only: they cannot approve, release or change supplier master data.</p></div>
      {to.length > 0 && <button className="btn" onClick={() => setOpen(to[0].id)}>Start indexing ({to.length})</button>}</div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="tiles" style={{ marginBottom: 12 }}>
      <div className={`tile ${st === 'TO_INDEX' ? 'sel' : ''}`} onClick={() => setSt(st === 'TO_INDEX' ? '' : 'TO_INDEX')}><span className="small">To index</span><b>{data?.counts?.TO_INDEX ?? 0}</b><span className="hint small">nobody started</span></div>
      <div className={`tile ${st === 'SAVED' ? 'sel' : ''}`} onClick={() => setSt(st === 'SAVED' ? '' : 'SAVED')}><span className="small">Saved – in progress</span><b>{data?.counts?.SAVED ?? 0}</b></div>
      {([['READING', 'Being read'], ['SENT', 'Bills created'], ['NOT_IN_PORTAL', 'Confirmed for AP (imports / not in portal)']] as const).map(([k, l]) =>
        <div key={k} className={`tile ${st === k ? 'sel' : ''}`} role="button" tabIndex={0} onClick={() => setSt(st === k ? '' : k)} onKeyDown={e => { if (e.key === 'Enter') setSt(st === k ? '' : k); }}>
          <span className="small">{l}</span><b>{data?.counts?.[k] ?? 0}</b>{k === 'SENT' && openBill && <span className="hint small">click a row to open the bill</span>}</div>)}
      <div className="tile"><span className="small">Fields to check</span><b>{to.reduce((a, x) => a + x.toLook, 0)}</b><span className="hint small">only these need a look</span></div></div>
    <div className="card"><h3>Add e-mailed or scanned invoices</h3>
      <div className="form" style={{ marginTop: 8, gridTemplateColumns: 'repeat(3, minmax(0,1fr))' }}>
        {/* v46j (3.44 points 7, 8): E-mail / Digital / Scanned; browser autofill off on these fields */}
        <Field label="Came by"><Select placeholder={null} value={up.source} onChange={v => setUp({ ...up, source: v })} options={[{ value: 'EMAIL', label: 'E-mail' }, { value: 'UPLOAD', label: 'Digital' }, { value: 'SCAN', label: 'Scanned' }]} /></Field>
        {up.source === 'EMAIL' ? <>
          <Field label="From (e-mail)" hint="Filled from the mail when you add an e-mail file"><input name="dk-came-from" autoComplete="off" value={up.mailFrom} maxLength={200} onChange={e => setUp({ ...up, mailFrom: e.target.value })} /></Field>
          <Field label="Subject" hint="Filled from the mail when you add an e-mail file"><input name="dk-came-subject" autoComplete="off" value={up.mailSubject} maxLength={300} onChange={e => setUp({ ...up, mailSubject: e.target.value })} /></Field></> : <div />}</div>
      <label className={`btn ${busy ? 'disabled' : ''}`} style={{ marginTop: 8 }}>{busy ? 'Adding…' : 'Choose files'}<input type="file" hidden multiple disabled={busy} accept={up.source === 'EMAIL' ? '.pdf,.jpg,.jpeg,.png,.eml,.msg' : '.pdf,.jpg,.jpeg,.png'} onChange={e => { if (e.target.files) add(e.target.files); e.target.value = ''; }} /></label>
      <p className="hint small">Invoices sent to the invoice mailbox come in by themselves. Add here only what came another way: <b>E-mail</b> – a mail sent to someone's own mailbox: add its PDF, or the whole mail saved as a file (.eml, or .msg from Outlook) and every PDF / image attached becomes its own item; <b>Digital</b> – a soft copy received another way (download, WhatsApp, USB); <b>Scanned</b> – a paper invoice that was scanned. One invoice per file.</p></div>
    <div className="card"><div className="fbar prow" style={{ gap: 8, flexWrap: 'wrap' }}>
      <input placeholder="Search: supplier, invoice number, file, reason" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1, minWidth: 220 }} />
      <Select placeholder="All statuses" value={st} onChange={setSt} options={Object.entries(ST).map(([k, [l]]) => ({ value: k, label: l }))} /></div>
      <p className="small hint" style={{ margin: '8px 0' }}>{list.length} of {items.length} documents</p>
      <DataTable id="indexq" title="Indexer queue" rows={list} sticky={2} onRow={x => x.invoiceId && openBill && x.status === 'SENT' ? openBill(x.invoiceId) : setOpen(x.id)} empty="Nothing here." cols={[
        { key: 'status', label: 'Status', value: x => ST[est(x)]?.[0] ?? x.status, render: x => <><Pill k={ST[est(x)]?.[1]}>{ST[est(x)]?.[0] ?? x.status}</Pill>{est(x) === 'SAVED' && <div className="small hint">by {x.savedBy ?? '—'}</div>}{x.portalRef && <span className="small mono"> {x.portalRef}</span>}{x.skipped && <span className="small hint"> · skipped</span>}</> },
        { key: 'ref', label: 'Document', value: x => `${x.ref} ${x.fileName ?? ''}`, render: x => <span className="mono small">{x.ref}<div className="hint">{x.fileName}</div></span> },
        { key: 'createdAt', label: 'Received', date: true },
        { key: 'source', label: 'Came by', value: x => `${SRC[x.source]}${x.mailFrom ? ` · ${x.mailFrom}` : ''}` },
        { key: 'supplier', label: 'Supplier (read)', value: x => x.supplier ?? (fv(x, 'supplierName') || fv(x, 'supplierGstin') || ''), render: x => x.supplier ?? (fv(x, 'supplierName') || fv(x, 'supplierGstin') || <span className="hint">not read</span>) },
        { key: 'invoiceNum', label: 'Invoice no.', value: x => fv(x, 'invoiceNum') || '', render: x => <span className="mono small">{fv(x, 'invoiceNum') || <span className="hint">not read</span>}</span> },
        { key: 'total', label: 'Total', num: true, total: true, value: x => fv(x, 'total') ? Number(fv(x, 'total')) : null },
        { key: 'look', label: 'Needs a look', value: x => `${x.toLook} ${x.why ?? ''}`, render: x => <span className="small">{x.status === 'TO_INDEX' && x.toLook > 0 && <Pill k="warn">{x.toLook} field{x.toLook > 1 ? 's' : ''}</Pill>} {x.why}</span> },
      ]} /></div>
  </>;
}

function IndexerWork({ id, go, back }: { id: number; go: (id: number) => void; back: () => void }) {
  const [v, setV] = useState<any>(null); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const [vals, setVals] = useState<Record<string, string>>({}); const [note, setNote] = useState(''); const [ok, setOk] = useState(false); const [showRead, setShowRead] = useState(false);
  const load = useCallback(() => api(`/api/indexer/items/${id}`).then(x => { setV(x); setVals(Object.fromEntries(x.fields.map((f: any) => [f.key, x.confirmed?.[f.key] ?? f.value]))); })
    .catch(e => setMsg({ t: 'err', s: e.message })), [id]);
  useEffect(() => { setOk(false); setMsg(null); setNote(''); load(); }, [load]);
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
  // v46j (3.44 point 4): bold source labels instead of orange borders
  const srcl = (f: any) => f.source === 'QR' ? <span className="srcl qr">From E-Invoice QR</span>
    : f.verified ? <span className="srcl ok" title={f.verified}>✓ Verified</span> : f.ticked ? <span className="srcl ok">✓ Checked (saved)</span>
    : !f.value ? <span className="srcl typed">Not found – type it</span> : <span className="srcl ai">AI – Check</span>;
  const fld = (f: any) => <Field key={f.key} label={<>{f.label} {srcl(f)}</>} req={f.required} hint={(f.needs || f.missing) ? f.hint : undefined}>
    <input value={vals[f.key] ?? ''} readOnly={!editable || f.source === 'QR'} className={f.source === 'QR' ? 'ro' : undefined} type={f.key === 'invoiceDate' ? 'date' : 'text'}
      autoComplete="off" onChange={e => setVals({ ...vals, [f.key]: e.target.value })} /></Field>;
  const look = v.fields.filter((f: any) => f.needs || f.missing), rest = v.fields.filter((f: any) => !(f.needs || f.missing));
  const head = <div className="card sumbar"><div className="prow between" style={{ flexWrap: 'wrap', gap: 8 }}>
      <div className="prow" style={{ gap: 8 }}><button className="btn sm ghost" onClick={back}>←</button><div><span className="small hint">Indexer queue › {SRC[v.source]}{v.mailFrom ? ` · ${v.mailFrom}` : ''}{v.mailSubject ? ` · "${v.mailSubject}"` : ''}</span>
        <h2 style={{ margin: 0 }}>{v.ref} {(() => { const k = v.status === 'TO_INDEX' && v.savedAt ? 'SAVED' : v.status; return <Pill k={ST[k]?.[1]}>{ST[k]?.[0]}{k === 'SAVED' && v.savedBy ? ` (by ${v.savedBy})` : ''}</Pill>; })()}{v.portalRef && <span className="mono small"> → {v.portalRef}</span>}</h2></div></div>
      <div className="prow" style={{ gap: 6 }}>{pos >= 0 && <span className="hint small">{pos + 1} of {v.queue.length} to index</span>}
        {prev && <button className="btn sm ghost" onClick={() => go(prev)}>‹ Previous</button>}{nxt && <button className="btn sm ghost" onClick={() => go(nxt)}>Next ›</button>}</div></div>
      {v.why && <div className="note" style={{ marginTop: 8 }}><b>Why it is here:</b> {v.why}</div>}</div>;
  // v46j (3.44 point 6): the supplier comes first - linked by itself on one GSTIN match, Change to pick another
  const supplier = editable && <div className="card"><h3>1. Supplier</h3>
    {v.caseId ? <div className="prow" style={{ gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
        <span className={`srcl ${v.supplierBy === 'AUTO_GSTIN' || v.supplierBy === 'AUTO_ORACLE' ? 'qr' : 'ok'}`}>{v.supplierBy === 'AUTO_GSTIN' ? 'Linked by GSTIN' : v.supplierBy === 'AUTO_ORACLE' ? 'Linked from Oracle by GSTIN (not on the portal)' : '✓ Linked'}</span>
        <span><b>{v.supplier}</b> ({v.supplierNumber})</span>
        <button className="btn sm ghost" disabled={busy} onClick={() => run(() => api(`/api/indexer/items/${v.id}/supplier`, { caseId: null }, 'PUT'), 'Supplier removed – pick the right one')}>Change</button></div>
      : v.candidates.length ? <><p className="hint small">{v.candidates.length === 1 ? 'One possible supplier' : `${v.candidates.length} possible suppliers`} – pick the one on the invoice:</p>
        <div className="prow" style={{ gap: 6, flexWrap: 'wrap', marginTop: 6 }}>{v.candidates.map((c: any) =>
          <button key={c.id} className="btn sm" disabled={busy} onClick={() => run(() => api(`/api/indexer/items/${v.id}/supplier`, { caseId: c.id }, 'PUT'), `Linked to ${c.name}`)}>Link {c.name} ({c.supplierNumber}) · by {c.how === 'GSTIN' ? 'GSTIN' : 'name'}</button>)}</div></>
      : !v.isImport ? <IntakeTask itemId={v.id} wait={v.supplierWait} onDone={load} />
      : <p className="hint">No portal supplier matches the GSTIN on the invoice. Import supplier: check the fields below and confirm them for AP.</p>}</div>;
  const actions = editable && <div className="card">
    <Field label="Note (needed to reject)"><input value={note} maxLength={500} autoComplete="off" onChange={e => setNote(e.target.value)} placeholder="e.g. Not an invoice: delivery challan / duplicate of …" />
      <div className="prow" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }}>{REJECTS.map(([k, t]) => <button key={k} type="button" className="btn sm ghost" onClick={() => setNote(t)}>{k}</button>)}</div></Field>
    <div className="prow" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
      <button className="btn ghost danger" disabled={busy || !note.trim()} onClick={() => run(() => api(`/api/indexer/items/${v.id}/reject`, { note }), 'Rejected', true)}>Not an invoice / reject</button>
      <button className="btn ghost" disabled={busy} onClick={() => run(() => api(`/api/indexer/items/${v.id}/skip`, {}), 'Skipped for 4 hours', true)}>Skip for now</button>
      <button className="btn ghost" disabled={busy} onClick={() => run(() => api(`/api/indexer/items/${v.id}/otv`, { otv: !v.otv }), v.otv ? 'No longer a one-time vendor payment' : 'Marked as a one-time vendor payment')}>{v.otv ? 'Not a one-time vendor payment' : 'One-time vendor payment'}</button>
      {v.status === 'TO_INDEX' && <button className="btn ghost" disabled={busy} title="Reads the file once more (PDF text, AI, QR). The supplier link and anything saved on this item stay."
        onClick={() => run(() => api(`/api/indexer/items/${v.id}/reread`, {}), 'Being read again – it is back in the queue in a minute or two', true)}>Read again</button>}</div></div>;
  // v46j (3.44 points 3, 5): a linked supplier opens the same invoice screen as Submit invoice (Dorf Ketal view): header, lines,
  // references, checks and the CONFIRM tick, with the invoice file beside it
  // v48f (tracker row 9): one-time vendor request - marked from the mail ("One Time Vendor") or by the Indexer; its own form
  if (editable && v.otv) return <>{head}{msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}<OtvForm id={v.id} done={() => { if (nxt) go(nxt); else back(); }} />{actions}</>;
  if (editable && v.caseId) return <>
    {head}{msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {supplier}
    <SubmitInvoice key={`b${v.id}-${v.caseId}`} onCancel={back} via={`/api/indexer/items/${v.id}`} preset={file} itemSaved={v.saved} initVerified={Object.fromEntries((v.fields ?? []).filter((f: any) => f.verified).map((f: any) => [f.key, f.verified]))} done={() => { if (nxt) go(nxt); else back(); }} />
    {actions}
  </>;
  return <>
    {head}
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="split inv">
      <div className="side-col"><Viewer src={file.url} mime={v.mime} name={v.fileName} /></div>
      <div className="side-col">
        {v.status === 'READING' && <div className="card proc"><div className="orb" aria-hidden="true" /><div><b>Reading the file…</b><div className="hint small">The fields appear when the reading is done.</div></div></div>}
        {supplier}
        {v.reading?.status === 'DONE' && (showRead ? <ReadingPanel r={v.reading} onClose={() => setShowRead(false)} /> : <button className="btn sm ghost" onClick={() => setShowRead(true)}>Show the full reading</button>)}
        {v.status !== 'READING' && <div className="card">
          <h3>{editable ? '2. Invoice' : 'Fields'}</h3>
          {editable && <SrcKey />}
          {look.length > 0 && <><p className="hint small">Check {look.length === 1 ? 'this field' : `these ${look.length} fields`} against the image: main fields (R4) are checked by a person unless they come from the signed e-invoice QR{v.isImport ? '; import invoices: supplier, country, invoice number, date, currency, total and PO number (R7)' : ''}.</p>
            <div className="form" style={{ marginTop: 8 }}>{look.map(fld)}</div></>}
          <div className="form" style={{ marginTop: 8 }}>{rest.map(fld)}</div></div>}
        {v.status !== 'READING' && <div className="card"><h3>{editable ? '3. Checks before it goes on' : 'Checks'}</h3><div style={{ marginTop: 8 }}><CheckTable checks={v.checks} /></div></div>}
        {editable && <div className="card" style={{ position: 'sticky', bottom: 0 }}>
          <div className="prow between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <label className="mustc" style={{ fontSize: 12 }}><input type="checkbox" checked={ok} onChange={e => setOk(e.target.checked)} /> CONFIRM – I checked every "AI – Check" field against the invoice</label>
            <button className="btn" disabled={busy || !ok} onClick={() => run(() => api(`/api/indexer/items/${v.id}/confirm`, { fields: Object.fromEntries(Object.entries(vals).map(([k, x]) => [k, String(x ?? '')])), note }), 'Confirmed for AP', true)}>Confirm for AP &amp; next ›</button></div>
          <p className="hint small" style={{ marginTop: 6 }}>No portal supplier: the checked fields go to AP, who books the invoice in Oracle. Once the supplier is linked above, the full invoice screen (lines, references, CONFIRM) opens instead.</p></div>}
        {actions}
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

/** v47g (3.70 - 3.72 point 6): a bill e-mailed by a supplier not in Oracle (or without a site for its GSTIN). The Indexer cannot start
 *  the creation: AP Finance adds the details, pre-filled from the invoice, and starts it; the item waits and links by itself once it exists. */
function IntakeTask({ itemId, wait, onDone }: { itemId: number; wait: string | null; onDone: () => void }) {
  const [t, setT] = useState<any>(undefined); const [f, setF] = useState<any>({}); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  useEffect(() => { api(`/api/intake-tasks/by-item/${itemId}`).then(x => { setT(x); if (x) setF({ legalName: x.name ?? '', email: x.email ?? '', gstin: x.gstin ?? '', stateCode: (x.gstin ?? '').slice(0, 2),
    addressLine1: x.address ?? '', addressLine2: '', city: '', pin: x.pin ?? '', orgId: x.orgId ? String(x.orgId) : '' }); }).catch(() => setT(null)); }, [itemId, wait]);
  if (t === undefined) return <p className="small">Looking in Oracle…</p>;
  if (!t) return <p className="hint">No portal or Oracle supplier matches the GSTIN on the invoice yet. The portal looks in Oracle's supplier list again within the hour; or pick the supplier when one is listed.</p>;
  const site = t.kind === 'NEW_SITE';
  if (t.status === 'STARTED' || t.status === 'DONE') return <div className="note" style={{ marginTop: 6 }}><b>{site ? 'GST site being created' : 'Supplier being created'}</b> – {t.caseRef ?? ''} started by {t.startedBy ?? 'AP Finance'}{t.startedAt ? ` on ${new Date(t.startedAt).toLocaleDateString('en-IN')}` : ''}. This item links by itself once {site ? 'the site' : 'the supplier'} is in Oracle.</div>;
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  const go = async () => { setBusy(true); setMsg(null);
    try { const r = await api(`/api/intake-tasks/${t.id}/${site ? 'start-site' : 'start-supplier'}`, { ...f, orgId: Number(f.orgId), email: f.email || undefined, legalName: f.legalName || undefined, addressLine2: f.addressLine2 || undefined });
      setMsg({ t: 'ok', s: r.next }); onDone(); } catch (e: any) { setMsg({ t: 'err', s: e.message }); } finally { setBusy(false); } };
  return <div style={{ marginTop: 6 }}>
    <div className="note warn">{site ? <><b>Oracle supplier {t.supplierNumber}</b> has no site for GSTIN <span className="mono">{t.gstin}</span>.</> : <><b>Not in Oracle</b>: no supplier with GSTIN <span className="mono">{t.gstin}</span> or its PAN.</>}{' '}
      AP Finance adds the {site ? 'GST site' : 'supplier'} (pre-filled from the invoice) and starts the creation; the Indexer cannot. This item waits and links by itself once it exists in Oracle.</div>
    <div className="form" style={{ marginTop: 10 }}>
      {!site && <Field label="Supplier name (legal)" req><input value={f.legalName} onChange={set('legalName')} /></Field>}
      <Field label={site ? 'Supplier e-mail (for the approval mails)' : 'Supplier e-mail'} req={!site}><input value={f.email} onChange={set('email')} /></Field>
      <Field label="GSTIN" req><input className="mono" value={f.gstin} onChange={set('gstin')} /></Field>
      <Field label="Operating unit billed" req><select value={f.orgId} onChange={set('orgId')}><option value="">Pick</option>{[['722', 'Taloja / Mumbai'], ['102', 'Dadra'], ['1193', 'Dahej'], ['1499', 'Lote'], ['1801', 'Mundra']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
      <Field label="Address line 1" req full><input value={f.addressLine1} onChange={set('addressLine1')} /></Field>
      <Field label="Address line 2" full><input value={f.addressLine2} onChange={set('addressLine2')} /></Field>
      <Field label="City" req><input value={f.city} onChange={set('city')} /></Field>
      <Field label="PIN code" req><input value={f.pin} onChange={set('pin')} /></Field>
    </div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <button className="btn" style={{ marginTop: 8 }} disabled={busy} onClick={go}>{site ? 'Add the site and send for approval' : 'Start the supplier registration'}</button>
    <span className="small hint" style={{ marginLeft: 8 }}>AP Finance only</span>
  </div>;
}

/** v48f one-time vendor (design note §2 - §5): payee, bank or online, amount, purpose, the approval read from the mail chain, bank check. */
function OtvForm({ id, done }: { id: number; done: () => void }) {
  const [o, setO] = useState<any>(null); const [d, setD] = useState<any>({ online: false, bankCheck: { done: false } }); const [checks, setChecks] = useState<any[]>([]); const [route, setRoute] = useState(''); const [msg, setMsg] = useState('');
  useEffect(() => { api<any>(`/api/indexer/items/${id}/otv`).then(x => { setO(x); setD((p: any) => ({ ...p, approverEmail: x.approval?.email ?? '', approvedAt: x.approval?.at ?? '', approvalWords: x.approval?.words ?? '', orgId: x.units?.[0]?.orgId })); }).catch(e => setMsg(e.message)); }, [id]);
  if (!o) return null;
  const preview = async () => { try { const r = await api<any>(`/api/indexer/items/${id}/otv/preview`, d); setChecks(r.checks); setRoute(r.route ?? ''); setMsg(''); } catch (e: any) { setMsg(e.message); } };
  const submit = async () => { try { await api(`/api/indexer/items/${id}/otv/submit`, d); done(); } catch (e: any) { setMsg(e.message); if (e.data?.checks) setChecks(e.data.checks); } };
  const set = (k: string, v: any) => setD({ ...d, [k]: v });
  return <div className="card"><h3>One-time vendor payment</h3>
    <p className="small hint">Only where no TDS applies and no GST is on the bill; up to ₹ {Number(o.limit).toLocaleString('en-IN')} per payment; the same payee {o.maxPerPayee} times, then a vendor code is needed. The AP Manager of the unit approves, AP review does the accounting.</p>
    {o.mailBody && <details><summary className="small">Mail text</summary><pre className="small" style={{ whiteSpace: 'pre-wrap', maxHeight: 240, overflow: 'auto' }}>{o.mailBody}</pre></details>}
    <div className="filters">
      <Field label="Unit" req><select value={d.orgId ?? ''} onChange={e => set('orgId', Number(e.target.value))}>{o.units.map((u: any) => <option key={u.orgId} value={u.orgId}>{u.name} (site {u.site})</option>)}</select></Field>
      <Field label="Payee" req><input value={d.payeeName ?? ''} onChange={e => set('payeeName', e.target.value)} /></Field>
      <Field label="Online payment (government fee / portal, no bank details)"><Select value={String(d.online ? '1' : '0')} placeholder={null} options={[{ value: '0', label: `No – bank transfer` }, { value: '1', label: `Yes – online` }]} onChange={v => set('online', v === '1')} /></Field>
      {!d.online && <><Field label="Bank account" req><input value={d.account ?? ''} onChange={e => set('account', e.target.value)} /></Field>
        <Field label="IFSC" req><input value={d.ifsc ?? ''} onChange={e => set('ifsc', e.target.value.toUpperCase())} /></Field>
        <Field label="Bank check: name at the bank (penny drop / bank letter)" req><input value={d.bankCheck?.nameAtBank ?? ''} onChange={e => set('bankCheck', { ...d.bankCheck, nameAtBank: e.target.value })} /></Field>
        <Field label="Bank check done"><label><input type="checkbox" checked={!!d.bankCheck?.done} onChange={e => set('bankCheck', { ...d.bankCheck, done: e.target.checked })} /> checked (recorded)</label></Field></>}
      <Field label="Amount (₹)" req><input value={d.amount ?? ''} onChange={e => set('amount', e.target.value)} /></Field>
      <Field label="Purpose" req><input value={d.purpose ?? ''} onChange={e => set('purpose', e.target.value)} /></Field>
      <Field label="Invoice / reference (if any)"><input value={d.docRef ?? ''} onChange={e => set('docRef', e.target.value)} /></Field>
      <Field label="Document date"><input type="date" value={d.docDate ?? ''} onChange={e => set('docDate', e.target.value)} /></Field>
      <Field label="Approved by (e-mail, from the mail chain)" req><input value={d.approverEmail ?? ''} onChange={e => set('approverEmail', e.target.value)} /></Field>
      <Field label="Approved on" req><input value={d.approvedAt ?? ''} onChange={e => set('approvedAt', e.target.value)} /></Field>
      <Field label="Approval words" req full><input value={d.approvalWords ?? ''} onChange={e => set('approvalWords', e.target.value)} /></Field>
      <Field label="GST shown on the bill?"><label><input type="checkbox" checked={!!d.gstOnBill} onChange={e => set('gstOnBill', e.target.checked)} /> yes</label></Field>
      <Field label="TDS applies to this payee / purpose?"><label><input type="checkbox" checked={!!d.tdsApplies} onChange={e => set('tdsApplies', e.target.checked)} /> yes</label></Field>
    </div>
    {checks.length > 0 && <table className="tbl"><tbody>{checks.map((c, i) => <tr key={i}><td>{c.check}</td><td><Pill k={c.result === 'PASS' ? 'ok' : c.result === 'FAIL' ? 'bad' : c.result === 'WARN' ? 'warn' : ''}>{c.result}</Pill></td><td className="small">{c.message}</td></tr>)}</tbody></table>}
    {route && <p className="small">Route: {route}</p>}
    {msg && <div className="msg err">{msg}</div>}
    <div className="prow" style={{ gap: 8 }}><button className="btn" onClick={preview}>Run the checks</button><button className="btn primary" onClick={submit}>Send to the AP Manager</button></div></div>;
}
