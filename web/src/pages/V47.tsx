// v47 screens (Mitesh 03-Dec 19:12 "finalized - both together", Decision Log 3.46 - 3.56, 3.58):
// bill cards (advances to apply, GSTR-2B / GST hold, Flag to buyer), GSTR-2B page, advance ageing & closing,
// portal <-> Oracle reconciliation (ITGC A5), portal colours in My account.
import { useCallback, useEffect, useState } from 'react';
import { api, has, type Me } from '../api';
import { DataTable, type Col } from '../components/DataTable';
import { Field, InPage, Pill, ReasonAction, SearchPanel, Select, fileToUpload, fmtD, fmtDT } from '../components/Ui';
import { Modal } from './Users';

const inr = (n: number | null | undefined) => n == null ? '—' : '₹' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

// ------------------------------------------------------------------ bill page (Dorf Ketal, finance view)
export function V47BillCards({ id, v, me, onChanged }: { id: number; v: any; me: Me; onChanged?: () => void }) {
  return <>
    {v.status === 'IN_ORACLE' && !['ADVANCE', 'LD'].includes(v.kind) && v.docType !== 'Credit Note' && <AdvancesCard id={id} me={me} onChanged={onChanged} />}
    <GstCard id={id} me={me} />
    {(v.kind === 'PO' || v.poNumber) && v.kind !== 'ADVANCE' && <BuyerFlagsCard id={id} me={me} />}
  </>;
}

// v47a (Decision Log 3.60): read-only - the portal does not apply advances; AP applies them in the Invoice Workbench
function AdvancesCard({ id, me, onChanged }: { id: number; me: Me; onChanged?: () => void }) {
  const [a, setA] = useState<any>(null); const [why, setWhy] = useState(''); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null);
  const load = useCallback(() => api(`/api/invoices/${id}/advances`).then(setA).catch(e => setMsg({ t: 'err', s: e.message })), [id]);
  useEffect(() => { load(); }, [load]);
  if (!a) return msg ? <div className="msg err">{msg.s}</div> : null;
  if (!a.advances.length && !a.applied.length) return null;
  const can = has(me, 'AP_FINANCE') && !(me as any).readOnly;
  const sug = new Map<number, number>((a.suggestion ?? []).map((s: any) => [s.prepayInvoiceId, s.amount]));
  const order = new Map<number, number>((a.suggestion ?? []).map((s: any, i: number) => [s.prepayInvoiceId, i + 1]));
  return <div className="card"><div className="sec-title"><h3>Open advances of this supplier</h3>
      {a.applied.length > 0 ? <Pill k="ok">Applied in Oracle</Pill> : a.decision?.kind === 'NOT_NOW' ? <Pill k="warn">Not needed</Pill> : a.advances.length > 0 && a.ready ? <Pill k="warn">To apply in Oracle</Pill> : null}</div>
    <p className="hint">Advances of this supplier in this unit that are paid and not yet covered by an invoice (Oracle). Apply them in the Oracle Invoice Workbench (Actions › Apply / Unapply Prepayment); the portal shows the application within 30 minutes and the reminder in My work closes. Suggested order: an advance on this PO first, then the balance of an advance on another PO of the supplier, then other advances.</p>
    {!a.ready && <div className="msg info">{a.why}</div>}
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {a.advances.length > 0 && <div className="wrap"><table className="tbl"><thead><tr><th>Advance</th><th>Against</th><th>Paid on</th><th>Invoice expected</th><th className="num">Not yet covered</th><th className="num">Suggested on this bill</th></tr></thead>
      <tbody>{a.advances.map((x: any) => <tr key={x.prepayInvoiceId}><td className="mono">{x.portalRef ?? x.prepayNum}{x.portalRef && <div className="small hint">{x.prepayNum}</div>}</td>
        <td>{x.againstKind === 'PO' ? `PO ${x.poNumber}` : x.advanceId ? (x.againstKind === 'AGREEMENT' ? 'Agreement' : 'Non-PO') : 'Paid before the portal'}</td>
        <td>{fmtD(x.glDate)}</td><td>{fmtD(x.expectedDate)}{x.expectedFrom === 'OLD_ADVANCE' && <div className="small hint">payment + 120 days</div>}</td><td className="num">{inr(x.left)}</td>
        <td className="num">{sug.has(x.prepayInvoiceId) ? <>{inr(sug.get(x.prepayInvoiceId))} <span className="small hint">({order.get(x.prepayInvoiceId)})</span></> : '—'}</td></tr>)}</tbody></table></div>}
    {a.applied.length > 0 && <><h4 style={{ margin: '12px 0 4px' }}>Applied in Oracle</h4><div className="wrap"><table className="tbl"><thead><tr><th>Advance</th><th>Oracle invoice</th><th className="num">Amount</th><th>When</th></tr></thead>
      <tbody>{a.applied.map((x: any) => <tr key={`${x.oracleInvoiceId}-${x.line}`}><td className="mono">{x.prepayNum}</td><td className="mono">{x.oracleInvoiceId}</td><td className="num">{inr(x.amount)}</td><td>{fmtDT(x.at)}</td></tr>)}</tbody></table></div></>}
    {can && a.ready && !a.decision && !a.applied.length && a.advances.length > 0 && <div className="prow" style={{ gap: 8, marginTop: 10 }}>
      <input placeholder="Not needed on this bill? Say why (e.g. advance is for the next PO)" value={why} onChange={e => setWhy(e.target.value)} style={{ flex: 1 }} />
      <button className="btn ghost" disabled={why.trim().length < 3} onClick={() => api(`/api/invoices/${id}/advances/not-now`, { note: why }).then(() => { setWhy(''); setMsg({ t: 'ok', s: 'Recorded: not needed on this bill.' }); load(); onChanged?.(); }).catch(e => setMsg({ t: 'err', s: e.message }))}>Not needed</button></div>}
    {a.decision?.kind === 'NOT_NOW' && <p className="small">Not needed on this bill: {a.decision.note} ({fmtDT(a.decision.at)})</p>}
  </div>;
}

const GST_ST: Record<string, [string, string]> = { MATCHED: ['ok', 'In GSTR-2B'], AMOUNT_DIFFERS: ['warn', 'In 2B – amount differs'], NOT_IN_2B: ['bad', 'Not in 2B yet'], ITC_NOT_AVAILABLE: ['bad', 'ITC not available'] };
const HOLD_ST: Record<string, string> = { NONE: '', TO_DECIDE: 'Due for payment: decide on the GST hold', HELD: 'GST held in Oracle', NOT_HELD: 'GST not held (AP decided)', TO_RELEASE: 'In 2B now: release the held GST', RELEASED: 'GST released' };

