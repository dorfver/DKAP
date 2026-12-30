// v48h pages: employee expense reimbursement (replaces SAP Concur; design FINALIZED 28-Dec 22:21, Decision Log 5.99zzzk / 5.99zzzm):
// My expenses, Approvals, All claims (AP Finance audit and Oracle), Travel requests / Travel Desk, Advances, GST credit, Employee file and
// sign-ins. Same page standard as the AP portal: common table, ₹ and date format, one page per document with Back.
import { useEffect, useState } from 'react';
import { api, has, ouName, todayIst, type Me } from '../api';
import { Lov } from '../components/Lov';
import { DataTable, type Col } from '../components/DataTable';
import { ConfirmAction, Field, FileButton, Pill, ReasonAction, RefreshButton, Select, fileToUpload, fmtD, fmtDT } from '../components/Ui';

const amt = (n?: number | null) => n == null ? '—' : `₹ ${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const msgOf = (e: any) => e?.message ?? String(e);
const CST: Record<string, [string, string]> = { OPEN: ['warn', 'Open – add bills'], SUBMITTED: ['', 'With the approvers'], RETURNED: ['bad', 'Sent back'], AUDIT: ['', 'AP Finance audit'], APPROVED: ['', 'Approved – to Oracle'],
  POSTING: ['', 'Going to Oracle'], IN_ORACLE: ['ok', 'In Oracle – to be paid'], PAID: ['ok', 'Paid'], ERROR: ['bad', 'Oracle refused'], REJECTED: ['bad', 'Rejected'], CANCELLED: ['', 'Cancelled'] };
const CP = ({ s }: { s: string }) => <Pill k={CST[s]?.[0]}>{CST[s]?.[1] ?? s}</Pill>;
const LV: Record<string, string> = { STOP: 'bad', HOD: 'warn', WARN: 'warn', INFO: '' };
const KIND: Record<string, string> = { MONTHLY: 'Monthly', INTERNATIONAL: 'International trip', MOBILE: 'Mobile handset', GOODS_SHIFTING: 'Goods shifting' };
type Msg = { k: string; t: string } | null;
function useAct(load: () => Promise<any>, setMsg: (m: Msg) => void) {
  return async (fn: () => Promise<any>, ok: string) => { try { const r = await fn(); setMsg({ k: 'ok', t: ok }); await load(); return r; } catch (e: any) {
    setMsg({ k: 'bad', t: e?.data?.problems ? `${msgOf(e)}: ${e.data.problems.map((p: any) => `${p.line ? `line ${p.line}: ` : ''}${p.message}`).join('; ')}` : msgOf(e) }); } };
}

// ================================================================== My expenses (employee)
export function MyExpenses({ me }: { me: Me }) {
  const [info, setInfo] = useState<any>(null); const [claims, setClaims] = useState<any[]>([]); const [bills, setBills] = useState<any[]>([]);
  const [open, setOpen] = useState<number | null>(null); const [msg, setMsg] = useState<Msg>(null); const [draft, setDraft] = useState<any>(null); const [busy, setBusy] = useState(false);
  const load = async () => { setInfo(await api('/api/exp/me')); setClaims(await api('/api/exp/claims').catch(() => [])); setBills(await api('/api/exp/receipts').catch(() => [])); };
  useEffect(() => { load().catch(e => setMsg({ k: 'bad', t: msgOf(e) })); }, []);
  const act = useAct(load, setMsg);
  if (open) return <ClaimPage id={open} me={me} back={() => { setOpen(null); load(); }} />;
  if (!info) return <div className="msg info">Loading…</div>;
  const e = info.employee;
  const upload = async (fl: File) => {
    setBusy(true);
    try { const u = await fileToUpload(fl); const r: any = await api('/api/exp/receipts', { name: u.fileName, data: u.base64 });
      setMsg({ k: 'ok', t: r.again ? 'This file was uploaded before' : r.bills?.length ? `${r.bills.length} bill(s) read – check each and add it` : 'Uploaded – fill in the bill details' });
      const b = r.bills?.[0] ?? {}; setDraft(fromBill(b, r.parts?.[0] ?? r.id)); await load();
    } catch (x) { setMsg({ k: 'bad', t: msgOf(x) }); } finally { setBusy(false); }
  };
  const cols: Col<any>[] = [{ key: 'ref', label: 'Claim' }, { key: 'kind', label: 'Kind', render: r => KIND[r.kind] }, { key: 'period', label: 'Month' }, { key: 'lines', label: 'Lines', num: true },
    { key: 'total', label: 'Claimed', num: true, render: r => amt(r.total) }, { key: 'approved_total', label: 'Approved', num: true, render: r => amt(r.approved_total) },
    { key: 'status', label: 'Status', render: r => <CP s={r.status} /> }, { key: 'paid_at', label: 'Paid on', date: true }, { key: 'utr', label: 'UTR' }];
  return <>
    <h1>Expenses › My expenses</h1>
    {!info.enabled && <div className="msg info">Expenses are not switched on yet on this server (Masters › Settings › expenses.enabled).</div>}
    {!e ? <div className="msg bad">{info.why}</div> : <>
      <div className="card"><div className="prow" style={{ gap: 24, flexWrap: 'wrap' }}>
        <span><b>{e.name}</b> ({e.code})</span><span>{e.unitName} · {e.department}</span><span>Grade <b>{e.grade ?? '—'}</b> → <b>{e.levelLabel ?? 'not in the grade map'}</b></span>
        {e.travelMode && <span>Travel <b>{e.travelMode}</b> · local <b>{e.localConveyance}</b></span>}
        {!e.limitsApply && e.claims && <Pill k="ok">At actuals – no limits</Pill>}{!e.claims && <Pill k="bad">No expense claims for this grade</Pill>}</div>
        {info.limits.length > 0 && <p className="small">Limits: {info.limits.filter((l: any) => l.amount != null).map((l: any) => `${l.kind.replace(/_/g, ' ').toLowerCase()} ${l.city_class !== 'ANY' ? `class ${l.city_class} ` : ''}${amt(l.amount)}`).join(' · ')}. Class A: Mumbai, Pune, Delhi / NCR, Chennai, Ahmedabad, Kolkata, Bangalore, Hyderabad. Hotel limits are the room rate without tax, per night.</p>}
        <p className="small">One claim a month, due by day {info.dueDay} of the next month. Bills of a month already submitted go into the next month's claim. Our GSTIN to give hotels: {info.ourGstins.map((g: any) => g.dk_gstin).join(', ') || '—'}.</p></div>
      {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
      {e.claims && <div className="prow" style={{ gap: 8, flexWrap: 'wrap' }}>
        <label className={`btn primary ${busy ? 'disabled' : ''}`}>{busy ? 'Reading…' : 'Upload a bill (PDF or photo)'}<input type="file" hidden accept=".pdf,.jpg,.jpeg,.png,.heic,.webp" disabled={busy} onChange={ev => { const f = ev.target.files?.[0]; if (f) upload(f); }} /></label>
        <button className="btn" onClick={() => setDraft(fromBill({}, null))}>Expense without a bill / mileage</button>
        <button className="btn ghost" onClick={() => act(async () => { const r: any = await api('/api/exp/claims/open', { kind: 'MOBILE' }); setOpen(r.id); }, 'Mobile handset claim')}>Mobile handset claim</button>
        <button className="btn ghost" onClick={() => act(async () => { const r: any = await api('/api/exp/claims/open', { kind: 'GOODS_SHIFTING' }); setOpen(r.id); }, 'Goods shifting claim')}>Goods shifting claim</button>
      </div>}
      {draft && <LineForm draft={draft} bills={bills} onCancel={() => setDraft(null)} onSave={async (b) => { const r: any = await act(() => api('/api/exp/lines', b), 'Added to the claim'); if (r) setDraft(null); }} />}
      {bills.filter(b => !b.used && !(b.read_result?.bills?.length > 1 && !b.parent_id)).length > 0 && <><h2>Bills not in a claim yet</h2>
        <table className="tbl"><tbody>{bills.filter(b => !b.used && !(b.read_result?.bills?.length > 1 && !b.parent_id)).map(b => { const x = b.read_result?.bills?.[0] ?? {}; return <tr key={b.id}>
          <td><a href={`/api/exp/receipts/${b.id}/file`} target="_blank" rel="noreferrer">{b.file_name}</a></td><td>{x.merchant ?? ''}</td><td>{x.date ? fmtD(x.date) : ''}</td><td>{x.total != null ? amt(x.total) : ''}</td>
          <td>{(x.flags ?? []).map((f: string) => <Pill key={f} k="warn">{f.toLowerCase()}</Pill>)}</td><td><button className="btn" onClick={() => setDraft(fromBill(x, b.id))}>Add as a line</button></td></tr>; })}</tbody></table></>}
      <h2>My claims</h2>
      <DataTable<any> id="exp.my" rows={claims} cols={cols} title="My_claims" onRow={r => setOpen(r.id)} tools={<RefreshButton onRefresh={load} />} />
    </>}
  </>;
}
const fromBill = (b: any, receiptId: number | null) => ({ type_code: b.type_guess && b.type_guess !== 'OTHER' ? b.type_guess : receiptId ? 'TAXI' : 'AUTO', expense_date: b.date ?? todayIst(), merchant: b.merchant ?? '',
  merchant_gstin: b.merchant_gstin ?? '', bill_number: b.bill_number ?? '', city: b.city ?? '', amount: b.total ?? '', taxable: b.taxable ?? '', cgst: b.cgst ?? '', sgst: b.sgst ?? '', igst: b.igst ?? '',
  dk_gstin: b.dk_gstin ?? '', nights: b.nights ?? '', receipt_id: receiptId, attendees: [], purpose: '' });

// ------------------------------------------------------------------ one expense line (add / change)
function LineForm({ draft, bills, onSave, onCancel, claimId }: { draft: any; bills: any[]; onSave: (b: any) => Promise<void>; onCancel: () => void; claimId?: number }) {
  const [v, setV] = useState<any>(draft); const [types, setTypes] = useState<any[]>([]);
  useEffect(() => { api<any[]>('/api/exp/types').then(setTypes).catch(() => {}); }, []);
  const t = types.find(x => x.code === v.type_code) ?? {};
  const set = (k: string, x: any) => setV({ ...v, [k]: x });
  const n = (x: any) => x === '' || x == null ? null : Number(x);
  const body = () => ({ ...v, claimId, amount: Number(v.amount || 0), taxable: n(v.taxable), cgst: n(v.cgst), sgst: n(v.sgst), igst: n(v.igst), nights: n(v.nights), days: n(v.days), km: n(v.km),
    receipt_id: v.receipt_id || null, payment_proof_receipt_id: v.payment_proof_receipt_id || null, merchant_gstin: v.merchant_gstin || null, dk_gstin: v.dk_gstin || null,
    attendees: (v.attendeesText ?? '').split(/[,\n]/).map((s: string) => s.trim()).filter(Boolean).map((name: string) => ({ name })).concat(v.attendees ?? []).slice(0, 50) });
  return <div className="card">
    <div className="filters">
      <Field label="Expense type" req><Select value={v.type_code} placeholder={null} options={types.map(x => ({ value: x.code, label: `${x.name} · ${x.grp}` }))} onChange={x => set('type_code', x)} /></Field>
      <Field label="Date" req><input type="date" value={v.expense_date} max={todayIst()} onChange={e => set('expense_date', e.target.value)} /></Field>
      <Field label="Amount ₹" req><input type="number" value={v.amount} onChange={e => set('amount', e.target.value)} /></Field>
      {/* v48k (review L10): India cities from Oracle's list (class A / B comes from it); typed only for a city outside India */}
      <Field label="City" hint={<label className="chk small" style={{ minHeight: 0, margin: 0 }}><input type="checkbox" checked={!!v.city_abroad} onChange={e => set('city_abroad', e.target.checked)} /> Outside India</label>}>
        {v.city_abroad ? <input value={v.city ?? ''} onChange={e => set('city', e.target.value)} placeholder="City, country" />
          : <Lov set="city_name" value={v.city || null} showCode={false} onPick={c => set('city', c ?? '')} />}</Field>
      <Field label="Merchant"><input value={v.merchant} onChange={e => set('merchant', e.target.value)} /></Field>
      <Field label="Bill number"><input value={v.bill_number} onChange={e => set('bill_number', e.target.value)} /></Field>
      <Field label="Purpose"><input value={v.purpose} onChange={e => set('purpose', e.target.value)} /></Field>
      {t.limit_kind === 'LODGING' && <Field label="Nights"><input type="number" value={v.nights} onChange={e => set('nights', e.target.value)} /></Field>}
      {['TRIP_ALLOWANCE', 'LAUNDRY'].includes(t.limit_kind) && <Field label={t.limit_kind === 'LAUNDRY' ? 'Trip days' : 'Days'}><input type="number" value={v.days ?? ''} onChange={e => set('days', e.target.value)} /></Field>}
      {t.limit_kind === 'MILEAGE' && <><Field label="Vehicle"><Select value={String(v.vehicle ?? '')} placeholder="Pick" options={[...(v.type_code === 'MILEAGE_CAR' ? ['CAR_PETROL', 'CAR_DIESEL', 'CAR_EV_CNG'] : ['BIKE_PETROL', 'BIKE_EV_CNG']).map((x) => ({ value: String(x), label: String(x.replace(/_/g, ' ').toLowerCase()) }))]} onChange={v => set('vehicle', v)} /></Field>
        <Field label="Km"><input type="number" value={v.km ?? ''} onChange={e => set('km', e.target.value)} /></Field><Field label="From"><input value={v.from_place ?? ''} onChange={e => set('from_place', e.target.value)} /></Field><Field label="To"><input value={v.to_place ?? ''} onChange={e => set('to_place', e.target.value)} /></Field></>}
      {t.gst_possible && <><Field label="Merchant GSTIN"><input value={v.merchant_gstin} onChange={e => set('merchant_gstin', e.target.value.toUpperCase())} /></Field>
        <Field label="Our GSTIN on the bill" hint="Dorf Ketal GSTINs (Masters › OU and location)"><Lov set="dk_gstin_all" value={v.dk_gstin || null} showCode onPick={c => set('dk_gstin', c ?? '')} /></Field>
        <Field label="Taxable"><input type="number" value={v.taxable} onChange={e => set('taxable', e.target.value)} /></Field><Field label="CGST"><input type="number" value={v.cgst} onChange={e => set('cgst', e.target.value)} /></Field>
        <Field label="SGST"><input type="number" value={v.sgst} onChange={e => set('sgst', e.target.value)} /></Field><Field label="IGST"><input type="number" value={v.igst} onChange={e => set('igst', e.target.value)} /></Field></>}
      {t.attendees && <Field label="Attendees (names, comma between)" full><input value={v.attendeesText ?? ''} onChange={e => set('attendeesText', e.target.value)} /></Field>}
      <Field label="Bill file"><Select value={String(v.receipt_id ?? '')} placeholder="No bill" options={[...bills.map((b) => ({ value: String(b.id), label: String(b.file_name) }))]} onChange={v => set('receipt_id', Number(v) || null)} /></Field>
      {!v.receipt_id && t.bill_rule === 'BILL' && <><Field label="No bill: payee"><input value={v.payee ?? ''} onChange={e => set('payee', e.target.value)} /></Field>
        <Field label="Payment proof file"><Select value={String(v.payment_proof_receipt_id ?? '')} placeholder="Pick" options={[...bills.map((b) => ({ value: String(b.id), label: String(b.file_name) }))]} onChange={v => set('payment_proof_receipt_id', Number(v) || null)} /></Field></>}
      {(!v.receipt_id) && <Field label={t.bill_rule === 'BILL' ? 'Reason there is no bill' : 'Declaration (what, where)'} full><input value={v.declaration ?? ''} onChange={e => { setV({ ...v, declaration: e.target.value, no_bill: t.bill_rule === 'BILL' }); }} /></Field>}
      <Field label="Personal (not reimbursed)"><input type="checkbox" checked={!!v.personal} onChange={e => set('personal', e.target.checked)} /></Field>
    </div>
    {t.rule === 'STOP' && <div className="msg bad">{t.name}: not reimbursed under the travel policy.</div>}
    {t.rule === 'HOD' && <div className="msg warn">{t.name}: the HOD approves.</div>}
    {t.special && <div className="msg info">{t.name} goes in a claim of its own (other approvers).</div>}
    <div className="prow" style={{ gap: 8 }}><button className="btn primary" onClick={() => onSave(body())}>Save</button><button className="btn ghost" onClick={onCancel}>Cancel</button></div>
  </div>;
}

// ------------------------------------------------------------------ one claim (employee, approvers, AP Finance)
export function ClaimPage({ id, me, back }: { id: number; me: Me; back: () => void }) {
  const [c, setC] = useState<any>(null); const [msg, setMsg] = useState<Msg>(null); const [edit, setEdit] = useState<any>(null); const [bills, setBills] = useState<any[]>([]);
  const [note, setNote] = useState(''); const [cuts, setCuts] = useState<number[]>([]);
  const load = async () => { setC(await api(`/api/exp/claims/${id}`)); };
  useEffect(() => { load().catch(e => setMsg({ k: 'bad', t: msgOf(e) })); if (has(me, 'EMPLOYEE')) api('/api/exp/receipts').then(setBills).catch(() => {}); }, [id]);
  const act = useAct(load, setMsg);
  if (!c) return <div className="msg info">Loading…</div>;
  const editable = c.mine && ['OPEN', 'RETURNED'].includes(c.status);
  const step = (c.chain ?? []).find((s: any) => s.status === 'PENDING');
  const hodStep = step && (step.step === 'HOD' || String(step.label).includes('and HOD'));
  return <>
    <div className="crumb"><button className="btn ghost sm" onClick={back}>← Back</button></div>
    <h1>{c.ref} · {KIND[c.kind]}{c.period ? ` ${c.period}` : ''} · {c.employee_name}</h1>
    <div className="card"><div className="prow" style={{ gap: 24, flexWrap: 'wrap' }}>
      <CP s={c.status} /><span>Claimed <b>{amt(c.total)}</b></span>{c.approved_total != null && <span>Approved <b>{amt(c.approved_total)}</b></span>}<span>{c.unit} · grade {c.grade_code} ({c.level})</span>
      {c.travel_ref && <span>Trip {c.travel_ref} to {c.to_city} {fmtD(c.travel_from)} – {fmtD(c.travel_to)}</span>}{c.invoice_num && c.status !== 'OPEN' && ['IN_ORACLE', 'PAID'].includes(c.status) && <span>Oracle invoice <b>{c.invoice_num}</b></span>}
      {c.paid_at && <span>Paid {fmtD(c.paid_at)}{c.utr ? ` · UTR ${c.utr}` : ''}</span>}</div>
      {c.late_note && <div className="msg warn">{c.late_note}</div>}{c.return_note && <div className="msg warn">Sent back: {c.return_note}</div>}{c.error && <div className="msg bad">{c.error}</div>}
      {(c.advance_hint ?? []).length > 0 && <div className="msg info">Open employee advance(s) for AP to apply on this invoice in the Invoice Workbench: {c.advance_hint.map((a: any) => `${a.ref} ${amt(a.amount)} (prepayment ${a.prepayment})`).join(', ')}.</div>}
      {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
      {(c.chain ?? []).length > 0 && <p className="small">Route: {c.chain.map((s: any) => `${s.label}${s.name && s.name !== '—' ? ` (${s.name})` : ''} ${s.status === 'APPROVED' ? `✓ ${s.byName ?? ''} ${fmtDT(s.at)}` : s.status === 'PENDING' ? '← now' : s.status === 'SKIPPED' ? '(skipped)' : ''}`).join(' → ')}</p>}
    </div>
    <h2>Lines</h2>
    <DataTable<any> id="exp.claim.lines" rows={c.lines} title={`Claim_${c.ref ?? id}_lines`} rowKey={l => String(l.id)} empty="No lines yet – add a line or upload bills." cols={[
      { key: 'line_no', label: '#', num: true }, { key: 'expense_date', label: 'Date', date: true }, { key: 'type_name', label: 'Type' },
      { key: 'merchant', label: 'Merchant / purpose', value: l => [l.merchant, l.bill_number, l.purpose].filter(Boolean).join(' · '),
        render: l => <>{l.merchant ?? ''}{l.bill_number ? ` · ${l.bill_number}` : ''}{l.purpose ? <div className="small">{l.purpose}</div> : null}{l.declaration ? <div className="small">Declared: {l.declaration}</div> : null}</> },
      { key: 'city', label: 'City', value: l => `${l.city ?? ''}${l.city_class ? ` (${l.city_class})` : ''}` },
      { key: 'amount_inr', label: 'Amount', num: true, total: true, render: l => amt(l.amount_inr) }, { key: 'limit_amount', label: 'Limit', num: true, render: l => l.limit_amount != null ? amt(l.limit_amount) : '' },
      { key: 'allowed_amount', label: 'Paid', num: true, total: true, render: l => amt(l.allowed_amount) },
      { key: 'checks', label: 'Checks', value: l => (l.checks ?? []).map((x: any) => `${x.level} ${x.message}`).join('; '),
        render: l => <>{(l.checks ?? []).map((x: any, i: number) => <div key={i}><Pill k={LV[x.level]}>{x.level}</Pill> <span className="small">{x.message}</span></div>)}{l.gst_status !== 'NA' && <div className="small">GST: {l.gst_status.toLowerCase()}</div>}</> },
      { key: 'receipt_id', label: 'Bill', noFilter: true, render: l => l.receipt_id ? <a href={`/api/exp/receipts/${l.receipt_id}/file`} target="_blank" rel="noreferrer">view</a> : l.no_bill ? 'no bill' : '' },
      ...(hodStep && c.mayAct ? [{ key: 'cut', label: 'Exception not approved', noFilter: true, render: (l: any) => l.hod_needed ? <input type="checkbox" checked={cuts.includes(l.id)} onChange={e => setCuts(e.target.checked ? [...cuts, l.id] : cuts.filter(x => x !== l.id))} title="Paid only up to the limit" /> : null }] : []),
      { key: 'act', label: '', noFilter: true, render: l => editable ? <span className="prow" style={{ gap: 4 }}><button className="btn ghost sm" onClick={() => setEdit({ ...l, attendeesText: (l.attendees ?? []).map((a: any) => a.name).join(', '), attendees: [] })}>Change</button>
        <ConfirmAction className="btn ghost sm" label="Remove" question={`Remove line ${l.line_no}?`} yesLabel="Remove" onConfirm={() => act(() => api(`/api/exp/claims/${id}/lines/${l.id}`, undefined, 'DELETE'), 'Removed')} /></span> : null }]} />
    {edit && <LineForm draft={edit} bills={bills} claimId={id} onCancel={() => setEdit(null)} onSave={async b => { const r = await act(() => edit.id ? api(`/api/exp/claims/${id}/lines/${edit.id}`, b, 'PUT') : api('/api/exp/lines', b), 'Saved'); if (r) setEdit(null); }} />}
    <div className="prow" style={{ gap: 8, marginTop: 8 }}>
      {editable && <button className="btn" onClick={() => setEdit({ ...fromBill({}, null), claimId: id })}>Add a line</button>}
      {editable && <button className="btn primary" onClick={() => act(() => api(`/api/exp/claims/${id}/submit`, {}), 'Submitted to your reporting manager')}>Submit</button>}
      {c.mine && c.status === 'SUBMITTED' && !(c.chain ?? []).some((s: any) => s.status === 'APPROVED') && <button className="btn ghost" onClick={() => act(() => api(`/api/exp/claims/${id}/recall`, {}), 'Recalled')}>Recall</button>}
      {c.mayAct && <><button className="btn primary" onClick={() => act(() => api(`/api/exp/claims/${id}/decide`, { action: 'APPROVE', note, hodCuts: cuts }), step?.step === 'AUDIT' ? 'Audited – goes to Oracle' : 'Approved')}>{step?.step === 'AUDIT' ? 'Audit OK' : 'Approve'}</button>
        <input placeholder="Note with the approval (optional)" value={note} onChange={e => setNote(e.target.value)} style={{ maxWidth: 320 }} />
        <ReasonAction className="btn" label="Send back" ask="What the employee must correct" onConfirm={n => act(() => api(`/api/exp/claims/${id}/decide`, { action: 'RETURN', note: n }), 'Sent back to the employee')} />
        <ReasonAction label="Reject" ask="Reason for the rejection" confirmLabel="Reject the claim" onConfirm={n => act(() => api(`/api/exp/claims/${id}/decide`, { action: 'REJECT', note: n }), 'Rejected')} /></>}
      {!c.mayAct && c.mayActWhy && ['SUBMITTED', 'AUDIT'].includes(c.status) && !c.mine && <span className="small">{c.mayActWhy}</span>}
      {c.status === 'ERROR' && has(me, 'AP_FINANCE') && <button className="btn" onClick={() => act(() => api(`/api/exp/claims/${id}/retry`, {}), 'Sent again')}>Retry Oracle</button>}
    </div>
    <h2>History</h2>
    <DataTable<any> id="exp.claim.log" rows={c.log} title={`Claim_${c.ref ?? id}_history`} cols={[{ key: 'at', label: 'When', render: g => fmtDT(g.at) }, { key: 'step', label: 'Step' }, { key: 'status', label: 'Result' }, { key: 'by', label: 'By' }, { key: 'message', label: 'Message' }]} />
  </>;
}

// ================================================================== Approvals
export function ExpApprovals({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [open, setOpen] = useState<number | null>(null);
  const load = () => api<any[]>('/api/exp/approvals').then(setRows);
  useEffect(() => { load().catch(() => {}); }, []);
  if (open) return <ClaimPage id={open} me={me} back={() => { setOpen(null); load(); }} />;
  return <><h1>Expenses › Claims to approve</h1>
    <p className="sub">Claims of the people who report to you, claims with exceptions for you as HOD, and – for AP Finance – claims to audit. You never see your own claim here.</p>
    <DataTable<any> id="exp.appr" rows={rows} title="Claims_to_approve" onRow={r => setOpen(r.id)} tools={<RefreshButton onRefresh={load} />} cols={[{ key: 'ref', label: 'Claim' }, { key: 'employee', label: 'Employee' },
      { key: 'department', label: 'Department' }, { key: 'unit', label: 'Unit' }, { key: 'kind', label: 'Kind', render: r => KIND[r.kind] }, { key: 'period', label: 'Month' },
      { key: 'total', label: 'Amount', num: true, total: true, render: r => amt(r.total) }, { key: 'exceptions', label: 'Exceptions', num: true }, { key: 'step', label: 'Your step' },
      { key: 'submitted_at', label: 'Submitted', render: r => fmtDT(r.submitted_at) }, { key: 'late_note', label: 'Late' }]} /></>;
}

// ================================================================== All claims (AP Finance and Finance)
export function ExpAll({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [open, setOpen] = useState<number | null>(null); const [st, setSt] = useState('AUDIT,ERROR,POSTING,IN_ORACLE'); const [q, setQ] = useState('');
  const load = () => api<any[]>(`/api/exp/all?status=${encodeURIComponent(st)}&q=${encodeURIComponent(q)}`).then(setRows);
  useEffect(() => { load().catch(() => {}); }, [st]);
  if (open) return <ClaimPage id={open} me={me} back={() => { setOpen(null); load(); }} />;
  return <><h1>Expenses › All claims</h1>
    <div className="prow" style={{ gap: 8 }}><Select value={String(st ?? '')} placeholder="All" options={[{ value: 'AUDIT,ERROR,POSTING,IN_ORACLE', label: `Open for AP` }, ...Object.entries(CST).map(([k, v]) => ({ value: String(k), label: String(v[1]) }))]} onChange={v => setSt(v)} /><input placeholder="Claim, employee name or code" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') load(); }} /></div>
    <DataTable<any> id="exp.all" rows={rows} title="Expense_claims" onRow={r => setOpen(r.id)} tools={<RefreshButton onRefresh={load} />} cols={[{ key: 'ref', label: 'Claim' }, { key: 'code', label: 'Code' },
      { key: 'name', label: 'Employee' }, { key: 'unit', label: 'Unit' }, { key: 'kind', label: 'Kind', render: r => KIND[r.kind] }, { key: 'period', label: 'Month' },
      { key: 'total', label: 'Claimed', num: true, total: true, render: r => amt(r.total) }, { key: 'approved_total', label: 'Approved', num: true, total: true, render: r => amt(r.approved_total) },
      { key: 'status', label: 'Status', render: r => <CP s={r.status} /> }, { key: 'pending_with', label: 'With' }, { key: 'error', label: 'Oracle message' },
      { key: 'advance_hint', label: 'Advance to apply', render: r => (r.advance_hint ?? []).map((a: any) => a.ref).join(', ') }, { key: 'paid_at', label: 'Paid', date: true }, { key: 'utr', label: 'UTR' }]} /></>;
}

// ================================================================== Travel requests and Travel Desk
export function ExpTravel({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [msg, setMsg] = useState<Msg>(null); const [form, setForm] = useState<any>(null); const [bk, setBk] = useState<any>(null);
  const load = () => api<any[]>('/api/exp/travel').then(setRows);
  useEffect(() => { load().catch(() => {}); }, []);
  const act = useAct(load, setMsg);
  const desk = has(me, 'TRAVEL_DESK');
  return <><h1>Expenses › Travel requests</h1>
    <p className="sub">Plan the trip before you travel (P9): your reporting manager approves a domestic trip, the HOD an international one with its budget. The Travel Desk books tickets and hotels against approved requests; an international claim is opened from its approved request.</p>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    {has(me, 'EMPLOYEE') && !form && <button className="btn primary" onClick={() => setForm({ kind: 'DOMESTIC', from_date: todayIst(1), to_date: todayIst(2), purpose: '', from_city: '', to_city: '', services: [] })}>New travel request</button>}
    {form && <div className="card"><div className="filters">
      <Field label="Kind"><Select value={String(form.kind ?? '')} placeholder={null} options={[{ value: 'DOMESTIC', label: `Domestic` }, { value: 'INTERNATIONAL', label: `International` }]} onChange={v => setForm({ ...form, kind: v })} /></Field>
      <Field label="From"><input type="date" value={form.from_date} onChange={e => setForm({ ...form, from_date: e.target.value })} /></Field><Field label="To"><input type="date" value={form.to_date} onChange={e => setForm({ ...form, to_date: e.target.value })} /></Field>
      <Field label="From city"><Lov set="city_name" value={form.from_city || null} showCode={false} onPick={c => setForm({ ...form, from_city: c ?? '' })} /></Field>
      <Field label="To city">{form.kind === 'INTERNATIONAL' ? <input value={form.to_city} placeholder="City abroad" onChange={e => setForm({ ...form, to_city: e.target.value })} />
        : <Lov set="city_name" value={form.to_city || null} showCode={false} onPick={c => setForm({ ...form, to_city: c ?? '' })} />}</Field>
      {form.kind === 'INTERNATIONAL' && <><Field label="Country"><input value={form.country ?? ''} onChange={e => setForm({ ...form, country: e.target.value })} /></Field><Field label="Budget ₹"><input type="number" value={form.budget ?? ''} onChange={e => setForm({ ...form, budget: Number(e.target.value) })} /></Field></>}
      <Field label="Purpose" full><input value={form.purpose} onChange={e => setForm({ ...form, purpose: e.target.value })} /></Field>
      <Field label="Why in person (not a video call)" full><input value={form.why_in_person ?? ''} onChange={e => setForm({ ...form, why_in_person: e.target.value })} /></Field>
      <Field label="Travel Desk to book">{['FLIGHT', 'TRAIN', 'HOTEL', 'CAR'].map(s => <label key={s} className="small" style={{ marginRight: 8 }}><input type="checkbox" checked={form.services.includes(s)} onChange={e => setForm({ ...form, services: e.target.checked ? [...form.services, s] : form.services.filter((x: string) => x !== s) })} /> {s.toLowerCase()}</label>)}</Field>
    </div><div className="prow" style={{ gap: 8 }}><button className="btn primary" onClick={async () => { const r = await act(() => api('/api/exp/travel', form), 'Sent for approval'); if (r) setForm(null); }}>Submit</button><button className="btn ghost" onClick={() => setForm(null)}>Cancel</button></div></div>}
    {bk && <div className="card"><b>Booking for {bk.ref}</b><div className="filters">
      <Field label="Kind"><Select value={String(bk.kind ?? '')} placeholder={null} options={[...['FLIGHT', 'TRAIN', 'HOTEL', 'CAR'].map((s) => ({ value: String(s), label: String(s) }))]} onChange={v => setBk({ ...bk, kind: v })} /></Field>
      <Field label="Reference / PNR"><input value={bk.reference} onChange={e => setBk({ ...bk, reference: e.target.value })} /></Field><Field label="Vendor"><input value={bk.vendor} onChange={e => setBk({ ...bk, vendor: e.target.value })} /></Field>
      <Field label="Cost ₹"><input type="number" value={bk.cost} onChange={e => setBk({ ...bk, cost: e.target.value })} /></Field></div>
      <div className="prow" style={{ gap: 8 }}><button className="btn primary" onClick={async () => { const r = await act(() => api(`/api/exp/travel/${bk.id}/book`, { ...bk, cost: Number(bk.cost) }), 'Booking recorded'); if (r) setBk(null); }}>Save booking</button><button className="btn ghost" onClick={() => setBk(null)}>Cancel</button></div></div>}
    <DataTable<any> id="exp.travel" rows={rows} title="Travel_requests" tools={<RefreshButton onRefresh={load} />} cols={[{ key: 'ref', label: 'Request' }, { key: 'employee_name', label: 'Employee' },
      { key: 'kind', label: 'Kind' }, { key: 'to_city', label: 'To' }, { key: 'from_date', label: 'From', date: true }, { key: 'to_date', label: 'To date', date: true }, { key: 'purpose', label: 'Purpose' },
      { key: 'entitlement', label: 'Entitlement', render: r => r.entitlement ? `${r.entitlement.travelMode ?? 'at actuals'}${r.entitlement.hotel ? ` · hotel ${r.entitlement.hotel}` : ''}` : '' },
      { key: 'budget', label: 'Budget', num: true, render: r => r.budget != null ? amt(r.budget) : '' }, { key: 'approver_name', label: 'Approver' }, { key: 'status', label: 'Status' },
      { key: 'bookings', label: 'Bookings', render: r => (r.bookings ?? []).map((b: any) => `${b.kind} ${b.reference} ${amt(b.cost)}`).join('; ') },
      { key: 'act', label: '', render: r => <>{r.toApprove && <><button className="btn" onClick={() => act(() => api(`/api/exp/travel/${r.id}/decide`, { ok: true }), 'Approved')}>Approve</button>
        <ReasonAction label="Reject" ask="Reason for the rejection" onConfirm={n => act(() => api(`/api/exp/travel/${r.id}/decide`, { ok: false, note: n }), 'Rejected')} /></>}
        {desk && ['APPROVED', 'BOOKED'].includes(r.status) && !r.mine && <button className="btn ghost" onClick={() => setBk({ id: r.id, ref: r.ref, kind: (r.services ?? [])[0] ?? 'HOTEL', reference: '', vendor: '', cost: '' })}>Book</button>}
        {r.mine && r.kind === 'INTERNATIONAL' && ['APPROVED', 'BOOKED'].includes(r.status) && <button className="btn ghost" onClick={() => act(() => api('/api/exp/claims/open', { kind: 'INTERNATIONAL', travelId: r.id }), 'International claim opened – see My expenses')}>Open the trip claim</button>}</> }]} /></>;
}

// ================================================================== Advances (436201)
export function ExpAdvances({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [msg, setMsg] = useState<Msg>(null); const [form, setForm] = useState<any>(null);
  const load = () => api<any[]>('/api/exp/advances').then(setRows);
  useEffect(() => { load().catch(() => {}); }, []);
  const act = useAct(load, setMsg);
  return <><h1>Expenses › Advances</h1>
    <p className="sub">Travel advances and rotating advances to employees (account 436201, P15). The HOD approves; AP Finance sends the advance to Oracle as a prepayment on the employee's supplier. The claim goes to Oracle in full and AP applies the open travel advance in the Invoice Workbench (5.99zzzl). No second advance while one is open.</p>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    {has(me, 'EMPLOYEE') && !form && <button className="btn primary" onClick={() => setForm({ kind: 'TRAVEL', amount: '', purpose: '' })}>Ask for an advance</button>}
    {form && <div className="card"><div className="filters"><Field label="Kind"><Select value={String(form.kind ?? '')} placeholder={null} options={[{ value: 'TRAVEL', label: `Travel` }, { value: 'ROTATING', label: `Rotating (kept open)` }]} onChange={v => setForm({ ...form, kind: v })} /></Field>
      <Field label="Amount ₹"><input type="number" value={form.amount} onChange={e => setForm({ ...form, amount: e.target.value })} /></Field><Field label="Purpose" full><input value={form.purpose} onChange={e => setForm({ ...form, purpose: e.target.value })} /></Field></div>
      <div className="prow" style={{ gap: 8 }}><button className="btn primary" onClick={async () => { const r = await act(() => api('/api/exp/advances', { ...form, amount: Number(form.amount) }), 'Sent to your HOD'); if (r) setForm(null); }}>Submit</button><button className="btn ghost" onClick={() => setForm(null)}>Cancel</button></div></div>}
    <DataTable<any> id="exp.adv" rows={rows} title="Employee_advances" tools={<RefreshButton onRefresh={load} />} cols={[{ key: 'ref', label: 'Advance' }, { key: 'employee_name', label: 'Employee' }, { key: 'unit', label: 'Unit' },
      { key: 'kind', label: 'Kind' }, { key: 'amount', label: 'Amount', num: true, total: true, render: r => amt(r.amount) }, { key: 'purpose', label: 'Purpose' }, { key: 'hod_name', label: 'HOD' },
      { key: 'status', label: 'Status' }, { key: 'error', label: 'Oracle message' },
      { key: 'act', label: '', render: r => <>{r.toDecide && <><button className="btn" onClick={() => act(() => api(`/api/exp/advances/${r.id}/decide`, { ok: true }), 'Approved')}>Approve</button>
        <ReasonAction label="Reject" ask="Reason for the rejection" onConfirm={n => act(() => api(`/api/exp/advances/${r.id}/decide`, { ok: false, note: n }), 'Rejected')} /></>}
        {r.status === 'HOD_APPROVED' && has(me, 'AP_FINANCE') && !r.mine && <button className="btn" onClick={() => act(() => api(`/api/exp/advances/${r.id}/release`, {}), 'Sent to Oracle')}>Send to Oracle</button>}
        {r.status === 'ERROR' && has(me, 'AP_FINANCE') && <button className="btn ghost" onClick={() => act(() => api(`/api/exp/advances/${r.id}/retry`, {}), 'Sent again')}>Retry</button>}</> }]} /></>;
}

// ================================================================== GST credit (stage 4; tax team review open)
export function ExpGst({ me }: { me: Me }) {
  const [d, setD] = useState<any>({ counts: [], batches: [], ready: [] }); const [msg, setMsg] = useState<Msg>(null); const [period, setPeriod] = useState(todayIst().slice(0, 7)); const [gl, setGl] = useState(todayIst());
  const load = () => api('/api/exp/gst').then(setD);
  useEffect(() => { load().catch(e => setMsg({ k: 'bad', t: msgOf(e) })); }, []);
  const act = useAct(load, setMsg);
  return <><h1>Expenses › GST credit on employee claims</h1>
    <p className="sub">Bills with our GSTIN are matched with the uploaded GSTR-2B (merchant GSTIN, our GSTIN, bill number, GST). Each month AP Finance prepares the list of matched bills whose claim is in Oracle, the Tax team approves it, and the portal makes one GL journal per unit (Dr input GST, Cr the expense account). The list goes to the GSTR-3B working. Method agreed 17-Dec (G4) – Tax team review open.</p>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    <div className="tiles">{d.counts.map((c: any) => <div key={c.gst_status} className="tile"><span className="small">{c.gst_status.toLowerCase()}</span><b>{c.n}</b><span className="small">{amt(c.gst)}</span></div>)}</div>
    <div className="prow" style={{ gap: 8 }}>
      <button className="btn ghost" onClick={() => act(() => api('/api/exp/gst/match', {}), 'Matched with GSTR-2B')}>Match with GSTR-2B now</button>
      {has(me, 'AP_FINANCE') && <><input type="month" value={period} onChange={e => setPeriod(e.target.value)} /><button className="btn primary" onClick={() => act(() => api('/api/exp/gst/batches', { period }), 'List prepared – the Tax team approves')}>Prepare the list ({d.ready.length} bills)</button></>}
    </div>
    <h2>Lists</h2>
    <DataTable<any> id="exp.gst.lists" rows={d.batches} title="Expense_GST_lists" empty="No list yet." cols={[
      { key: 'ref', label: 'List' }, { key: 'period', label: 'Month' }, { key: 'lines', label: 'Bills', num: true }, { key: 'total_gst', label: 'GST', num: true, total: true, render: b => amt(b.total_gst) },
      { key: 'status', label: 'Status', render: b => <>{b.status}{b.error ? <div className="small">{b.error}</div> : null}</> }, { key: 'prepared_by_name', label: 'Prepared' }, { key: 'approved_by_name', label: 'Approved' },
      { key: 'journals', label: 'Journals', value: b => (b.journals ?? []).map((j: any) => `${ouName(j.orgId)}: ${j.requestId ? `request ${j.requestId}` : j.message}`).join('; ') },
      { key: 'id', label: '', noFilter: true, render: b => <span className="prow" style={{ gap: 6 }}><a className="btn ghost sm" href={`/api/exp/gst/batches/${b.id}/xlsx`}>Excel</a>
        {b.status === 'PREPARED' && has(me, 'GST_TAX') && <><button className="btn sm" onClick={() => act(() => api(`/api/exp/gst/batches/${b.id}/decide`, { ok: true }), 'Approved')}>Approve</button>
          <ReasonAction className="btn ghost sm" label="Reject" ask="Reason for the rejection" onConfirm={n => act(() => api(`/api/exp/gst/batches/${b.id}/decide`, { ok: false, note: n }), 'Rejected')} /></>}
        {['APPROVED', 'ERROR'].includes(b.status) && has(me, 'AP_FINANCE') && <><input type="date" value={gl} onChange={e => setGl(e.target.value)} aria-label="GL date" /><button className="btn sm" onClick={() => act(() => api(`/api/exp/gst/batches/${b.id}/journal`, { glDate: gl }), 'Journals sent to GL')}>Send journals</button></>}</span> }]} />
    <h2>Matched, waiting for the list</h2>
    <DataTable<any> id="exp.gst.ready" rows={d.ready} title="GST_credit_ready" cols={[{ key: 'claim_ref', label: 'Claim' }, { key: 'unit', label: 'Unit' }, { key: 'employee_name', label: 'Employee' }, { key: 'expense_date', label: 'Bill date', date: true },
      { key: 'merchant', label: 'Merchant' }, { key: 'merchant_gstin', label: 'Merchant GSTIN' }, { key: 'bill_number', label: 'Bill' }, { key: 'doc_2b', label: '2B document' }, { key: 'period_2b', label: '2B period' },
      { key: 'gst_amount', label: 'Credit', num: true, total: true, render: r => amt(r.gst_amount) }]} /></>;
}

// ================================================================== Employee file and sign-ins (stage 1)
export function ExpEmployees({ me }: { me: Me }) {
  const [loads, setLoads] = useState<any[]>([]); const [cand, setCand] = useState<any>(null); const [batches, setBatches] = useState<any[]>([]); const [msg, setMsg] = useState<Msg>(null); const [pick, setPick] = useState<string[]>([]);
  const [batch, setBatch] = useState<number | null>(null);
  const load = async () => { setLoads(await api('/api/exp/employees/loads').catch(() => [])); if (has(me, 'ADMIN')) { setCand(await api('/api/exp/logins/candidates').catch(() => null)); setBatches(await api('/api/exp/logins').catch(() => [])); } };
  useEffect(() => { load(); }, []);
  const act = useAct(load, setMsg);
  if (batch) return <LoginBatch id={batch} me={me} back={() => { setBatch(null); load(); }} />;
  const pendingLoad = loads.some(l => l.status === 'PENDING');
  return <><h1>Expenses › Employee file and sign-ins</h1>
    <p className="sub">The HR employee file (layout of Employee Master v2: EMPLOYEE CODE … Email ID, EmpStatus, MobileNo, Grade_Code) is read with a report of what HR must fix. A second person approves and only then the employee master changes: new employees added, changes applied, leavers ended (their Expenses sign-in ends). Personal e-mail addresses are used for the sign-in code (E3).</p>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    {has(me, 'EXP_ADMIN') && <FileButton className="btn primary" label="Upload the HR employee file (.xlsx)" accept=".xlsx" onFile={async fl => { const u = await fileToUpload(fl);
      await act(() => api('/api/exp/employees/upload', { name: u.fileName, data: u.base64 }), 'Read – a second person approves the load'); }} />}
    <h2>Loads</h2>
    <DataTable<any> id="exp.loads" rows={loads} title="Employee_file_loads" empty="No employee file loaded yet." cols={[
      { key: 'ref', label: 'Load' }, { key: 'file_name', label: 'File' },
      { key: 'rows', label: 'Rows / active / left', value: l => `${l.report?.rows ?? ''} / ${l.report?.active ?? ''} / ${l.report?.leavers ?? ''}` },
      { key: 'fix', label: 'For HR to fix', value: l => `e-mail ${l.report?.email?.missing?.length ?? 0} · mobile ${l.report?.mobile?.length ?? 0} · manager ${l.report?.manager?.length ?? 0} · grade ${l.report?.grade?.length ?? 0}` },
      { key: 'status', label: 'Status', render: l => <><Pill k={l.status === 'APPROVED' ? 'ok' : l.status === 'PENDING' ? 'warn' : 'bad'}>{l.status === 'PENDING' ? 'Waits for approval' : l.status.toLowerCase()}</Pill>
        {l.applied ? <div className="small">added {l.applied.added}, changed {l.applied.changed}, ended {l.applied.ended}</div> : null}</> },
      { key: 'uploaded_by_name', label: 'By', value: l => `${l.uploaded_by_name ?? ''}${l.decided_by_name ? ` → ${l.decided_by_name}` : ''}` },
      { key: 'id', label: '', noFilter: true, render: l => <span className="prow" style={{ gap: 6 }}><a className="btn ghost sm" href={`/api/exp/employees/loads/${l.id}/report.xlsx`}>Report</a>
        {l.status === 'PENDING' && has(me, 'EXP_ADMIN') && l.uploaded_by !== me.id && <><button className="btn sm" onClick={() => act(() => api(`/api/exp/employees/loads/${l.id}/decide`, { ok: true }), 'Employee master updated')}>Approve</button>
          <ReasonAction className="btn ghost sm" label="Reject" ask="Reason for the rejection (HR is told)" onConfirm={n => act(() => api(`/api/exp/employees/loads/${l.id}/decide`, { ok: false, note: n }), 'Rejected')} /></>}</span> }]} />
    {has(me, 'ADMIN') && cand && <><h2>Expenses sign-ins</h2>
      {pendingLoad && <div className="msg warn">An employee file load waits for approval. The list below is from the employee master as it is now; sign-ins for new or changed employees become available after the load is approved.</div>}
      <p className="small">{cand.ready.length} employee(s) ready, {cand.blocked.length} blocked (no usable e-mail, grade not mapped, e-mail used by another login). L0 gets no Expenses sign-in. A second Admin opens the batch, checks the list and approves it; new logins get the set-password e-mail.</p>
      <div className="prow" style={{ gap: 8 }}><button className="btn ghost" onClick={() => setPick(cand.ready.map((r: any) => r.code))}>Pick all ready</button>
        <button className="btn primary" disabled={!pick.length} onClick={() => act(() => api('/api/exp/logins', { codes: pick }), 'Batch waits for a second Admin')}>Ask for {pick.length} sign-in(s)</button></div>
      <h3>Batches</h3>
      <DataTable<any> id="exp.login.batches" rows={batches} title="Sign_in_batches" empty="No batch yet." onRow={b => setBatch(b.id)} cols={[
        { key: 'id', label: 'Batch', render: b => `#${b.id}` }, { key: 'n', label: 'Employees', num: true },
        { key: 'status', label: 'Status', render: b => <Pill k={b.status === 'APPROVED' ? 'ok' : b.status === 'PENDING' ? 'warn' : 'bad'}>{b.status === 'PENDING' ? (b.requested_by !== me.id ? 'Open to check and approve' : 'Waits for a second Admin') : b.status.toLowerCase()}</Pill> },
        { key: 'requested_by_name', label: 'Asked by' }, { key: 'requested_at', label: 'Asked on', render: b => fmtDT(b.requested_at) },
        { key: 'decided_by_name', label: 'Decided by' }, { key: 'result', label: 'Result', value: b => b.result ? `created ${b.result.created ?? 0} · role added ${b.result.roleAdded ?? 0} · skipped ${(b.result.skipped ?? []).length}` : '' }]} />
      <h3>Employees</h3>
      <DataTable<any> id="exp.logins" rows={[...cand.ready, ...cand.blocked]} title="Expenses_sign_ins" cols={[{ key: 'pick', label: '', render: r => !r.why && <input type="checkbox" checked={pick.includes(r.code)} onChange={e => setPick(e.target.checked ? [...pick, r.code] : pick.filter(x => x !== r.code))} /> },
        { key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'unit', label: 'Unit' }, { key: 'grade', label: 'Grade' }, { key: 'level', label: 'Level' }, { key: 'email', label: 'E-mail' },
        { key: 'userId', label: 'Has a login', render: r => r.userId ? 'yes – role added' : 'new login' }, { key: 'why', label: 'Blocked because' }]} /></>}
  </>;
}


