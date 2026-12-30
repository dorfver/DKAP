// v48b (Decision Log 4.11 / 4.12, Mitesh 11-Dec 20:55 Document2, 20:58): Customs master - import Bills of Entry and export Shipping Bills
// read from the ICEGATE PDF copies. View / search: AP Finance, AP Manager, Tax team, Admin (Auditor view only). Admin: upload PDFs,
// re-read a file, one-time backlog folder job.
import { useEffect, useState } from 'react';
import { api, has, type Me } from '../api';
import { DataTable, type Col } from '../components/DataTable';
import { ConfirmAction, Field, Pill, RefreshButton, Select, fileToUpload, fmtD, fmtDT } from '../components/Ui';
import { Viewer } from './Invoices';

const inr = (n: any) => n == null ? '—' : `₹${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const COPY: Record<string, [string, string]> = { FINAL: ['ok', 'Final'], FIRST: ['warn', 'First copy only'], OTHER: ['', 'Other'] };

export function CustomsMaster({ me }: { me: Me }) {
  const admin = has(me, 'ADMIN') && !me.readOnly;
  const [tab, setTab] = useState<'BOE' | 'SB' | 'bad' | 'admin'>('BOE');
  const [open, setOpen] = useState<number | null>(null);
  // v48e (4.28, Mitesh 15-Dec 10:03): the search and filters of each list stay when coming back from a document
  const [filters, setFilters] = useState<Record<string, DocFilter>>({ BOE: { ...NO_FILTER }, SB: { ...NO_FILTER } });
  if (open) return <CustomsDoc id={open} back={() => setOpen(null)} />;
  return <>
    <div className="head"><div><h1>Customs master</h1>
      <p className="sub">Bills of entry and shipping bills read from the ICEGATE copies e-mailed to the portal mailbox. Clearing agent, freight, transport and CFS bills are checked
        against them (checks A–E on the bill). Read only; nothing is sent to Oracle.</p></div></div>
    <div className="chips" style={{ marginBottom: 10 }}>{([['BOE', 'Bills of entry'], ['SB', 'Shipping bills'], ['bad', 'Not readable'], ...(admin ? [['admin', 'Intake and backlog']] : [])] as [typeof tab, string][]).map(([k, l]) =>
      <span key={k} className={`chip ${tab === k ? 'on' : ''}`} onClick={() => setTab(k)}>{l}</span>)}</div>
    {(tab === 'BOE' || tab === 'SB') && <DocList key={tab} type={tab} onOpen={setOpen} f={filters[tab]} setF={x => setFilters(m => ({ ...m, [tab]: x }))} />}
    {tab === 'bad' && <NotReadable admin={admin} />}
    {tab === 'admin' && admin && <IntakeAdmin />}
  </>;
}

type DocFilter = { q: string; from: string; to: string; dkcil: string; copy: string; check: string };
const NO_FILTER: DocFilter = { q: '', from: '', to: '', dkcil: 'Y', copy: 'ALL', check: 'ALL' };
function DocList({ type, onOpen, f, setF }: { type: 'BOE' | 'SB'; onOpen: (id: number) => void; f: DocFilter; setF: (f: DocFilter) => void }) {
  const [d, setD] = useState<{ total: number; rows: any[] } | null>(null); const [err, setErr] = useState('');
  const qs = () => new URLSearchParams({ type, size: '500', ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)) }).toString();
  const load = () => api<any>(`/api/customs/docs?${qs()}`).then(setD).catch(e => setErr(e.message));
  useEffect(() => { setD(null); load(); }, [type]);
  const boe = type === 'BOE';
  const cols: Col<any>[] = [
    { key: 'docNo', label: boe ? 'BE no.' : 'SB no.', render: (r: any) => <a className="mono" onClick={() => onOpen(r.id)}>{r.docNo}</a> },
    { key: 'docDate', label: 'Date', date: true }, { key: 'port', label: 'Port' },
    ...(boe ? [{ key: 'beType', label: 'BE type' }] : []), { key: 'mode', label: 'Mode' },
    { key: 'copy', label: 'Copy', render: (r: any) => <Pill k={COPY[r.copy]?.[0]}>{COPY[r.copy]?.[1] ?? r.copy}</Pill> },
    { key: 'counterparty', label: boe ? 'Overseas supplier' : 'Buyer', width: 200 }, { key: 'cbName', label: 'Customs broker', width: 160 },
    { key: 'masterBl', label: boe ? 'Master BL / AWB' : 'MAWB', render: (r: any) => <span className="mono small">{r.masterBl}</span> },
    ...(boe ? [{ key: 'houseBl', label: 'House BL / AWB', render: (r: any) => <span className="mono small">{r.houseBl}</span> }] : []),
    { key: 'containers', label: 'Containers', width: 180, render: (r: any) => <span className="mono small">{r.containers}</span> },
    { key: 'invoices', label: boe ? 'Supplier invoices' : 'Export invoices', width: 160 },
    ...(boe ? [{ key: 'igst', label: 'IGST', num: true, value: (r: any) => r.amounts?.igst }, { key: 'lic', label: 'Licence debit duty', num: true, value: (r: any) => r.amounts?.licenceDebitDuty }]
      : [{ key: 'fob', label: 'FOB ₹', num: true, value: (r: any) => r.amounts?.fobInr }, { key: 'dbk', label: 'Drawback', num: true, value: (r: any) => r.amounts?.drawback },
         { key: 'rodtep', label: 'RoDTEP', num: true, value: (r: any) => r.amounts?.rodtep }]),
    { key: 'leoOocDate', label: boe ? 'OOC date' : 'LEO date', date: true },
    { key: 'isDkcil', label: 'Dorf Ketal', value: (r: any) => r.isDkcil ? 'Yes' : 'No', render: (r: any) => r.isDkcil ? 'Yes' : <Pill k="warn">Other company</Pill> },
    { key: 'bills', label: 'Bills linked', num: true },
    { key: 'check', label: 'Check', render: (r: any) => r.check === 'OK' ? <Pill k="ok">OK</Pill> : <Pill k="bad">{r.check}</Pill> },
  ];
  return <>
    <div className="card" data-nodirty><div className="form" style={{ gridTemplateColumns: 'repeat(6, minmax(0,1fr))' }}>
      <Field label="Number" hint="BE / SB no., container, BL / AWB, invoice no., or a name"><input value={f.q} onChange={e => setF({ ...f, q: e.target.value })} onKeyDown={e => e.key === 'Enter' && load()} /></Field>
      <Field label="Date from"><input type="date" value={f.from} onChange={e => setF({ ...f, from: e.target.value })} /></Field>
      <Field label="Date to"><input type="date" value={f.to} onChange={e => setF({ ...f, to: e.target.value })} /></Field>
      <Field label="Company"><Select value={String(f.dkcil ?? '')} placeholder={null} options={[{ value: 'Y', label: `Dorf Ketal` }, { value: 'N', label: `Other companies` }, { value: 'ALL', label: `All` }]} onChange={v => setF({ ...f, dkcil: v })} /></Field>
      <Field label="Copy"><Select value={String(f.copy ?? '')} placeholder={null} options={[{ value: 'ALL', label: `All` }, { value: 'FINAL', label: `Final (${type === 'BOE' ? 'OOC' : 'LEO'})` }, { value: 'FIRST', label: `First copy only` }]} onChange={v => setF({ ...f, copy: v })} /></Field>
      <Field label="Check"><Select value={String(f.check ?? '')} placeholder={null} options={[{ value: 'ALL', label: `All` }, { value: 'OK', label: `OK` }, { value: 'NOT_OK', label: `Not OK` }]} onChange={v => setF({ ...f, check: v })} /></Field>
    </div>
    <div className="prow" style={{ gap: 8, marginTop: 8 }}><button className="btn" onClick={() => { setD(null); load(); }}>Search</button>
      <a className="btn ghost" href={`/api/customs/docs.xlsx?${qs()}`}>Download Excel</a><RefreshButton onRefresh={load} /></div></div>
    {err && <div className="msg err">{err}</div>}
    {d === null ? <p className="small">Loading…</p> : <>
      {d.total > d.rows.length && <p className="small hint">{d.total} found; the newest {d.rows.length} are shown – narrow the dates or download the Excel.</p>}
      <DataTable id={`customs.${type}`} title={type === 'BOE' ? 'Bills of entry' : 'Shipping bills'} rows={d.rows} cols={cols} sticky={1} rowKey={r => r.id}
        empty={`No ${type === 'BOE' ? 'bill of entry' : 'shipping bill'} for these filters yet.`} /></>}
  </>;
}

function CustomsDoc({ id, back }: { id: number; back: () => void }) {
  const [d, setD] = useState<any>(null); const [err, setErr] = useState(''); const [file, setFile] = useState<number | null>(null);
  useEffect(() => { api<any>(`/api/customs/docs/${id}`).then(x => { setD(x); setFile(x.files.find((f: any) => f.used)?.id ?? x.files[0]?.id ?? null); }).catch(e => setErr(e.message)); }, [id]);
  if (err) return <><button className="btn ghost" onClick={back}>← Customs master</button><div className="msg err">{err}</div></>;
  if (!d) return <p className="small">Loading…</p>;
  const boe = d.docType === 'BOE'; const x = d.data ?? {};
  const kv = (rows: [string, any][]) => <dl className="kv">{rows.filter(([, v]) => v != null && v !== '').map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
  return <>
    <button className="btn ghost" onClick={back}>← Customs master</button>
    <div className="head"><div><h1>{boe ? 'Bill of entry' : 'Shipping bill'} {d.docNo}</h1>
      <p className="sub">{fmtD(d.docDate)} · {d.port} · <Pill k={COPY[d.copy]?.[0]}>{COPY[d.copy]?.[1]}</Pill> {d.isDkcil ? '' : <Pill k="warn">Other company</Pill>} {d.check === 'OK' ? <Pill k="ok">Check OK</Pill> : <Pill k="bad">{d.check}</Pill>}</p></div></div>
    <div className="split" style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 12 }}>
      <div>
        <div className="card"><h3>Document</h3>{kv([[boe ? 'BE type' : 'Mode', boe ? `${d.beType ?? ''} ${x.be_kind ?? ''}` : d.mode], ['Mode', boe ? d.mode : null],
          [boe ? 'Importer' : 'Exporter', d.party], ['GSTIN / IEC', [d.gstin, d.iec].filter(Boolean).join(' · ')], [boe ? 'Overseas supplier' : 'Buyer', d.counterparty],
          ['Customs broker', [d.cbName, d.cbCode].filter(Boolean).join(' · ')], ['IGM', d.igmNo ? `${d.igmNo}${d.igmDate ? ` of ${fmtD(d.igmDate)}` : ''}` : null],
          [boe ? 'Master BL / AWB' : 'MAWB', d.masterBl ? `${d.masterBl}${d.masterBlDate ? ` of ${fmtD(d.masterBlDate)}` : ''}` : null],
          [boe ? 'House BL / AWB' : 'HAWB', d.houseBl ? `${d.houseBl}${d.houseBlDate ? ` of ${fmtD(d.houseBlDate)}` : ''}` : null],
          [boe ? 'OOC' : 'LEO', d.leoOocDate ? `${boe ? x.ooc_no ?? '' : x.leo_no ?? ''} ${fmtD(d.leoOocDate)}` : null],
          ...(boe ? [] : [['Vessel', x.vessel], ['Ports', [x.port_of_loading, x.port_of_discharge, x.country_of_destination].filter(Boolean).join(' → ')]] as [string, any][]),
          ['Packages / gross weight', x.packages ? `${x.packages} · ${x.gross_wt_kg ?? ''} kg` : null]])}</div>
        <div className="card"><h3>Amounts</h3>{boe ? kv([['Assessable value', inr(d.amounts.assessableValue)], ['BCD paid', inr(d.amounts.bcd)], ['SWS', inr(d.amounts.sws)], ['IGST', inr(d.amounts.igst)],
          ['Total duty', inr(d.amounts.totalDuty)], ['Licence / scrip debit duty', d.amounts.licenceDebitDuty ? inr(d.amounts.licenceDebitDuty) : null]])
          : kv([['FOB (INR)', inr(d.amounts.fobInr)], ['Freight (INR)', inr(d.amounts.freightInr)], ['Insurance (INR)', inr(d.amounts.insuranceInr)], ['Drawback', inr(d.amounts.drawback)],
            ['IGST paid', inr(d.amounts.igstPaid)], ['RoDTEP', inr(d.amounts.rodtep)], ['RoSCTL', inr(d.amounts.rosctl)]])}
          <p className="small hint">As printed on the customs copy (totals of the item lines). Tax treatment of duty, drawback, RoDTEP and licences: tax team.</p></div>
        <Tbl title="Containers" rows={x.containers ?? []} cols={[['container_no', 'Container'], ['seal_no', 'Seal'], ...(boe ? [['fcl_lcl', 'FCL / LCL'], ['truck_no', 'Truck']] as [string, string][] : [['stuffing_date', 'Stuffing date']] as [string, string][]), ['iso_check', 'Check digit']]} />
        <Tbl title={boe ? 'Supplier invoices' : 'Export invoices'} rows={x.invoices ?? []} cols={[['invoice_no', 'Invoice'], ['invoice_date', 'Date'], [boe ? 'supplier_name' : 'buyer_name', boe ? 'Supplier' : 'Buyer'],
          ['invoice_value', 'Value'], ['currency', 'Currency'], ['inco_term', 'Term'], ['po_no', 'PO']]} />
        {/* v48d (4.18 point 9): SWS column; "Duty" renamed "Total duty" */}
        {boe ? <Tbl title="Items" rows={(x.items ?? []).map((i: any) => ({ ...i, bcd: i.amount?.BCD, sws: i.amount?.SWS, igst: i.amount?.IGST, rate: i.rate?.IGST }))}
            cols={[['inv_sno', 'Inv'], ['item_sno', 'Item'], ['cth', 'CTH'], ['desc', 'Description'], ['assess_value', 'Assessable value'], ['bcd', 'BCD'], ['sws', 'SWS'], ['rate', 'IGST %'], ['igst', 'IGST'], ['total_duty', 'Total duty']]} />
          : <Tbl title="Items" rows={x.items ?? []} cols={[['inv_sno', 'Inv'], ['item_sno', 'Item'], ['hs_code', 'HS'], ['description', 'Description'], ['qty', 'Qty'], ['uqc', 'UQC'], ['fob_inr', 'FOB ₹'],
            ['igst_status', 'IGST'], ['dbk_amt', 'Drawback'], ['rodtep_value', 'RoDTEP']]} />}
        <Tbl title={boe ? 'Licence / scrip debits' : 'AA / DFIA licences'} rows={x.licences ?? []} cols={boe
          ? [['inv_sno', 'Inv'], ['item_sno', 'Item'], ['licence_no', 'Licence'], ['licence_date', 'Date'], ['licence_code', 'Code'], ['licence_port', 'Port'], ['debit_value', 'Debit value'], ['debit_qty', 'Qty'], ['uqc', 'UQC'], ['debit_duty', 'Debit duty']]
          : [['inv_sno', 'Inv'], ['item_sno', 'Item'], ['licence_no', 'Licence'], ['export_item', 'Export item'], ['exp_qty', 'Qty'], ['uqc', 'UQC'], ['fob_value', 'FOB']]} />
        <div className="card"><h3>Bills linked</h3>{d.bills.length ? <table className="tbl"><thead><tr><th>Bill</th><th>Supplier</th><th>Invoice</th><th>Date</th><th>Found by</th><th>Charge</th><th>Status</th></tr></thead>
          <tbody>{d.bills.map((b: any, i: number) => <tr key={i}><td className="mono">{b.ref}</td><td>{b.supplier}</td><td>{b.num}</td><td>{fmtD(b.date)}</td><td>{b.via}</td><td>{b.charge}</td><td>{b.status}</td></tr>)}</tbody></table>
          : <p className="small hint">No bill quotes this document yet.</p>}</div>
        <div className="card"><h3>Copies received</h3><table className="tbl"><thead><tr><th>File</th><th>Copy</th><th>Used</th><th>From</th><th>Received</th></tr></thead>
          <tbody>{d.files.map((f: any) => <tr key={f.id} className={f.id === file ? 'sel' : ''} onClick={() => setFile(f.id)} style={{ cursor: 'pointer' }}>
            <td className="mono small">{f.file_name}</td><td>{COPY[f.copy]?.[1] ?? f.copy}</td><td>{f.used ? 'Yes' : 'No – replaced'}</td>
            <td className="small">{f.source === 'EMAIL' ? 'E-mail' : f.source === 'BACKLOG' ? 'Backlog folder' : 'Upload'}</td><td className="small">{fmtDT(f.received_at ?? f.created_at)}</td></tr>)}</tbody></table>
          <p className="small hint">Reader: {d.reader ?? '—'}</p></div>
      </div>
      <div>{file ? <Viewer src={`/api/customs/files/${file}`} mime="application/pdf" name={d.files.find((f: any) => f.id === file)?.file_name} /> : <div className="card empty">No copy.</div>}</div>
    </div>
  </>;
}

function Tbl({ title, rows, cols }: { title: string; rows: any[]; cols: [string, string][] }) {
  if (!rows.length) return null;
  const show = (v: any) => v == null ? '' : typeof v === 'number' ? v.toLocaleString('en-IN') : String(v);
  return <div className="card"><h3>{title} ({rows.length})</h3><div style={{ overflowX: 'auto' }}><table className="tbl"><thead><tr>{cols.map(([, l]) => <th key={l}>{l}</th>)}</tr></thead>
    <tbody>{rows.map((r, i) => <tr key={i}>{cols.map(([k]) => <td key={k} className={/no$|cth|hs_code/.test(k) ? 'mono small' : ''}>{show(r[k])}</td>)}</tr>)}</tbody></table></div></div>;
}

function NotReadable({ admin }: { admin: boolean }) {
  const [rows, setRows] = useState<any[] | null>(null); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null);
  const load = () => api<any[]>('/api/customs/files?status=NOT_READABLE').then(setRows).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, []);
  const reread = (id: number) => api<any>(`/api/customs/files/${id}/reread`, {}).then(r => { setMsg({ t: r.status === 'READ' ? 'ok' : 'err', s: r.status === 'READ' ? 'Read.' : `Still not readable: ${r.error ?? ''}` }); load(); })
    .catch(e => setMsg({ t: 'err', s: e.message }));
  return <>
    <p className="small hint">PDFs the reader could not read: not an ICEGATE BOE / shipping bill copy (e.g. other mail in the backlog folder), a damaged download, or the reader was not reachable three times.</p>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {rows === null ? <p className="small">Loading…</p> : <DataTable id="customs.bad" title="Not readable" rows={rows} rowKey={r => r.id} empty="Nothing – every PDF was read." cols={[
      { key: 'file_name', label: 'File', render: (r: any) => <a className="mono small" href={`/api/customs/files/${r.id}`} target="_blank" rel="noreferrer">{r.file_name}</a> },
      { key: 'source', label: 'Source' }, { key: 'mail_subject', label: 'Mail subject', width: 220 }, { key: 'received_at', label: 'Received', date: true },
      { key: 'error', label: 'Reason', width: 260 }, { key: 'tries', label: 'Tries', num: true },
      ...(admin ? [{ key: 'act', label: '', noFilter: true, value: () => '', render: (r: any) => <button className="btn xs ghost" onClick={() => reread(r.id)}>Read again</button> }] : [])]} />}
  </>;
}

function IntakeAdmin() {
  const [s, setS] = useState<any>(null); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false); const [folder, setFolder] = useState('');
  const load = () => api<any>('/api/customs/status').then(x => { setS(x); setFolder(f => f || x.settings.backlogFolder); }).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); const t = setInterval(load, 20_000); return () => clearInterval(t); }, []);
  const run = (p: Promise<any>, ok: string) => { setBusy(true); setMsg(null); p.then(() => { setMsg({ t: 'ok', s: ok }); load(); }).catch(e => setMsg({ t: 'err', s: e.message })).finally(() => setBusy(false)); };
  // v48d (4.18 point 7): sent in batches of 10 with a progress line; a batch that fails does not stop the others; summary at the end
  const [prog, setProg] = useState<string | null>(null);
  const upload = async (files: FileList) => {
    const list = Array.from(files).slice(0, 100); setBusy(true); setMsg(null);
    const tot = { new: 0, alreadyThere: 0, skipped: 0, failed: [] as string[] };
    try {
      for (let i = 0; i < list.length; i += 10) {
        const part = list.slice(i, i + 10);
        setProg(`Uploading ${i + 1}–${i + part.length} of ${list.length}…`);
        try { const up = await Promise.all(part.map(fileToUpload)); const r = await api<any>('/api/customs/upload', { files: up.map(u => ({ name: u.fileName, base64: u.base64 })) });
          tot.new += r.new; tot.alreadyThere += r.alreadyThere; tot.skipped += r.skipped; }
        catch (e: any) { tot.failed.push(`${part.map(f => f.name).join(', ')} (${e.message})`); }
      }
      setMsg({ t: tot.failed.length ? 'err' : 'ok', s: `${list.length} file(s): ${tot.new} new PDF(s) – reading now; ${tot.alreadyThere} already there; ${tot.skipped} not a PDF.`
        + (tot.failed.length ? ` Not uploaded – try these again: ${tot.failed.join('; ')}` : '') + (files.length > 100 ? ` Only the first 100 of ${files.length} were taken.` : '') });
      load();
    } finally { setBusy(false); setProg(null); }
  };
  if (!s) return <p className="small">Loading…</p>;
  const c = s.counts; const running = s.runs.find((r: any) => r.status === 'RUNNING');
  // v48e (4.28): the Folder box and the PDF upload start jobs - they are not data entry, so they never raise "Unsaved changes"
  return <div data-nodirty>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="card"><h3>Intake</h3><dl className="kv">
      <div><dt>Reader</dt><dd>{s.reader.ok ? <Pill k="ok">Running</Pill> : <Pill k="bad">Not reachable</Pill>} <span className="small hint">{s.reader.reader ?? s.reader.error}</span></dd></div>
      <div><dt>Mailbox</dt><dd>{s.mailbox ?? 'not set up on this server'} · ICEGATE mails from {s.settings.senders.join(', ')} with “{s.settings.subjects.join('”, “')}” in the subject; moved to “{s.settings.processedFolder}”</dd></div>
      <div><dt>Last ICEGATE mail</dt><dd>{c.last_mail ? fmtDT(c.last_mail) : 'none yet'}</dd></div>
      <div><dt>Documents</dt><dd>{c.boe} bills of entry · {c.sb} shipping bills · {c.first_only} first copy only · {c.other_company} other companies · {c.not_ok} check not OK
        {/* v48e (4.28): read again every document whose check is not OK (after a reader fix) */}
        {c.not_ok > 0 && <> <ConfirmAction className="btn xs ghost" disabled={busy} label="Read again all with check not OK" question={`Read again the ${c.not_ok} document(s) with check not OK?`} onConfirm={() => run(api('/api/customs/reread-not-ok', {}), 'Queued: the documents with check not OK are read again within a few minutes; the counts update as they finish.')} /></>}</dd></div>
      <div><dt>Files</dt><dd>{c.files} kept · {c.waiting} waiting to be read · {c.not_readable} not readable</dd></div></dl></div>
    <div className="card"><h3>Backlog folder (one time)</h3>
      <p className="small">Copy the past ICEGATE mails (Ctrl + drag in Outlook) into a folder of {s.mailbox ?? 'the portal mailbox'} – not the Inbox – then start the job. It reads about 25 mails a minute,
        keeps each PDF once and leaves the mails where they are. Anything that is not a BOE / shipping bill copy ends under Not readable.</p>
      <div className="prow" style={{ gap: 8, alignItems: 'end' }}><Field label="Folder"><input value={folder} onChange={e => setFolder(e.target.value)} disabled={!!running} /></Field>
        {running ? <button className="btn ghost" disabled={busy} onClick={() => run(api('/api/customs/backlog/stop', {}), 'Stopped; Resume goes on from where it stopped.')}>Stop</button>
          : <button className="btn" disabled={busy || !s.mailbox} onClick={() => run(api('/api/customs/backlog/start', { folder }), 'Started: the first mails are read within a minute.')}>Start reading the folder</button>}</div>
      {s.runs.length > 0 && <table className="tbl" style={{ marginTop: 10 }}><thead><tr><th>Run</th><th>Folder</th><th>Started</th><th>By</th><th>Mails</th><th>PDFs</th><th>New</th><th>Status</th><th></th></tr></thead>
        <tbody>{s.runs.map((r: any) => <tr key={r.id}><td>{r.id}</td><td>{r.folder}</td><td className="small">{fmtDT(r.startedAt)}</td><td>{r.by}</td><td>{r.mails}</td><td>{r.files}</td><td>{r.newFiles}</td>
          <td><Pill k={r.status === 'DONE' ? 'ok' : r.status === 'RUNNING' ? 'warn' : r.status === 'FAILED' ? 'bad' : ''}>{r.status}</Pill>{r.error && <div className="small hint">{r.error}</div>}</td>
          <td>{['STOPPED', 'FAILED'].includes(r.status) && !running && <button className="btn xs ghost" disabled={busy} onClick={() => run(api(`/api/customs/backlog/${r.id}/resume`, {}), 'Resumed.')}>Resume</button>}</td></tr>)}</tbody></table>}</div>
    <div className="card"><h3>Upload PDFs</h3><p className="small">For copies that did not come by mail. Up to 100 PDFs (about 40 MB) at a time; a file already kept is not stored again.</p>
      <label className="btn ghost" style={{ cursor: 'pointer' }}>{busy ? 'Working…' : 'Pick PDF files'}<input type="file" hidden multiple accept=".pdf" disabled={busy} onChange={e => { if (e.target.files?.length) upload(e.target.files); e.target.value = ''; }} /></label>
      {prog && <div className="small" role="status" style={{ marginTop: 6 }}>{prog}</div>}</div>
  </div>;
}

/** On the bill (AP, Dorf Ketal users): the BOE / shipping bills the bill's references point to, checks A-E, and the reason for a Stop. */
export function CustomsCard({ v, confirm }: { v: any; confirm?: { value: string; set: (x: string) => void } }) {
  const c = v.customs; if (!c) return null;
  const rows = (v.checks ?? []).filter((x: any) => x.area === 'Customs');
  return <div className="card"><h3>Customs master</h3>
    {c.docs.length ? <table className="tbl"><thead><tr><th>Document</th><th>Date</th><th>Port</th><th>Copy</th><th>Company</th><th>Found by</th></tr></thead>
      <tbody>{c.docs.map((d: any) => <tr key={d.id}><td className="mono">{d.doc_type === 'BOE' ? 'BOE' : 'SB'} {d.doc_no}</td><td>{fmtD(d.doc_date)}</td><td>{d.port_code}</td>
        <td>{COPY[d.copy]?.[1] ?? d.copy}</td><td>{d.is_dkcil ? 'Dorf Ketal' : <Pill k="bad">{d.party_name ?? 'Other company'}</Pill>}</td>
        <td className="small">{c.links.filter((l: any) => l.docId === d.id).map((l: any) => `line ${l.lineNo} ${l.refKind.toLowerCase().replace('_', ' ')} ${l.refValue}`).join('; ')}</td></tr>)}</tbody></table>
      : <p className="small">No BOE or shipping bill in the Customs master matches the references on this bill yet.</p>}
    <div style={{ marginTop: 8 }}>{rows.map((r: any, i: number) => <p key={i} className="small" style={{ margin: '3px 0' }}><Pill k={r.result === 'PASS' ? 'ok' : r.result === 'WARN' ? 'warn' : r.result === 'INFO' ? '' : 'bad'}>{r.result === 'FAIL' ? 'Stop' : r.result === 'WARN' ? 'Warning' : r.result === 'INFO' ? 'Info' : 'OK'}</Pill> <b>{r.check}</b> – {r.message}</p>)}</div>
    {c.stops.length > 0 && confirm && <Field label="Send anyway – reason (logged)" hint="A Stop (B: another company's document, D: possible duplicate) needs your reason before the bill goes to Oracle">
      <input value={confirm.value} onChange={e => confirm.set(e.target.value)} placeholder="Why this bill is right" /></Field>}
  </div>;
}