function GstCard({ id, me }: { id: number; me: Me }) {
  const [g, setG] = useState<any>(undefined); const [note, setNote] = useState(''); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null);
  const load = useCallback(() => api(`/api/invoices/${id}/gst`).then(x => setG(x.gst)).catch(() => setG(null)), [id]);
  useEffect(() => { load(); }, [load]);
  if (!g) return null;
  const ap = has(me, 'AP_FINANCE') && !(me as any).readOnly;
  const act = (path: string, body: object, ok: string) => api(`/api/invoices/${id}/gst/${path}`, body).then(x => { setG(x.gst); setNote(''); setMsg({ t: 'ok', s: ok }); }).catch(e => setMsg({ t: 'err', s: e.message }));
  return <div className="card gstcard"><div className="sec-title"><h3>GSTR-2B</h3><span><Pill k={GST_ST[g.status]?.[0]}>{GST_ST[g.status]?.[1] ?? g.status}</Pill>
      {g.holdState !== 'NONE' && <Pill k={['HELD', 'RELEASED'].includes(g.holdState) ? 'ok' : 'warn'}>{HOLD_ST[g.holdState]}</Pill>}</span></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <dl className="kv kv2">
      <div><dt>In 2B</dt><dd>{g.in2b ? `${g.in2b.docNum} of ${fmtD(g.in2b.date)} · taxable ${inr(g.in2b.taxable)} · GST ${inr(g.in2b.tax)} (${g.period})` : 'Not found in the GSTR-2B uploaded so far'}</dd></div>
      <div><dt>GST on the bill</dt><dd>{inr(g.gst)}</dd></div>
      {g.note && <div><dt>Difference</dt><dd>{g.note}</dd></div>}
      {g.holdBy && <div><dt>AP decision</dt><dd>{HOLD_ST[g.holdState === 'TO_RELEASE' || g.holdState === 'RELEASED' ? 'HELD' : g.holdState]} – {g.holdBy}, {fmtDT(g.holdAt)}{g.holdNote ? `: ${g.holdNote}` : ''}
        {g.holdState === 'HELD' && <div className="small">{g.heldSeenAt ? `Oracle shows the held instalment (${fmtDT(g.heldSeenAt)})` : 'Waiting for Oracle to show a held instalment equal to the GST'}</div>}</dd></div>}
      {g.releaseBy && <div><dt>Release</dt><dd>{g.releaseBy}, {fmtDT(g.releaseAt)} · {g.releaseSeenAt ? 'confirmed in Oracle' : 'waiting for Oracle'}</dd></div>}
      {g.paidAlertAt && <div><dt>Paid while not in 2B</dt><dd>Alert {fmtDT(g.paidAlertAt)}{g.paidAlertAck ? ` · followed up by ${g.paidAlertAck.by}: ${g.paidAlertAck.note}` : ' · follow-up not recorded yet'}</dd></div>}
      {g.overdueAt && <div><dt>Months not in 2B</dt><dd>Task since {fmtDT(g.overdueAt)}{g.overdueDone ? ` · ${g.overdueDone.by}: ${g.overdueDone.note}` : ''}</dd></div>}
    </dl>
    {g.holdState === 'TO_DECIDE' && ap && <div className="msg warn" style={{ marginTop: 8 }}>
      <b>Option A1 (Decision Log 3.56):</b> the bill is due for payment and not in Dorf Ketal's GSTR-2B. Either split the GST ({inr(g.gst)}) into a separate instalment and put that instalment on hold in the Invoice Workbench (Scheduled Payments), or decide not to and say why. The portal then checks Oracle.
      <div className="prow" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
        <button className="btn sm" onClick={() => act('hold', { decision: 'HELD', note }, 'Recorded: GST held. The read-back checks the held instalment.')}>Done: GST split and held in Oracle</button>
        <input placeholder="Reason when not holding (e.g. supplier filed GSTR-1 late, 2B next month)" value={note} onChange={e => setNote(e.target.value)} style={{ minWidth: 300, flex: 1 }} />
        <button className="btn sm ghost" disabled={note.trim().length < 3} onClick={() => act('hold', { decision: 'NOT_HELD', note }, 'Recorded: GST not held.')}>Not held</button></div></div>}
    {g.holdState === 'TO_RELEASE' && !g.releaseAt && ap && <div className="msg ok" style={{ marginTop: 8 }}>The bill is in GSTR-2B now: release the held instalment in the Invoice Workbench (remove the hold on the GST instalment).
      <div style={{ marginTop: 8 }}><button className="btn sm" onClick={() => act('release', {}, 'Recorded: released. The read-back confirms it.')}>Done: hold released in Oracle</button></div></div>}
    {g.paidAlertAt && !g.paidAlertAck && has(me, 'AP_FINANCE', 'AP_MANAGER') && !(me as any).readOnly && <div className="prow" style={{ gap: 8, marginTop: 8 }}>
      <input placeholder="What was done (e.g. supplier asked to file GSTR-1; recovery planned)" value={note} onChange={e => setNote(e.target.value)} style={{ flex: 1 }} />
      <button className="btn sm" disabled={note.trim().length < 3} onClick={() => act('paid-ack', { note }, 'Follow-up recorded.')}>Record the follow-up</button></div>}
    {g.overdueAt && !g.overdueDone && has(me, 'AP_FINANCE', 'GST_TAX') && !(me as any).readOnly && <div className="prow" style={{ gap: 8, marginTop: 8 }}>
      <input placeholder="Decision (e.g. reverse ITC, recover the GST, supplier filed late)" value={note} onChange={e => setNote(e.target.value)} style={{ flex: 1 }} />
      <button className="btn sm" disabled={note.trim().length < 3} onClick={() => act('overdue-done', { note }, 'Decision recorded.')}>Record the decision</button></div>}
    {g.schedules?.length > 0 && <details style={{ marginTop: 8 }}><summary className="small">Oracle instalments ({g.schedules.length})</summary><div className="wrap"><table className="tbl"><thead><tr><th>#</th><th className="num">Gross</th><th className="num">Unpaid</th><th>Hold</th><th>Due</th></tr></thead>
      <tbody>{g.schedules.map((s: any) => <tr key={`${s.invoiceId}-${s.paymentNum}`}><td>{s.paymentNum}</td><td className="num">{inr(s.gross)}</td><td className="num">{inr(s.remaining)}</td><td>{s.hold ? <Pill k="warn">On hold</Pill> : '—'}</td><td>{fmtD(s.due)}</td></tr>)}</tbody></table></div></details>}
    <p className="hint small" style={{ marginTop: 6 }}>MSME bills are held too (current practice); Sec 43B(h) and the GST treatment are for the tax team to confirm.</p>
  </div>;
}