/** v48k (review S1): a sign-in batch opens as a list – who gets a new login, who gets the Employee role on an existing login, who is skipped
 *  and why – and the second Admin approves or rejects it on this page (reason on the page). */
function LoginBatch({ id, me, back }: { id: number; me: Me; back: () => void }) {
  const [d, setD] = useState<any>(null); const [msg, setMsg] = useState<Msg>(null);
  const load = () => api(`/api/exp/logins/${id}`).then(setD).catch(e => setMsg({ k: 'bad', t: e.message }));
  useEffect(() => { load(); }, [id]);
  const decide = async (ok: boolean, note = '') => { try { await api(`/api/exp/logins/${id}/decide`, { ok, note }); back(); } catch (e: any) { setMsg({ k: 'bad', t: e.message }); } };
  return <>
    <div className="crumb"><button className="btn ghost sm" onClick={back}>← Back</button></div>
    <h1>Expenses sign-ins › Batch #{id}</h1>
    {msg && <div className={`msg ${msg.k}`}>{msg.t}</div>}
    {!d ? <div className="msg info">Loading…</div> : <>
      <div className="card"><div className="prow" style={{ gap: 24, flexWrap: 'wrap' }}>
        <span>Asked by <b>{d.requestedByName}</b> {fmtDT(d.requestedAt)}</span><span>Employees <b>{d.counts.total}</b></span>
        <span>New logins <b>{d.counts.newLogins}</b></span><span>Role added to an existing login <b>{d.counts.roleAdded}</b></span><span>Skipped <b>{d.counts.skipped}</b></span>
        <Pill k={d.status === 'APPROVED' ? 'ok' : d.status === 'PENDING' ? 'warn' : 'bad'}>{d.status.toLowerCase()}</Pill></div>
        {d.decidedByName && <p className="small">Decided by {d.decidedByName} {fmtDT(d.decidedAt)}{d.note ? ` – ${d.note}` : ''}</p>}
        {d.status === 'PENDING' && (d.requestedBy === me.id ? <div className="msg info">You asked for this batch: a second Admin checks and approves it.</div>
          : <div className="prow" style={{ gap: 8, marginTop: 8 }}><button className="btn primary" onClick={() => decide(true)}>Approve – create {d.counts.newLogins} login(s), add {d.counts.roleAdded} role(s)</button>
            <ReasonAction label="Reject" ask="Reason for the rejection" onConfirm={n => decide(false, n)} /></div>)}</div>
      <DataTable<any> id="exp.login.batch" rows={d.rows} title={`Sign_in_batch_${id}`} rowKey={r => r.code} cols={[
        { key: 'code', label: 'Employee code' }, { key: 'name', label: 'Name' }, { key: 'unit', label: 'Unit' }, { key: 'grade', label: 'Grade' }, { key: 'level', label: 'Policy level' },
        { key: 'email', label: 'E-mail (sign-in)' }, { key: 'action', label: 'On approval', render: r => <span className={r.action.startsWith('Skipped') ? 'bad' : ''}>{r.action}</span> }]} /></>}
  </>;
}
