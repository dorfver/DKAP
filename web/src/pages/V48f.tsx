// v48f pages: Bank reconciliation (tracker row 27; mock-ups approved 21-Dec, 5.34; portal page standard: colours, common table with
// sort, filters, date range, advanced filter, Columns, saved views per user, Excel; collapsible search panel; ₹ and date format),
// Help (row 26) and Reports > Current ageing (row 39).
import { useEffect, useState } from 'react';
import { api, has, ouName, OU_NAMES, type Me } from '../api';
import { DataTable, type Col } from '../components/DataTable';
import { Lov, useLov } from '../components/Lov';
import { ConfirmAction, Field, FileButton, InPage, Pill, ReasonAction, RefreshButton, SearchPanel, Select, fileToUpload, fmtD, fmtDT } from '../components/Ui';

const inr = (n?: number | null) => n == null ? '—' : `₹ ${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ST: Record<string, string> = { READ: '', PREPARED: 'warn', IMPORTING: 'warn', IMPORTED: 'warn', RECONCILED: 'ok', CHECK_FAILED: 'bad', ERROR: 'bad', HELD: 'bad', LOADED: 'warn' };
const LS: Record<string, string> = { RECONCILED: 'ok', NUMBERED: '', CHARGE: '', QUEUE: 'bad', WAITING: 'warn', EXTERNAL: '', NEW: '' };

// ------------------------------------------------------------------ Daily statements
export function BrsStatements({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [open, setOpen] = useState<number | null>(null); const [msg, setMsg] = useState('');
  const [accounts, setAccounts] = useState<any[]>([]); const [f, setF] = useState({ accountId: '', from: '', to: '', status: '' });
  const [sum, setSum] = useState<any>(null);
  const load = () => api<any[]>(`/api/brs/statements?accountId=${f.accountId}&from=${f.from}&to=${f.to}&status=${f.status}`).then(setRows).catch(e => setMsg(e.message));
  useEffect(() => { load(); api('/api/brs/accounts').then(setAccounts).catch(() => {}); api('/api/brs/summary').then(setSum).catch(() => {}); }, []);
  if (open) return <BrsStatement id={open} back={() => { setOpen(null); load(); }} me={me} />;
  const cols: Col<any>[] = [
    { key: 'ref', label: 'Reference' }, { key: 'date', label: 'Date', date: true }, { key: 'bank_name', label: 'Bank' }, { key: 'account_num', label: 'Account' },
    { key: 'statement_number', label: 'Statement' }, { key: 'channel', label: 'Channel' },
    { key: 'opening', label: 'Opening', num: true, render: r => inr(r.opening) }, { key: 'total_dr', label: 'Debits', num: true, total: true, render: r => inr(r.total_dr) },
    { key: 'total_cr', label: 'Credits', num: true, total: true, render: r => inr(r.total_cr) }, { key: 'closing', label: 'Closing', num: true, render: r => inr(r.closing) },
    { key: 'lines', label: 'Lines', num: true }, { key: 'reconciled', label: 'Reconciled', num: true }, { key: 'queued', label: 'In the queue', num: true },
    { key: 'status', label: 'Status', render: r => <Pill k={ST[r.status]}>{r.status.replace('_', ' ').toLowerCase()}</Pill> },
  ];
  return <>
    <h1>Bank reconciliation › Daily statements</h1>
    <p className="sub">Each statement is read, its balances checked (opening = last closing; opening + credits − debits = closing), every line identified by the rules, bank charges booked, and the statement loaded into Oracle with numbers and codes for Import and AutoReconciliation. Only exceptions go to the work queue.</p>
    {sum && !sum.enabled && <div className="msg info">The BRS module is switched off on this server (Masters › Settings › brs.enabled). Statements can be uploaded and read; nothing goes to Oracle.</div>}
    {msg && <div className="msg bad">{msg}</div>}
    <SearchPanel id="brs.st" tags={[...(f.accountId ? [{ label: `Account ${accounts.find(a => String(a.id) === f.accountId)?.account_num}`, clear: () => setF({ ...f, accountId: '' }) }] : []),
      ...(f.status ? [{ label: f.status, clear: () => setF({ ...f, status: '' }) }] : [])]} onSearch={load}>
      <Field label="Account"><Select value={String(f.accountId ?? '')} placeholder="All" options={[...accounts.map((a) => ({ value: String(a.id), label: `${a.bank_name} ${a.account_num}` }))]} onChange={v => setF({ ...f, accountId: v })} /></Field>
      <Field label="From"><input type="date" value={f.from} onChange={e => setF({ ...f, from: e.target.value })} /></Field>
      <Field label="To"><input type="date" value={f.to} onChange={e => setF({ ...f, to: e.target.value })} /></Field>
      <Field label="Status"><Select value={String(f.status ?? '')} placeholder="All" options={[...Object.keys(ST).map((s) => ({ value: String(s), label: String(s) }))]} onChange={v => setF({ ...f, status: v })} /></Field>
      <button className="btn primary" onClick={load}>Search</button>
    </SearchPanel>
    {has(me, 'BRS_PREPARER', 'EXIM_TEAM') && <BrsUpload accounts={accounts} done={load} />}
    <DataTable<any> id="brs.statements" rows={rows} cols={cols} title="BRS_statements" onRow={r => setOpen(r.id)} tools={<RefreshButton onRefresh={load} />} />
  </>;
}

function BrsStatement({ id, back, me }: { id: number; back: () => void; me: Me }) {
  const [s, setS] = useState<any>(null); const [msg, setMsg] = useState(''); const [note, setNote] = useState('');
  const load = () => api(`/api/brs/statements/${id}`).then(setS).catch(e => setMsg(e.message));
  useEffect(() => { load(); }, [id]);
  if (!s) return <div className="msg info">Loading…</div>;
  const cols: Col<any>[] = [
    { key: 'line_no', label: 'Line', num: true }, { key: 'trx_date', label: 'Date', date: true }, { key: 'dc', label: 'D / C' },
    { key: 'amount', label: 'Amount', num: true, total: true, render: r => inr(r.amount) }, { key: 'text', label: 'Bank text', render: r => <span className="small">{r.text}</span> },
    { key: 'bank_number', label: 'Bank number' }, { key: 'utr', label: 'UTR' }, { key: 'rule', label: 'Rule' }, { key: 'trx_code', label: 'Code' }, { key: 'number_written', label: 'Number written' },
    { key: 'unit', label: 'Unit' }, { key: 'receipt_number', label: 'Receipt' }, { key: 'matched_to', label: 'Matched to' },
    { key: 'typeLabel', label: 'Item type', render: r => r.item_type ? `${r.item_type} ${r.typeLabel}` : '' },
    { key: 'status', label: 'Status', render: r => <Pill k={LS[r.status]}>{r.status.toLowerCase()}</Pill> },
  ];
  const retry = async () => { try { await api(`/api/brs/statements/${id}/retry`, { note }); setMsg(''); load(); } catch (e: any) { setMsg(e.message); } };
  return <>
    <div className="crumb"><button className="btn ghost sm" onClick={back}>← Back</button></div>
    <h1>{s.ref} · {s.bank_name} {s.account_num} · {fmtD(s.date)}</h1>
    <div className="card"><div className="prow" style={{ gap: 24, flexWrap: 'wrap' }}>
      <span>Statement <b>{s.statement_number}</b></span><span>Opening <b>{inr(Number(s.opening))}</b></span><span>Debits <b>{inr(Number(s.total_dr))}</b> ({s.dr_count})</span>
      <span>Credits <b>{inr(Number(s.total_cr))}</b> ({s.cr_count})</span><span>Closing <b>{inr(Number(s.closing))}</b></span><Pill k={ST[s.status]}>{s.status}</Pill></div>
      {(s.checks ?? []).length > 0 && <div className="msg bad">{s.checks.join('; ')}</div>}
      {s.error && <div className="msg bad">{s.error}</div>}
      {['ERROR', 'CHECK_FAILED', 'HELD'].includes(s.status) && has(me, 'BRS_PREPARER', 'EXIM_TEAM') && <div className="prow" style={{ gap: 8 }}>
        <input placeholder="Why it may go on (logged)" value={note} onChange={e => setNote(e.target.value)} style={{ maxWidth: 420 }} /><button className="btn" onClick={retry}>Try again</button></div>}
      {msg && <div className="msg bad">{msg}</div>}</div>
    <DataTable<any> id="brs.lines" rows={s.lines} cols={cols} title={`BRS_${s.ref}`} />
    <h2>Steps</h2>
    <DataTable<any> id="brs.steps" rows={s.steps} cols={[{ key: 'at', label: 'When', render: r => fmtDT(r.at) }, { key: 'step', label: 'Step' }, { key: 'status', label: 'Result' }, { key: 'message', label: 'Message' }, { key: 'request_id', label: 'Oracle request' }]} />
  </>;
}

function BrsUpload({ accounts, done }: { accounts: any[]; done: () => void }) {
  const [acct, setAcct] = useState(''); const [msg, setMsg] = useState<{ k: string; t: string } | null>(null); const [typed, setTyped] = useState(false);
  const up = async (file: File) => {
    try { const f = await fileToUpload(file); const r = await api<any>('/api/brs/upload', { accountId: acct || null, fileName: f.fileName, base64: f.base64 });
      setMsg({ k: 'ok', t: r.statements.map((s: any) => `${s.account} ${s.date}: ${s.status}${s.checks.length ? ` – ${s.checks.join('; ')}` : ''}`).join(' · ') || 'Nothing to load in the file' }); done(); }
    catch (e: any) { setMsg({ k: 'bad', t: e.message }); }
  };
  return <div className="card">
    <div className="prow" style={{ gap: 10, flexWrap: 'wrap' }}>
      <b>Upload a statement</b><span className="small hint">BAI2, MT940, ICICI CSV, or the bank's Excel / CSV export (BOB: save as .xlsx). HDFC: MT940 downloaded from the bank portal. SBI PDF: type the lines.</span>
      <span aria-label="Account for an Excel / CSV export" style={{ display: 'inline-block', minWidth: 200 }}><Select value={String(acct ?? '')} placeholder="Account (needed for Excel / CSV)" options={[...accounts.map((a) => ({ value: String(a.id), label: `${a.bank_name} ${a.account_num}` }))]} onChange={v => setAcct(v)} /></span>
      <FileButton className="btn primary" label="Upload the statement file" onFile={up} />
      <button className="btn ghost sm" onClick={() => setTyped(!typed)}>{typed ? 'Close' : 'Type the lines'}</button></div>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    {typed && <TypedStatement accounts={accounts} done={() => { setTyped(false); done(); }} />}
  </div>;
}

function TypedStatement({ accounts, done }: { accounts: any[]; done: () => void }) {
  const [h, setH] = useState({ accountId: '', date: '', opening: '', closing: '', sourceFile: '' });
  const [lines, setLines] = useState([{ trxDate: '', dc: 'D', amount: '', text: '', ref: '' }]); const [msg, setMsg] = useState('');
  const save = async () => { try { await api('/api/brs/typed', { ...h, lines }); done(); } catch (e: any) { setMsg(e.message); } };
  return <div style={{ marginTop: 10 }}>
    <div className="filters">
      <Field label="Account" req><Select value={String(h.accountId ?? '')} placeholder="Pick" options={[...accounts.map((a) => ({ value: String(a.id), label: `${a.bank_name} ${a.account_num}` }))]} onChange={v => setH({ ...h, accountId: v })} /></Field>
      <Field label="Statement date" req><input type="date" value={h.date} onChange={e => setH({ ...h, date: e.target.value })} /></Field>
      <Field label="Opening balance" req><input value={h.opening} onChange={e => setH({ ...h, opening: e.target.value })} /></Field>
      <Field label="Closing balance" req><input value={h.closing} onChange={e => setH({ ...h, closing: e.target.value })} /></Field>
      <Field label="Bank file (name)"><input value={h.sourceFile} onChange={e => setH({ ...h, sourceFile: e.target.value })} /></Field>
    </div>
    <table className="tbl"><thead><tr><th>Date</th><th>D / C</th><th>Amount</th><th>Bank text</th><th>Reference</th><th /></tr></thead><tbody>
      {lines.map((l, i) => <tr key={i}>
        <td><input type="date" value={l.trxDate} onChange={e => setLines(lines.map((x, j) => j === i ? { ...x, trxDate: e.target.value } : x))} /></td>
        <td><Select value={String(l.dc ?? '')} placeholder={null} options={[{ value: 'D', label: `Debit` }, { value: 'C', label: `Credit` }]} onChange={v => setLines(lines.map((x, j) => j === i ? { ...x, dc: v } : x))} /></td>
        <td><input value={l.amount} onChange={e => setLines(lines.map((x, j) => j === i ? { ...x, amount: e.target.value } : x))} /></td>
        <td><input value={l.text} onChange={e => setLines(lines.map((x, j) => j === i ? { ...x, text: e.target.value } : x))} /></td>
        <td><input value={l.ref} onChange={e => setLines(lines.map((x, j) => j === i ? { ...x, ref: e.target.value } : x))} /></td>
        <td><button className="btn sm ghost" onClick={() => setLines(lines.filter((_, j) => j !== i))}>Remove</button></td></tr>)}
    </tbody></table>
    <div className="prow" style={{ gap: 8 }}><button className="btn ghost" onClick={() => setLines([...lines, { trxDate: h.date, dc: 'D', amount: '', text: '', ref: '' }])}>Add line</button>
      <button className="btn primary" onClick={save}>Save statement</button>{msg && <span className="bad">{msg}</span>}</div>
  </div>;
}

// ------------------------------------------------------------------ Work queue
export function BrsQueue({ me }: { me: Me }) {
  const [d, setD] = useState<any>({ rows: [], counts: {}, types: {} }); const [f, setF] = useState({ type: '', status: 'OPEN', mine: '' }); const [act, setAct] = useState<any>(null); const [msg, setMsg] = useState('');
  const load = () => api(`/api/brs/queue?type=${f.type}&status=${f.status}&mine=${f.mine}`).then(setD).catch(e => setMsg(e.message));
  useEffect(() => { load(); }, [f]);
  const cols: Col<any>[] = [
    { key: 'ref', label: 'Reference' }, { key: 'item_type', label: 'Type', render: r => `${r.item_type} ${r.typeLabel}` }, { key: 'title', label: 'Item' },
    { key: 'account_num', label: 'Account' }, { key: 'trx_date', label: 'Bank date', date: true }, { key: 'amount', label: 'Amount', num: true, total: true, render: r => inr(r.amount) },
    { key: 'owner', label: 'Owner', render: r => r.owner ?? `${r.owner_role?.replace('_', ' ').toLowerCase()} (no owner named)` }, { key: 'age', label: 'Age (days)', num: true },
    { key: 'tries', label: 'Daily tries', num: true },
  ];
  return <>
    <h1>Bank reconciliation › Work queue</h1>
    <p className="sub">Only exceptions come here, with their owner from Masters › BRS owners. Items with an Oracle entry still to come are tried again every day and close by themselves.</p>
    <div className="tiles">{Object.entries(d.types ?? {}).filter(([k]) => d.counts[k]).map(([k, v]) => <div key={k} className={`tile ${f.type === k ? 'on' : ''}`} onClick={() => setF({ ...f, type: f.type === k ? '' : k })}><span className="small">{k} {String(v)}</span><b>{d.counts[k]}</b></div>)}</div>
    <div className="prow" style={{ gap: 10 }}>
      <Select value={String(f.status ?? '')} placeholder={null} options={[{ value: 'OPEN', label: `Open` }, { value: 'DONE', label: `Done` }]} onChange={v => setF({ ...f, status: v })} />
      <label><input type="checkbox" checked={f.mine === '1'} onChange={e => setF({ ...f, mine: e.target.checked ? '1' : '' })} /> Mine only</label></div>
    {msg && <div className="msg bad">{msg}</div>}
    <DataTable<any> id="brs.queue" rows={d.rows} cols={cols} title="BRS_queue" onRow={r => r.status === 'OPEN' && has(me, 'BRS_PREPARER', 'BRS_REVIEWER', 'EXIM_TEAM') && setAct(r)} tools={<RefreshButton onRefresh={load} />} />
    {act && <QueueDecide q={act} close={() => { setAct(null); load(); }} />}
  </>;
}
function QueueDecide({ q, close }: { q: any; close: () => void }) {
  const [a, setA] = useState<any>({ action: q.item_type === 'T5' ? 'RULE' : ['T7', 'T9', 'T10', 'T12'].includes(q.item_type) ? 'UNIT' : (q.detail?.candidates ?? []).length ? 'LINK' : 'DONE', note: '', rule: { words: '', kind: 'BANK', unitSource: 'FIXED', fixedOrgId: 722 } });
  const [msg, setMsg] = useState('');
  const send = async () => { try { await api(`/api/brs/queue/${q.id}/decide`, a); close(); } catch (e: any) { setMsg(e.message); } };
  const tryNow = async () => { try { const r = await api<any>(`/api/brs/queue/${q.id}/try-now`, {}); setMsg(r.matched ? 'Matched – closed with the next AutoReconciliation' : 'Still nothing fits'); } catch (e: any) { setMsg(e.message); } };
  const cands: any[] = q.detail?.candidates ?? [];
  return <InPage title={`Work queue › ${q.ref} · ${q.item_type} ${q.typeLabel}`} onClose={close}>
    <p>{q.title}</p>{q.text && <p className="small">Bank text: {q.text}</p>}
    <div className="prow" style={{ gap: 8 }}>{['LINK', 'UNIT', 'RULE', 'DONE'].map(x => <label key={x}><input type="radio" checked={a.action === x} onChange={() => setA({ ...a, action: x })} /> {({ LINK: 'Link an Oracle entry', UNIT: 'Pick the unit', RULE: 'Decide a charge rule', DONE: 'Done (handled in Oracle)' } as any)[x]}</label>)}</div>
    {a.action === 'LINK' && <>{cands.length ? <table className="tbl"><thead><tr><th /><th>Entry</th><th>Unit</th><th>Date</th><th>Amount</th><th>Party / supplier</th>{q.item_type === 'T8' && <th>Rate</th>}</tr></thead><tbody>
      {cands.map((c, i) => <tr key={i}><td><input type="radio" name="c" onChange={() => setA({ ...a, entryNumber: String(c.number ?? c.checkNumber ?? c.bankTrxNumber ?? c.cashflowId), entryKind: c.kind ?? 'PAYMENT', checkId: c.checkId })} /></td>
        <td>{c.number ?? c.checkNumber ?? c.cashflowId}</td><td>{ouName(c.orgId)}</td><td>{fmtD(c.date)}</td><td>{inr(c.amount)} {c.currency && c.currency !== 'INR' ? c.currency : ''}</td><td>{c.party ?? c.vendor ?? c.counterpartyAccount ?? ''}</td>{q.item_type === 'T8' && <td>{c.rate}</td>}</tr>)}
    </tbody></table> : <Field label="Oracle number (payment / receipt / transfer)"><input value={a.entryNumber ?? ''} onChange={e => setA({ ...a, entryNumber: e.target.value })} /></Field>}</>}
    {a.action === 'UNIT' && <Field label="Unit (kept for later charges of the same reference)"><Select value={String(a.orgId ?? '')} placeholder="Pick" options={[...Object.entries(OU_NAMES).map(([k, v]) => ({ value: String(k), label: String(v) }))]} onChange={v => setA({ ...a, orgId: Number(v) })} /></Field>}
    {a.action === 'RULE' && <div className="filters">
      <Field label="Words in the bank text"><input value={a.rule.words} onChange={e => setA({ ...a, rule: { ...a.rule, words: e.target.value } })} /></Field>
      <Field label="Charge kind"><Select value={String(a.rule.kind ?? '')} placeholder={null} options={[...['BANK', 'BG', 'EXPORT', 'IMPORT', 'GST'].map((k) => ({ value: String(k), label: String(k) }))]} onChange={v => setA({ ...a, rule: { ...a.rule, kind: v } })} /></Field>
      <Field label="Unit from"><Select value={String(a.rule.unitSource ?? '')} placeholder={null} options={[...[['FIXED', 'Fixed unit'], ['PAYMENT_REF', 'Payment of the bank reference'], ['RECEIPT_REF', 'Receipt of the bank reference'], ['BG_REGISTER', 'Guarantee register'], ['CHARGE_OF_LINE', 'Its charge line (GST)']].map(([k, v]) => ({ value: String(k), label: String(v) }))]} onChange={v => setA({ ...a, rule: { ...a.rule, unitSource: v } })} /></Field>
      {a.rule.unitSource === 'FIXED' && <Field label="Unit"><Select value={String(a.rule.fixedOrgId ?? '')} placeholder={null} options={[...Object.entries(OU_NAMES).map(([k, v]) => ({ value: String(k), label: String(v) }))]} onChange={v => setA({ ...a, rule: { ...a.rule, fixedOrgId: Number(v) } })} /></Field>}
    </div>}
    <Field label="Note (logged)" req><input value={a.note} onChange={e => setA({ ...a, note: e.target.value })} /></Field>
    {msg && <div className="msg warn">{msg}</div>}
    <div className="prow" style={{ gap: 8 }}><button className="btn primary" onClick={send}>Confirm</button><button className="btn ghost" onClick={tryNow}>Try the daily look now</button><button className="btn ghost" onClick={close}>Cancel</button></div>
  </InPage>;
}

// ------------------------------------------------------------------ Charge rules
export function BrsRules({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [ed, setEd] = useState<any>(null); const [msg, setMsg] = useState('');
  const load = () => api<any[]>('/api/brs/rules').then(setRows).catch(e => setMsg(e.message));
  useEffect(() => { load(); }, []);
  const save = async () => { try { await api('/api/brs/rules', ed); setEd(null); load(); } catch (e: any) { setMsg(e.message); } };
  const can = has(me, 'EXIM_TEAM', 'BRS_PREPARER');
  return <>
    <h1>Bank reconciliation › Charge rules</h1>
    <p className="sub">Words in the bank text decide the charge kind; the unit comes from the payment / receipt of the bank reference, the guarantee register, a fixed unit or its charge line (GST). One person decides a rule (Decision Log 5.15); charges above the limit go to the queue (₹ 50,000). New and changed rules are listed in the monthly BRS review.</p>
    {can && <button className="btn primary" onClick={() => setEd({ bankCode: 'KOTAK', words: '', kind: 'BANK', unitSource: 'FIXED', fixedOrgId: 722, limitInr: 50000, active: true, note: '' })}>New rule</button>}
    {msg && <div className="msg bad">{msg}</div>}
    <DataTable<any> id="brs.rules" rows={rows} title="BRS_charge_rules" onRow={r => can && setEd({ id: r.id, bankCode: r.bank_code, words: r.words, kind: r.kind, unitSource: r.unit_source, fixedOrgId: r.fixed_org_id, limitInr: r.limit_inr, active: r.active, note: r.note ?? '' })} cols={[
      { key: 'bank_code', label: 'Bank' }, { key: 'words', label: 'Words' }, { key: 'kind', label: 'Kind' }, { key: 'unit_source', label: 'Unit from' }, { key: 'unit', label: 'Fixed unit' },
      { key: 'limit_inr', label: 'Limit', num: true, render: r => inr(r.limit_inr) }, { key: 'used', label: 'Lines', num: true }, { key: 'active', label: 'Active', render: r => r.active ? 'Yes' : 'No' },
      { key: 'decided_by_name', label: 'Decided by' }, { key: 'decided_at', label: 'On', render: r => fmtD(r.decided_at) }, { key: 'note', label: 'Note' }]} />
    {ed && <InPage title={`Charge rules › ${ed.id ? 'Change rule' : 'New rule'}`} onClose={() => setEd(null)}><div className="filters">
      <Field label="Bank"><Lov set="brs_bank_code" value={ed.bankCode} showCode={false} onPick={c => setEd({ ...ed, bankCode: c ?? '' })} /></Field>
      <Field label="Words"><input value={ed.words} onChange={e => setEd({ ...ed, words: e.target.value })} /></Field>
      <Field label="Kind"><Select value={String(ed.kind ?? '')} placeholder={null} options={[...['BANK', 'BG', 'EXPORT', 'IMPORT', 'GST'].map((k) => ({ value: String(k), label: String(k) }))]} onChange={v => setEd({ ...ed, kind: v })} /></Field>
      <Field label="Unit from"><Select value={String(ed.unitSource ?? '')} placeholder={null} options={[['FIXED', 'Fixed unit'], ['PAYMENT_REF', 'Payment of the bank reference'], ['RECEIPT_REF', 'Receipt of the bank reference'], ['BG_REGISTER', 'Guarantee register'], ['CHARGE_OF_LINE', 'Its charge line (GST)']].map(([k, l]) => ({ value: k, label: l }))} onChange={v => setEd({ ...ed, unitSource: v })} /></Field>
      {ed.unitSource === 'FIXED' && <Field label="Unit"><Select value={String(ed.fixedOrgId ?? '')} placeholder={null} options={[...Object.entries(OU_NAMES).map(([k, v]) => ({ value: String(k), label: String(v) }))]} onChange={v => setEd({ ...ed, fixedOrgId: Number(v) })} /></Field>}
      <Field label="Limit (₹)"><input value={ed.limitInr} onChange={e => setEd({ ...ed, limitInr: e.target.value })} /></Field>
      <Field label="Active"><Select value={String(ed.active ? '1' : '0')} placeholder={null} options={[{ value: '1', label: `Yes` }, { value: '0', label: `No` }]} onChange={v => setEd({ ...ed, active: v === '1' })} /></Field>
      <Field label="Note (logged)" req full><input value={ed.note} onChange={e => setEd({ ...ed, note: e.target.value })} /></Field></div>
      {msg && <div className="msg bad">{msg}</div>}
      <div className="prow" style={{ gap: 8, marginTop: 16 }}><button className="btn primary" onClick={save}>Save</button><button className="btn ghost" onClick={() => setEd(null)}>Cancel</button></div></InPage>}
  </>;
}

// ------------------------------------------------------------------ Monthly BRS
export function BrsMonthly({ me }: { me: Me }) {
  const [accounts, setAccounts] = useState<any[]>([]); const [acct, setAcct] = useState(''); const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const [d, setD] = useState<any>(null); const [msg, setMsg] = useState(''); const [note, setNote] = useState('');
  useEffect(() => { api<any[]>('/api/brs/accounts').then(a => { setAccounts(a); if (a[0]) setAcct(String(a[0].id)); }).catch(() => {}); }, []);
  const load = () => acct && api(`/api/brs/month?accountId=${acct}&month=${month}`).then(setD).catch(e => setMsg(e.message));
  useEffect(() => { load(); }, [acct, month]);
  const step = async (w: string) => { try { await api(`/api/brs/month/${w}`, { accountId: acct, month, note: note || undefined }); setMsg(''); load(); } catch (e: any) { setMsg(e.message); } };
  const a = accounts.find(x => String(x.id) === acct);
  return <>
    <h1>Bank reconciliation › Monthly BRS</h1>
    <div className="prow" style={{ gap: 10 }}>
      <Select value={String(acct ?? '')} placeholder={null} options={[...accounts.map((x) => ({ value: String(x.id), label: `${x.bank_name} ${x.account_num}` }))]} onChange={v => setAcct(v)} />
      <input type="month" value={month} onChange={e => setMonth(e.target.value)} /></div>
    {msg && <div className="msg bad">{msg}</div>}
    {d && <div className="card brs-print">
      <h2>Bank reconciliation statement – {a?.bank_name} {a?.account_num} – as at {fmtD(d.asOf)}</h2>
      <table className="tbl"><tbody>
        <tr><td>Balance as per bank statement {d.lastStatement ? `(${d.lastStatement})` : ''}</td><td className="num">{inr(d.bankBalance)}</td></tr>
        <tr><td>Add: debits in the bank not yet in the books</td><td className="num">{inr(d.openDebits)}</td></tr>
        <tr><td>Less: credits in the bank not yet in the books</td><td className="num">{inr(d.openCredits)}</td></tr>
        <tr><td><b>Balance as per books</b></td><td className="num"><b>{inr(d.bookBalance)}</b></td></tr></tbody></table>
      <h3>Open items by age</h3>
      <div className="tiles">{d.ageing.map((g: any) => <div key={g.bucket} className="tile"><span className="small">{g.bucket} days</span><b>{g.count}</b><div className="small">{inr(g.amount)}</div></div>)}</div>
      <DataTable<any> id="brs.month.items" rows={d.items} title={`BRS_${a?.account_num}_${month}`} cols={[
        { key: 'statement_number', label: 'Statement' }, { key: 'line_no', label: 'Line', num: true }, { key: 'd', label: 'Date', date: true }, { key: 'dc', label: 'D / C' },
        { key: 'amount', label: 'Amount', num: true, total: true, render: r => inr(r.amount) }, { key: 'text', label: 'Bank text' }, { key: 'typeLabel', label: 'Item type' }, { key: 'age', label: 'Age', num: true }]} />
      {(d.newRules ?? []).length > 0 && <><h3>New and changed charge rules this month</h3><ul>{d.newRules.map((r: any) => <li key={r.id}>{r.bank_code}: {r.words} ({r.kind}) – {fmtD(r.decided_at)}</li>)}</ul></>}
      <div className="prow" style={{ gap: 10, marginTop: 10 }}>
        <span>Prepared: <b>{d.saved?.prepared_by_name ?? '—'}</b> {d.saved?.prepared_at ? fmtDT(d.saved.prepared_at) : ''}</span>
        <span>Reviewed: <b>{d.saved?.reviewed_by_name ?? '—'}</b> {d.saved?.reviewed_at ? fmtDT(d.saved.reviewed_at) : ''}</span>
        {d.saved && <Pill k={d.saved.status === 'REVIEWED' ? 'ok' : 'warn'}>{d.saved.status}</Pill>}</div>
      <div className="prow" style={{ gap: 8 }}>
        <input placeholder="Note" value={note} onChange={e => setNote(e.target.value)} style={{ maxWidth: 360 }} />
        {has(me, 'BRS_PREPARER') && <button className="btn" onClick={() => step('prepare')}>Prepare</button>}
        {has(me, 'BRS_REVIEWER') && d.saved?.status === 'PREPARED' && <><button className="btn primary" onClick={() => step('review')}>Review and sign</button><ReasonAction label="Return" ask="What the preparer must correct" onConfirm={async n => { try { await api(`/api/brs/month/return`, { accountId: acct, month, note: n }); setMsg(''); load(); } catch (e: any) { setMsg(e.message); } }} /></>}
        <button className="btn ghost" onClick={() => window.print()}>Print / PDF</button></div>
    </div>}
  </>;
}

// ------------------------------------------------------------------ Masters › Bank accounts (BRS) and BRS owners; drawback scrolls
export function BrsAccounts({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [ed, setEd] = useState<any>(null); const [msg, setMsg] = useState('');
  const load = () => api<any[]>('/api/brs/accounts').then(setRows).catch(e => setMsg(e.message));
  useEffect(() => { load(); }, []);
  const save = async () => { try { await api('/api/brs/accounts', ed); setEd(null); load(); } catch (e: any) { setMsg(e.message); } };
  const { items: oraAccts } = useLov('ora_bank_account'); const oraLoaded = oraAccts.length > 0;
  const stop = async (r: any, note: string) => {
    try { await api(`/api/brs/accounts/${r.id}/stop`, { autoPost: !r.auto_post, note }); load(); } catch (e: any) { setMsg(e.message); } };
  const admin = has(me, 'AP_ADMIN');
  const blank = { bankName: '', accountNum: '', currency: 'INR', format: 'BAI2', bankCode: 'OTHER', channel: 'UPLOAD', loadToOracle: false, autoPost: true, fileDueTime: '10:00', active: true };
  return <>
    <h1>Bank Accounts (BRS)</h1>
    <p className="sub">The 32 accounts of the portal statement load (Mitesh's review 22-Dec): intake channel (H2H, e-mail, upload) and file format. Only accounts with "Load to Oracle" are written into Oracle's interface by the portal; the stop switch keeps an account to reading and queueing only.</p>
    {admin && <button className="btn primary" onClick={() => setEd(blank)}>Add account</button>}
    {msg && <div className="msg bad">{msg}</div>}
    <DataTable<any> id="brs.accounts" rows={rows} title="BRS_accounts" onRow={r => admin && setEd({ id: r.id, bankAccountId: r.bank_account_id, bankBranchId: r.bank_branch_id, bankName: r.bank_name, branchName: r.branch_name, accountNum: r.account_num, fileAccount: r.file_account,
      currency: r.currency, orgId: r.org_id, format: r.format, bankCode: r.bank_code, channel: r.channel, loadToOracle: r.load_to_oracle, autoPost: r.auto_post, debitCode: r.debit_code, creditCode: r.credit_code, fileDueTime: r.file_due_time, active: r.active, note: r.note })}
      cols={[{ key: 'bank_name', label: 'Bank' }, { key: 'account_num', label: 'Account' }, { key: 'currency', label: 'Currency' }, { key: 'format', label: 'Format' },
        { key: 'channel', label: 'Channel' }, { key: 'load_to_oracle', label: 'Load to Oracle', render: r => r.load_to_oracle ? 'Yes' : 'No' },
        { key: 'auto_post', label: 'Automatic posting', render: r => has(me, 'BRS_REVIEWER', 'AP_ADMIN') ? <ReasonAction className="btn sm ghost" label={r.auto_post ? 'On – stop' : 'Stopped – start'} ask={r.auto_post ? 'Why stop automatic posting for this account?' : 'Why start automatic posting again?'} onConfirm={n => stop(r, n)} /> : r.auto_post ? 'On' : 'Stopped' },
        { key: 'last_date', label: 'Last statement', date: true }, { key: 'last_closing', label: 'Last closing', num: true, render: r => inr(r.last_closing) }, { key: 'open_items', label: 'Open items', num: true }, { key: 'note', label: 'Note' }]} />
    {ed && <InPage title={`Bank Accounts (BRS) › ${ed.id ? 'Change Account' : 'Add Account'}`} onClose={() => setEd(null)}>
      {/* v48l (tracker row 64, Mitesh 31-Dec 20:23): fields aligned on a 4-column grid with short labels; Phase removed ("Remove this") */}
      <h3 style={{ margin: '0 0 8px' }}>From Oracle</h3>
      <div className="form4">
      {/* v48k (review L1): the account is picked from Oracle (views v1.46 V79); bank, branch, number, currency and ids come with it */}
      <div className="span4"><Field label="Oracle bank account" req hint={oraLoaded ? 'Active accounts of the 5 India units in Oracle; bank, branch, number and currency are filled from Oracle' : 'The Oracle list is not loaded yet (views v1.46, then Administration › Oracle connection › Lists of values)'}>
        <Lov set="ora_bank_account" value={ed.bankAccountId != null ? String(ed.bankAccountId) : null} showCode={false}
          onPick={(c, i) => setEd({ ...ed, bankAccountId: c ? Number(c) : null, bankName: i?.attrs.bankName ?? '', branchName: i?.attrs.branchName ?? '', accountNum: i?.attrs.accountNum ?? '',
            currency: i?.attrs.currency ?? 'INR', bankBranchId: i?.attrs.bankBranchId ?? null, orgIds: i?.attrs.orgIds ?? [], orgId: (i?.attrs.orgIds ?? []).length === 1 ? i?.attrs.orgIds[0] : ed.orgId })} /></Field></div>
      {[['bankName', 'Bank'], ['branchName', 'Branch'], ['accountNum', 'Account number'], ['currency', 'Currency']].map(([k, l]) =>
        <Field key={k} label={l}><input readOnly className="ro" value={ed[k] ?? ''} /></Field>)}
      </div>
      <h3 style={{ margin: '18px 0 8px' }}>Portal settings</h3>
      <div className="form4">
      <Field label="Unit (owner)" hint="Units where Oracle uses this account"><Select value={String(ed.orgId ?? '')} placeholder="—"
        options={Object.entries(OU_NAMES).filter(([k]) => !(ed.orgIds ?? []).length || (ed.orgIds as number[]).includes(Number(k))).map(([k, n]) => ({ value: k, label: n }))}
        onChange={v => setEd({ ...ed, orgId: v ? Number(v) : null })} /></Field>
      <Field label="Bank (for rules)"><Select value={ed.bankCode ?? 'OTHER'} placeholder={null} options={['KOTAK', 'CITI', 'JPM', 'HSBC', 'SMBC', 'HDFC', 'ICICI', 'DBS', 'BOB', 'SBI', 'AXIS', 'YES', 'OTHER'].map(k => ({ value: k, label: k }))} onChange={v => setEd({ ...ed, bankCode: v })} /></Field>
      <Field label="File format"><Select value={String(ed.format ?? '')} placeholder={null} options={['BAI2', 'MT940', 'ICICI_CSV', 'TABLE', 'TYPED'].map(k => ({ value: k, label: k }))} onChange={v => setEd({ ...ed, format: v })} /></Field>
      <Field label="Channel"><Select value={String(ed.channel ?? '')} placeholder={null} options={[{ value: 'H2H', label: 'H2H (bank sends)' }, { value: 'EMAIL', label: 'E-mail' }, { value: 'UPLOAD', label: 'Upload' }]} onChange={v => setEd({ ...ed, channel: v })} /></Field>
      <Field label="File due by (IST)"><input type="time" value={ed.fileDueTime ?? '10:00'} onChange={e => setEd({ ...ed, fileDueTime: e.target.value })} /></Field>
      <Field label="Load to Oracle"><Select value={String(ed.loadToOracle ? '1' : '0')} placeholder={null} options={[{ value: '0', label: `No` }, { value: '1', label: `Yes` }]} onChange={v => setEd({ ...ed, loadToOracle: v === '1' })} /></Field>
      <Field label="Active"><Select value={String(ed.active ? '1' : '0')} placeholder={null} options={[{ value: '1', label: `Yes` }, { value: '0', label: `No` }]} onChange={v => setEd({ ...ed, active: v === '1' })} /></Field>
      <Field label="Account as in the file" hint="Only when the file writes it differently (SMBC 8817-CA-INR-1-10118401)"><input value={ed.fileAccount ?? ''} onChange={e => setEd({ ...ed, fileAccount: e.target.value })} /></Field>
      <Field label="Debit code" hint="When the bank gives none"><input value={ed.debitCode ?? ''} onChange={e => setEd({ ...ed, debitCode: e.target.value })} /></Field>
      <Field label="Credit code" hint="When the bank gives none"><input value={ed.creditCode ?? ''} onChange={e => setEd({ ...ed, creditCode: e.target.value })} /></Field>
      <div className="span2"><Field label="Note"><input value={ed.note ?? ''} onChange={e => setEd({ ...ed, note: e.target.value })} /></Field></div>
      </div>
      {msg && <div className="msg bad">{msg}</div>}
      <div className="prow" style={{ gap: 8 }}><button className="btn primary" onClick={save}>Save</button><button className="btn ghost" onClick={() => setEd(null)}>Cancel</button></div></InPage>}
  </>;
}
export function BrsOwners({ me }: { me: Me }) {
  const [d, setD] = useState<any>({ types: [], rows: [] }); const [people, setPeople] = useState<any[]>([]); const [accounts, setAccounts] = useState<any[]>([]);
  const [ed, setEd] = useState<any>(null); const [msg, setMsg] = useState('');
  const load = () => api('/api/brs/owners').then(setD).catch(e => setMsg(e.message));
  useEffect(() => { load(); api<any[]>('/api/brs/owner-candidates').then(setPeople).catch(() => {}); api<any[]>('/api/brs/accounts').then(setAccounts).catch(() => {}); }, []);
  const save = async () => { try { await api('/api/brs/owners', ed); setEd(null); load(); } catch (e: any) { setMsg(e.message); } };
  const decide = async (id: number, w: string, note = '') => { try { await api(`/api/brs/owners/${id}/${w}`, { note }); load(); } catch (e: any) { setMsg(e.message); } };
  const admin = has(me, 'AP_ADMIN');
  return <>
    <h1>BRS Owners</h1>
    <p className="sub">Per item type and bank account a 1st and 2nd owner (BRS Preparer, BRS Reviewer or EXIM Team – v48l). A change waits for a second AP Admin. The same person never prepares and reviews one monthly BRS.</p>
    {admin && <button className="btn primary" onClick={() => setEd({ itemType: 'T1' })}>Set owners</button>}
    {msg && <div className="msg bad">{msg}</div>}
    <DataTable<any> id="brs.owners" rows={d.rows} title="BRS_owners" cols={[
      { key: 'item_type', label: 'Type', render: r => `${r.item_type} ${d.types.find((t: any) => t.code === r.item_type)?.label ?? ''}` }, { key: 'account_num', label: 'Account', render: r => r.account_num ? `${r.bank_name} ${r.account_num}` : 'All accounts' },
      { key: 'owner1', label: '1st owner' }, { key: 'owner2', label: '2nd owner' }, { key: 'status', label: 'Status' }, { key: 'requested_by_name', label: 'Asked by' },
      { key: 'id', label: '', noFilter: true, render: r => admin && r.status === 'PENDING' && Number(r.requested_by) !== me.id ? <><button className="btn sm" onClick={() => decide(r.id, 'approve')}>Approve</button> <ReasonAction className="btn sm ghost" label="Reject" ask="Reason for the rejection" onConfirm={n => decide(r.id, 'reject', n)} /></> : null }]} />
    {ed && <InPage title="BRS Owners › Set Owners" onClose={() => setEd(null)}><div className="filters">
      <Field label="Item type" full><Select value={ed.itemType} placeholder={null} options={d.types.map((t: any) => ({ value: t.code, label: `${t.code} ${t.label}` }))} onChange={v => setEd({ ...ed, itemType: v })} /></Field>
      <Field label="Account"><Select value={String(ed.accountId ?? '')} placeholder="All accounts" options={[...accounts.map((a) => ({ value: String(a.id), label: `${a.bank_name} ${a.account_num}` }))]} onChange={v => setEd({ ...ed, accountId: v || null })} /></Field>
      <Field label="1st owner"><Select value={String(ed.owner1Id ?? '')} placeholder="Pick" options={people.map(p => ({ value: String(p.id), label: p.label }))} onChange={v => setEd({ ...ed, owner1Id: Number(v) })} /></Field>
      <Field label="2nd owner"><Select value={String(ed.owner2Id ?? '')} placeholder="—" options={people.map(p => ({ value: String(p.id), label: p.label }))} onChange={v => setEd({ ...ed, owner2Id: v ? Number(v) : null })} /></Field></div>
      <div className="prow" style={{ gap: 8 }}><button className="btn primary" onClick={save}>Send for approval</button><button className="btn ghost" onClick={() => setEd(null)}>Cancel</button></div>{msg && <div className="msg bad">{msg}</div>}</InPage>}
  </>;
}
export function BrsScrolls() {
  const [msg, setMsg] = useState<{ k: string; t: string } | null>(null);
  const up = async (file: File) => { try { const f = await fileToUpload(file); const r = await api<any>('/api/brs/scrolls', { fileName: f.fileName, base64: f.base64 });
    setMsg({ k: r.withoutUnit ? 'warn' : 'ok', t: `${r.rows} shipping bills read, ${r.saved} new or updated, ${r.withoutUnit} without a unit (shipping bill not in the customs master), ${r.matched} drawback lines matched now` }); }
    catch (e: any) { setMsg({ k: 'bad', t: e.message }); } };
  return <>
    <h1>Bank reconciliation › Drawback scrolls</h1>
    <p className="sub">The EXIM Team uploads the ICEGATE disbursement (scroll) report whenever ICEGATE shows new scrolls. Each drawback credit ("EPAO CUSTOMS DUTY") is matched to a shipping bill of a scroll, 0 – 20 days after the scroll date, scroll by scroll; the unit comes from the shipping bill in the customs master. A repeated upload adds no double rows.</p>
    <div className="card"><FileButton className="btn primary" label="Upload the ICEGATE scroll report (.xlsx / .csv)" accept=".xlsx,.csv" onFile={up} />{msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}</div>
  </>;
}

// ------------------------------------------------------------------ Help (row 26)
export function Help({ me }: { me: Me }) {
  const [d, setD] = useState<any>({ manuals: [] }); const [open, setOpen] = useState<any>(null); const [up, setUp] = useState<any>(null); const [msg, setMsg] = useState('');
  const load = () => api('/api/help').then(setD).catch(e => setMsg(e.message));
  useEffect(() => { load(); }, []);
  const save = async (file: File) => { try { const f = await fileToUpload(file); await api('/api/help', { ...up, fileName: f.fileName, base64: f.base64 }); setUp(null); load(); } catch (e: any) { setMsg(e.message); } };
  const mine = d.manuals.filter((m: any) => m.mine);
  return <>
    <h1>Help</h1>
    <p className="sub">The user manual of each of your roles, with screenshots. Open it here, print it or save it as PDF. {d.videos}</p>
    {msg && <div className="msg bad">{msg}</div>}
    {!mine.length && <div className="msg info">No manual for your roles yet. More manuals follow.</div>}
    <div className="tiles">{mine.map((m: any) => <div key={m.id} className="tile" onClick={() => setOpen(m)}><span className="small">{m.title}</span><b>v{m.version}</b></div>)}</div>
    {d.canUpload && <><h2>All manuals (Admin)</h2>
      <DataTable<any> id="help.all" rows={d.manuals} cols={[{ key: 'role', label: 'Role' }, { key: 'title', label: 'Title' }, { key: 'version', label: 'Version' }, { key: 'at', label: 'Added', render: r => fmtD(r.at) }]} onRow={r => setOpen(r)} />
      <button className="btn" onClick={() => setUp({ role: 'AP_FINANCE', title: '', version: '1.0' })}>Add or replace a manual</button></>}
    {up && <div className="card"><div className="filters">
      <Field label="Role"><Lov set="portal_role" value={up.role} showCode={false} onPick={c => setUp({ ...up, role: c ?? '' })} /></Field>
      <Field label="Title"><input value={up.title} onChange={e => setUp({ ...up, title: e.target.value })} /></Field>
      <Field label="Version"><input value={up.version} onChange={e => setUp({ ...up, version: e.target.value })} /></Field>
      <Field label="PDF"><FileButton label="Pick the PDF and save" accept="application/pdf" disabled={!up.role || !up.title} onFile={save} /></Field></div></div>}
    {open && <div className="card"><div className="prow"><b>{open.title}</b><a className="btn sm ghost" href={`/api/help/${open.id}/file`} target="_blank" rel="noreferrer">Open in a new tab / print</a><button className="btn sm ghost" onClick={() => setOpen(null)}>Close</button></div>
      <iframe title={open.title} src={`/api/help/${open.id}/file`} style={{ width: '100%', height: '80vh', border: 0 }} /></div>}
    {has(me, 'SUPPLIER') ? null : null}
  </>;
}

// ------------------------------------------------------------------ Reports > Current ageing (row 39)
export function AgeingReport() {
  const [d, setD] = useState<any>(null); const [f, setF] = useState({ orgId: '', supplier: '', msme: '', asOf: '' }); const [msg, setMsg] = useState('');
  const qs = () => new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
  const load = () => api(`/api/reports/ageing?${qs()}`).then(setD).catch(e => setMsg(e.message));
  useEffect(() => { load(); }, []);
  const b = d?.buckets ?? [];
  return <>
    <h1>Reports › Current ageing</h1>
    <p className="sub">Every open invoice and open prepayment (negative) per supplier and site, aged by invoice date, in the AP team's format. Bank account masked to the last 4 digits.</p>
    <SearchPanel id="rep.ageing" tags={Object.entries(f).filter(([, v]) => v).map(([k, v]) => ({ label: `${k}: ${k === 'orgId' ? ouName(v) : v}`, clear: () => setF({ ...f, [k]: '' }) }))} onSearch={load}>
      <Field label="Unit"><Select value={String(f.orgId ?? '')} placeholder="All" options={[...Object.entries(OU_NAMES).map(([k, v]) => ({ value: String(k), label: String(v) }))]} onChange={v => setF({ ...f, orgId: v })} /></Field>
      <Field label="Supplier (number or name)"><input value={f.supplier} onChange={e => setF({ ...f, supplier: e.target.value })} /></Field>
      <Field label="MSME"><Select value={String(f.msme ?? '')} placeholder="All" options={[{ value: 'Y', label: `MSME only` }, { value: 'N', label: `Not MSME` }]} onChange={v => setF({ ...f, msme: v })} /></Field>
      <Field label="As of"><input type="date" value={f.asOf} onChange={e => setF({ ...f, asOf: e.target.value })} /></Field>
      <button className="btn primary" onClick={load}>Run</button>
      <a className="btn ghost" href={`/api/reports/ageing.xlsx?${qs()}`}>Excel (all columns)</a>
    </SearchPanel>
    {msg && <div className="msg bad">{msg}</div>}
    {d && <><div className="small hint">As of {fmtD(d.asOf)} · {d.source}</div>
      <div className="tiles"><div className="tile"><span className="small">Remaining</span><b>{inr(d.totals.remaining)}</b></div>{b.map((k: string) => <div key={k} className="tile"><span className="small">{k} days</span><b>{inr(d.totals[k])}</b></div>)}</div>
      <DataTable<any> id="rep.ageing" rows={d.rows} sticky={3} title={`Current_ageing_${d.asOf}`} cols={[
        { key: 'unit', label: 'Unit' }, { key: 'supplierNumber', label: 'Supplier no.' }, { key: 'supplier', label: 'Supplier' }, { key: 'site', label: 'Site' }, { key: 'msme', label: 'MSME' },
        { key: 'voucher', label: 'Voucher' }, { key: 'invoiceNum', label: 'Invoice no.' }, { key: 'invoiceDate', label: 'Invoice date', date: true }, { key: 'type', label: 'Type' }, { key: 'status', label: 'Status' },
        { key: 'terms', label: 'Terms' }, { key: 'dueDate', label: 'Due', date: true }, { key: 'poNumber', label: 'PO' }, { key: 'dbk', label: 'DBK' },
        { key: 'amount', label: 'Invoice amount', num: true, render: r => inr(r.amount) }, { key: 'paid', label: 'Paid', num: true, render: r => inr(r.paid) },
        { key: 'remaining', label: 'Remaining', num: true, total: true, render: r => inr(r.remaining) }, { key: 'days', label: 'Days', num: true },
        ...b.map((k: string) => ({ key: k, label: k, num: true, total: true, render: (r: any) => r[k] ? inr(r[k]) : '' })),
        { key: 'bankLast4', label: 'Bank account' }]} /></>}
  </>;
}