function BuyerFlagsCard({ id, me }: { id: number; me: Me }) {
  const [rows, setRows] = useState<any[] | null>(null); const [issue, setIssue] = useState('GST_RATE'); const [note, setNote] = useState(''); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null);
  const load = useCallback(() => api<any[]>(`/api/invoices/${id}/buyer-flags`).then(setRows).catch(() => setRows([])), [id]);
  useEffect(() => { load(); }, [load]);
  if (rows === null) return null;
  const ISS: Record<string, string> = { GST_RATE: 'GST rate', HSN: 'HSN / SAC', PRICE: 'Price', OTHER: 'Other' };
  const ap = has(me, 'AP_FINANCE') && !(me as any).readOnly;
  return <div className="card"><div className="sec-title"><h3>Flag to buyer</h3>{rows.some(r => r.status === 'OPEN') && <Pill k="warn">{rows.filter(r => r.status === 'OPEN').length} open</Pill>}</div>
    <p className="hint">GST rate, HSN or price on the PO not right: an e-mail goes to the PO buyer (Oracle), and it stays in your My work until you close it (Decision Log 3.49 – no Tax e-mail).</p>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {ap && <div className="prow" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
      <Field label="Issue"><Select value={issue} onChange={v => setIssue(v || 'GST_RATE')} placeholder={null} options={Object.entries(ISS).map(([value, label]) => ({ value, label }))} /></Field>
      <Field label="What the buyer should check"><input value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. PO line 1 has GST 12%, HSN 3824 needs 18%" style={{ minWidth: 340 }} /></Field>
      <button className="btn" disabled={note.trim().length < 5} onClick={() => api(`/api/invoices/${id}/buyer-flags`, { issue, note }).then(f => { setNote(''); setMsg({ t: 'ok', s: `Sent to ${f.buyer_email} (${f.ref})` }); load(); }).catch(e => setMsg({ t: 'err', s: e.message }))}>Flag to buyer</button></div>}
    {rows.length > 0 && <div className="wrap" style={{ marginTop: 8 }}><table className="tbl"><thead><tr><th>Ref</th><th>Issue</th><th>Note</th><th>Buyer</th><th>Sent</th><th>Status</th><th /></tr></thead>
      <tbody>{rows.map(r => <tr key={r.id}><td className="mono">{r.ref}</td><td>{ISS[r.issue]}</td><td>{r.note}</td><td>{r.buyer_email}</td><td>{r.sent_name}<div className="small hint">{fmtDT(r.sent_at)}</div></td>
        <td>{r.status === 'OPEN' ? <Pill k="warn">Open</Pill> : <><Pill k="ok">Closed</Pill><div className="small">{r.close_note}</div></>}</td>
        <td>{r.status === 'OPEN' && ap && <ReasonAction className="btn sm ghost" label="Close" ask="What did the buyer do or answer?" min={3} onConfirm={n => api(`/api/buyer-flags/${r.id}/close`, { note: n }).then(load).catch(e => setMsg({ t: 'err', s: e.message }))} />}</td></tr>)}</tbody></table></div>}
  </div>;
}

