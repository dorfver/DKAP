// v48g pages: AR receipt automation (tracker rows 40 - 54, G1 - G15) and Bank guarantees (rows 14 / 15). Portal page standard: common
// table with filters, Columns, saved views and Excel; collapsible search panel; ₹ and date format.
import { useEffect, useState } from 'react';
import { api, has, ouName, OU_NAMES, type Me } from '../api';
import { DataTable, type Col } from '../components/DataTable';
import { ConfirmAction, Field, FileButton, Pill, ReasonAction, RefreshButton, SearchPanel, Select, fileToUpload, fmtD, fmtDT } from '../components/Ui';

const amt = (n?: number | null, c = 'INR') => n == null ? '—' : `${c === 'INR' ? '₹' : c} ${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ST: Record<string, string> = { NEW: 'warn', TO_PREPARE: 'warn', RETURNED: 'bad', PREPARED: '', APPROVED: '', POSTING: '', POSTED: 'ok', RECONCILED: 'ok', ERROR: 'bad', HELD: 'bad', NOT_RECEIPT: '', CANCELLED: '', REVERSAL: 'bad' };
const STW: Record<string, string> = { NEW: 'Customer to confirm', TO_PREPARE: 'To prepare', RETURNED: 'Returned', PREPARED: 'To approve', APPROVED: 'Approved – posting', POSTING: 'Posting', POSTED: 'In Oracle', RECONCILED: 'Reconciled', ERROR: 'Oracle refused', HELD: 'Held (period)', NOT_RECEIPT: 'Not a receipt', CANCELLED: 'Cancelled (credit not received / returned)', REVERSAL: 'Credit returned – reverse' };
const msgOf = (e: any) => e?.message ?? String(e);

// ================================================================== Receipts (queue)
export function ArReceipts({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [sum, setSum] = useState<any>(null); const [open, setOpen] = useState<number | null>(null);
  const [f, setF] = useState({ status: 'NEW,TO_PREPARE,RETURNED,PREPARED,ERROR,HELD', q: '', from: '', to: '' }); const [msg, setMsg] = useState('');
  const load = () => api<any[]>(`/api/ar/items?status=${encodeURIComponent(f.status)}&q=${encodeURIComponent(f.q)}&from=${f.from}&to=${f.to}`).then(setRows).catch(e => setMsg(msgOf(e)));
  useEffect(() => { load(); api('/api/ar/summary').then(setSum).catch(() => {}); }, [f.status]);
  if (open) return <ArReceipt id={open} me={me} back={() => { setOpen(null); load(); }} />;
  const tiles: [string, string][] = [['NEW', 'Customer to confirm'], ['TO_PREPARE,RETURNED', 'To prepare / returned'], ['PREPARED', 'To approve'], ['ERROR,HELD', 'Refused / held'], ['POSTED', 'In Oracle'], ['RECONCILED', 'Reconciled']];
  const count = (k: string) => k.split(',').reduce((s, x) => s + Number(sum?.counts?.[x] ?? 0), 0);
  const cols: Col<any>[] = [
    { key: 'ref', label: 'Reference' }, { key: 'date', label: 'Bank date', date: true }, { key: 'account_num', label: 'Account' },
    // v48h (row 55): from a bank credit alert - credit confirmed? statement line found?
    { key: 'source', label: 'From', render: r => r.source === 'ALERT' ? <Pill k={r.credit_confirmed_at ? 'ok' : 'warn'}>{`alert${r.credit_confirmed_at ? ' · confirmed' : ' · confirm credit'}${r.line_found ? ' · line found' : ''}`}</Pill> : 'statement' },
    { key: 'amount', label: 'Amount', num: true, total: true, render: r => amt(r.amount, r.currency) }, { key: 'receipt_number', label: 'Receipt no. (UTR)' },
    { key: 'payer_text', label: 'Payer (bank text)' }, { key: 'customer_name', label: 'Customer', render: r => r.customer_name ?? (r.top ? <span className="small">suggested: {r.top}</span> : '—') },
    { key: 'invoices', label: 'Invoices' }, { key: 'kind', label: 'Kind' }, { key: 'age', label: 'Age (days)', num: true },
    { key: 'status', label: 'Status', render: r => <Pill k={ST[r.status]}>{STW[r.status] ?? r.status}</Pill> },
    { key: 'prepared_by_name', label: 'Prepared by' }, { key: 'approved_by_name', label: 'Approved by' },
  ];
  return <>
    <h1>AR receipts › Customer receipts</h1>
    <p className="sub">Every customer credit on a bank statement (BRS item T22) comes here. The portal suggests the payer; the AR team confirms the customer, uploads the advice and checks the invoices and deductions it fills; the AR approver (the AR Head above her limit) approves. Only then the portal creates the receipt, applications and adjustments in Oracle, and AutoReconciliation closes the bank line. No unidentified or on-account receipt without a customer.</p>
    {sum && !sum.enabled && <div className="msg info">AR receipt automation is switched off on this server (Masters › Settings › ar_receipts.enabled): nothing is taken from the bank lines or posted to Oracle.</div>}
    <div className="tiles">{tiles.map(([k, l]) => <div key={k} className={`tile ${f.status === k ? 'on' : ''}`} onClick={() => setF({ ...f, status: f.status === k ? 'NEW,TO_PREPARE,RETURNED,PREPARED,ERROR,HELD' : k })}><span className="small">{l}</span><b>{count(k)}</b></div>)}</div>
    {msg && <div className="msg bad">{msg}</div>}
    <SearchPanel id="ar.items" quick={{ label: 'Reference, UTR, payer or customer', value: f.q, onChange: q => setF({ ...f, q }) }} tags={[]} onSearch={load}>
      <Field label="From"><input type="date" value={f.from} onChange={e => setF({ ...f, from: e.target.value })} /></Field>
      <Field label="To"><input type="date" value={f.to} onChange={e => setF({ ...f, to: e.target.value })} /></Field>
      <Field label="Status"><Select value={String(f.status ?? '')} placeholder="All" options={[...Object.entries(STW).map(([k, v]) => ({ value: String(k), label: String(v) }))]} onChange={v => setF({ ...f, status: v })} /></Field>
      <button className="btn primary" onClick={load}>Search</button>
    </SearchPanel>
    <DataTable<any> id="ar.items" rows={rows} cols={cols} title="AR_receipts" onRow={r => setOpen(r.id)} tools={<RefreshButton onRefresh={load} />} />
  </>;
}

// ================================================================== one receipt item
function ArReceipt({ id, me, back }: { id: number; me: Me; back: () => void }) {
  const [d, setD] = useState<any>(null); const [msg, setMsg] = useState<{ k: string; t: string } | null>(null);
  const [plan, setPlan] = useState<any>(null); const [codes, setCodes] = useState<any>({ codes: [], rules: [] });
  const [cust, setCust] = useState(''); const [found, setFound] = useState<any[]>([]); const [openInv, setOpenInv] = useState<any[]>([]); const [note, setNote] = useState('');
  const load = () => api(`/api/ar/items/${id}`).then(x => { setD(x); setPlan(toPlan(x)); }).catch(e => setMsg({ k: 'bad', t: msgOf(e) }));
  useEffect(() => { load(); api('/api/ar/codes').then(setCodes).catch(() => {}); }, [id]);
  if (!d || !plan) return <div className="msg info">Loading…</div>;
  const prep = has(me, 'AR_TEAM') && ['NEW', 'TO_PREPARE', 'RETURNED'].includes(d.status);
  const appr = has(me, 'AR_APPROVER', 'AR_HEAD');
  const act = async (fn: () => Promise<any>, ok: string) => { try { await fn(); setMsg({ k: 'ok', t: ok }); await load(); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  const findCust = async () => { try { setFound(await api(`/api/ar/customers?q=${encodeURIComponent(cust)}`)); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  const loadInv = async () => { try { setOpenInv(await api(`/api/ar/items/${id}/invoices`)); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  const addInv = (i: any) => setPlan({ ...plan, lines: [...plan.lines, { kind: 'INVOICE', orgId: i.orgId, customerTrxId: i.customerTrxId, paymentScheduleId: i.paymentScheduleId, trxNumber: i.trxNumber, trxDate: i.trxDate,
    invoiceCurrency: i.currency, balanceBefore: i.balance, amountApplied: 0, amountAppliedFrom: null, blDate: i.blDate, customerId: i.customerId, siteUseId: i.siteUseId, deductions: [] }] });
  const setLine = (k: number, v: any) => setPlan({ ...plan, lines: plan.lines.map((l: any, i: number) => i === k ? { ...l, ...v } : l) });
  const applied = plan.lines.reduce((s: number, l: any) => s + Number((l.invoiceCurrency !== (plan.receiptCurrency || d.currency) ? l.amountAppliedFrom : l.amountApplied) || 0), 0);
  const target = plan.receiptCurrency && plan.receiptCurrency !== d.currency ? Number(plan.receiptAmount || 0) : d.amount;
  return <>
    <div className="crumb"><button className="btn ghost sm" onClick={back}>← Back</button></div>
    <h1>{d.ref} · {amt(d.amount, d.currency)} · {fmtD(d.date)}</h1>
    <div className="card"><div className="prow" style={{ gap: 24, flexWrap: 'wrap' }}>
      <span>Account <b>{d.bank_name} {d.account_num}</b></span><span>Statement <b>{d.statement_number ?? '—'}</b></span><span>Receipt number (UTR) <b>{d.receipt_number}</b></span>
      <span>Bank line <Pill k={d.line_status === 'RECONCILED' ? 'ok' : ''}>{(d.line_status ?? '').toLowerCase()}</Pill></span><Pill k={ST[d.status]}>{STW[d.status] ?? d.status}</Pill>
      {d.approver_level === 'HEAD' && d.status === 'PREPARED' && <Pill k="warn">AR Head approves (above the AR approver's limit)</Pill>}</div>
      <p className="small">Bank text: {d.bank_text}</p>
      {d.return_note && <div className="msg warn">Returned: {d.return_note}</div>}{d.error && <div className="msg bad">{d.error}</div>}{d.note && <div className="msg info">{d.note}</div>}
      {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}</div>

    {d.source === 'ALERT' && <AlertCard d={d} id={id} me={me} act={act} />}

    <h2>1 · Customer</h2>
    <div className="card">
      {d.customer_name ? <p>Confirmed: <b>{d.customer_name}</b> ({d.customer_number}){d.intercompany ? ' · group company (intercompany)' : ''}</p> : <p className="small">Not confirmed yet – no receipt is made without a confirmed customer.</p>}
      {(d.suggestion ?? []).length > 0 && <table className="tbl"><thead><tr><th>Suggested customer</th><th>Why</th><th /></tr></thead><tbody>
        {d.suggestion.map((s: any) => <tr key={s.customerId}><td>{s.customerName} ({s.customerNumber})</td><td className="small">{s.why}</td>
          <td>{prep && <button className="btn" onClick={() => act(() => api(`/api/ar/items/${id}/customer`, { customerId: s.customerId }), 'Customer confirmed')}>Confirm</button>}</td></tr>)}</tbody></table>}
      {prep && <div className="prow" style={{ gap: 8 }}><input placeholder="Search customer name or number" value={cust} onChange={e => setCust(e.target.value)} style={{ maxWidth: 320 }} /><button className="btn ghost" onClick={findCust}>Search</button>
        <button className="btn ghost" onClick={() => act(() => api(`/api/ar/items/${id}/suggest`, {}), 'Suggestions refreshed')}>Suggest again</button></div>}
      {found.length > 0 && <table className="tbl"><tbody>{found.map(c => <tr key={c.customerId}><td>{c.customerName}</td><td>{c.customerNumber}</td><td>{c.orgId ? ouName(c.orgId) : ''}</td><td>{c.intercompany ? 'Group company' : ''}</td>
        <td><button className="btn" onClick={() => act(() => api(`/api/ar/items/${id}/customer`, { customerId: c.customerId }), 'Customer confirmed')}>Confirm</button></td></tr>)}</tbody></table>}
    </div>

    <h2>2 · Remittance advice</h2>
    <div className="card">
      {d.advices.map((a: any) => <div key={a.id} className="prow" style={{ gap: 12 }}><a href={`/api/ar/advice/${a.id}/file`} target="_blank" rel="noreferrer">{a.file_name}</a>
        <Pill k={a.read_status === 'READ' ? 'ok' : a.read_status === 'PARTIAL' ? 'warn' : 'bad'}>{a.read_status.toLowerCase()}{a.read_by ? ` (${a.read_by})` : ''}</Pill>{a.error && <span className="small">{a.error}</span>}
        <span className="small">{(a.result?.lines ?? []).length} invoice line(s){a.result?.utr ? ` · UTR ${a.result.utr}` : ''}{a.result?.firc ? ` · FIRC ${a.result.firc}` : ''}</span></div>)}
      {prep && <label className="btn ghost">Upload advice (PDF, Excel, CSV, text)<input type="file" hidden accept=".pdf,.xlsx,.csv,.txt,.eml" onChange={async e => {
        const fl = e.target.files?.[0]; if (!fl) return; const u = await fileToUpload(fl);
        await act(() => api(`/api/ar/items/${id}/advice`, { fileName: u.fileName, base64: u.base64 }).then((r: any) => { if (r.notFound?.length) setMsg({ k: 'warn', t: `Read; not found in Oracle: ${r.notFound.join(', ')} – fill these by hand` }); }), 'Advice read: check the invoices and deductions it filled'); }} /></label>}
    </div>

    <h2>3 · What the receipt pays</h2>
    <div className="card">
      <div className="filters">
        <Field label="Kind"><Select value={String(plan.kind ?? '')} placeholder={null} disabled={!prep} options={[{ value: 'CUSTOMER', label: `Customer receipt (invoices)` }, { value: 'ADVANCE', label: `Customer advance (On Account)` }, { value: 'WATER', label: `Water Division (misc receipt, Taloja)` }, { value: 'MISC', label: `Other miscellaneous credit` }]} onChange={v => setPlan({ ...plan, kind: v, lines: v === 'ADVANCE' ? [{ kind: 'ON_ACCOUNT', orgId: plan.lines[0]?.orgId ?? 102, amountApplied: d.amount, deductions: [] }] : v === 'CUSTOMER' ? plan.lines.filter((l: any) => l.kind === 'INVOICE') : [] })} /></Field>
        {['WATER', 'MISC'].includes(plan.kind) && <Field label="Rule"><Select disabled={!prep} value={String(plan.miscRuleId ?? '')} placeholder="Pick"
          options={codes.rules.filter((r: any) => plan.kind === 'WATER' ? r.kind === 'WATER' : r.kind !== 'WATER').map((r: any) => ({ value: String(r.id), label: `${r.name} · ${ouName(r.org_id)}` }))}
          onChange={v => setPlan({ ...plan, miscRuleId: Number(v) || null })} /></Field>}
        {d.currency === 'INR' && plan.kind !== 'WATER' && <Field label="Invoice currency (FC into INR account)" hint="Receipt in the invoice currency at the bank's rate (5.99v)"><Select value={String(plan.receiptCurrency ?? '')} placeholder="INR" disabled={!prep} options={[...['USD', 'EUR', 'GBP', 'AED', 'JPY'].map((c) => ({ value: String(c), label: String(c) }))]} onChange={v => setPlan({ ...plan, receiptCurrency: v || null })} /></Field>}
        {plan.receiptCurrency && plan.receiptCurrency !== d.currency && <Field label={`Net amount in ${plan.receiptCurrency}`} hint={plan.receiptAmount ? `Bank rate ${(d.amount / plan.receiptAmount).toFixed(6)}` : 'INR credited ÷ bank rate'}>
          <input type="number" disabled={!prep} value={plan.receiptAmount ?? ''} onChange={e => setPlan({ ...plan, receiptAmount: Number(e.target.value) || null })} /></Field>}
        <Field label="GL date"><input type="date" disabled={!prep} value={plan.glDate ?? ''} onChange={e => setPlan({ ...plan, glDate: e.target.value })} /></Field>
        <Field label="FIRC / e-BRC"><input disabled={!prep} value={plan.firc ?? ''} onChange={e => setPlan({ ...plan, firc: e.target.value })} /></Field>
      </div>
      {['CUSTOMER', 'ADVANCE'].includes(plan.kind) && <table className="tbl"><thead><tr><th>Unit</th><th>Invoice</th><th>Date</th><th>Open</th><th>Applied</th>{plan.lines.some((l: any) => l.invoiceCurrency && l.invoiceCurrency !== (plan.receiptCurrency || d.currency)) && <th>From receipt ({plan.receiptCurrency || d.currency})</th>}<th>Deductions (reason code · amount)</th><th /></tr></thead><tbody>
        {plan.lines.map((l: any, k: number) => <tr key={k}><td>{ouName(l.orgId)}</td><td>{l.kind === 'ON_ACCOUNT' ? <b>On Account (advance)</b> : l.trxNumber}</td><td>{fmtD(l.trxDate)}</td><td>{l.balanceBefore != null ? amt(l.balanceBefore, l.invoiceCurrency) : ''}</td>
          <td><input type="number" disabled={!prep} value={l.amountApplied} onChange={e => setLine(k, { amountApplied: Number(e.target.value) })} style={{ width: 120 }} /></td>
          {plan.lines.some((x: any) => x.invoiceCurrency && x.invoiceCurrency !== (plan.receiptCurrency || d.currency)) && <td>{l.invoiceCurrency !== (plan.receiptCurrency || d.currency) && <input type="number" disabled={!prep} value={l.amountAppliedFrom ?? ''} onChange={e => setLine(k, { amountAppliedFrom: Number(e.target.value) })} style={{ width: 120 }} />}</td>}
          <td>{l.kind === 'INVOICE' && <>{(l.deductions ?? []).map((x: any, j: number) => <div key={j} className="prow" style={{ gap: 4 }}>
            <span style={{ display: 'inline-block', minWidth: 220 }}><Select disabled={!prep} value={x.code} placeholder={null} options={codes.codes.map((c: any) => ({ value: c.code, label: c.label }))}
              onChange={v => setLine(k, { deductions: l.deductions.map((y: any, i: number) => i === j ? { ...y, code: v } : y) })} /></span>
            <input type="number" disabled={!prep} value={x.amount} style={{ width: 100 }} onChange={e => setLine(k, { deductions: l.deductions.map((y: any, i: number) => i === j ? { ...y, amount: Number(e.target.value) } : y) })} />
            {x.owner_status && x.owner_status !== 'NOT_NEEDED' && <Pill k={x.owner_status === 'APPROVED' ? 'ok' : x.owner_status === 'REJECTED' ? 'bad' : 'warn'}>{x.owner_status.toLowerCase()}</Pill>}
            {x.adjustment_number && <span className="small">adj {x.adjustment_number} ({x.adj_type})</span>}
            {prep && <button className="btn ghost" onClick={() => setLine(k, { deductions: l.deductions.filter((_: any, i: number) => i !== j) })}>×</button>}</div>)}
            {prep && <button className="btn ghost" onClick={() => setLine(k, { deductions: [...(l.deductions ?? []), { code: 'TDS', amount: 0 }] })}>+ deduction</button>}</>}</td>
          <td>{prep && <button className="btn ghost" onClick={() => setPlan({ ...plan, lines: plan.lines.filter((_: any, i: number) => i !== k) })}>Remove</button>}</td></tr>)}
      </tbody></table>}
      {['CUSTOMER', 'ADVANCE'].includes(plan.kind) && <p className="small">Applied {amt(applied, plan.receiptCurrency || d.currency)} of {amt(target, plan.receiptCurrency || d.currency)}{Math.abs(applied - target) > 0.005 ? ` – difference ${amt(target - applied, plan.receiptCurrency || d.currency)}: explain it by a deduction or pick more invoices` : ' – ties'}</p>}
      {prep && plan.kind === 'CUSTOMER' && <div className="prow" style={{ gap: 8 }}><button className="btn ghost" onClick={loadInv} disabled={!d.customer_id}>Open invoices of the customer</button>
        <button className="btn ghost" onClick={() => act(() => api(`/api/ar/items/${id}/prefill`, {}), 'Filled again from the advice')}>Fill again from the advice</button></div>}
      {openInv.length > 0 && <table className="tbl"><thead><tr><th>Unit</th><th>Invoice</th><th>Date</th><th>Due</th><th>Open</th><th /></tr></thead><tbody>
        {openInv.filter(i => !plan.lines.some((l: any) => l.paymentScheduleId === i.paymentScheduleId)).map(i => <tr key={i.paymentScheduleId}><td>{ouName(i.orgId)}</td><td>{i.trxNumber}</td><td>{fmtD(i.trxDate)}</td><td>{fmtD(i.dueDate)}</td><td>{amt(i.balance, i.currency)}</td>
          <td><button className="btn" onClick={() => addInv(i)}>Add</button></td></tr>)}</tbody></table>}
      {d.problems?.length > 0 && <div className="msg warn">{d.problems.map((p: string) => <div key={p}>• {p}</div>)}</div>}
      <div className="prow" style={{ gap: 8, marginTop: 8 }}>
        {prep && <button className="btn" onClick={() => act(() => api(`/api/ar/items/${id}/plan`, plan), 'Saved')}>Save</button>}
        {prep && <button className="btn primary" onClick={() => act(async () => { await api(`/api/ar/items/${id}/plan`, plan); await api(`/api/ar/items/${id}/submit`, {}); }, 'Sent for approval')}>Send for approval</button>}
        {d.status === 'PREPARED' && appr && <button className="btn primary" onClick={() => act(() => api(`/api/ar/items/${id}/approve`, {}), 'Approved – the portal posts it in Oracle')}>Approve</button>}
        {['PREPARED', 'HELD', 'ERROR'].includes(d.status) && appr && <><input placeholder="What to correct" value={note} onChange={e => setNote(e.target.value)} style={{ maxWidth: 300 }} />
          <button className="btn" onClick={() => act(() => api(`/api/ar/items/${id}/return`, { note }), 'Returned to the preparer')}>Return</button></>}
        {d.status === 'ERROR' && appr && <button className="btn" onClick={() => act(() => api(`/api/ar/items/${id}/post-again`, {}), 'Sent again')}>Post again (Oracle was not reachable)</button>}
        {d.status === 'HELD' && appr && <ReasonAction className="btn" label="New GL date" ask="New GL date (an open Receivables period)" type="date" second={{ ask: 'Reason' }} onConfirm={(g, r) => act(() => api(`/api/ar/items/${id}/gl-date`, { glDate: g, note: r }), 'GL date changed')} />}
        {prep && <ReasonAction label="Not a customer receipt" ask="What is this credit (own transfer, refund, interest …)?" onConfirm={n => act(() => api(`/api/ar/items/${id}/not-receipt`, { note: n }), 'Back to the BRS work queue')} />}
        {['POSTED', 'RECONCILED', 'REVERSAL'].includes(d.status) && appr && <ReasonAction label="Reverse" ask="Reason for the reversal (Reverse Payment)" confirmLabel="Reverse the receipt" onConfirm={r => act(() => api(`/api/ar/items/${id}/reverse`, { reason: r }), d.status === 'REVERSAL' ? 'Reversed – the alert item is closed' : 'Reversed – prepare it again')} />}
      </div>
    </div>

    {d.receipts.length > 0 && <><h2>Oracle</h2><DataTable<any> id="ar.receipts" rows={d.receipts} cols={[{ key: 'unit', label: 'Unit' }, { key: 'receipt_number', label: 'Receipt' }, { key: 'amount', label: 'Amount', num: true, render: r => amt(r.amount, r.currency) },
      { key: 'cash_receipt_id', label: 'Oracle receipt id' }, { key: 'status', label: 'Status' }, { key: 'posted_at', label: 'Posted', render: r => fmtDT(r.posted_at) }]} /></>}
    <h2>Steps</h2>
    <DataTable<any> id="ar.log" rows={d.log} cols={[{ key: 'at', label: 'When', render: r => fmtDT(r.at) }, { key: 'step', label: 'Step' }, { key: 'status', label: 'Result' }, { key: 'message', label: 'Message' }]} />
  </>;
}
function toPlan(d: any) {
  return { kind: d.kind, miscRuleId: d.misc_rule_id ? Number(d.misc_rule_id) : null, receiptCurrency: d.receipt_currency ?? null, receiptAmount: d.receipt_amount ?? null, glDate: d.gl_date ?? d.date, firc: d.firc_ref ?? '',
    lines: d.plan.map((l: any) => ({ kind: l.kind, orgId: l.org_id, customerTrxId: l.customer_trx_id ? Number(l.customer_trx_id) : null, paymentScheduleId: l.payment_schedule_id ? Number(l.payment_schedule_id) : null,
      trxNumber: l.trx_number, trxDate: l.trx_date, invoiceCurrency: l.invoice_currency, balanceBefore: l.balance_before, amountApplied: l.amount_applied, amountAppliedFrom: l.amount_applied_from, blDate: l.bl_date,
      customerId: l.customer_id ? Number(l.customer_id) : null, siteUseId: l.site_use_id ? Number(l.site_use_id) : null,
      deductions: l.deductions.map((x: any) => ({ code: x.code, amount: x.amount, fy: x.fy, note: x.note, owner_status: x.owner_status, adjustment_number: x.adjustment_number, adj_type: x.adj_type })) })) };
}

// ================================================================== Deductions to approve (Sales HOD / Supply Chain)
export function ArDeductions({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [msg, setMsg] = useState('');
  const load = () => api<any[]>('/api/ar/deductions/pending').then(setRows).catch(e => setMsg(msgOf(e)));
  useEffect(() => { load(); }, []);
  const decide = async (r: any, ok: boolean, note = '') => {
    try { await api(`/api/ar/deductions/${r.id}/decide`, { approve: ok, note }); load(); } catch (e) { setMsg(msgOf(e)); } };
  const can = has(me, 'SALES_HOD', 'SUPPLY_CHAIN');
  return <>
    <h1>AR receipts › Deductions to approve</h1>
    <p className="sub">KPI / penalty deductions (Sales HODs) and LD deductions (Supply Chain) taken by customers wait for their owner before the AR team books them as adjustments. A rejection returns the receipt to the AR team.</p>
    {msg && <div className="msg bad">{msg}</div>}
    <DataTable<any> id="ar.ded.pending" rows={rows} title="AR_deductions_to_approve" cols={[{ key: 'ref', label: 'Receipt' }, { key: 'date', label: 'Bank date', date: true }, { key: 'customer_name', label: 'Customer' }, { key: 'unit', label: 'Unit' },
      { key: 'trx_number', label: 'Invoice' }, { key: 'label', label: 'Reason' }, { key: 'amount', label: 'Amount', num: true, total: true, render: r => amt(r.amount, r.invoice_currency) }, { key: 'note', label: 'Note' }, { key: 'prepared_by_name', label: 'Prepared by' },
      { key: 'id', label: '', render: r => can ? <span className="prow" style={{ gap: 4 }}><button className="btn" onClick={() => decide(r, true)}>Approve</button><ReasonAction label="Reject" ask="Reason for the rejection" onConfirm={n => decide(r, false, n)} /></span> : null }]} tools={<RefreshButton onRefresh={load} />} />
  </>;
}

// ================================================================== Deduction register (G11)
export function ArRegister() {
  const [rows, setRows] = useState<any[]>([]); const [f, setF] = useState({ from: '', to: '', code: '', q: '' }); const [msg, setMsg] = useState('');
  const load = () => api<any[]>(`/api/ar/register?from=${f.from}&to=${f.to}&code=${f.code}&q=${encodeURIComponent(f.q)}`).then(setRows).catch(e => setMsg(msgOf(e)));
  useEffect(() => { load(); }, []);
  return <>
    <h1>AR receipts › Deduction register</h1>
    <p className="sub">Every deduction with customer, invoice, reason code, amount, advice, preparer, approver and the Oracle adjustment number – the base for the 26AS / GST TDS reconciliation (next phase).</p>
    {msg && <div className="msg bad">{msg}</div>}
    <SearchPanel id="ar.reg" quick={{ label: 'Customer or invoice', value: f.q, onChange: q => setF({ ...f, q }) }} tags={[]} onSearch={load}>
      <Field label="From"><input type="date" value={f.from} onChange={e => setF({ ...f, from: e.target.value })} /></Field>
      <Field label="To"><input type="date" value={f.to} onChange={e => setF({ ...f, to: e.target.value })} /></Field>
      <Field label="Reason"><Select value={String(f.code ?? '')} placeholder="All" options={[...['TDS', 'IGST_TDS', 'CGST_TDS', 'SGST_TDS', 'BANK_CHARGES', 'ROUNDING', 'KPI', 'LD'].map((c) => ({ value: String(c), label: String(c) }))]} onChange={v => setF({ ...f, code: v })} /></Field>
      <button className="btn primary" onClick={load}>Search</button>
    </SearchPanel>
    <DataTable<any> id="ar.register" rows={rows} title="AR_deduction_register" cols={[{ key: 'month', label: 'Month' }, { key: 'date', label: 'Bank date', date: true }, { key: 'ref', label: 'Receipt' }, { key: 'customer_name', label: 'Customer' },
      { key: 'unit', label: 'Unit' }, { key: 'trx_number', label: 'Invoice' }, { key: 'label', label: 'Reason' }, { key: 'fy', label: 'FY' }, { key: 'amount', label: 'Amount', num: true, total: true, render: r => amt(r.amount, r.invoice_currency) },
      { key: 'adj_type', label: 'Type' }, { key: 'adjustment_number', label: 'Oracle adjustment' }, { key: 'owner_status', label: 'Owner', render: r => r.owner_status === 'NOT_NEEDED' ? '' : `${r.owner_status.toLowerCase()} ${r.owner_name ?? ''}` },
      { key: 'advice', label: 'Advice' }, { key: 'prepared_by_name', label: 'Prepared by' }, { key: 'approved_by_name', label: 'Approved by' }, { key: 'status', label: 'Receipt status' }]} tools={<RefreshButton onRefresh={load} />} />
  </>;
}

// ================================================================== Advances on account -> invoices (G8)
export function ArAdvances({ me }: { me: Me }) {
  const [oa, setOa] = useState<any[]>([]); const [moves, setMoves] = useState<any[]>([]); const [pick, setPick] = useState<any>(null); const [inv, setInv] = useState<any[]>([]); const [sel, setSel] = useState<Record<number, number>>({});
  const [msg, setMsg] = useState<{ k: string; t: string } | null>(null); const [org, setOrg] = useState('');
  const load = () => { api<any[]>(`/api/ar/onaccount?orgId=${org}`).then(setOa).catch(e => setMsg({ k: 'bad', t: msgOf(e) })); api<any[]>('/api/ar/moves').then(setMoves).catch(() => {}); };
  useEffect(() => { load(); }, [org]);
  const choose = async (r: any) => { setPick(r); setSel({}); try { setInv((await api<any[]>(`/api/ar/items/0/invoices?customerId=${r.customerId}`)).filter(i => i.orgId === r.orgId && i.currency === r.currency)); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  const send = async () => { try {
    await api('/api/ar/moves', { orgId: pick.orgId, cashReceiptId: pick.cashReceiptId, receiptNumber: pick.receiptNumber, customerName: pick.customerName, onAccount: pick.onAccount, currency: pick.currency,
      lines: inv.filter(i => sel[i.paymentScheduleId] > 0).map(i => ({ customerTrxId: i.customerTrxId, paymentScheduleId: i.paymentScheduleId, trxNumber: i.trxNumber, amount: sel[i.paymentScheduleId] })) });
    setPick(null); setMsg({ k: 'ok', t: 'Sent to the AR approver' }); load(); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  const appr = has(me, 'AR_APPROVER', 'AR_HEAD');
  return <>
    <h1>AR receipts › Advances on account</h1>
    <p className="sub">Customer advances are receipts On Account (goods only – no GST at receipt; tax team to confirm, Notification 66/2017-CT). When the invoice comes, the AR team picks the invoices and the AR approver approves; the portal takes the amount off account and applies it – the bank line stays reconciled.</p>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    <div className="prow" style={{ gap: 8 }}><Select value={String(org ?? '')} placeholder="All units" options={[...Object.entries(OU_NAMES).map(([k, v]) => ({ value: String(k), label: String(v) }))]} onChange={v => setOrg(v)} /></div>
    <DataTable<any> id="ar.onacct" rows={oa} title="AR_on_account" cols={[{ key: 'receiptNumber', label: 'Receipt' }, { key: 'receiptDate', label: 'Date', date: true }, { key: 'orgId', label: 'Unit', render: r => ouName(r.orgId) },
      { key: 'customerName', label: 'Customer' }, { key: 'onAccount', label: 'On account', num: true, total: true, render: r => amt(r.onAccount, r.currency) }]} onRow={r => has(me, 'AR_TEAM') && choose(r)} />
    {pick && <div className="card"><h3>Apply {pick.receiptNumber} ({amt(pick.onAccount, pick.currency)}) to invoices of {pick.customerName}</h3>
      <table className="tbl"><thead><tr><th>Invoice</th><th>Date</th><th>Open</th><th>Apply</th></tr></thead><tbody>{inv.map(i => <tr key={i.paymentScheduleId}><td>{i.trxNumber}</td><td>{fmtD(i.trxDate)}</td><td>{amt(i.balance, i.currency)}</td>
        <td><input type="number" value={sel[i.paymentScheduleId] ?? ''} onChange={e => setSel({ ...sel, [i.paymentScheduleId]: Number(e.target.value) })} style={{ width: 120 }} /></td></tr>)}</tbody></table>
      <div className="prow" style={{ gap: 8 }}><button className="btn primary" onClick={send}>Send for approval</button><button className="btn ghost" onClick={() => setPick(null)}>Cancel</button></div></div>}
    <h2>Moves</h2>
    <DataTable<any> id="ar.moves" rows={moves} title="AR_advance_moves" cols={[{ key: 'ref', label: 'Reference' }, { key: 'unit', label: 'Unit' }, { key: 'receipt_number', label: 'Receipt' }, { key: 'customer_name', label: 'Customer' },
      { key: 'lines', label: 'Invoices', render: r => (r.lines ?? []).map((l: any) => `${l.trxNumber} ${l.amount}`).join(', ') }, { key: 'status', label: 'Status' }, { key: 'error', label: 'Message' },
      { key: 'prepared_by_name', label: 'Prepared by' }, { key: 'approved_by_name', label: 'Approved by' },
      { key: 'id', label: '', render: r => r.status === 'PREPARED' && appr ? <span className="prow" style={{ gap: 4 }}><button className="btn" onClick={async () => { try { await api(`/api/ar/moves/${r.id}/approve`, {}); load(); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } }}>Approve</button>
        <ReasonAction label="Return" ask="What to correct" onConfirm={async n => { try { await api(`/api/ar/moves/${r.id}/return`, { note: n }); load(); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } }} /></span> : null }]} />
  </>;
}

// ================================================================== Daily control, export realisation, accounts for AR
export function ArControl({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [acc, setAcc] = useState<any[]>([]); const [msg, setMsg] = useState('');
  const load = () => { api<any[]>('/api/ar/control').then(setRows).catch(e => setMsg(msgOf(e))); api<any[]>('/api/ar/accounts').then(setAcc).catch(() => {}); };
  useEffect(() => { load(); }, []);
  const sw = async (a: any, tested = '') => {
    try { await api(`/api/ar/accounts/${a.id}/switch`, { on: !a.ar_on, tested }); load(); } catch (e) { setMsg(msgOf(e)); } };
  return <>
    <h1>AR receipts › Daily control</h1>
    <p className="sub">Per bank account and day: customer credits on the statement = receipts created + lines waiting in BRS T22 (+ credits the AR team marked as not a receipt).</p>
    {msg && <div className="msg bad">{msg}</div>}
    <DataTable<any> id="ar.control" rows={rows} title="AR_daily_control" cols={[{ key: 'date', label: 'Date', date: true }, { key: 'bank_name', label: 'Bank' }, { key: 'account_num', label: 'Account' },
      { key: 'credits', label: 'Credits', num: true }, { key: 'credit_amount', label: 'Credit amount', num: true, total: true, render: r => amt(r.credit_amount, r.currency) }, { key: 'receipts', label: 'Receipts', num: true },
      { key: 'receipt_amount', label: 'Receipt amount', num: true, total: true, render: r => amt(r.receipt_amount, r.currency) }, { key: 'waiting', label: 'Waiting (T22)', num: true },
      { key: 'waiting_amount', label: 'Waiting amount', num: true, total: true, render: r => amt(r.waiting_amount, r.currency) }, { key: 'not_receipts', label: 'Not receipts', num: true },
      { key: 'ties', label: 'Ties', render: r => <Pill k={r.ties ? 'ok' : 'bad'}>{r.ties ? 'yes' : 'no'}</Pill> }]} tools={<RefreshButton onRefresh={load} />} />
    <h2>Accounts: UTR written on customer credits (G1)</h2>
    <p className="small">Each account is switched on only after its own EBS_TEST load test (AR Head). Until then its customer credits keep the bank's number.</p>
    <DataTable<any> id="ar.accounts" rows={acc} cols={[{ key: 'bank_name', label: 'Bank' }, { key: 'account_num', label: 'Account' }, { key: 'currency', label: 'Currency' }, { key: 'load_to_oracle', label: 'Portal loads to Oracle', render: r => r.load_to_oracle ? 'Yes' : 'No' },
      { key: 'ar_on', label: 'UTR rules on', render: r => <Pill k={r.ar_on ? 'ok' : ''}>{r.ar_on ? 'on' : 'off'}</Pill> }, { key: 'ar_tested', label: 'Load test' },
      { key: 'id', label: '', render: r => has(me, 'AR_HEAD') ? r.ar_on ? <ConfirmAction label="Switch off" question={`Stop automatic receipts on ${r.account_num}?`} onConfirm={() => sw(r)} /> : <ReasonAction label="Switch on" ask="Evidence of the account's own EBS_TEST load test (date, workbook)" onConfirm={t => sw(r, t)} /> : null }]} />
  </>;
}

export function ArRealisation() {
  const [d, setD] = useState<any>(null); const [msg, setMsg] = useState('');
  useEffect(() => { api('/api/ar/realisation').then(setD).catch(e => setMsg(msgOf(e))); }, []);
  return <>
    <h1>AR receipts › Export realisation</h1>
    <p className="sub">Export invoices not fully realised 9 months after the BL date (sent to the EXIM Team every month), with the FIRC / e-BRC references the AR team recorded on the receipts.</p>
    {msg && <div className="msg bad">{msg}</div>}
    {d && <p className="small">BL date on or before {fmtD(d.cutOff)}.</p>}
    <DataTable<any> id="ar.realisation" rows={d?.rows ?? []} title="AR_export_realisation" cols={[{ key: 'orgId', label: 'Unit', render: r => ouName(r.orgId) }, { key: 'trxNumber', label: 'Invoice' }, { key: 'trxDate', label: 'Invoice date', date: true },
      { key: 'blDate', label: 'BL date', date: true }, { key: 'customerName', label: 'Customer' }, { key: 'original', label: 'Invoice amount', num: true, render: r => amt(r.original, r.currency) },
      { key: 'balance', label: 'Not realised', num: true, render: r => amt(r.balance, r.currency) }, { key: 'firc', label: 'FIRC / e-BRC' }]} />
  </>;
}

export function ArStatements({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [sp, setSp] = useState<any[]>([]); const [spPick, setSpPick] = useState(''); const [open, setOpen] = useState<any>(null); const [rem, setRem] = useState<Record<string, any>>({}); const [msg, setMsg] = useState<{ k: string; t: string } | null>(null);
  const load = () => { api<any[]>('/api/ar/statements').then(setRows).catch(e => setMsg({ k: 'bad', t: msgOf(e) })); api<any>('/api/masters/ar_sales_person').then(x => setSp(x.rows.filter((r: any) => r.status === 'ACTIVE'))).catch(() => {}); };
  useEffect(() => { load(); }, []);
  const show = async (id: number) => { const s = await api<any>(`/api/ar/statements/${id}`); setOpen(s); setRem(s.remarks ?? {}); };
  const can = has(me, 'AR_TEAM', 'AR_APPROVER', 'AR_HEAD');
  const act = async (fn: () => Promise<any>, ok: string) => { try { await fn(); setMsg({ k: 'ok', t: ok }); load(); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  return <>
    <h1>AR receipts › Outstanding statements</h1>
    <p className="sub">Statements go to sales persons, not customers – at month start (drafts made by the portal) and whenever the AR team asks. The AR team reviews, adds remarks and sends; the full DK AR Aging Report (Blitz) stays for internal use.</p>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    {can && <div className="prow" style={{ gap: 8 }}><span style={{ display: 'inline-block', minWidth: 320 }}><Select value={spPick} placeholder="Pick the sales person" options={sp.map(s => ({ value: String(s.id), label: `${s.salesrep} · ${s.email}` }))} onChange={setSpPick} /></span>
      <button className="btn" disabled={!spPick} onClick={() => act(() => api('/api/ar/statements', { salesPersonIds: [Number(spPick)] }), 'Draft made')}>Make a draft</button>
      <button className="btn ghost" onClick={() => act(() => api('/api/ar/statements', { salesPersonIds: sp.map(s => s.id) }), 'Drafts made for every sales person')}>Drafts for all</button></div>}
    <DataTable<any> id="ar.statements" rows={rows} title="AR_statements" onRow={r => show(r.id)} cols={[{ key: 'ref', label: 'Reference' }, { key: 'salesrep', label: 'Sales person' }, { key: 'email', label: 'E-mail' }, { key: 'as_of', label: 'As of', date: true },
      { key: 'invoices', label: 'Invoices', num: true }, { key: 'status', label: 'Status' }, { key: 'sent_at', label: 'Sent', render: r => fmtDT(r.sent_at) }, { key: 'sent_by_name', label: 'Sent by' }]} tools={<RefreshButton onRefresh={load} />} />
    {open && <div className="card"><h3>{open.ref} · {open.salesrep} · {fmtD(open.as_of_d)}</h3>
      <div style={{ overflowX: 'auto' }}><table className="tbl"><thead><tr>{open.columns.map((c: string) => <th key={c}>{c}</th>)}</tr></thead><tbody>{open.table.map((r: any[], i: number) => { const k = String(open.rows[i].customerTrxId);
        return <tr key={i}>{r.slice(0, 13).map((c, j) => <td key={j}>{c}</td>)}
          {(['remark', 'comment', 'bg'] as const).map(f => <td key={f}><input disabled={open.status !== 'DRAFT'} value={rem[k]?.[f] ?? ''} onChange={e => setRem({ ...rem, [k]: { ...rem[k], [f]: e.target.value } })} style={{ width: 120 }} /></td>)}</tr>; })}</tbody></table></div>
      {open.status === 'DRAFT' && can && <div className="prow" style={{ gap: 8 }}><button className="btn" onClick={() => act(() => api(`/api/ar/statements/${open.id}/remarks`, { remarks: rem }), 'Remarks saved')}>Save remarks</button>
        <button className="btn primary" onClick={() => act(async () => { await api(`/api/ar/statements/${open.id}/remarks`, { remarks: rem }); await api(`/api/ar/statements/${open.id}/send`, {}); setOpen(null); }, 'Sent by e-mail')}>Send to the sales person</button>
        <button className="btn ghost" onClick={() => act(async () => { await api(`/api/ar/statements/${open.id}/cancel`, {}); setOpen(null); }, 'Cancelled')}>Cancel draft</button></div>}</div>}
  </>;
}

// ================================================================== Bank guarantees (rows 14 / 15)
const BS: Record<string, string> = { ACTIVE: 'ok', EXPIRED: 'bad', RETURNED: '', INVOKED: 'bad', REPLACED: '' };
export function BankGuarantees({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [f, setF] = useState({ status: 'ACTIVE,EXPIRED', q: '', kind: '' }); const [open, setOpen] = useState<number | null>(null); const [ed, setEd] = useState<any>(null);
  const [tab, setTab] = useState<'reg' | 'po' | 'holds' | 'up'>('reg'); const [msg, setMsg] = useState<{ k: string; t: string } | null>(null);
  const load = () => api<any[]>(`/api/bg?status=${f.status}&q=${encodeURIComponent(f.q)}&kind=${f.kind}`).then(setRows).catch(e => setMsg({ k: 'bad', t: msgOf(e) }));
  useEffect(() => { load(); }, [f.status, f.kind]);
  if (open) return <BgOne id={open} me={me} back={() => { setOpen(null); load(); }} />;
  const ap = has(me, 'AP_FINANCE');
  const save = async () => { try { const r = await api<any>('/api/bg', ed); setEd(null); setMsg({ k: r.warnings?.length ? 'warn' : 'ok', t: `Recorded${r.warnings?.length ? ' – check: ' + r.warnings.join('; ') : ''}` }); load(); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  return <>
    <h1>Bank guarantees</h1>
    <p className="sub">PBG and ABG against POs, recorded by AP in the layout of the AP team's tracker. No advance on a PO before its ABG is recorded as received; a PBG not received is held upfront on the PO's bills; a guarantee expired with a PO balance holds payments until the extension. Release and invocation need the buyer and the AP Manager. Reminders 15 days before expiry to supplier and AP.</p>
    <div className="prow" style={{ gap: 6 }}>{([['reg', 'Register'], ['po', 'PO guarantees'], ['holds', 'Holds to apply / release'], ['up', 'Excel upload']] as const).map(([k, l]) => <button key={k} className={`btn ${tab === k ? 'primary' : 'ghost'}`} onClick={() => setTab(k)}>{l}</button>)}</div>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    {tab === 'reg' && <>
      <SearchPanel id="bg.reg" quick={{ label: 'BG, PO, supplier or reference', value: f.q, onChange: q => setF({ ...f, q }) }} tags={[]} onSearch={load}>
        <Field label="Status"><Select value={String(f.status ?? '')} placeholder="All" options={[{ value: 'ACTIVE,EXPIRED', label: `Active and expired` }, ...Object.keys(BS).map((s) => ({ value: String(s), label: String(s) }))]} onChange={v => setF({ ...f, status: v })} /></Field>
        <Field label="Kind"><Select value={String(f.kind ?? '')} placeholder="Both" options={[{ value: `PBG`, label: `PBG` }, { value: `ABG`, label: `ABG` }]} onChange={v => setF({ ...f, kind: v })} /></Field>
        <button className="btn primary" onClick={load}>Search</button>
      </SearchPanel>
      {ap && <button className="btn primary" onClick={() => setEd({ kind: 'PBG', orgId: 722, currency: 'INR', electronic: false })}>Record a guarantee</button>}
      {ed && <BgForm v={ed} set={setEd} save={save} cancel={() => setEd(null)} />}
      <DataTable<any> id="bg.register" rows={rows} title="Bank_guarantees" onRow={r => setOpen(r.id)} cols={[{ key: 'ref', label: 'Reference' }, { key: 'unit', label: 'Unit' }, { key: 'plant', label: 'Plant' }, { key: 'kind', label: 'Kind' },
        { key: 'supplier_name', label: 'Supplier' }, { key: 'po_number', label: 'PO' }, { key: 'bg_number', label: 'BG number' }, { key: 'bank_name', label: 'Bank' }, { key: 'amount', label: 'Amount', num: true, total: true, render: r => amt(r.amount, r.currency) },
        { key: 'issue_date', label: 'Issue date', date: true }, { key: 'expiry_date', label: 'Expiry date', date: true }, { key: 'claim_date', label: 'Claim date', date: true }, { key: 'days_left', label: 'Days left', num: true },
        { key: 'received_date', label: 'Received', date: true }, { key: 'handover_to', label: 'Handed to' }, { key: 'returned_date', label: 'Returned', date: true }, { key: 'letter_ref', label: 'Letter ref' },
        { key: 'status', label: 'Status', render: r => <Pill k={BS[r.status]}>{r.status.toLowerCase()}</Pill> }]} tools={<RefreshButton onRefresh={load} />} />
    </>}
    {tab === 'po' && <BgPo me={me} />}
    {tab === 'holds' && <BgHolds me={me} />}
    {tab === 'up' && <BgUploads me={me} />}
  </>;
}
function BgForm({ v, set, save, cancel }: { v: any; set: (x: any) => void; save: () => void; cancel: () => void }) {
  const t = (k: string, label: string, type = 'text', req = false) => <Field label={label} req={req}><input type={type} value={v[k] ?? ''} onChange={e => set({ ...v, [k]: type === 'number' ? Number(e.target.value) : e.target.value })} /></Field>;
  return <div className="card"><div className="filters">
    <Field label="Kind" req><Select value={String(v.kind ?? '')} placeholder={null} options={[{ value: `PBG`, label: `PBG` }, { value: `ABG`, label: `ABG` }]} onChange={sv => set({ ...v, kind: sv })} /></Field>
    <Field label="Unit" req><Select value={String(v.orgId ?? '')} placeholder={null} options={[...Object.entries(OU_NAMES).map(([k, n]) => ({ value: String(k), label: String(n) }))]} onChange={sv => set({ ...v, orgId: Number(sv) })} /></Field>
    {t('plant', 'Plant')}{t('poNumber', 'PO number', 'text', true)}{t('bgNumber', 'BG number', 'text', true)}{t('bankName', 'Issuing bank')}{t('bankBranch', 'Branch')}{t('amount', 'Amount', 'number', true)}{t('currency', 'Currency')}
    {t('issueDate', 'Issue date', 'date')}{t('expiryDate', 'Expiry (validity) date', 'date', true)}{t('claimDate', 'Claim date', 'date')}
    <Field label="Electronic BG"><input type="checkbox" checked={!!v.electronic} onChange={e => set({ ...v, electronic: e.target.checked })} /></Field>
    {t('receivedFrom', 'Received from (plant / buyer)')}{t('receivedDate', 'Received date', 'date')}{t('handoverTo', 'Handed over to (AP)')}{t('handoverDate', 'Handover date', 'date')}
    {t('bankConfirmedBy', 'Bank confirmation by')}{t('bankConfirmedAt', 'Bank confirmation date', 'date')}{t('remarks', 'Remarks')}
  </div><div className="prow" style={{ gap: 8 }}><button className="btn primary" onClick={save}>Save</button><button className="btn ghost" onClick={cancel}>Cancel</button></div></div>;
}
function BgOne({ id, me, back }: { id: number; me: Me; back: () => void }) {
  const [g, setG] = useState<any>(null); const [msg, setMsg] = useState<{ k: string; t: string } | null>(null); const [form, setForm] = useState<any>(null);
  const load = () => api(`/api/bg/${id}`).then(setG).catch(e => setMsg({ k: 'bad', t: msgOf(e) }));
  useEffect(() => { load(); }, [id]);
  if (!g) return <div className="msg info">Loading…</div>;
  const ap = has(me, 'AP_FINANCE'); const apm = has(me, 'AP_MANAGER');
  const act = async (fn: () => Promise<any>, ok: string) => { try { await fn(); setMsg({ k: 'ok', t: ok }); setForm(null); await load(); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  const pending = g.actions.find((a: any) => a.status === 'PENDING'); const approved = g.actions.find((a: any) => a.status === 'APPROVED');
  return <>
    <div className="crumb"><button className="btn ghost sm" onClick={back}>← Back</button></div>
    <h1>{g.ref} · {g.kind} {g.bg_number} · PO {g.po_number}</h1>
    <div className="card"><div className="prow" style={{ gap: 24, flexWrap: 'wrap' }}><span>{g.supplier_name}</span><span>{g.unit}{g.plant ? ` · ${g.plant}` : ''}</span><span>{amt(g.amount, g.currency)}</span>
      <span>Issue {fmtD(g.issue_date)}</span><span>Expiry <b>{fmtD(g.expiry_date)}</b></span><span>Claim {fmtD(g.claim_date)}</span><span>{g.electronic ? 'Electronic BG' : 'Paper original'}</span><Pill k={BS[g.status]}>{g.status.toLowerCase()}</Pill></div>
      <p className="small">Received {fmtD(g.received_date)} from {g.received_from ?? '—'} · with AP since {fmtD(g.handover_date)} ({g.handover_to ?? '—'}) · bank confirmation {g.bank_confirmed_by ?? '—'} {fmtD(g.bank_confirmed_at)}</p>
      {g.check.warnings.length > 0 && <div className="msg warn">{g.check.warnings.join('; ')}</div>}
      {g.letter_ref && <p>Return letter <b>{g.letter_ref}</b> · <a href={`/api/bg/${id}/letter`} target="_blank" rel="noreferrer">Open / print</a>{g.pod ? ` · ${g.courier ?? ''} POD ${g.pod}` : ''}</p>}
      {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
      {ap && ['ACTIVE', 'EXPIRED'].includes(g.status) && !pending && !approved && <div className="prow" style={{ gap: 8 }}>
        <button className="btn" onClick={() => setForm({ t: 'extend', expiryDate: '' })}>Extension / amendment</button>
        <button className="btn" onClick={() => setForm({ t: 'action', kind: 'RETURN', buyerName: '', buyerConfirmedAt: '', reason: '' })}>Return (release)</button>
        <button className="btn ghost" onClick={() => setForm({ t: 'action', kind: 'INVOKE', buyerName: '', buyerConfirmedAt: '', reason: '' })}>Invoke</button></div>}
      {pending && <div className="msg info">{pending.kind === 'RETURN' ? 'Return' : 'Invocation'} waits for the AP Manager · buyer {pending.buyer_name} confirmed {fmtD(pending.buyer_confirmed_at)} · {pending.reason}
        {apm && <span className="prow" style={{ gap: 6 }}><button className="btn primary" onClick={() => act(() => api(`/api/bg/actions/${pending.id}/approve`, {}), 'Approved')}>Approve</button>
          <ReasonAction label="Reject" ask="Reason for the rejection" onConfirm={n => act(() => api(`/api/bg/actions/${pending.id}/reject`, { note: n }), 'Rejected')} /></span>}</div>}
      {approved && ap && <button className="btn primary" onClick={() => setForm(approved.kind === 'RETURN' ? { t: 'close', returnedTo: '', address: '', mobile: '', returnedDate: '', courier: '', pod: '' } : { t: 'close', invokeRef: '', invokedDate: '' })}>{approved.kind === 'RETURN' ? 'Enter the return (POD)' : 'Enter the invocation'}</button>}
      {form && <div className="filters">{Object.keys(form).filter(k => k !== 't' && k !== 'kind').map(k => <Field key={k} label={k.replace(/([A-Z])/g, ' $1').toLowerCase()}>
        <input type={/Date|At$/.test(k) ? 'date' : 'text'} value={form[k]} onChange={e => setForm({ ...form, [k]: e.target.value })} /></Field>)}
        {form.t === 'action' && <Field label="Buyer's mail (file)"><FileButton label={form.evidence ? `Attached: ${form.evidence.fileName} – replace` : 'Attach the buyer\'s mail'} onFile={async fl => setForm({ ...form, evidence: await fileToUpload(fl) })} /></Field>}
        <button className="btn primary" onClick={() => act(() => api(form.t === 'extend' ? `/api/bg/${id}/extend` : form.t === 'action' ? `/api/bg/${id}/actions` : `/api/bg/${id}/close`, form), 'Saved')}>Save</button><button className="btn ghost" onClick={() => setForm(null)}>Cancel</button></div>}
    </div>
    {g.chain.length > 0 && <><h2>Earlier / later records of this guarantee</h2><DataTable<any> id="bg.chain" rows={g.chain} cols={[{ key: 'ref', label: 'Reference' }, { key: 'bg_number', label: 'BG number' }, { key: 'expiry_date', label: 'Expiry', date: true }, { key: 'status', label: 'Status' }]} /></>}
    <h2>Release / invocation</h2>
    <DataTable<any> id="bg.actions" rows={g.actions} cols={[{ key: 'kind', label: 'Kind' }, { key: 'buyer_name', label: 'Buyer' }, { key: 'buyer_confirmed_at', label: 'Buyer confirmed', date: true }, { key: 'reason', label: 'Reason' },
      { key: 'evidence_name', label: 'Evidence', render: r => r.evidence_name ? <a href={`/api/bg/actions/${r.id}/evidence`}>{r.evidence_name}</a> : '' }, { key: 'status', label: 'Status' }, { key: 'requested_by_name', label: 'Requested by' }, { key: 'decided_by_name', label: 'AP Manager' }]} />
    <h2>History</h2>
    <DataTable<any> id="bg.history" rows={g.history} cols={[{ key: 'at', label: 'When', render: r => fmtDT(r.at) }, { key: 'who', label: 'Who' }, { key: 'action', label: 'Action' }]} />
  </>;
}
function BgPo({ me }: { me: Me }) {
  const [q, setQ] = useState({ orgId: '722', po: '' }); const [d, setD] = useState<any>(null); const [req, setReq] = useState<any>(null); const [msg, setMsg] = useState<{ k: string; t: string } | null>(null);
  const look = async () => { try { const x = await api<any>(`/api/bg/po/${q.orgId}/${encodeURIComponent(q.po)}`); setD(x); setReq(x.requirement ? { pbgRequired: x.requirement.pbg_required, pbgAmount: Number(x.requirement.pbg_amount ?? 0), abgRequired: x.requirement.abg_required, note: x.requirement.note ?? '' } : { pbgRequired: false, pbgAmount: x.suggestedPbg ?? 0, abgRequired: false, note: '' }); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  const save = async () => { try { await api('/api/bg/requirement', { orgId: Number(q.orgId), poNumber: q.po, ...req }); setMsg({ k: 'ok', t: 'Requirement saved' }); look(); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  return <div className="card">
    <div className="prow" style={{ gap: 8 }}><Select value={String(q.orgId ?? '')} placeholder={null} options={[...Object.entries(OU_NAMES).map(([k, n]) => ({ value: String(k), label: String(n) }))]} onChange={v => setQ({ ...q, orgId: v })} />
      <input placeholder="PO number" value={q.po} onChange={e => setQ({ ...q, po: e.target.value })} /><button className="btn primary" onClick={look}>Show</button></div>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    {d && <>
      {d.po ? <p><b>{d.po.vendorName}</b> · buyer {d.po.buyer ?? '—'} · basic value {amt(d.po.basic, d.po.currency)}<br /><span className="small">Note to Vendor: {d.po.noteToVendor ?? '—'}</span>{d.po.mentions && <Pill k="warn">mentions a guarantee</Pill>}</p> : <p className="small">PO not found in Oracle (or Oracle not connected).</p>}
      <h3>Requirement (AP confirms what the Note to Vendor asks)</h3>
      <div className="filters"><Field label="PBG required"><input type="checkbox" disabled={!has(me, 'AP_FINANCE')} checked={!!req.pbgRequired} onChange={e => setReq({ ...req, pbgRequired: e.target.checked })} /></Field>
        <Field label="PBG amount" hint={d.suggestedPbg ? `10 % of basic: ${amt(d.suggestedPbg)}` : undefined}><input type="number" disabled={!has(me, 'AP_FINANCE')} value={req.pbgAmount} onChange={e => setReq({ ...req, pbgAmount: Number(e.target.value) })} /></Field>
        <Field label="ABG required (advance)"><input type="checkbox" disabled={!has(me, 'AP_FINANCE')} checked={!!req.abgRequired} onChange={e => setReq({ ...req, abgRequired: e.target.checked })} /></Field>
        <Field label="Note"><input disabled={!has(me, 'AP_FINANCE')} value={req.note} onChange={e => setReq({ ...req, note: e.target.value })} /></Field>
        {has(me, 'AP_FINANCE') && <button className="btn" onClick={save}>Save requirement</button>}</div>
      <p className="small">PBG still to hold on the PO's bills: {amt(d.pbgLeftToHold)}</p>
      <DataTable<any> id="bg.po.g" rows={d.guarantees} cols={[{ key: 'kind', label: 'Kind' }, { key: 'bg_number', label: 'BG number' }, { key: 'amount', label: 'Amount', num: true, render: r => amt(r.amount, r.currency) }, { key: 'expiry_date', label: 'Expiry', date: true }, { key: 'received_date', label: 'Received', date: true }, { key: 'status', label: 'Status' }]} />
      <DataTable<any> id="bg.po.h" rows={d.holds} cols={[{ key: 'portal_ref', label: 'Bill' }, { key: 'invoice_num', label: 'Invoice' }, { key: 'kind', label: 'Hold' }, { key: 'amount', label: 'Amount', num: true, render: r => amt(r.amount) }, { key: 'state', label: 'State' }]} />
    </>}
  </div>;
}
function BgHolds({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [msg, setMsg] = useState('');
  const load = () => api<any[]>('/api/bg/holds?state=TO_HOLD,HELD,TO_RELEASE').then(setRows).catch(e => setMsg(msgOf(e)));
  useEffect(() => { load(); }, []);
  const step = async (r: any, s: string) => { try { await api(`/api/bg/holds/${r.id}/${s}`, {}); load(); } catch (e) { setMsg(msgOf(e)); } };
  return <>{msg && <div className="msg bad">{msg}</div>}
    <p className="small">AP holds (or releases) the amount in the Oracle Invoice Workbench – a payment-schedule hold as for GSTR-2B – and confirms it here. PBG retention: Sec 43B(h) for MSME suppliers – tax team review.</p>
    <DataTable<any> id="bg.holds" rows={rows} title="BG_holds" cols={[{ key: 'portal_ref', label: 'Bill' }, { key: 'invoice_num', label: 'Invoice' }, { key: 'unit', label: 'Unit' }, { key: 'po_number', label: 'PO' },
      { key: 'kind', label: 'Hold', render: r => r.kind === 'PBG_RETENTION' ? 'PBG not received' : 'Payment on hold – BG expired' }, { key: 'amount', label: 'Amount', num: true, total: true, render: r => amt(r.amount) }, { key: 'state', label: 'State' },
      { key: 'id', label: '', render: r => !has(me, 'AP_FINANCE') ? null : r.state === 'TO_HOLD' ? <button className="btn" onClick={() => step(r, 'held')}>Held in the Workbench</button> : r.state === 'TO_RELEASE' ? <button className="btn" onClick={() => step(r, 'released')}>Released in the Workbench</button> : null }]} tools={<RefreshButton onRefresh={load} />} /></>;
}
function BgUploads({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [msg, setMsg] = useState<{ k: string; t: string } | null>(null);
  const load = () => api<any[]>('/api/bg/uploads').then(setRows).catch(e => setMsg({ k: 'bad', t: msgOf(e) }));
  useEffect(() => { load(); }, []);
  const decide = async (r: any, v: string, note = '') => { try { const x = await api<any>(`/api/bg/uploads/${r.id}/${v}`, { note }); setMsg({ k: 'ok', t: v === 'approve' ? `${x.loaded} guarantee(s) loaded` : 'Rejected' }); load(); } catch (e) { setMsg({ k: 'bad', t: msgOf(e) }); } };
  return <>
    <p className="small">Existing guarantees at go-live: fill the template (columns of the AP tracker; "BG Issue Dt / Validity" split into Issue date and Expiry date), upload it; the portal checks each row and a second AP user approves the load.</p>
    <div className="prow" style={{ gap: 8 }}><a className="btn ghost" href="/api/bg/template">Download the template</a>
      {has(me, 'AP_FINANCE') && <label className="btn">Upload filled template<input type="file" hidden accept=".xlsx" onChange={async e => { const fl = e.target.files?.[0]; if (!fl) return; const u = await fileToUpload(fl);
        try { const r = await api<any>('/api/bg/uploads', { fileName: u.fileName, base64: u.base64 }); setMsg({ k: r.problems.length ? 'warn' : 'ok', t: `${r.rows} row(s) read${r.problems.length ? '; problems: ' + r.problems.join('; ') : ' – waits for a second AP user'}` }); load(); } catch (er) { setMsg({ k: 'bad', t: msgOf(er) }); } }} /></label>}</div>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    <DataTable<any> id="bg.uploads" rows={rows} cols={[{ key: 'file_name', label: 'File' }, { key: 'rows', label: 'Rows', num: true }, { key: 'problems', label: 'Problems', render: r => (r.problems ?? []).join('; ') }, { key: 'status', label: 'Status' },
      { key: 'uploaded_by_name', label: 'Uploaded by' }, { key: 'uploaded_at', label: 'Uploaded', render: r => fmtDT(r.uploaded_at) }, { key: 'decided_by_name', label: 'Decided by' },
      { key: 'id', label: '', render: r => r.status === 'PENDING' && has(me, 'AP_FINANCE') && Number(r.uploaded_by) !== me.id ? <span className="prow" style={{ gap: 4 }}><button className="btn" onClick={() => decide(r, 'approve')}>Approve</button><ReasonAction label="Reject" ask="Reason for the rejection" onConfirm={n => decide(r, 'reject', n)} /></span> : null }]} />
  </>;
}

// ================================================================== v48h tracker row 55: bank credit alert on a receipt item
function AlertCard({ d, id, me, act }: { d: any; id: number; me: Me; act: (fn: () => Promise<any>, ok: string) => Promise<void> }) {
  const a = d.alert ?? {};
  const prep = has(me, 'AR_TEAM'); const appr = has(me, 'AR_APPROVER', 'AR_HEAD');
  const [how, setHow] = useState('');
  return <><h2>Bank credit alert</h2>
    <div className="card">
      <div className="prow" style={{ gap: 24, flexWrap: 'wrap' }}>
        <span>Alert <b>{a.ref}</b> ({a.bank_code}, {a.channel === 'UPLOAD' ? 'uploaded' : 'alert mailbox'})</span><span>Credited <b>{fmtD(a.credit_date)}{a.credit_time ? ` ${a.credit_time}` : ''}</b></span>
        <span>Mode <b>{a.mode ?? '—'}</b></span><span>UTR <b>{a.utr ?? '—'}</b></span><span>Payer <b>{a.payer ?? '—'}</b>{a.payer_ifsc ? ` (${a.payer_ifsc})` : ''}</span>
        <span>Sender {a.sender}{a.auth_result ? ` · ${a.auth_result}` : ''}</span>
        <Pill k={d.line_id ? 'ok' : 'warn'}>{d.line_id ? 'statement line found' : 'statement line not yet in'}</Pill></div>
      <p className="small">Nothing is posted on an alert alone: the AR team confirms the credit from the bank statement or online banking first (Decision Log 5.99zzz). The statement line is linked later by UTR + amount + account; without it in 2 working days the AR team is told in My work.</p>
      {d.credit_confirmed_at ? <div className="msg ok">Credit confirmed by {a.confirmed_by_name ?? '—'} on {fmtDT(d.credit_confirmed_at)}: {d.credit_confirm_how}</div>
        : prep && ['NEW', 'TO_PREPARE', 'RETURNED'].includes(d.status) && <div className="prow" style={{ gap: 8 }}>
          <input placeholder="Where you saw it (statement / net banking) and what you checked" value={how} onChange={e => setHow(e.target.value)} style={{ minWidth: 380 }} />
          <button className="btn primary" onClick={() => act(() => api(`/api/ar/items/${id}/confirm-credit`, { how }), 'Credit confirmed')}>Confirm the credit</button></div>}
      {d.returned_note && <div className="msg warn">{d.returned_note}</div>}
      {(prep || appr) && !['CANCELLED', 'REVERSAL', 'NOT_RECEIPT'].includes(d.status) && <ReasonAction label="Credit not received / returned" ask="What did the bank say?" onConfirm={n => act(() => api(`/api/ar/items/${id}/credit-returned`, { note: n }), 'Marked')} />}
    </div></>;
}

// ================================================================== v48h tracker row 55: the alerts read
export function ArAlerts({ me }: { me: Me }) {
  const [d, setD] = useState<any>({ rows: [] }); const [f, setF] = useState({ status: '', q: '' }); const [msg, setMsg] = useState<{ k: string; t: string } | null>(null);
  const [accounts, setAccounts] = useState<any[]>([]);
  const load = () => api(`/api/ar/alerts?status=${encodeURIComponent(f.status)}&q=${encodeURIComponent(f.q)}`).then(setD).catch(e => setMsg({ k: 'bad', t: msgOf(e) }));
  useEffect(() => { load(); api<any[]>('/api/ar/accounts').then(setAccounts).catch(() => {}); }, [f.status]);
  const prep = has(me, 'AR_TEAM');
  const SW: Record<string, string> = { TAKEN: 'Receipt item made', DUPLICATE: 'Same UTR already taken', NOT_READ: 'Not read', SENDER_REFUSED: 'Not a bank sender', AUTH_FAILED: 'Authentication failed', NO_ACCOUNT: 'Pick the account', NOT_CREDIT: 'Not a credit' };
  const cols: Col<any>[] = [
    { key: 'ref', label: 'Alert' }, { key: 'created_at', label: 'Read', render: r => fmtDT(r.created_at) }, { key: 'bank_code', label: 'Bank' }, { key: 'account_mask', label: 'Account (alert)' },
    { key: 'account_num', label: 'Account' }, { key: 'credit_date', label: 'Credited', date: true }, { key: 'amount', label: 'Amount', num: true, total: true, render: r => amt(r.amount, r.currency) },
    { key: 'mode', label: 'Mode' }, { key: 'utr', label: 'UTR' }, { key: 'payer', label: 'Payer' },
    { key: 'status', label: 'Result', render: r => <Pill k={r.status === 'TAKEN' ? 'ok' : ['DUPLICATE', 'NOT_CREDIT'].includes(r.status) ? '' : 'bad'}>{SW[r.status] ?? r.status}</Pill> },
    { key: 'item_ref', label: 'Receipt item', render: r => r.item_ref ? `${r.item_ref} · ${STW[r.item_status] ?? r.item_status}` : '—' },
    { key: 'note', label: 'Note' }, { key: 'auth_result', label: 'SPF / DKIM / DMARC' }, { key: 'sender', label: 'Sender' },
  ];
  return <>
    <h1>AR receipts › Bank credit alerts</h1>
    <p className="sub">Kotak and ICICI credit-alert e-mails read from the alert mailbox (tracker row 55). Each credit to one of our accounts becomes a receipt item (receipt number = UTR) that the AR team prepares after confirming the credit from the statement or online banking. Only the bank sender addresses in Masters › Settings › ar_alerts are taken.</p>
    {!d.enabled && <div className="msg info">The alert mailbox is not read on this server (Masters › Settings › ar_alerts.enabled). Saved alert e-mails can still be uploaded here.</div>}
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    <div className="prow" style={{ gap: 8, marginBottom: 8 }}>
      {prep && <label className="btn">Upload saved alert (.msg, .eml, .txt)<input type="file" hidden accept=".msg,.eml,.txt" onChange={async e => {
        const fl = e.target.files?.[0]; if (!fl) return; const u = await fileToUpload(fl);
        try { const r: any = await api('/api/ar/alerts/upload', { name: u.fileName, data: u.base64 }); setMsg({ k: r.status === 'TAKEN' ? 'ok' : 'warn', t: `${SW[r.status] ?? r.status}${r.note ? `: ${r.note}` : ''}` }); load(); } catch (er) { setMsg({ k: 'bad', t: msgOf(er) }); } }} /></label>}
      <Select value={String(f.status ?? '')} placeholder="All results" options={[...Object.entries(SW).map(([k, v]) => ({ value: String(k), label: String(v) }))]} onChange={v => setF({ ...f, status: v })} />
      <input placeholder="UTR, payer or alert" value={f.q} onChange={e => setF({ ...f, q: e.target.value })} onKeyDown={e => { if (e.key === 'Enter') load(); }} style={{ maxWidth: 260 }} />
      <RefreshButton onRefresh={load} />
    </div>
    <DataTable<any> id="ar.alerts" rows={d.rows} cols={[...cols, { key: 'pick', label: '', render: r => r.status === 'NO_ACCOUNT' && prep ? <span style={{ display: 'inline-block', minWidth: 240 }}><Select value="" placeholder="Pick the account"
      options={accounts.filter(a => a.active && a.bank_code === r.bank_code && String(a.account_num).endsWith(String(r.account_mask ?? '').replace(/\D/g, ''))).map(a => ({ value: String(a.id), label: `${a.account_num} · ${ouName(a.org_id)}` }))}
      onChange={async v => { if (!v) return; try { await api(`/api/ar/alerts/${r.id}/account`, { accountId: Number(v) }); setMsg({ k: 'ok', t: 'Receipt item made' }); load(); } catch (er) { setMsg({ k: 'bad', t: msgOf(er) }); } }} /></span> : null }]} title="Bank_credit_alerts" />
  </>;
}
