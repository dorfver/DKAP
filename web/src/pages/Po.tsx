// v46a PO screens built to the prototype (Mitesh 27-Nov "finalized"; Decision Log 3.27):
//   Supplier:  My POs & GRNs (one card per PO) · Open PO (Header & terms · Lines & delivery schedule · Receipts (GRN) · Invoices & advances · Attachments · Revisions (v48))
//   DK:        Purchase orders (list with filters, the same PO page) · ERS not claimed
//   Bill review (PO invoice): 3-way match tab (grid, issue cards Accept / Ask, LD proposal, match analysis), Oracle keying card, Accounting & tax read from Oracle.
// The PO invoice itself is submitted on the one Submit invoice page (Invoices.tsx).
import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, has, type Me, ouName, showIds } from '../api';
import { DataTable } from '../components/DataTable';
import { Field, Pill, SearchPanel, fmtD, fmtDT } from '../components/Ui';

const inr = (n: number | null | undefined, cur?: string) => n === null || n === undefined ? '—'
  : `${!cur || cur === 'INR' ? '₹' : cur + ' '}${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (n: number | null | undefined) => n === null || n === undefined ? '—' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 3 });

// ====================================================================== My POs & GRNs (supplier)
export function SupplierPos() {
  const [d, setD] = useState<any>(null); const [msg, setMsg] = useState<string | null>(null);
  const [f, setF] = useState({ po: '', from: '', to: '', unit: '' }); const [open, setOpen] = useState<any>(null);
  useEffect(() => { api('/api/supplier/pos').then(setD).catch(e => setMsg(e.message)); }, []);
  if (open) return <PoPage orgId={open.orgId} poHeaderId={open.poHeaderId} crumb="My POs & GRNs" back={() => setOpen(null)} />;
  const units = [...new Set((d?.pos ?? []).map((p: any) => p.unit))] as string[];
  const list = (d?.pos ?? []).filter((p: any) => (!f.po || p.poNumber.includes(f.po.trim())) && (!f.unit || p.unit === f.unit)
    && (!f.from || (p.poDate ?? '') >= f.from) && (!f.to || (p.poDate ?? '') <= f.to));
  return <>
    <div className="head"><div><h1>My POs & GRNs</h1><p className="sub">Your purchase orders with all terms, special instructions, delivery schedule, receipts and a PO copy to view or print.{d?.visibleFrom ? ` POs dated from ${fmtD(d.visibleFrom)}.` : ''}</p></div></div>
    {msg && <div className="msg err">{msg}</div>}
    {d && !d.oracle && <div className="msg info">Purchase orders show here once the portal is connected to Oracle.</div>}
    <SearchPanel id="mypos" quick={{ label: 'PO number', value: f.po, onChange: v => setF({ ...f, po: v }) }}
      tags={([['from', 'From'], ['to', 'To'], ['unit', 'Location']] as [string, string][]).filter(([k]) => (f as any)[k]).map(([k, l]) => ({ label: `${l}: ${(f as any)[k]}`, clear: () => setF({ ...f, [k]: '' }) }))}>
      <div className="fld"><label htmlFor="pof">PO number</label><input id="pof" value={f.po} onChange={e => setF({ ...f, po: e.target.value })} /></div>
      <div className="fld"><label htmlFor="pod1">PO date from</label><input id="pod1" type="date" value={f.from} onChange={e => setF({ ...f, from: e.target.value })} /></div>
      <div className="fld"><label htmlFor="pod2">PO date to</label><input id="pod2" type="date" value={f.to} onChange={e => setF({ ...f, to: e.target.value })} /></div>
      <div className="fld"><label htmlFor="pou">Dorf Ketal location (OU)</label><select id="pou" value={f.unit} onChange={e => setF({ ...f, unit: e.target.value })}><option value="">All</option>{units.map(u => <option key={u}>{u}</option>)}</select></div>
    </SearchPanel>
    {d?.oracle && !list.length && <div className="card empty">No open purchase order.</div>}
    {list.map((p: any) => <div className="card" key={p.poHeaderId} style={{ marginBottom: 12 }}>
      <div className="prow between"><h3 style={{ margin: 0 }}>PO {p.poNumber} · {p.unit} <Pill k="ok">{p.status}</Pill></h3>
        <span className="prow" style={{ gap: 8 }}>{p.copyId ? <a className="btn sm ghost" href={`/api/po-copy/${p.copyId}`} target="_blank" rel="noreferrer">PO copy</a>
          : <span className="hint small">PO copy being prepared</span>}
          <button className="btn sm" onClick={() => setOpen(p)}>Open PO</button></span></div>
      <dl className="kv kv3" style={{ marginTop: 10 }}>
        <div><dt>PO date / rev</dt><dd>{fmtD(p.poDate)} · Rev {p.revision}</dd></div>
        <div><dt>Buyer</dt><dd>{p.buyer ?? '—'}</dd></div>
        <div><dt>Ship-to</dt><dd>{p.shipTo}</dd></div>
        <div><dt>Value incl. GST</dt><dd>{inr(p.valueInclGst, p.currency)}</dd></div>
        <div><dt>Payment terms</dt><dd>{p.termsDescription ?? p.terms ?? '—'}</dd></div>
        <div><dt>Special instructions</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{p.note ?? '—'}</dd></div></dl>
      <div className="wrap" style={{ marginTop: 10 }}><table className="tbl"><thead><tr><th>Line</th><th>Item</th><th className="num">Ordered</th><th>Need-by</th><th className="num">Received</th><th className="num">Invoiced</th><th className="num">Open to invoice</th></tr></thead>
        <tbody>{p.lines.map((l: any) => <tr key={`${l.lineNum}.${l.shipmentNum}`}><td>{l.lineNum}{l.shipmentNum > 1 ? `.${l.shipmentNum}` : ''}</td><td>{l.item}</td>
          <td className="num nw">{num(l.qty)} {l.uom}</td><td>{fmtD(l.needBy)}</td><td className="num">{num(l.received)}</td><td className="num">{num(l.invoiced)}</td>
          <td className="num">{l.openToInvoice > 0 ? <b>{num(l.openToInvoice)}</b> : num(l.openToInvoice)}</td></tr>)}</tbody></table></div>
      <p className="hint small" style={{ marginTop: 6 }}><b>Ready to invoice</b>: received quantity not yet invoiced. Bill it under Invoices › Submit invoice with this PO number.</p>
    </div>)}
  </>;
}

// ====================================================================== the PO page (supplier, AP, DK Requester)
const PO_TABS: [string, string][] = [['hdr', 'Header & terms'], ['lines', 'Lines & delivery schedule'], ['grn', 'Receipts (GRN)'], ['inv', 'Invoices & advances'], ['att', 'Attachments'], ['rev', 'Revisions']];   // v48: Revisions
export function PoPage({ orgId, poHeaderId, crumb, back, me }: { orgId: number; poHeaderId: number; crumb: string; back: () => void; me?: Me }) {
  const [p, setP] = useState<any>(null); const [t, setT] = useState('hdr'); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null);
  const load = useCallback(() => api(`/api/po/${poHeaderId}?orgId=${orgId}`).then(setP).catch(e => setMsg({ t: 'err', s: e.message })), [orgId, poHeaderId]);
  useEffect(() => { load(); }, [load]);
  const waiting = !!p?.copies?.some((c: any) => c.status === 'REQUESTED');
  useEffect(() => { if (!waiting) return; const t = setInterval(load, 15_000); return () => clearInterval(t); }, [waiting, load]);
  if (!p) return msg ? <div className="msg err">{msg.s}</div> : null;
  const copy = p.copies.find((c: any) => c.status === 'DONE');
  // v48: approved revisions 0..n (DK users: the last approved one while a revision is in progress; suppliers see only approved ones)
  const apprRev: number | null = p.pendingRevision ? p.pendingRevision.approvedRevision : (/^Approved/.test(String(p.status)) ? p.revision : null);
  const cnt: Record<string, number> = { lines: p.lines.length, grn: p.receipts.length, inv: p.invoices.length + p.advances.length, att: p.copies.filter((c: any) => c.status === 'DONE').length,
    rev: apprRev != null ? apprRev + 1 : 0 };
  // v46d (Mitesh 30-Nov point 13a): the print is submitted at once; the page checks every 15 seconds until the PDF is in (or it fails)
  const print = async () => {
    try {
      const r = await api<any>(`/api/pos/${poHeaderId}/print`, { orgId });
      setMsg(r.status === 'DONE' ? { t: 'ok', s: `PO copy ${r.ref} is already printed` }
        : r.status === 'REQUESTED' ? { t: 'ok', s: `PO copy ${r.ref}: Oracle print request${showIds() ? ` ${r.requestId}` : ''} submitted – the PDF shows here within a minute or two of Oracle finishing` }
        : { t: 'err', s: `PO copy ${r.ref}: Oracle did not take the print request${r.error ? ` – ${r.error}` : ''}. It is tried again within 5 minutes.` });
      load();
    } catch (e: any) { setMsg({ t: 'err', s: e.message }); }
  };
  const kv = (k: string, v: React.ReactNode) => <div><dt>{k}</dt><dd>{v ?? '—'}</dd></div>;
  let body: React.ReactNode = null;
  // prototype f_po_t0: Order | Parties side by side, Commercial terms, Special instructions, Terms and conditions
  if (t === 'hdr') body = <>
    <div className="po-2col">
      <div className="card"><h3>Order</h3><dl className="kv kv2" style={{ marginTop: 8 }}>
        {kv('PO number', <span className="mono">{p.poNumber}</span>)}{kv('Type / revision', `${String(p.type ?? 'STANDARD').charAt(0)}${String(p.type ?? 'STANDARD').slice(1).toLowerCase()} · Rev ${p.revision}`)}
        {kv('PO date', fmtD(p.poDate))}{kv('Status', <Pill k="ok">{p.status}</Pill>)}{kv('Approved', fmtD(p.approvedDate))}{kv('Buyer', p.buyer)}{kv('Currency', p.currency)}
        {kv('Supplier quotation', p.quotation)}{p.vendorOrderNum && kv('Supplier order no.', p.vendorOrderNum)}</dl></div>
      <div className="card"><h3>Parties</h3><dl className="kv kv2" style={{ marginTop: 8 }}>
        {kv('Supplier', `${p.supplier.name ?? '—'}${p.supplier.number ? ` · ${p.supplier.number}` : ''}`)}{kv('Supplier GSTIN', <span className="mono">{p.supplier.gstin ?? '—'}</span>)}
        {kv('Operating unit', showIds() ? `${p.ouName ?? ''} (ORG_ID ${p.orgId})` : (p.ouName ?? ouName(p.orgId)))}
        {/* v46d (Mitesh 30-Nov point 12): Bill to (location, address, DK GSTIN) and Ship to (location, address) */}
        {p.billTo ? <>{kv('Bill to', <>{p.billTo.location ?? p.billTo.code}{p.billTo.code && p.billTo.location ? <span className="hint small"> · {p.billTo.code}</span> : null}
            {p.billTo.address && <div className="small">{p.billTo.address}</div>}</>)}
          {kv('DK GSTIN (bill to)', <>{<span className="mono">{p.billTo.dkGstin ?? '—'}</span>}{p.billTo.gstinNote && <div className="small hint">{p.billTo.gstinNote}</div>}</>)}
          {kv('Ship to', <>{p.shipTo.location ?? p.shipTo.code}{p.shipTo.code && p.shipTo.location ? <span className="hint small"> · {p.shipTo.code}</span> : null}
            {p.shipTo.address && <div className="small">{p.shipTo.address}</div>}</>)}
          {p.lines.some((l: any) => l.shipElsewhere) && kv('Lines shipped elsewhere', <span className="small">{p.lines.filter((l: any) => l.shipElsewhere).length} line(s) – see Lines & delivery schedule</span>)}</>
        : <>{kv('Ship-to / bill-to', `${p.shipTo.location ?? ''}${p.shipTo.code ? ` · ${p.shipTo.code}` : ''}`)}
          {kv('DK GSTIN', <span className="mono">{p.shipTo.dkGstin}</span>)}</>}</dl></div></div>
    <div className="card"><h3>Commercial terms</h3><dl className="kv kv2" style={{ marginTop: 8 }}>
      {kv('Payment terms', p.termsDescription ? `${p.termsDescription} (${p.terms ?? '—'})` : p.terms)}{kv('Freight', p.freight)}{kv('FOB / delivery basis', p.fob)}{kv('Carrier', p.carrier)}</dl></div>
    {/* v48f (tracker row 35): duty drawback fields of the PO (header DFF "DKC PO Additional Fields") */}
    {p.dbk && <div className="card"><h3>Duty drawback (DBK)</h3><dl className="kv kv2" style={{ marginTop: 8 }}>{kv('Bill of Export', p.dbk.billOfExport)}{kv('Claimed by', p.dbk.claimedBy)}{kv('Scheme', p.dbk.scheme)}</dl>
      {p.dbk.exim && <p className="small hint">Advances on this PO are paid from foreign currency inward and reviewed by the EXIM Team.</p>}</div>}
    <div className="card"><h3>Special instructions</h3><p style={{ whiteSpace: 'pre-wrap', marginTop: 8 }}>{p.note ?? '—'}</p>
      {p.noteToReceiver && <><h3 style={{ marginTop: 12 }}>Note to receiver</h3><p style={{ whiteSpace: 'pre-wrap' }}>{p.noteToReceiver}</p></>}</div>
    <div className="card"><h3>Terms and conditions</h3><p className="hint" style={{ marginTop: 8 }}>As printed on the PO copy (Attachments tab).</p></div></>;
  else if (t === 'lines') body = <div className="card"><div className="wrap"><table className="tbl"><thead><tr><th>Line</th><th>Item / description</th><th>HSN</th><th className="num">Qty</th><th>UOM</th><th className="num">Rate</th>
    <th className="num">Amount</th><th>GST</th><th className="num">GST amt</th><th>Need-by</th><th>Promised</th><th>Ship-to</th><th className="num">Received</th><th className="num">Billed</th><th className="num">Open</th></tr></thead>
    <tbody>{p.lines.map((l: any) => <tr key={l.poLineLocationId}><td>{l.lineNum}{l.shipmentNum > 1 ? `.${l.shipmentNum}` : ''}</td>
      <td>{l.itemCode && <div className="mono small">{l.itemCode}</div>}{l.item}{l.lineNote && <div className="small hint">{l.lineNote}</div>}</td><td className="mono">{l.hsnSac ?? '—'}</td>
      <td className="num">{num(l.qty)}</td><td>{l.uom}</td><td className="num">{inr(l.price, p.currency)}</td><td className="num">{inr(l.amount, p.currency)}</td><td className="nw">{l.gst ?? '—'}</td>
      <td className="num">{l.gstAmount === null ? '—' : inr(l.gstAmount, p.currency)}</td><td>{fmtD(l.needBy)}</td><td>{fmtD(l.promised)}</td>
      <td>{l.shipTo ?? '—'}{l.shipElsewhere && <><div><Pill k="warn">Not the PO ship-to</Pill></div>{l.shipToAddress && <div className="small hint">{l.shipToAddress}</div>}</>}</td>
      <td className="num">{num(l.received)}</td><td className="num">{num(l.billed)}</td><td className="num">{num(l.open)}</td></tr>)}</tbody>
    <tfoot><tr><td colSpan={6}>Total</td><td className="num">{inr(p.value, p.currency)}</td><td /><td className="num">{inr(p.gst, p.currency)}</td><td colSpan={6}>PO value incl. GST {inr(p.valueInclGst, p.currency)}</td></tr></tfoot></table></div></div>;
  else if (t === 'grn') body = <div className="card">{p.receipts.length ? <div className="wrap"><table className="tbl"><thead><tr><th>GRN</th><th>Receipt date</th><th>Gate inward</th><th>PO line</th><th className="num">Received</th>
    <th className="num">Accepted</th><th className="num">Rejected</th><th className="num">Delivered</th><th className="num">Returned</th><th>Your DC / invoice</th><th>Invoice</th></tr></thead>
    <tbody>{p.receipts.map((g: any) => <tr key={g.shipmentLineId}><td className="mono">{g.receiptNum}</td><td>{fmtD(g.receiptDate)}</td>
      <td>{g.gateDate ? fmtD(g.gateDate) : '—'}{g.gateEntryNo && <div className="small mono">{g.gateEntryNo}</div>}</td><td>{g.poLine}</td>
      <td className="num nw">{num(g.received)} {g.uom}</td><td className="num">{num(g.accepted)}</td><td className="num">{num(g.rejected)}</td><td className="num">{num(g.delivered)}</td>
      <td className="num">{g.returned ? num(g.returned) : ''}</td><td className="small">{g.packingSlip ?? ''}</td><td className="small">{g.invoice}</td></tr>)}</tbody></table></div>
    : <p className="hint">Nothing received yet.</p>}</div>;
  else if (t === 'inv') body = <><div className="card"><h3>Invoices against this PO</h3>{p.invoices.length ? <div className="wrap" style={{ marginTop: 8 }}><table className="tbl"><thead><tr><th>Invoice</th><th>Date</th><th className="num">Amount</th><th>Status</th><th>Voucher</th><th>Paid on</th><th>Payment ref</th><th>UTR</th><th className="num">Amount paid</th></tr></thead>
    <tbody>{p.invoices.map((x: any) => <tr key={`${x.source}${x.id}`}><td>{x.invoiceNum}{x.ref && <div className="small mono">{x.ref}</div>}{x.source === 'ORACLE' && <div className="small hint">Oracle (from GRN {x.receiptNum})</div>}</td>
      <td>{fmtD(x.date)}</td><td className="num">{inr(x.amount, p.currency)}</td>
      <td>{x.status}{x.canBill && <div><button className="btn sm" style={{ marginTop: 4 }} onClick={() => billGrn(x.poNumber, x.receiptNum)}>Submit invoice for this GRN</button></div>}</td>
      <td className="mono small">{x.voucher ?? '—'}</td>
      {/* v48f (tracker row 22): payment details of each booked invoice, from the portal's copy of Oracle payments */}
      <td>{x.paidOn ? fmtD(x.paidOn) : '—'}</td><td className="mono small">{x.paymentRef ?? '—'}</td><td className="mono small">{x.utr ?? '—'}</td><td className="num">{x.amountPaid != null ? inr(x.amountPaid, p.currency) : '—'}</td></tr>)}</tbody></table></div> : <p className="hint">None.</p>}</div>
    <div className="card"><h3>Advances against this PO</h3>{p.advances.length ? <table className="tbl" style={{ marginTop: 8 }}><thead><tr><th>Advance</th><th>Date</th><th className="num">Amount</th><th>Status</th></tr></thead>
      <tbody>{p.advances.map((a: any) => <tr key={a.id}><td>{a.invoiceNum}<div className="small mono">{a.ref}</div></td><td>{fmtD(a.date)}</td><td className="num">{inr(a.amount, p.currency)}</td><td>{a.status}</td></tr>)}</tbody></table> : <p className="hint">None.</p>}</div></>;
  else if (t === 'rev') body = <RevisionsTab orgId={orgId} poHeaderId={poHeaderId} pending={p.pendingRevision} supplier={!me} />;
  else if (t === 'att') body = <div className="card"><h3>PO copy</h3><div className="wrap" style={{ marginTop: 8 }}><table className="tbl"><thead><tr><th>File</th><th>Category</th><th /></tr></thead>
    <tbody>{p.copies.filter((c: any) => c.status === 'DONE').map((c: any) => <tr key={`c${c.id}`}><td>PO copy (revision {c.revision}) <span className="mono small">{c.ref}</span>{c.emailedTo && <div className="small hint">E-mailed to {c.emailedTo}</div>}</td>
      <td>Purchase order</td><td><a href={`/api/po-copy/${c.id}`} target="_blank" rel="noreferrer">View</a></td></tr>)}
      {!p.copies.some((c: any) => c.status === 'DONE') && <tr><td colSpan={3} className="hint">The PO copy is printed within 15 minutes of approval.</td></tr>}</tbody></table></div>
    {p.copies.some((c: any) => c.status !== 'DONE') && <><h3 style={{ marginTop: 12 }}>PO copies not printed yet</h3><table className="tbl">
      <thead><tr><th>Copy</th><th>Rev</th><th>Status</th><th className="num">Tries</th><th>Oracle request</th><th>Last try</th><th>Next try</th><th>Last error</th></tr></thead>
      <tbody>{p.copies.filter((c: any) => c.status !== 'DONE').map((c: any) =>
      <tr key={c.id}><td className="mono">{c.ref}</td><td>{c.revision}</td>
        <td><Pill k={c.status === 'FAILED' ? 'bad' : 'info'}>{c.status === 'TO_PRINT' ? 'Waiting to print' : c.status === 'REQUESTED' ? 'Printing in Oracle' : 'Failed – use Print now'}</Pill></td>
        <td className="num">{c.attempts}</td><td className="mono">{c.requestId ?? '—'}</td><td className="small">{c.triedAt ? fmtDT(c.triedAt) : '—'}</td>
        <td className="small">{c.nextTry ?? '—'}</td><td className="small" style={{ color: c.error ? 'var(--fail)' : undefined }}>{c.error ?? ''}</td></tr>)}</tbody></table></>}</div>;
  return <>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="card">
      <div className="prow between"><div className="prow" style={{ gap: 10 }}><button className="btn sm ghost" aria-label="Back" onClick={back}>←</button>
        <div><div className="hint small">{crumb} › PO</div><h1 style={{ margin: 0 }}>PO {p.poNumber} <Pill k="ok">{p.status}</Pill></h1></div></div>
        <span className="prow" style={{ gap: 8 }}>{copy ? <a className="btn" href={`/api/po-copy/${copy.id}`} target="_blank" rel="noreferrer">View / print PO copy</a> : <span className="hint small">PO copy not printed yet</span>}
          {me && has(me, 'AP_FINANCE') && <button className="btn sm ghost" onClick={print}>Print the PO copy now</button>}</span></div>
      <dl className="kv kv5" style={{ marginTop: 10 }}>
        <div><dt>Supplier</dt><dd>{p.supplier.name ?? '—'}</dd><div className="hint small">{p.supplier.number}</div></div>
        <div><dt>Ship to</dt><dd>{p.shipTo.location ?? '—'}</dd><div className="hint small">{p.shipTo.code}</div></div>
        <div><dt>PO date</dt><dd>{fmtD(p.poDate)}</dd><div className="hint small">Rev {p.revision}</div></div>
        <div><dt>Buyer</dt><dd>{p.buyer ?? '—'}</dd><div className="hint small">{p.terms}</div></div>
        <div><dt>PO value</dt><dd>{inr(p.valueInclGst, p.currency)}</dd><div className="hint small">incl. GST {inr(p.gst, p.currency)}</div></div></dl></div>
    {p.pendingRevision && <RevisionCard r={p.pendingRevision} currency={p.currency} />}
    <div className="steps" role="tablist" style={{ marginTop: 12 }}>{PO_TABS.map(([k, l]) => <button key={k} role="tab" aria-current={t === k ? 'step' : undefined} onClick={() => setT(k)}>{l}{cnt[k] ? <span className="cnt"> {cnt[k]}</span> : null}</button>)}</div>
    {body}
  </>;
}

// ====================================================================== Purchase orders (Finance, DK Requester)
export function PurchaseOrders({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [req, setReq] = useState(false); const [msg, setMsg] = useState<string | null>(null);
  const [f, setF] = useState({ po: '', vendor: '', from: '', to: '', org: '', shipTo: '', status: '', buyer: '' }); const [q, setQ] = useState(f);
  const [open, setOpen] = useState<any>(null);
  useEffect(() => { let c: string | null = null; try { c = sessionStorage.getItem('dkap.po.openCopy'); sessionStorage.removeItem('dkap.po.openCopy'); } catch { /* none */ }
    if (c) api<any>(`/api/po-copy-info/${c}`).then(r => setOpen({ orgId: r.orgId, poHeaderId: r.poHeaderId })).catch(e => setMsg(e.message)); }, []);   // v48f row 18
  useEffect(() => { const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
    api<any>(`/api/pos?${p}`).then(r => { setRows(r.pos); setReq(!!r.requester); setMsg(null); }).catch(e => setMsg(e.message)); }, [q]);
  if (open) return <PoPage orgId={open.orgId} poHeaderId={open.poHeaderId} crumb="Purchase orders" back={() => setOpen(null)} me={me} />;
  const shipTos = [...new Set(rows.map(r => r.shipTo).filter(Boolean))].sort() as string[];
  const set = (k: string, v: string) => setF({ ...f, [k]: v });
  return <>
    <div className="head"><div><h1>Purchase orders</h1><p className="sub">{req ? 'The POs you requested, raised or approved: header, terms, lines, delivery schedule, receipts, invoices and advances. Read-only from Oracle.'
      : 'Read-only from Oracle: header, terms, lines, delivery schedule, receipts, invoices and advances. Newest first.'}</p></div></div>
    {msg && <div className="msg err">{msg}</div>}
    <SearchPanel id="pos" onSearch={() => setQ(f)} quick={{ label: 'PO number or vendor', value: f.vendor || f.po, onChange: v => setF({ ...f, po: /^\d+$/.test(v.trim()) ? v : '', vendor: /^\d+$/.test(v.trim()) ? '' : v }) }}
      tags={([['po', 'PO'], ['vendor', 'Vendor'], ['from', 'From'], ['to', 'To'], ['org', 'OU'], ['shipTo', 'Ship-to'], ['status', 'Status'], ['buyer', 'Buyer']] as [string, string][])
        .filter(([k]) => (q as any)[k]).map(([k, l]) => ({ label: `${l}: ${(q as any)[k]}`, clear: () => { const n = { ...f, [k]: '' }; setF(n); setQ(n); } }))}>
      <div className="fld"><label htmlFor="f1">PO number</label><input id="f1" value={f.po} onChange={e => set('po', e.target.value)} /></div>
      <div className="fld wide"><label htmlFor="f2">Vendor name or number</label><input id="f2" value={f.vendor} onChange={e => set('vendor', e.target.value)} /></div>
      <div className="fld"><label htmlFor="f3">PO date from</label><input id="f3" type="date" value={f.from} onChange={e => set('from', e.target.value)} /></div>
      <div className="fld"><label htmlFor="f4">PO date to</label><input id="f4" type="date" value={f.to} onChange={e => set('to', e.target.value)} /></div>
      <div className="fld"><label htmlFor="f5">OU</label><select id="f5" value={f.org} onChange={e => set('org', e.target.value)}><option value="">All</option>
        {[['1801', 'Mundra'], ['102', 'Dadra'], ['722', 'Taloja / Mumbai'], ['1499', 'Lote'], ['1193', 'Dahej']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
      <div className="fld"><label htmlFor="f6">Ship-to location</label><select id="f6" value={f.shipTo} onChange={e => set('shipTo', e.target.value)}><option value="">All</option>{shipTos.map(s => <option key={s}>{s}</option>)}</select></div>
      <div className="fld"><label htmlFor="f7">Status</label><select id="f7" value={f.status} onChange={e => set('status', e.target.value)}><option value="">All</option><option value="OPEN">Open</option><option value="CLOSED">Closed</option></select></div>
      <div className="fld"><label htmlFor="f8">Buyer</label><input id="f8" value={f.buyer} onChange={e => set('buyer', e.target.value)} /></div>
      <button className="btn" onClick={() => setQ(f)}>Search</button></SearchPanel>
    <DataTable id="pos" title="Purchase orders" rows={rows} sticky={1} onRow={(r: any) => setOpen(r)} empty="No purchase order." cols={[
      { key: 'poNumber', label: 'PO', render: (r: any) => <span className="mono link">{r.poNumber}</span> },
      { key: 'supplier', label: 'Supplier', value: (r: any) => `${r.supplier} ${r.supplierNumber}`, render: (r: any) => <>{r.supplier} <span className="small hint">{r.supplierNumber}</span></> },
      { key: 'unit', label: 'OU' }, { key: 'shipTo', label: 'Ship-to' }, { key: 'poDate', label: 'Date', date: true }, { key: 'buyer', label: 'Buyer' },
      { key: 'status', label: 'Status', render: (r: any) => <Pill k={r.status === 'Open' ? 'ok' : ''}>{r.status}</Pill> },
      { key: 'valueInclGst', label: 'Value incl. GST', num: true, render: (r: any) => inr(r.valueInclGst, r.currency) },
      { key: 'receivedPct', label: 'Received', num: true, render: (r: any) => `${r.receivedPct}%` }, { key: 'billedPct', label: 'Billed', num: true, render: (r: any) => `${r.billedPct}%` },
      { key: 'copy', label: '', noFilter: true, value: (r: any) => r.copyId ? 'PO copy' : '', render: (r: any) => r.copyId ? <a href={`/api/po-copy/${r.copyId}`} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()}>PO copy</a> : null }]} />
    {!req && <FailedCopies />}
  </>;
}
function FailedCopies() {
  const [rows, setRows] = useState<any[]>([]);
  useEffect(() => { api<any[]>('/api/po-copies/failed').then(setRows).catch(() => {}); }, []);
  if (!rows.length) return null;
  return <div className="card" style={{ marginTop: 12 }}><h3>PO copies that could not be printed</h3><table className="tbl" style={{ marginTop: 8 }}><thead><tr><th>Copy</th><th>OU</th><th>PO</th><th>Rev</th><th className="num">Tries</th><th>Last error</th></tr></thead>
    <tbody>{rows.map(f => <tr key={f.id}><td className="mono">{f.ref}</td><td>{ouName(f.org_id)}</td><td>{f.po_number}</td><td>{f.revision_num}</td><td className="num">{f.attempts}</td><td className="small">{f.last_error}</td></tr>)}</tbody></table></div>;
}

export function ErsUnclaimed() {
  const [rows, setRows] = useState<any[] | null>(null); const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { api<any[]>('/api/po/unclaimed').then(setRows).catch(e => setMsg(e.message)); }, []);
  return <>
    <div className="head"><div><h1>ERS not claimed</h1><p className="sub">Invoices Oracle created from a receipt (Pay on Receipt) for a portal supplier, dated on or after go-live, with no portal bill after 15 days
      (setting po_match.unclaimedDays). Ask the supplier to submit the bill, or check the GRN.</p></div></div>
    {msg && <div className="msg err">{msg}</div>}
    {rows && <DataTable id="ersun" title="ERS not claimed" rows={rows} sticky={2} empty="Every ERS invoice of a portal supplier has a portal bill (or the go-live date is not set in Masters › Settings)." cols={[
      { key: 'days', label: 'Days', num: true }, { key: 'supplier', label: 'Supplier' }, { key: 'ersNum', label: 'ERS invoice', render: (r: any) => <span className="mono">{r.ersNum}</span> },
      { key: 'receiptNum', label: 'GRN' }, { key: 'supplierInvoice', label: 'Supplier DC / invoice on GRN' }, { key: 'orgId', label: 'ORG_ID' },
      { key: 'date', label: 'Date', date: true }, { key: 'amount', label: 'Amount', num: true, total: true }]} />}
  </>;
}

// ====================================================================== bill review: the PO parts
const SEV: Record<string, string> = { HIGH: 'bad', MEDIUM: 'warn', LOW: 'info' };
const STATUS_PILL: Record<string, string> = { Matched: 'ok', Review: 'warn', Exception: 'bad' };
/** The 3-way match tab (prototype): grid, match analysis (on the page, no pop-up), GRN links, issue cards, LD proposal. */
export function PoMatchTab({ id, v, me, supplier, onChanged }: { id: number; v: any; me?: Me; supplier?: boolean; onChanged?: () => void }) {
  const [p, setP] = useState<any>(null); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const [showAn, setShowAn] = useState(false); const [relink, setRelink] = useState<{ lineNo: number; grn: number[]; reason: string } | null>(null);
  const [lowNote, setLowNote] = useState('');
  const url = supplier ? `/api/supplier/invoices/${id}/po` : `/api/invoices/${id}/po`;
  const load = useCallback(() => api(url).then(setP).catch(e => setMsg({ t: 'err', s: e.message })), [url]);
  useEffect(() => { load(); }, [load]);
  if (!p) return msg ? <div className="msg err">{msg.s}</div> : <div className="card">Loading the match…</div>;
  const ap = !supplier && !!me && has(me, 'AP_FINANCE') && ['AP_REVIEW', 'RELEASED'].includes(v.status);
  const run = async (path: string, body: any, ok: string) => {
    setBusy(true); setMsg(null);
    try {
      const r = await api<any>(`/api/invoices/${id}/po/${path}`, body); setP(r);
      let s = ok + (r.fix ? ` ${r.fix.email ? (r.fix.redirected ? `No contact found for that team: sent to the AP review owner ${r.fix.email} to redirect.` : `E-mailed ${r.fix.email}.`) : 'No contact found and no AP review owner for this unit (Masters › Stores contacts / Work owners).'}` : '');
      if (r.raiseDebitNote) {
        const dn = await api<any>('/api/ld-memos', { mode: 'AGAINST', caseId: v.caseId, against: r.raiseDebitNote.against ?? `P${id}`, ouLocationId: v.ouLocationId,
          amount: r.raiseDebitNote.amount, reason: r.raiseDebitNote.reason, reasonCode: r.raiseDebitNote.reasonCode, poNumber: v.poNumber }).catch((e: any) => ({ error: e.message }));
        s += dn.error ? ` The debit note could not be raised: ${dn.error}` : ' Debit note raised: a second AP Finance user approves it (Invoices › Debit notes on suppliers).';
      }
      setMsg({ t: 'ok', s }); onChanged?.();
    } catch (e: any) { setMsg({ t: 'err', s: e.message }); } finally { setBusy(false); }
  };
  const lowOpen = (p.issues ?? []).filter((i: any) => !i.decision && i.severity === 'LOW' && i.code !== 'LD');
  return <>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="card">
      <div className="prow between"><div><div className="small hint">THREE-WAY MATCH</div><h3 style={{ margin: 0 }}>Bill {v.invoiceNum} vs PO {p.poNumber}</h3></div>
        <span className="prow" style={{ gap: 8 }}><Pill k={p.matching === 'MATCHED' ? 'ok' : 'warn'}>{p.matching === 'MATCHED' ? 'Matched' : 'Review required'}</Pill>
          <button className="btn sm ghost" aria-expanded={showAn} onClick={() => setShowAn(!showAn)}>{showAn ? 'Close match analysis' : 'Open match analysis'}</button>
          {ap && <button className="btn sm ghost" disabled={busy} onClick={() => run('recheck', {}, 'Checked Oracle again.')}>Check Oracle again</button>}</span></div>
      {!p.oracle && <p className="hint">Oracle could not be read just now: the PO and receipt columns show when it can.</p>}
      {p.poRevision && <div className="msg warn" style={{ marginTop: 8 }}><b>PO revision waiting for approval</b> ({String(p.poRevision.status).toLowerCase()}, revision {p.poRevision.revision}).
        The bill can be released once Oracle shows the PO approved again.{p.poRevision.since ? ` Waiting since ${fmtD(p.poRevision.since)}.` : ''}
        {' The buyer is reminded every Monday while it waits more than 7 days.'}</div>}
      <div className="wrap" style={{ marginTop: 10 }}><table className="tbl"><thead>
        <tr><th rowSpan={2}>Item</th><th colSpan={3} className="c">PO</th><th colSpan={4} className="c">Receipt</th><th colSpan={3} className="c">Bill</th><th rowSpan={2}>Status</th></tr>
        <tr><th className="num">Qty</th><th className="num">Rate</th><th>GST</th><th className="num">Received</th><th>GRN</th><th className="num">Billed before</th><th className="num">Available</th><th className="num">Qty</th><th className="num">Rate</th><th>GST</th></tr></thead>
        <tbody>{p.match.map((m: any) => <tr key={m.lineNo}><td>{m.item}{m.poLine && <div className="small hint">PO line {String(m.poLine).replace(/\.1$/, '')}</div>}</td>
          <td className="num">{num(m.po?.qty)}</td><td className="num">{m.po ? inr(m.po.rate).replace('₹', '') : '—'}</td><td className="nw">{m.po?.gst ?? '—'}</td>
          <td className="num">{num(m.receipt.received)}</td><td className="mono small">{m.receipt.grns.join(', ') || '—'}</td><td className="num">{m.receipt.billedBefore ? num(m.receipt.billedBefore) : 'None'}</td><td className="num">{num(m.receipt.available)}</td>
          <td className="num">{num(m.bill.qty)}</td><td className="num">{inr(m.bill.rate).replace('₹', '')}</td><td className="nw">{m.bill.gst}</td>
          <td><Pill k={STATUS_PILL[m.status] ?? ''}>{m.status}</Pill></td></tr>)}</tbody></table></div>
      <p className="hint small">Amounts in {v.currency ?? 'INR'}, before GST.</p>
      {showAn && <div className="card" style={{ background: 'var(--soft)', marginTop: 8 }}>
        <h3>Match analysis: {v.invoiceNum}</h3>
        {!supplier && <dl className="kv kv5" style={{ marginTop: 8 }}><div><dt>Issues open</dt><dd>{p.analysis.open}/{(p.issues ?? []).length + (p.analysis.grnConfirm ? 1 : 0)}</dd></div>
          <div><dt>High</dt><dd>{p.analysis.high}</dd></div><div><dt>Medium</dt><dd>{p.analysis.medium}</dd></div><div><dt>Low</dt><dd>{p.analysis.low}</dd></div><div><dt>Lines</dt><dd>{p.analysis.lines}</dd></div></dl>}
        <p className="small">{supplier ? '' : p.analysis.open ? 'Review recommended before approval. Medium and low issues can be accepted by AP Finance with a comment.' : 'No open issue.'} Analysed {fmtD(p.analysis.at)} · three-way match.</p>
        <h3 style={{ marginTop: 10 }}>GRN details</h3>
        <table className="tbl"><thead><tr><th>GRN</th><th>Date</th><th>Gate entry</th><th className="num">Received</th><th className="num">Delivered</th><th className="num">Returned</th><th>DC / invoice</th></tr></thead>
          <tbody>{p.grnDetails.map((g: any, i: number) => <tr key={i}><td className="mono">{g.receiptNum}</td><td>{fmtD(g.receiptDate)}</td><td className="mono small">{g.gateEntryNo ?? '—'}</td>
            <td className="num">{num(g.received)}</td><td className="num">{num(g.delivered)}</td><td className="num">{g.returned ? num(g.returned) : ''}</td><td className="small">{g.packingSlip ?? ''}</td></tr>)}</tbody></table></div>}
    </div>
    {!supplier && (p.analysis.grnConfirm || ap) && <div className="card">
      <div className="prow between"><h3 style={{ margin: 0 }}>GRN links</h3>{p.analysis.grnConfirm && ap && <button className="btn sm" disabled={busy} onClick={() => run('confirm-grn', {}, 'GRN links confirmed.')}>Confirm the GRN links</button>}</div>
      {p.analysis.grnConfirm && <p className="hint">{p.isImport ? 'Import bill: AP confirms every GRN link.' : 'The supplier picked a GRN that scored below 80. Confirm it, or link the right one.'}</p>}
      <table className="tbl" style={{ marginTop: 6 }}><thead><tr><th>Line</th><th>GRN</th><th className="num">Qty</th><th>Linked by</th><th className="num">Score</th>{ap && <th />}</tr></thead>
        <tbody>{p.match.map((m: any) => { const ks = p.links.filter((k: any) => k.lineNo === m.lineNo);
          return <tr key={m.lineNo}><td>{m.lineNo}</td><td className="mono">{ks.map((k: any) => k.receiptNum).join(', ') || '—'}</td><td className="num">{num(ks.reduce((a: number, k: any) => a + k.qty, 0))}</td>
            <td className="small">{ks.map((k: any) => k.method === 'AUTO' ? 'Portal (auto)' : k.method === 'AP' ? `AP${k.linkedBy ? ` · ${k.linkedBy}` : ''}` : 'Supplier').join(', ')}</td>
            <td className="num">{ks.map((k: any) => k.score ?? '').join(', ')}</td>
            {ap && <td><button className="btn sm ghost" onClick={() => setRelink({ lineNo: m.lineNo, grn: ks.map((k: any) => k.shipmentLineId), reason: '' })}>Change</button></td>}</tr>; })}</tbody></table>
      {relink && <div style={{ marginTop: 10 }}><b>Line {relink.lineNo}: pick the GRN(s)</b>
        {!(p.candidates?.[relink.lineNo] ?? []).length ? <p className="hint">No GRN for this PO line in Oracle.</p> :
          <table className="tbl" style={{ marginTop: 6 }}><thead><tr><th>Use</th><th>GRN</th><th>Date</th><th className="num">Available</th><th className="num">Score</th><th>Why</th></tr></thead>
            <tbody>{(p.candidates?.[relink.lineNo] ?? []).map((c: any) => <tr key={c.shipmentLineId}><td><input type="checkbox" aria-label={`Use GRN ${c.receiptNum}`} checked={relink.grn.includes(c.shipmentLineId)}
              onChange={e => setRelink({ ...relink, grn: e.target.checked ? [...relink.grn, c.shipmentLineId] : relink.grn.filter(x => x !== c.shipmentLineId) })} /></td>
              <td className="mono">{c.receiptNum}</td><td>{fmtD(c.receiptDate)}</td><td className="num">{num(c.available)}</td><td className="num">{c.score}</td><td className="small">{c.why.join(', ')}</td></tr>)}</tbody></table>}
        <div className="prow" style={{ marginTop: 8, gap: 8 }}><input aria-label="Reason" placeholder="Reason (kept in the audit trail)" style={{ minWidth: 320 }} value={relink.reason} onChange={e => setRelink({ ...relink, reason: e.target.value })} />
          <button className="btn sm" disabled={busy || !relink.grn.length || relink.reason.trim().length < 3} onClick={async () => { await run('link-grn', { lineNo: relink.lineNo, grn: relink.grn.map(s => ({ shipmentLineId: s })), reason: relink.reason }, 'GRN linked.'); setRelink(null); }}>Link</button>
          <button className="btn sm ghost" onClick={() => setRelink(null)}>Cancel</button></div></div>}</div>}
    {/* prototype v_inv: the supplier sees the issue cards (no buttons); AP's suggestions and the LD proposal stay internal (server strips them) */}
    {(p.issues ?? []).length > 0 && <>
      {ap && lowOpen.length > 1 && <div className="card prow" style={{ gap: 8 }}><span className="small"><b>{lowOpen.length} low issues</b> can be accepted together with one comment.</span>
        <input aria-label="Comment for the low issues" placeholder="Comment (needed)" style={{ flex: 1 }} value={lowNote} onChange={e => setLowNote(e.target.value)} />
        <button className="btn sm" disabled={busy || lowNote.trim().length < 3} onClick={() => run('accept-low', { note: lowNote }, 'Low issues accepted.').then(() => setLowNote(''))}>Accept all LOW</button></div>}
      {p.issues.map((i: any) => <IssueCard key={i.id} i={i} ap={ap && !i.decision} busy={busy} onDo={(body: any) => run('issue', { checkId: i.id, ...body }, 'Saved.')} />)}</>}
    {!supplier && p.ld && <div className="card"><h3>Late delivery (LD) proposal</h3>
      <p className="hint">The portal proposes, Finance decides. Text found in the PO special instructions:</p>
      <blockquote className="note">{p.ld.clause ? `"${p.ld.clause}"` : 'No LD clause found in the PO.'}</blockquote>
      <table className="tbl" style={{ marginTop: 8 }}><thead><tr><th>Basis</th><th>Due date</th><th>Received</th><th className="num">Days late</th><th className="num">Proposed LD</th></tr></thead>
        <tbody>{p.ld.rows.map((r: any) => <tr key={r.lineNo}><td>{r.basis} (line {r.lineNo})</td><td>{fmtD(r.due)}</td><td>{fmtD(r.received)}</td><td className="num">{r.daysLate}</td>
          <td className="num">{inr(r.proposed)} <span className="small hint">({r.how})</span></td></tr>)}</tbody></table>
      {p.ld.memos.length > 0 && <p className="small">LD debit note{p.ld.memos.length > 1 ? 's' : ''}: {p.ld.memos.map((m: any) => `${m.ref} ${inr(m.amount)} (${m.status === 'PENDING_APPROVAL' ? 'waiting for the second AP Finance user' : m.status})`).join(', ')}</p>}
      {ap && !p.issues.some((i: any) => i.code === 'LD' && i.decision) && <LdAccept proposed={p.ld.proposed} busy={busy} onDo={(amount, note) => run('ld', { amount, note }, amount > 0 ? 'LD accepted.' : 'No LD recorded.')} />}
      {p.issues.some((i: any) => i.code === 'LD' && i.decision) && <p className="small">Decided: {p.issues.find((i: any) => i.code === 'LD').decisionLabel} · {p.issues.find((i: any) => i.code === 'LD').note}</p>}
      <p className="hint small">Accepted LD goes to Oracle as a debit memo through the interface after a second AP Finance user approves it. GST on LD: Tax to confirm.</p></div>}
    {!supplier && p.fixes.length > 0 && <div className="card"><h3>Oracle fixes asked for (e-mail)</h3><table className="tbl" style={{ marginTop: 8 }}><thead><tr><th>Issue</th><th>Team</th><th>E-mailed</th><th>What</th><th>Status</th><th className="num">Reminders</th></tr></thead>
      <tbody>{p.fixes.map((f: any) => <tr key={f.id}><td>{f.code}{f.lineNo ? ` · line ${f.lineNo}` : ''}</td><td>{f.team}</td><td>{f.email ?? <Pill k="warn">no e-mail set</Pill>}</td><td className="small">{f.what}</td>
        <td><Pill k={f.status === 'OPEN' ? 'warn' : 'ok'}>{f.status === 'OPEN' ? 'Waiting for Oracle' : 'Closed'}</Pill>{f.closedNote && <div className="small">{f.closedNote} · {fmtD(f.closedAt)}</div>}</td><td className="num">{f.reminders}</td></tr>)}</tbody></table></div>}
  </>;
}
function IssueCard({ i, ap, busy, onDo }: { i: any; ap: boolean; busy: boolean; onDo: (b: any) => void }) {
  const o = i.options ?? { accept: [], ask: [], preset: null };
  const [accept, setAccept] = useState(o.preset?.action === 'ACCEPT' ? o.preset.value : o.accept[0]?.value ?? '');
  const [ask, setAsk] = useState(o.preset?.action === 'ASK' ? o.preset.value : o.ask[0]?.value ?? '');
  const [note, setNote] = useState('');
  const pre = o.preset?.action;
  return <div className="card issue">
    <div className="prow" style={{ gap: 8 }}><Pill k={SEV[i.severity] ?? ''}>{i.severity}</Pill><b style={{ textTransform: 'uppercase' }}>{i.title}</b></div>
    {i.lineDesc && <div style={{ fontWeight: 600, marginTop: 4 }}>{i.lineDesc}</div>}
    <p style={{ margin: '4px 0' }}>{i.message}</p>
    {i.suggestion && <div className="note info" style={{ margin: '6px 0' }}><b>Suggestion:</b> {i.suggestion}</div>}
    {i.decision ? <p className="small"><Pill k="ok">{i.decisionLabel}</Pill>{i.team ? ` · ${i.team}` : ''} · {i.decidedBy ?? ''} {i.decidedAt ? fmtD(i.decidedAt) : ''}{i.note ? ` · ${i.note}` : ''}</p>
      : ap && i.code !== 'LD' ? <div className="prow" style={{ gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
        <input aria-label={`Comment on ${i.title}`} placeholder="Comment (needed)" style={{ flex: 1, minWidth: 220 }} value={note} onChange={e => setNote(e.target.value)} />
        {o.accept.length > 0 && <span className="prow" style={{ gap: 4 }}>
          {o.accept.length > 1 && <select aria-label="Accept how" value={accept} onChange={e => setAccept(e.target.value)} style={{ width: 'auto' }}>{o.accept.map((x: any) => <option key={x.value} value={x.value}>{x.label}</option>)}</select>}
          <button className={`btn sm ${pre === 'ACCEPT' ? '' : 'ghost'}`} disabled={busy || note.trim().length < 3} title={o.accept.length === 1 ? o.accept[0].label : undefined}
            onClick={() => onDo({ action: 'ACCEPT', outcome: accept, note })}>Accept</button></span>}
        {o.ask.length > 0 && <span className="prow" style={{ gap: 4 }}>
          {o.ask.length > 1 && <select aria-label="Ask whom" value={ask} onChange={e => setAsk(e.target.value)} style={{ width: 'auto' }}>{o.ask.map((x: any) => <option key={x.value} value={x.value}>{x.label}</option>)}</select>}
          <button className={`btn sm ${pre === 'ASK' ? '' : 'ghost'}`} disabled={busy || note.trim().length < 3} title={o.ask.length === 1 ? o.ask[0].label : undefined}
            onClick={() => onDo({ action: 'ASK', outcome: ask, note })}>{o.ask.length === 1 && o.ask[0].value === 'SUPPLIER' ? 'Ask supplier' : 'Ask'}</button></span>}
      </div> : i.code === 'LD' && ap ? <p className="small hint">Decide in the LD proposal below.</p> : null}
  </div>;
}
function LdAccept({ proposed, busy, onDo }: { proposed: number; busy: boolean; onDo: (amount: number, note: string) => void }) {
  const [amt, setAmt] = useState(proposed ? String(proposed) : ''); const [note, setNote] = useState('');
  return <div className="form" style={{ marginTop: 10 }}>
    <Field label="LD amount Finance accepts" hint="Enter ₹, or 0 for no LD"><input inputMode="decimal" value={amt} onChange={e => setAmt(e.target.value)} /></Field>
    <Field label="Comment (needed)"><input value={note} onChange={e => setNote(e.target.value)} /></Field>
    <div><button className="btn" disabled={busy || amt === '' || note.trim().length < 3} onClick={() => onDo(Number(amt) || 0, note)}>{Number(amt) > 0 ? 'Accept LD and raise the debit note' : 'Record no LD'}</button></div></div>;
}

/** v46g point 4: an ERS invoice waiting for the supplier's tax invoice → Submit invoice, with the PO and GRN shown there. */
export function billGrn(po: string, grn: string) {
  try { sessionStorage.setItem('dkap:billGrn', JSON.stringify({ po, grn })); } catch { /* ignore */ }
  location.hash = 'vupload';
}

/** Details tab: what AP keys on Oracle's ERS invoice(s) after release, and what Oracle has now (D07 / 3.24 Q5). */
export function PoOracleCard({ id, v, supplier }: { id: number; v: any; supplier?: boolean }) {
  const [p, setP] = useState<any>(null);
  useEffect(() => { api(supplier ? `/api/supplier/invoices/${id}/po` : `/api/invoices/${id}/po`).then(setP).catch(() => {}); }, [id, supplier, v.status]);
  if (!p) return null;
  const STAGE: Record<string, string> = { GRN_CONFIRM: 'AP to confirm the GRN', CHECKS: 'AP to decide the match issues', ORACLE_FIX: 'Waiting for Oracle to be corrected', READY: 'Matched: AP can approve (release)',
    AWAITING_DELIVERY: 'Waiting for delivery to stores', AWAITING_QC: 'Waiting for quality (QC to accept the lot)', WAITING_ORACLE: 'Waiting for the ERS invoice in Oracle', AP_TO_KEY: 'AP to key the ERS invoice', DONE: 'Validated in Oracle' };
  return <div className="card"><div className="small hint">IN ORACLE</div>
    <dl className="kv kv2" style={{ marginTop: 6 }}><div><dt>Stage</dt><dd>{v.status === 'DRAFT' ? 'Draft' : STAGE[p.stage] ?? '—'}</dd></div>
      <div><dt>ERS invoice(s)</dt><dd>{p.ers.length ? p.ers.map((e: any) => `${e.ersNum} (GRN ${e.receiptNum})`).join(', ') : 'Not created yet (Pay on Receipt runs on the receipt)'}</dd></div></dl>
    {!supplier && p.ers.length > 0 && <>
      <p className="hint" style={{ marginTop: 8 }}>Payment terms {p.expected?.termsName ?? '—'}: Invoice Received Date = {p.termsBasis === 'RECEIPT' ? 'GRN date (terms from receipt of goods)' : "the supplier's invoice date"}.
        {v.status === 'AP_REVIEW' ? ' Key these after you approve the bill.' : ''} Do not change the amounts.</p>
      <table className="tbl" style={{ marginTop: 6 }}><thead><tr><th>ERS invoice</th><th>GRN</th><th>Invoice Num</th><th>Invoice Received Date</th><th>Description starts with</th><th>Oracle now</th><th>Still to do</th></tr></thead>
        <tbody>{p.ers.map((e: any) => { const x = p.expected?.ers?.find((y: any) => y.ersInvoiceId === e.ersInvoiceId) ?? {};
          return <tr key={e.ersInvoiceId}><td className="mono">{e.ersNum}<div className="small">{inr(e.current?.amount ?? e.amount)}</div></td><td className="mono">{e.receiptNum}</td><td className="mono"><b>{x.invoiceNum}</b></td>
            <td><b>{fmtD(x.receivedDate)}</b></td><td className="mono">{x.descriptionStarts}</td><td className="small">{e.current?.invoiceNum} · {fmtD(e.current?.receivedDate)} · {e.current?.status ?? '—'}</td>
            <td>{e.diffs?.length ? <ul className="small" style={{ margin: 0, paddingLeft: 16 }}>{e.diffs.map((d: string, k: number) => <li key={k}>{d}</li>)}</ul> : <Pill k="ok">Matches</Pill>}</td></tr>; })}</tbody></table>
      {p.expected?.rtvDebitMemos?.length > 0 && <p className="hint small">Return to vendor debit memos on these GRNs: {p.expected.rtvDebitMemos.map((d: any) => `${d.invoiceNum} ${inr(d.amount)}`).join(', ')}.</p>}</>}
  </div>;
}

/** Accounting & tax (PO invoice): read-only, as Oracle has it on the ERS invoice. */
export function PoAccounting({ v }: { v: any }) {
  return <div className="card"><div className="sec-title"><h3>Accounting & tax to Oracle</h3><Pill k="info">Read from Oracle</Pill></div>
    <p className="hint">PO invoice: Oracle creates the invoice from the receipt (Pay on Receipt). The accounting comes from the PO distribution / receipt accrual, TDS (incl. 194Q) and the terms / due date
      from the supplier site and the ERS invoice. Nothing is sent from the portal (Decision Log D07, 3.24).</p>
    <div className="wrap" style={{ marginTop: 8 }}><table className="tbl"><thead><tr><th>Line</th><th className="num">Amount</th><th>GL distribution</th><th>GST</th></tr></thead>
      <tbody>{v.lines.map((l: any) => <tr key={l.lineNo}><td>{l.lineNo}</td><td className="num">{inr(l.taxable)}</td><td>PO distribution / receipt accrual (read from Oracle)</td><td>{l.gstType === 'NONE' ? 'None' : `${l.gstType} ${l.gstRate}%`}</td></tr>)}</tbody></table></div>
    <dl className="kv kv2" style={{ marginTop: 8 }}>
      <div><dt>Due date</dt><dd>{v.oracle?.dueDate ? fmtD(v.oracle.dueDate) : '— (from the ERS invoice)'}</dd></div>
      <div><dt>MSME</dt><dd>{v.msme ? `Due by ${fmtD(v.msmeDue)} (45 days)` : 'Not an MSME'}</dd></div>
      <div><dt>GL date</dt><dd>{v.oracleGlDate ? fmtD(v.oracleGlDate) : '—'}</dd></div>
      <div><dt>Payables source</dt><dd>ERS (Pay on Receipt)</dd></div></dl></div>;
}

/** Supplier's view of a PO bill's match (read-only). */
export function SupplierPoMatch({ id, v }: { id: number; v: any }) {
  return <PoMatchTab id={id} v={v} supplier />;
}
export { Fragment };

/** v48 (Decision Log 3.83 - 3.90; mock-up 08-Dec): every approved revision of the PO with what changed against the revision before.
 *  Read from Oracle's PO archive when the tab opens (views v1.38). DK users also see the revision in progress (amber);
 *  suppliers see approved revisions only. GST of earlier revisions is not kept by Oracle (tax team review). */
function RevisionsTab({ orgId, poHeaderId, pending, supplier }: { orgId: number; poHeaderId: number; pending: any; supplier: boolean }) {
  const [d, setD] = useState<any>(null); const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<number, boolean>>({});
  useEffect(() => {
    api<any>(`/api/po/${poHeaderId}/revisions?orgId=${orgId}`)
      .then(r => { setD(r); if (r.revisions.length) setOpen({ [r.revisions[0].revision]: true }); })
      .catch(e => setErr(e.message));
  }, [orgId, poHeaderId]);
  return <>
    {!supplier && pending && <div className="card" style={{ background: 'var(--warn-bg)', borderColor: 'var(--warn)', marginBottom: 12 }}>
      <h3 style={{ color: 'var(--warn)' }}>Revision {pending.currentRevision} – {pending.status === 'REQUIRES REAPPROVAL' ? 'requires reapproval' : String(pending.status).toLowerCase()} (Dorf Ketal only)</h3>
      <p className="small" style={{ margin: '4px 0 0' }}>{pending.approvedRevision != null
        ? `Changes against approved revision ${pending.approvedRevision}: ${pending.changes.length ? pending.changes.map((c: any) => `${c.line ? `line ${c.line}` : 'header'} ${c.what.toLowerCase()} ${c.approved ?? '—'} → ${c.now ?? '—'}`).join('; ') : 'none in price, quantity, dates, item or terms'}. The supplier still sees revision ${pending.approvedRevision}. Bills on this PO cannot be released until Oracle shows it approved.`
        : 'This PO has never been approved: the supplier does not see it.'}</p></div>}
    <div className="card"><h3>Approved revisions</h3>
      {err && <div className="msg err" style={{ marginTop: 8 }}>{err}</div>}
      {!d && !err && <p className="hint">Reading the revisions from Oracle…</p>}
      {d && !d.revisions.length && <p className="hint">No approved revision yet.</p>}
      {d && d.revisions.length > 0 && <div className="wrap" style={{ marginTop: 8 }}><table className="tbl"><thead><tr><th>Revision</th><th>Approved on</th><th>Revised on</th>
        <th>Changes against the revision before</th><th>PO copy</th><th /></tr></thead>
        <tbody>{d.revisions.map((r: any) => <Fragment key={r.revision}>
          <tr><td><b>{r.revision}</b></td><td>{fmtD(r.approvedOn)}</td><td>{r.revisedOn ? fmtD(r.revisedOn) : '–'}</td><td>{r.summary}</td>
            <td>{r.copyId ? <a href={`/api/po-copy/${r.copyId}`} target="_blank" rel="noreferrer">PO copy rev {r.revision}</a> : <span className="hint small">Not printed by the portal</span>}</td>
            <td>{r.changes.length > 0 && <button className="btn sm ghost" aria-expanded={!!open[r.revision]} onClick={() => setOpen({ ...open, [r.revision]: !open[r.revision] })}>{open[r.revision] ? 'Hide ▴' : 'Show ▾'}</button>}</td></tr>
          {open[r.revision] && r.changes.length > 0 && <tr><td colSpan={6} style={{ paddingLeft: 32 }}>
            <table className="tbl compact"><thead><tr><th>Where</th><th>What changed</th><th>Revision {r.revision - 1}</th><th>Revision {r.revision}</th></tr></thead>
              <tbody>{r.changes.map((c: any, i: number) => <tr key={i}><td>{c.where}</td><td>{c.what}</td><td>{c.before ?? '–'}</td><td><b>{c.after ?? '–'}</b></td></tr>)}</tbody></table>
            <p className="hint small" style={{ margin: '6px 0 0' }}>GST of earlier revisions is not kept by Oracle; the Lines tab shows GST of the current approved revision.</p></td></tr>}
        </Fragment>)}</tbody></table></div>}
      {d && d.revisions.length > 0 && <p className="hint small" style={{ marginTop: 10 }}>{supplier
        ? `You see each revision Dorf Ketal approved and what changed in it. Invoices are checked against the latest approved revision (${d.approvedRevision}).`
        : "From Oracle's PO archive, read when this tab opens. Suppliers see the approved revisions only."}</p>}
    </div>
  </>;
}

/** v46g (Decision Log 3.36): DK users - the PO is under revision; what it changes against the approved revision. Suppliers never get this. */
function RevisionCard({ r, currency }: { r: any; currency?: string }) {
  void currency;
  return <div className="card warnbox" style={{ marginTop: 12 }}>
    <h3>{r.status === 'REQUIRES REAPPROVAL' ? 'Requires reapproval' : String(r.status).toLowerCase().replace(/^\w/, (x: string) => x.toUpperCase())} – revision {r.currentRevision} in progress</h3>
    <p className="hint">{r.approvedRevision != null ? `Last approved: revision ${r.approvedRevision} on ${fmtD(r.approvedOn)}. The supplier sees revision ${r.approvedRevision} and can only save invoices against this PO until it is approved again; AP cannot release its bills.`
      : 'This PO has never been approved: the supplier does not see it.'}</p>
    {r.changes.length > 0 ? <div className="wrap" style={{ marginTop: 6 }}><table className="tbl compact"><thead><tr><th>Line</th><th>Change</th><th>Approved</th><th>Now (waiting for approval)</th></tr></thead>
      <tbody>{r.changes.map((c: any, i: number) => <tr key={i}><td>{c.line ? `${c.line}.${c.shipment}` : 'Header'}</td><td>{c.what}</td><td>{c.approved ?? '—'}</td><td><b>{c.now ?? '—'}</b></td></tr>)}</tbody></table></div>
      : r.approvedRevision != null && <p className="hint small">No change in price, quantity, dates, item or terms against the approved revision.</p>}
  </div>;
}