// ------------------------------------------------------------------ GSTR-2B page (Tax team, AP)
export function Gstr2b({ me, openBill }: { me: Me; openBill?: (id: number) => void }) {
  const tax = has(me, 'GST_TAX') && !(me as any).readOnly;
  const [tab, setTab] = useState<'match' | 'nobill' | 'uploads' | 'upload'>(tax ? 'upload' : 'match');
  const [setup, setSetup] = useState<any>(null); const [rows, setRows] = useState<any[] | null>(null); const [nb, setNb] = useState<any[] | null>(null); const [ups, setUps] = useState<any[] | null>(null);
  const [f, setF] = useState<{ dkGstin: string; period: string; file: any }>({ dkGstin: '', period: (() => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return d.toISOString().slice(0, 7); })(), file: null });
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false); const [stat, setStat] = useState('');
  // v47f (3.69 point 1): link by hand (Tax team)
  const [linkBill, setLinkBill] = useState<any>(null); const [linkRow, setLinkRow] = useState<any>(null); const [unlink, setUnlink] = useState<any>(null);
  const linking = !!(linkBill || linkRow);   // v47g: the link page shows in place of the lists
  const reload = () => { api<any[]>('/api/gstr2b/match').then(setRows).catch(() => undefined); api<any[]>('/api/gstr2b/no-bill').then(setNb).catch(() => undefined); };
  useEffect(() => { api('/api/gstr2b/setup').then(setSetup).catch(e => setMsg({ t: 'err', s: e.message })); }, []);
  useEffect(() => {
    if (tab === 'match') api<any[]>('/api/gstr2b/match').then(setRows).catch(e => setMsg({ t: 'err', s: e.message }));
    if (tab === 'nobill') api<any[]>('/api/gstr2b/no-bill').then(setNb).catch(e => setMsg({ t: 'err', s: e.message }));
    if (tab === 'uploads' || tab === 'upload') api<any[]>('/api/gstr2b/uploads').then(setUps).catch(e => setMsg({ t: 'err', s: e.message }));
  }, [tab]);
  const upload = async () => {
    setBusy(true); setMsg(null);
    try { const r = await api('/api/gstr2b/upload', f);
      const u = r.upload;
      setMsg({ t: 'ok', s: `${u.ref}${u.layout === 'CONSOLIDATED' ? ' (consolidated report)' : u.layout === 'GSTR6A' ? ' (GSTR-6A of the ISD GSTIN)' : ''}: ${u.rows} row(s) read – ${u.new} new, ${u.updated} updated, ${u.duplicates} unchanged, ${u.amended} amended document(s) replaced${u.skipped ? `, ${u.skipped} skipped (${u.skipNote})` : ''}. GSTINs: ${(u.gstins ?? []).join(', ')}; months: ${(u.periods ?? []).join(', ')}. Bills now: ${r.match.MATCHED} matched, ${r.match.AMOUNT_DIFFERS} amount differs, ${r.match.NOT_IN_2B} not in 2B, ${r.match.ITC_NOT_AVAILABLE} ITC not available.` });
      setF({ ...f, file: null }); api<any[]>('/api/gstr2b/uploads').then(setUps); }
    catch (e: any) { setMsg({ t: 'err', s: e.message }); } finally { setBusy(false); }
  };
  const isdPick = !!setup?.isd?.some((g: any) => g.gstin === f.dkGstin);
  const shown = (rows ?? []).filter(r => !stat || r.status === stat || (stat === 'HOLD' && r.holdState !== 'NONE'));
  const cnt = (s: string) => (rows ?? []).filter(r => r.status === s).length;
  // v47f (3.69 point 2): three header bands – Result, Portal bill, GSTR-2B – so it is clear which side each column is from
  const R = { group: 'Result', groupTone: 'c' as const }, B = { group: 'Portal bill', groupTone: 'a' as const }, G = { group: 'GSTR-2B', groupTone: 'b' as const };
  const DOC = { INVOICE: 'Invoice', CREDIT_NOTE: 'Credit note', DEBIT_NOTE: 'Debit note' } as Record<string, string>;
  const cols: Col<any>[] = [
    { key: 'status', label: '2B result', ...R, value: r => GST_ST[r.status]?.[1] ?? r.status, render: r => <><Pill k={GST_ST[r.status]?.[0]}>{GST_ST[r.status]?.[1]}</Pill>{r.manual && <div className="small hint">linked by hand</div>}</>, nowrap: true },
    // v47h (3.75 point 2): Link next to the result and the invoice number, frozen with them
    ...(tax ? [{ key: 'act', label: 'Link', ...R, noFilter: true, value: () => '', render: (r: any) => r.manual
        ? <button className="btn xs ghost nowrap" title="Undo the link made by hand" onClick={e => { e.stopPropagation(); setUnlink(r); }}>Unlink</button>
        : ['NOT_IN_2B', 'AMOUNT_DIFFERS'].includes(r.status) ? <button className="btn xs ghost nowrap" title="Link to a GSTR-2B row" onClick={e => { e.stopPropagation(); setLinkBill(r); }}><LinkIcon /> Link</button> : null } as Col<any>] : []),
    // v47g (3.70 point 3): the invoice number opens the bill read-only
    { key: 'invoiceNum', label: 'Invoice no.', ...B, render: r => <>{openBill ? <button className="linkbtn mono" title="Open the bill (read-only)" onClick={e => { e.stopPropagation(); openBill(r.invoiceId); }}>{r.invoiceNum}</button> : <span className="mono">{r.invoiceNum}</span>}<div className="small mono">{r.ref}</div></> },
    { key: 'invoiceDate', label: 'Invoice date', ...B, date: true }, { key: 'supplier', label: 'Supplier', ...B, width: 180 }, { key: 'supplierGstin', label: 'Supplier GSTIN', ...B, hidden: true },
    { key: 'dkGstin', label: 'DK GSTIN', ...B }, { key: 'location', label: 'Location', ...B }, { key: 'docType', label: 'Document', ...B, hidden: true },
    { key: 'taxable', label: 'Taxable', ...B, num: true, total: true }, { key: 'gst', label: 'GST', ...B, num: true, total: true },
    { key: 'voucher', label: 'Oracle voucher no.', ...B, value: r => r.voucher ?? '' }, { key: 'glDate', label: 'GL date', ...B, date: true },
    { key: 'dueDate', label: 'Due (Oracle)', ...B, date: true }, { key: 'paid', label: 'Paid', ...B, value: r => r.paid ? 'Yes' : 'No' },
    { key: 'holdState', label: 'GST hold (A1)', ...B, value: r => HOLD_ST[r.holdState] ?? '', render: r => r.holdState !== 'NONE' ? <span className="small">{HOLD_ST[r.holdState]}{r.holdState === 'HELD' ? (r.heldSeen ? ' ✓' : ' (waiting for Oracle)') : ''}</span> : '' },
    { key: 'msme', label: 'MSME', ...B, value: r => r.msme ? 'Yes' : '', hidden: true }, { key: 'apUser', label: 'AP user', ...B }, { key: 'unit', label: 'Unit', ...B, hidden: true },
    { key: 'g_num', label: 'Number', ...G, value: r => r.in2b?.docNum ?? '', render: r => r.in2b ? <span className="mono">{r.in2b.docNum}</span> : '—' },
    { key: 'g_date', label: 'Date', ...G, date: true, value: r => r.in2b?.date ?? null },
    { key: 'g_type', label: 'Type', ...G, value: r => r.in2b ? [DOC[r.in2b.docType] ?? r.in2b.docType, r.in2b.supplyType, r.in2b.tableType].filter(Boolean).join(' · ') : '' },
    { key: 'g_taxable', label: 'Taxable', ...G, num: true, total: true, value: r => r.in2b?.taxable ?? null },
    { key: 'g_gst', label: 'GST', ...G, num: true, total: true, value: r => r.in2b ? r.in2b.tax : null },
    { key: 'period', label: '2B month', ...G },
    // v47g (3.70 / 3.71 point 4a): two differences (2B minus portal; 0.00 when matched) and the remarks
    { key: 'gstDiff', label: 'GST difference ₹', ...R, num: true, total: true, value: r => r.gstDiff },
    { key: 'taxableDiff', label: 'Taxable difference ₹', ...R, num: true, total: true, value: r => r.taxableDiff },
    { key: 'note', label: 'Remarks', ...R, width: 240 },
  ];
  const nbCols: Col<any>[] = [
    ...(tax ? [{ key: 'act', label: 'Link', ...R, noFilter: true, value: () => '', render: (r: any) => <button className="btn xs ghost nowrap" title="Link to a portal bill" onClick={e => { e.stopPropagation(); setLinkRow(r); }}><LinkIcon /> Link</button> } as Col<any>] : []),
    { key: 'period', label: '2B month', ...G }, { key: 'dkGstin', label: 'DK GSTIN', ...G }, { key: 'supplierGstin', label: 'Supplier GSTIN', ...G }, { key: 'supplier', label: 'Supplier', ...G, width: 180 },
    { key: 'docType', label: 'Document', ...G, value: r => DOC[r.docType] ?? r.docType },
    { key: 'docNum', label: 'Number', ...G }, { key: 'docDate', label: 'Date', ...G, date: true }, { key: 'supplyType', label: 'Type in 2B', ...G, value: r => [r.supplyType, r.tableType].filter(Boolean).join(' · ') },
    { key: 'taxable', label: 'Taxable', ...G, num: true, total: true }, { key: 'tax', label: 'GST', ...G, num: true, total: true }, { key: 'key', label: 'Invoice Key', ...G, hidden: true },
    { key: 'itcAvailable', label: 'ITC available', ...G, value: r => r.itcAvailable ? 'Yes' : 'No' }, { key: 'upload', label: 'Upload', ...G },
  ];
  return <>
    <h1>GSTR-2B match</h1>
    <p className="sub">The Tax team uploads the consolidated GSTR-2B report (all GSTINs) – or each GSTIN's GST portal file – on the {setup?.cfg?.uploadDay ?? 14}th; a reminder goes daily from the next day until every GSTIN has the month.
      Every bill with GST input is matched on DK GSTIN, supplier GSTIN, number and date, amounts within ₹{setup?.cfg?.amountTolerance ?? 1}. A bill due for payment and not in 2B goes to the AP user who sent it (option A1, Decision Log 3.56).
      For the tax team to review: GST treatment, Rule 37 / 37A, Sec 43B(h) on held MSME bills.</p>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="chips" style={{ marginBottom: 10 }}>{([...(tax ? [['upload', 'Upload']] : []), ['match', 'Match results'], ['nobill', 'In 2B, no portal bill'], ['uploads', 'Uploads']] as [typeof tab, string][]).map(([k, l]) =>
      <span key={k} className={`chip ${tab === k ? 'on' : ''}`} onClick={() => setTab(k)}>{l}</span>)}</div>
    {!linking && tab === 'upload' && setup && <div className="card"><h3>Upload GSTR-2B / GSTR-6A</h3>
      <div className="form">
        {/* v48a point 1 (Decision Log 3.96 / 3.97): the ISD GSTIN is listed on its own, for its consolidated GSTR-6A (.csv) */}
        <Field label="Dorf Ketal GSTIN" req hint="All: the consolidated GSTR-2B report of the whole entity (every GSTIN and month on its rows). The ISD GSTIN: its consolidated GSTR-6A (.csv)."><Select value={f.dkGstin} onChange={v => setF({ ...f, dkGstin: v, file: null })} options={[{ value: 'ALL', label: 'All Dorf Ketal GSTINs – consolidated GSTR-2B report' },
          ...(setup.isd ?? []).map((g: any) => ({ value: g.gstin, label: `${g.gstin} · ${g.locations ?? 'ISD'} (ISD) – GSTR-6A` })),
          ...setup.gstins.map((g: any) => ({ value: g.gstin, label: `${g.gstin} · ${g.locations}` }))]} /></Field>
        {f.dkGstin === 'ALL' || isdPick ? <Field label="Month (return period)" hint={isdPick ? 'Read from each row of the GSTR-6A' : 'Read from the Return Period of each row'}><input value="From the file" disabled /></Field>
          : <Field label="Month (return period)" req hint="The GST portal file: its Read me must say the same month and GSTIN"><input type="month" value={f.period} onChange={e => setF({ ...f, period: e.target.value })} /></Field>}
        <Field label={isdPick ? 'Consolidated GSTR-6A of the ISD GSTIN (.csv)' : 'GSTR-2B Excel (.xlsx) as downloaded'} req full><input key={isdPick ? 'csv' : 'xlsx'} type="file" accept={isdPick ? '.csv' : '.xlsx'} onChange={async e => { const x = e.target.files?.[0]; if (x) setF({ ...f, file: await fileToUpload(x) }); }} /></Field>
      </div>
      <button className="btn" style={{ marginTop: 10 }} disabled={busy || !f.dkGstin || (f.dkGstin !== 'ALL' && !isdPick && !f.period) || !f.file} onClick={upload}>{busy ? 'Reading…' : 'Upload and match'}</button>
      {ups && <p className="hint small" style={{ marginTop: 8 }}>Months uploaded{f.dkGstin && f.dkGstin !== 'ALL' ? ` for ${f.dkGstin}` : ''}: {[...new Set(ups.filter(u => !f.dkGstin || f.dkGstin === 'ALL' || (u.gstins ?? []).includes(f.dkGstin)).flatMap(u => u.periods ?? []))].sort().join(', ') || 'none yet'}</p>}
      <p className="hint small">A document is kept once (Invoice Key): uploading a later report again adds only what is new or changed; an amendment replaces the document it amends.</p></div>}
    {!linking && tab === 'match' && (rows === null ? <p className="small">Loading…</p> : <>
      <div className="tiles">{([['', 'All bills', rows.length], ['MATCHED', 'In 2B', cnt('MATCHED')], ['AMOUNT_DIFFERS', 'Amount differs', cnt('AMOUNT_DIFFERS')], ['NOT_IN_2B', 'Not in 2B yet', cnt('NOT_IN_2B')],
        ['ITC_NOT_AVAILABLE', 'ITC not available', cnt('ITC_NOT_AVAILABLE')], ['HOLD', 'GST hold (A1)', rows.filter(r => r.holdState !== 'NONE').length]] as [string, string, number][]).map(([k, l, n]) =>
        <div key={k} className={`tile ${stat === k ? 'sel' : ''}`} onClick={() => setStat(k)}><span className="small">{l}</span><b>{n}</b></div>)}</div>
      <DataTable id="gstr2b.match" title="GSTR-2B match (R18)" rows={shown} cols={cols} sticky={tax ? 3 : 2} empty="No bills matched yet: upload a GSTR-2B."
        tools={has(me, 'GST_TAX', 'AP_FINANCE') && !(me as any).readOnly ? <button className="btn sm ghost" onClick={() => api('/api/gstr2b/rematch', {}).then(() => api<any[]>('/api/gstr2b/match').then(setRows))}>Match again</button> : undefined} /></>)}
    {linkBill && <LinkPage mode="bill" item={linkBill} openBill={openBill} onClose={() => setLinkBill(null)} onDone={(m: string) => { setLinkBill(null); setMsg({ t: 'ok', s: m }); reload(); }} />}
    {linkRow && <LinkPage mode="row" item={linkRow} openBill={openBill} onClose={() => setLinkRow(null)} onDone={(m: string) => { setLinkRow(null); setMsg({ t: 'ok', s: m }); reload(); }} />}
    {unlink && <UnlinkDialog item={unlink} onClose={() => setUnlink(null)} onDone={(m: string) => { setUnlink(null); setMsg({ t: 'ok', s: m }); reload(); }} />}
    {!linking && tab === 'nobill' && (nb === null ? <p className="small">Loading…</p> : <DataTable id="gstr2b.nobill" title="In GSTR-2B, no portal bill" rows={nb} cols={nbCols} sticky={tax ? 3 : 2} empty="Every 2B row has a portal bill." />)}
    {!linking && tab === 'uploads' && (ups === null ? <p className="small">Loading…</p> : <DataTable id="gstr2b.uploads" title="GSTR-2B uploads" rows={ups} sticky={1} empty="No upload yet."
      cols={[{ key: 'ref', label: 'Ref' }, { key: 'layout', label: 'File type', value: (u: any) => u.layout === 'GSTR6A' ? 'GSTR-6A (ISD)' : u.layout === 'CONSOLIDATED' ? 'Consolidated report' : 'GST portal' },
        { key: 'gstins', label: 'DK GSTIN(s)', value: (u: any) => (u.gstins ?? []).join(', ') }, { key: 'periods', label: 'Month(s)', value: (u: any) => (u.periods ?? []).join(', ') },
        { key: 'file_name', label: 'File' }, { key: 'rows_read', label: 'Rows', num: true }, { key: 'rows_new', label: 'New', num: true }, { key: 'rows_updated', label: 'Updated', num: true },
        { key: 'rows_dup', label: 'Unchanged', num: true }, { key: 'rows_amended', label: 'Amended', num: true }, { key: 'rows_skipped', label: 'Skipped', num: true }, { key: 'skip_note', label: 'Skipped why', hidden: true },
        { key: 'uploaded_name', label: 'By' }, { key: 'uploaded_at', label: 'At', date: true }]} />)}
  </>;
}

const LinkIcon = () => <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" style={{ verticalAlign: '-2px' }}><path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/></svg>;

/** v47f (3.69) / v47g (3.70 point 5): the Tax team links a bill and a 2B row the portal could not pair, with the reason - a full page with the
 *  standard table (search, filters, sort, Excel), shown in place of the lists until it is closed. */
function LinkPage({ mode, item, onClose, onDone, openBill }: { mode: 'bill' | 'row'; item: any; onClose: () => void; onDone: (m: string) => void; openBill?: (id: number) => void }) {
  const [d, setD] = useState<any>(null); const [pick, setPick] = useState<any>(null); const [reason, setReason] = useState(''); const [err, setErr] = useState('');
  useEffect(() => { api(mode === 'bill' ? `/api/gstr2b/link-rows/${item.invoiceId}` : `/api/gstr2b/link-bills/${item.id}`).then(setD).catch(e => setErr(e.message)); }, []);
  const list: any[] = d ? (mode === 'bill' ? d.rows : d.bills) : [];
  const DOC = (t: string) => t === 'CREDIT_NOTE' ? 'Credit note' : t === 'DEBIT_NOTE' ? 'Debit note' : 'Invoice';
  const pid = (x: any) => mode === 'bill' ? x.id : x.invoiceId;
  const go = async () => {
    try { const r = await api('/api/gstr2b/link', mode === 'bill' ? { invoiceId: item.invoiceId, rowId: pid(pick), reason } : { invoiceId: pid(pick), rowId: item.id, reason });
      onDone(`Linked by hand: now "${GST_ST[r.status]?.[1] ?? r.status}"${r.diff_note ? ` – ${r.diff_note}` : ''}`); }
    catch (e) { setErr((e as Error).message); }
  };
  const sel: Col<any> = { key: 'pick', label: '', noFilter: true, value: () => '', render: (x: any) => <input type="radio" aria-label="Pick this one" checked={!!pick && pid(pick) === pid(x)} onChange={() => setPick(x)} /> };
  const cols: Col<any>[] = mode === 'bill' ? [sel,
    { key: 'docNum', label: '2B number', render: (x: any) => <span className="mono">{x.docNum}</span> }, { key: 'docDate', label: 'Date', date: true },
    { key: 'docType', label: 'Type', value: (x: any) => [DOC(x.docType), x.supplyType, x.tableType].filter(Boolean).join(' · ') },
    { key: 'taxable', label: 'Taxable', num: true }, { key: 'tax', label: 'GST', num: true }, { key: 'period', label: '2B month' },
    { key: 'supplier', label: 'Supplier (2B)', width: 200 }, { key: 'itcAvailable', label: 'ITC', value: (x: any) => x.itcAvailable ? 'Yes' : 'No' }, { key: 'key', label: 'Invoice Key', hidden: true }]
  : [sel,
    { key: 'ref', label: 'Portal ref', render: (x: any) => openBill ? <button className="linkbtn mono" onClick={e => { e.stopPropagation(); openBill(x.invoiceId); }}>{x.ref}</button> : <span className="mono">{x.ref}</span> },
    { key: 'invoiceNum', label: 'Invoice no.', render: (x: any) => <span className="mono">{x.invoiceNum}</span> }, { key: 'invoiceDate', label: 'Invoice date', date: true },
    { key: 'voucher', label: 'Oracle voucher no.', value: (x: any) => x.voucher ?? '' }, { key: 'glDate', label: 'GL date', date: true },
    { key: 'docType', label: 'Document', value: (x: any) => DOC(x.docType) }, { key: 'taxable', label: 'Taxable', num: true }, { key: 'gst', label: 'GST', num: true },
    { key: 'status', label: 'Now', value: (x: any) => GST_ST[x.status]?.[1] ?? x.status }, { key: 'apUser', label: 'AP user' }, { key: 'supplier', label: 'Supplier', hidden: true }];
  return <div className="card linkpage">
    <div className="prow between"><h2 style={{ margin: 0 }}>{mode === 'bill' ? `Link bill ${item.invoiceNum} to a GSTR-2B row` : `Link 2B ${item.docNum} to a portal bill`}</h2><button className="btn ghost" onClick={onClose}>← Back to the lists</button></div>
    <p className="small hint">{mode === 'bill' ? `2B rows of the same Dorf Ketal GSTIN and supplier GSTIN that no bill is linked to, closest amount and date first. The bill: ${item.invoiceNum}, ${fmtD(item.invoiceDate)}, taxable ${inr(item.taxable)}, GST ${inr(item.gst)}.`
      : `Portal bills of the same Dorf Ketal GSTIN and supplier GSTIN that are not in 2B yet (or amounts differ), closest amount first. The 2B row: ${item.docNum}, ${fmtD(item.docDate)}, taxable ${inr(item.taxable)}, GST ${inr(item.tax)}.`}</p>
    {err && <div className="msg err">{err}</div>}
    {!d ? <p className="small">Loading…</p> : <DataTable id={mode === 'bill' ? 'gstr2b.linkrows' : 'gstr2b.linkbills'} title={mode === 'bill' ? 'GSTR-2B rows to link' : 'Portal bills to link'} rows={list} cols={cols} sticky={2}
      rowKey={(x: any) => pid(x)} onRow={(x: any) => setPick(x)} rowClass={(x: any) => pick && pid(pick) === pid(x) ? 'sel' : undefined} empty="Nothing to link to." />}
    <div className="submitbar"><div className="submitbar-row">
      <Field label="Reason (required)"><input value={reason} maxLength={300} style={{ minWidth: 420 }} onChange={e => setReason(e.target.value)} placeholder="e.g. Supplier wrote the number without the prefix in GSTR-1" /></Field>
      <span className="small">{pick ? <>Picked: <b className="mono">{mode === 'bill' ? pick.docNum : pick.invoiceNum}</b></> : 'Pick a row in the table'}</span>
      <span className="prow" style={{ gap: 8 }}><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn" disabled={!pick || reason.trim().length < 5} onClick={go}>Link</button></span></div></div>
  </div>;
}
function UnlinkDialog({ item, onClose, onDone }: { item: any; onClose: () => void; onDone: (m: string) => void }) {
  const [reason, setReason] = useState(''); const [err, setErr] = useState('');
  return <Modal title={`Unlink ${item.invoiceNum} from 2B ${item.in2b?.docNum ?? ''}`} onClose={onClose}>
    <p className="small hint">Linked by {item.linkedBy ?? '—'}{item.linkNote ? `: ${item.linkNote}` : ''}. After unlinking the portal matches the bill again by itself.</p>
    {err && <div className="msg err">{err}</div>}
    <Field label="Reason (required)" full><input value={reason} maxLength={300} onChange={e => setReason(e.target.value)} /></Field>
    <div className="prow" style={{ gap: 8, marginTop: 10 }}><button className="btn danger" disabled={reason.trim().length < 5} onClick={() => api('/api/gstr2b/unlink', { invoiceId: item.invoiceId, reason })
      .then((r: any) => onDone(`Unlinked: now "${GST_ST[r.status]?.[1] ?? r.status}"`)).catch(e => setErr(e.message))}>Unlink</button><button className="btn ghost" onClick={onClose}>Cancel</button></div>
  </Modal>;
}

// ------------------------------------------------------------------ advance ageing and closing (3.53)
export function AdvanceAgeing({ me }: { me: Me }) {
  const [d, setD] = useState<any>(null); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [close, setClose] = useState<any>(null);
  const load = () => api('/api/advances/ageing').then(setD).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, []);
  if (!d) return msg ? <div className="msg err">{msg.s}</div> : <p className="small">Loading…</p>;
  const ap = has(me, 'AP_FINANCE') && !(me as any).readOnly;
  const cols: Col<any>[] = [
    { key: 'state', label: 'State', value: a => a.expectedDate && a.expectedDate < today() ? 'Overdue' : 'Not yet due', render: a => a.expectedDate && a.expectedDate < today() ? <Pill k="bad">Overdue</Pill> : <Pill k="ok">Not yet due</Pill> },
    { key: 'prepayNum', label: 'Advance', render: a => <><span className="mono">{a.portalRef ?? a.prepayNum}</span>{a.portalRef && <div className="small hint">{a.prepayNum}</div>}</> },
    { key: 'supplier', label: 'Supplier', width: 200 }, { key: 'unit', label: 'Unit' },
    { key: 'against', label: 'Against', value: a => a.againstKind === 'PO' ? `PO ${a.poNumber}` : a.advanceId ? a.againstKind ?? 'Non-PO' : 'Paid before the portal' },
    { key: 'glDate', label: 'Paid on', date: true }, { key: 'expectedDate', label: 'Invoice expected', date: true, render: a => <>{fmtD(a.expectedDate)}{a.expectedFrom === 'OLD_ADVANCE' && <div className="small hint">payment + 120 days</div>}</> },
    { key: 'daysOverdue', label: 'Days past', num: true, value: a => a.daysOverdue > 0 ? a.daysOverdue : null }, { key: 'amount', label: 'Advance', num: true, total: true }, { key: 'left', label: 'Not yet covered', num: true, total: true },
    { key: 'act', label: '', noFilter: true, value: () => '', render: a => ap ? <button className="btn sm ghost" onClick={() => setClose({ prepayInvoiceId: a.prepayInvoiceId, num: a.prepayNum, left: a.left, how: 'REFUND', amount: String(a.left), docRef: '', note: '' })}>Close…</button> : null },
  ];
  const HOW: Record<string, string> = { REFUND: 'Refund', WRITE_OFF: 'Write-off', DEBIT_NOTE: 'Debit note' };
  return <>
    <h1>Advance ageing & closing</h1>
    <p className="sub">Open advances (Oracle prepayments, paid, with an amount not yet covered by an invoice) by days past the expected invoice date. Advances paid before the portal count with the payment date + 120 days (setting advance_control).
      Advances raised on the portal: reminders go 7 days before, on the date and weekly after it; the AP Manager is told after 30 days. Advances paid before the portal (prepayment date + 120 days) get no mails one by one: the AP Managers get one consolidated mail every Monday with all of them (CSV attached). An advance is closed by an invoice it is applied on, or by a refund, write-off or debit note – recorded here once done in Oracle and approved by the AP Manager.</p>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="tiles">{d.buckets.map((b: any) => <div key={b.label} className="tile"><span className="small">{b.label}</span><b>{b.count}</b><span className="small">{inr(b.amount)}</span></div>)}</div>
    <DataTable id="adv.ageing" title="Open advances (R16)" rows={d.advances} cols={cols} sticky={2} empty="No open advance." />
    <h3 style={{ marginTop: 18 }}>Closings (refund / write-off / debit note)</h3>
    <DataTable id="adv.closes" title="Advance closings" rows={d.closes} sticky={1} empty="None yet."
      cols={[{ key: 'ref', label: 'Ref' }, { key: 'prepayment', label: 'Advance' }, { key: 'unit', label: 'Unit' }, { key: 'how', label: 'How', value: (x: any) => HOW[x.how] },
        { key: 'amount', label: 'Amount', num: true }, { key: 'docRef', label: 'Reference' }, { key: 'note', label: 'Reason' }, { key: 'requestedBy', label: 'Asked by' },
        { key: 'status', label: 'Status', render: (x: any) => <Pill k={x.status === 'APPROVED' ? 'ok' : x.status === 'REJECTED' ? 'bad' : 'warn'}>{x.status}</Pill> },
        { key: 'decidedBy', label: 'Decided by', value: (x: any) => x.decidedBy ? `${x.decidedBy}${x.decisionNote ? `: ${x.decisionNote}` : ''}` : '' },
        { key: 'act', label: '', noFilter: true, value: () => '', render: (x: any) => x.canDecide ? <span className="prow" style={{ gap: 6 }}>
          <button className="btn sm" onClick={() => api(`/api/advance-close/${x.id}/approve`, {}).then(load).catch(e => setMsg({ t: 'err', s: e.message }))}>Approve</button>
          <ReasonAction className="btn sm ghost" label="Reject" ask="Reason for rejecting" onConfirm={n => api(`/api/advance-close/${x.id}/reject`, { note: n }).then(load).catch(e => setMsg({ t: 'err', s: e.message }))} /></span> : null }]} />
    {close && <InPage title={`Close advance ${close.num}`} onClose={() => setClose(null)}>
      {msg?.t === 'err' && <div className="msg err">{msg.s}</div>}
      <p className="small">Not yet covered: {inr(close.left)}. Record what was done in Oracle; the AP Manager approves it.</p>
      <Field label="How"><Select value={close.how} placeholder={null} onChange={v => setClose({ ...close, how: v || 'REFUND' })} options={Object.entries(HOW).map(([value, label]) => ({ value, label }))} /></Field>
      <Field label="Amount"><input inputMode="decimal" value={close.amount} onChange={e => setClose({ ...close, amount: e.target.value })} /></Field>
      <Field label={close.how === 'REFUND' ? 'Refund reference (UTR / receipt)' : close.how === 'DEBIT_NOTE' ? 'Debit note number' : 'Reference (optional)'} req={close.how !== 'WRITE_OFF'}><input value={close.docRef} onChange={e => setClose({ ...close, docRef: e.target.value })} /></Field>
      <Field label="Reason" req><input value={close.note} onChange={e => setClose({ ...close, note: e.target.value })} /></Field>
      <div className="row"><button className="btn ghost" onClick={() => setClose(null)}>Cancel</button>
        <button className="btn" disabled={close.note.trim().length < 3} onClick={() => api('/api/advances/close', { prepayInvoiceId: close.prepayInvoiceId, how: close.how, amount: Number(close.amount), docRef: close.docRef || null, note: close.note })
          .then(r => { setClose(null); setMsg({ t: 'ok', s: `${r.ref} sent to the AP Manager` }); load(); }).catch(e => setMsg({ t: 'err', s: e.message }))}>Send for approval</button></div>
    </InPage>}
  </>;
}

// ------------------------------------------------------------------ portal <-> Oracle reconciliation (ITGC A5)
export function Recon({ canExplain = false }: { canExplain?: boolean }) {
  const [d, setD] = useState<any>(null); const [from, setFrom] = useState(''); const [to, setTo] = useState(''); const [err, setErr] = useState('');
  // v47g (3.70 point 9b): the AP Manager marks a known exception as explained (reason, logged); explained ones listed below
  const [ex, setEx] = useState<any>(null); const [why, setWhy] = useState(''); const [done, setDone] = useState<any[]>([]);
  const loadDone = () => api<any[]>('/api/recon/explained').then(setDone).catch(() => undefined);
  useEffect(() => { loadDone(); }, []);
  const load = () => api(`/api/recon/daily?from=${from}&to=${to}`).then(x => { setD(x); if (!from) setFrom(x.from); if (!to) setTo(x.to); }).catch(e => setErr(e.message));
  useEffect(() => { load(); }, []);
  const KIND: Record<string, string> = { STUCK: 'On the way too long', ORACLE_ERROR: 'Oracle error', AMOUNT_DIFFERS: 'Amount differs', NOT_IN_READBACK: 'Not in the read-back', CANCELLED_IN_ORACLE: 'Cancelled in Oracle', NO_PORTAL_BILL: 'Oracle invoice, no portal bill' };
  return <>
    <h1>Portal ↔ Oracle reconciliation</h1>
    <p className="sub">ITGC A5 (Decision Log 3.48): per unit and day, what the portal sent to Oracle and what Oracle imported, validated or rejected, with amounts and GST; and every exception today.
      The AP Managers get the exceptions by e-mail once a day. Last Oracle read-back: {d?.lastReadBack ? fmtDT(d.lastReadBack) : '—'}.</p>
    {err && <div className="msg err">{err}</div>}
    <SearchPanel id="recon" onSearch={load} tags={[...(from ? [{ label: `From: ${from}`, clear: () => setFrom('') }] : []), ...(to ? [{ label: `To: ${to}`, clear: () => setTo('') }] : [])]}>
      <div className="fld"><label>From</label><input type="date" value={from} onChange={e => setFrom(e.target.value)} /></div>
      <div className="fld"><label>To</label><input type="date" value={to} onChange={e => setTo(e.target.value)} /></div><button className="btn sm" onClick={load}>Show</button></SearchPanel>
    {d && <>
      <h3>Exceptions ({d.exceptions.length})</h3>
      <DataTable id="recon.ex" title="Reconciliation exceptions" rows={d.exceptions} sticky={2} empty="Everything sent reconciles with Oracle."
        cols={[{ key: 'kind', label: 'Exception', value: (x: any) => KIND[x.kind] ?? x.kind, render: (x: any) => <Pill k={['ORACLE_ERROR', 'AMOUNT_DIFFERS', 'NO_PORTAL_BILL'].includes(x.kind) ? 'bad' : 'warn'}>{KIND[x.kind] ?? x.kind}</Pill> },
          { key: 'ref', label: 'Portal ref' }, { key: 'invoiceNum', label: 'Invoice' }, { key: 'supplier', label: 'Supplier' }, { key: 'unit', label: 'Unit' },
          { key: 'amount', label: 'Amount', num: true, total: true }, { key: 'since', label: 'Since', date: true }, { key: 'detail', label: 'Detail', width: 320 },
          ...(canExplain ? [{ key: 'act', label: '', noFilter: true, value: () => '', render: (x: any) => <button className="btn sm ghost" onClick={e => { e.stopPropagation(); setEx(x); setWhy(''); }}>Mark as explained</button> }] : [])]} />
      {ex && <Modal title={`Mark as explained: ${KIND[ex.kind] ?? ex.kind} ${ex.ref ?? ex.invoiceNum ?? ''}`} onClose={() => setEx(null)}>
        <p className="small hint">The exception leaves this list and the daily mail. The reason and your name are kept and logged; it can be undone below.</p>
        <Field label="Reason (required)" full><input value={why} maxLength={300} onChange={e => setWhy(e.target.value)} placeholder="e.g. CRP test load from the TC-INV-07 script, not a portal bill" /></Field>
        <div className="prow" style={{ gap: 8, marginTop: 10 }}><button className="btn" disabled={why.trim().length < 5} onClick={() => api('/api/recon/explain', { kind: ex.kind, invoiceId: ex.invoiceId, oracleInvoiceId: ex.oracleInvoiceId, orgId: ex.orgId, reason: why })
          .then(() => { setEx(null); load(); loadDone(); }).catch(e => setErr(e.message))}>Mark as explained</button><button className="btn ghost" onClick={() => setEx(null)}>Cancel</button></div>
      </Modal>}
      <h3 style={{ marginTop: 18 }}>Per unit and day</h3>
      <DataTable id="recon.days" title="Portal to Oracle per day" rows={d.days} sticky={2} empty="Nothing sent in these days."
        cols={[{ key: 'day', label: 'Day', date: true }, { key: 'unit', label: 'Unit' }, { key: 'sent', label: 'Sent', num: true, total: true }, { key: 'sentAmount', label: 'Sent amount', num: true, total: true },
          { key: 'sentGst', label: 'Sent GST', num: true, total: true }, { key: 'imported', label: 'Imported', num: true, total: true }, { key: 'importedAmount', label: 'Imported amount', num: true, total: true },
          { key: 'importedGst', label: 'Imported GST', num: true, total: true }, { key: 'validated', label: 'Validated', num: true, total: true }, { key: 'rejected', label: 'Rejected', num: true, total: true },
          { key: 'rejectedAmount', label: 'Rejected amount', num: true, total: true }, { key: 'pending', label: 'On the way', num: true, total: true }, { key: 'pendingAmount', label: 'On the way amount', num: true, total: true }]} />
      {done.length > 0 && <><h3 style={{ marginTop: 18 }}>Explained exceptions ({done.length})</h3>
        <DataTable id="recon.explained" title="Explained reconciliation exceptions" rows={done} empty="None."
          cols={[{ key: 'kind', label: 'Exception', value: (x: any) => KIND[x.kind] ?? x.kind }, { key: 'invoiceId', label: 'Portal bill id' }, { key: 'oracleInvoiceId', label: 'Oracle invoice id' },
            { key: 'reason', label: 'Reason', width: 320 }, { key: 'by', label: 'By' }, { key: 'at', label: 'When', date: true },
            ...(canExplain ? [{ key: 'undo', label: '', noFilter: true, value: () => '', render: (x: any) => <button className="btn sm ghost" onClick={() => api(`/api/recon/explained/${encodeURIComponent(x.key)}`, undefined, 'DELETE').then(() => { load(); loadDone(); }).catch(e => setErr(e.message))}>Undo</button> }] : [])]} /></>}
    </>}
  </>;
}

// ------------------------------------------------------------------ My account: portal colours (3.47 point 3)
export function Colours({ me, onChange }: { me: Me; onChange: (t: 'GREEN' | 'BLUE') => void }) {
  const cur = me.theme ?? 'GREEN';
  return <>
    <h1>Portal colours</h1>
    <p className="sub">Kept for your user, on every device. The sign-in page stays green.</p>
    <div className="tiles">{(['GREEN', 'BLUE'] as const).map(t => <div key={t} className={`tile ${cur === t ? 'sel' : ''}`} onClick={() => onChange(t)} role="button" aria-pressed={cur === t}>
      <span className="small">{t === 'GREEN' ? 'Green (Dorf Ketal #02B176)' : 'Blue'}</span><b style={{ color: t === 'GREEN' ? '#02b176' : '#1f5fae' }}>{cur === t ? '✓ In use' : 'Use this'}</b></div>)}</div>
  </>;
}
