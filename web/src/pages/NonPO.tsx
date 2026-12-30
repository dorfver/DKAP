import { DraftList, useDrafts } from '../components/Drafts';
import { PagedRows } from '../components/Paged';
import { DataTable, type Col } from '../components/DataTable';
import { download, xlsxBlob } from '../lib/xlsx';
// Rest of the non-PO scope (Mitesh 22-Nov), built to the prototype pages:
//   AP: LD debit memos, Advance ledger & ageing, Month-end provision · Requester: New advance request, My advance requests
//   Approver: Out of office, Questions to me · Supplier: Payments & status, Company documents, My advances
//   Bill parts used on the review pages: documents (incl. added later), internal queries, payments, TDS / Sec 393, late-GST card.
import { useCallback, useEffect, useState } from 'react';
import { api, has, type Me, ouName, daysFromToday } from '../api';
import { Field, Pill, Select, fileToUpload, fmtD } from '../components/Ui';
import { Combo } from '../components/Lov';
import { AcctPick } from '../components/AcctPick';

const inr = (n: number) => '₹' + (Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
type Msg = { t: 'ok' | 'err' | 'info'; s: string } | null;
const M = ({ m }: { m: Msg }) => m ? <div className={`msg ${m.t}`}>{m.s}</div> : null;
const today = () => new Date().toISOString().slice(0, 10);
const daysTo = (d?: string | null) => daysFromToday(d);   // v48a point 5: India calendar

// ------------------------------------------------------------------ LD debit memo (point 9)
/** LD debit memo form (Mitesh 23-Nov). Two ways: against an invoice / PO (supplier, site, OU, location, number, date, PO come
 *  from that invoice; AP enters amount and reason) or standalone. `fixed` = opened from a bill page: that bill is the invoice. */
export function LdForm({ fixed, onDone }: { fixed?: { caseId: number; key: string; supplier: string }; onDone?: (id: number) => void }) {
  const [setup, setSetup] = useState<{ suppliers: any[]; locations: any[]; pattern: string }>({ suppliers: [], locations: [], pattern: '' });
  const blank = { mode: 'AGAINST', key: '', against: fixed?.key ?? '', loc: '', amount: '', reason: '', poNumber: '', reasonCode: 'LD', gstType: '', gstRate: '', acct: '', split: {} as Record<string, string> };
  const [d, setD] = useState<any>(blank); const [m, setM] = useState<Msg>(null);
  const [invs, setInvs] = useState<any[]>([]); const [f, setF] = useState<any>(null);
  const dr = useDrafts<any>('debit_note');
  useEffect(() => { api<any>('/api/ld-memos/setup').then(setSetup).catch(e => setM({ t: 'err', s: e.message })); }, []);
  const caseId = fixed?.caseId ?? (d.key ? Number(d.key.split(':')[0]) : null);
  // invoices of the supplier (portal bills + Oracle invoices)
  useEffect(() => { if (!fixed && caseId && d.mode === 'AGAINST') api<any[]>(`/api/ld-memos/invoices?caseId=${caseId}`).then(setInvs).catch(() => setInvs([])); }, [fixed, caseId, d.mode]);
  // facts of the chosen invoice
  useEffect(() => {
    setF(null);
    if (d.mode !== 'AGAINST' || !caseId || !d.against) return;
    api<any>(`/api/ld-memos/against/${caseId}/${d.against}`).then(x => { setF(x); setD((o: any) => ({ ...o, loc: x.ouLocationId ? String(x.ouLocationId) : o.loc, poNumber: x.poNumber ?? o.poNumber })); }).catch(e => setM({ t: 'err', s: e.message }));
  }, [d.mode, caseId, d.against]);
  const sel = setup.suppliers.find(s => `${s.caseId}:${s.vendorSiteId}` === d.key);
  const orgId = d.mode === 'AGAINST' ? f?.orgId : sel?.orgId;
  const locs = setup.locations.filter(l => orgId && l.orgId === orgId);
  const loc = locs.find(l => String(l.id) === d.loc);
  const supplierList = [...new Map(setup.suppliers.map(s => [s.caseId, s])).values()];
  const left = f ? Math.max(0, f.cap - f.ldSoFar) : null;
  // v43 debit note on supplier (10e-10i): reason; GST as the original (LD: none); accounts by the rules of D4
  const isLd = d.reasonCode === 'LD';
  const o = f?.origin ?? null;
  const gstKnown = !isLd && d.mode === 'AGAINST' && o && o.gstType != null;
  const acctMode: 'LD' | 'ORIGINAL' | 'DEFAULT' | 'PICK' = isLd ? 'LD' : d.mode === 'AGAINST' && o?.grn === false ? 'ORIGINAL'
    : d.mode === 'AGAINST' && o?.grn === true && f?.dnAccounts?.[d.reasonCode] ? 'DEFAULT' : 'PICK';
  const defAcct = acctMode === 'DEFAULT' && loc ? `${loc.account.split('.')[0]}.${f.dnAccounts[d.reasonCode]}.9951.1201.211.${loc.account.split('.')[5]}.00.0000.000` : '';
  const origAccts: { account: string; amount: number }[] = o?.accounts ?? [];
  const splitRows = acctMode === 'ORIGINAL' ? (origAccts.length === 1 ? [{ account: origAccts[0].account, amount: Number(d.amount) || 0 }]
    : Object.entries(d.split as Record<string, string>).filter(([, v]) => Number(v) > 0).map(([account, v]) => ({ account, amount: Number(v) }))) : [];
  const splitOk = acctMode !== 'ORIGINAL' || Math.abs(splitRows.reduce((a, x) => a + x.amount, 0) - (Number(d.amount) || 0)) < 0.005;
  const acctOk = isLd || (acctMode === 'ORIGINAL' ? splitRows.length > 0 && splitOk : acctMode === 'DEFAULT' ? true : (d.acct || '').split('.').filter(Boolean).length === 9);
  const gstOk = isLd || gstKnown || (d.gstType === 'NONE' || (!!d.gstType && Number(d.gstRate) > 0));
  const gstPct = isLd ? 0 : gstKnown ? (o.gstType === 'NONE' ? 0 : Number(o.gstRate)) : d.gstType === 'NONE' ? 0 : Number(d.gstRate) || 0;
  const gstAmt = Math.round((Number(d.amount) || 0) * gstPct) / 100;
  const ready = !!loc && Number(d.amount) > 0 && d.reason.trim().length >= 5 && acctOk && gstOk && (d.mode === 'AGAINST' ? !!f && Number(d.amount) <= (left ?? 0) + 0.005 : !!sel);
  const raise = async () => {
    setM(null);
    try {
      const r = await api<any>('/api/ld-memos', { mode: d.mode, caseId, against: d.mode === 'AGAINST' ? d.against : undefined,
        orgId: d.mode === 'STANDALONE' ? sel?.orgId : undefined, vendorSiteId: d.mode === 'STANDALONE' ? sel?.vendorSiteId : (f?.vendorSiteId ? undefined : sel?.vendorSiteId),
        ouLocationId: Number(d.loc), amount: Number(d.amount), reason: d.reason, poNumber: d.poNumber || undefined, reasonCode: d.reasonCode,
        ...(isLd ? {} : { gstType: gstKnown ? undefined : d.gstType || undefined, gstRate: gstKnown ? undefined : Number(d.gstRate) || 0,
          accounts: acctMode === 'ORIGINAL' ? splitRows : acctMode === 'DEFAULT' ? (d.acct && d.acct !== defAcct ? [{ account: d.acct, amount: Number(d.amount) }] : undefined) : [{ account: d.acct, amount: Number(d.amount) }] }) });
      setD({ ...blank, key: fixed ? '' : d.key }); setF(null); await dr.done();
      setM({ t: 'ok', s: `${isLd ? 'LD debit memo' : 'Debit note'} raised. A second AP Finance user approves it in the AP review queue; then you send it to Oracle.` }); onDone?.(r.id);
    } catch (e: any) { setM({ t: 'err', s: e.message }); }
  };
  const dTitle = () => `${isLd ? 'LD' : d.reasonCode} · ${(fixed?.supplier ?? supplierList.find(x => x.caseId === caseId)?.name) ?? 'no supplier yet'}${d.amount ? ` · ₹${d.amount}` : ''}${f?.invoiceNum ? ` · against ${f.invoiceNum}` : ''}`;
  return <><div className="card"><h3>{fixed ? `Raise a debit note against this invoice` : 'New debit note on supplier'}</h3>
    <M m={m} />
    <div className="vf" role="group" aria-label="Reason" style={{ margin: '8px 0' }}>
      {[['LD', 'LD (no GST)'], ['PRICE', 'Price / rate difference'], ['QTY', 'Quantity difference'], ['QUALITY', 'Quality'], ['OTHER', 'Other']].map(([k, l]) =>
        <button key={k} aria-pressed={d.reasonCode === k} onClick={() => setD({ ...d, reasonCode: k, acct: '', split: {} })}>{l}</button>)}</div>
    {!fixed && <div className="vf" role="group" aria-label="LD type" style={{ margin: '8px 0' }}>
      {[['AGAINST', 'Against an invoice / PO'], ['STANDALONE', 'Standalone']].map(([k, l]) => <button key={k} aria-pressed={d.mode === k} onClick={() => { setD({ ...blank, key: d.key, mode: k, reasonCode: d.reasonCode }); setF(null); }}>{l}</button>)}</div>}
    <div className="form" style={{ marginTop: 6 }}>
      {fixed ? <Field label="Supplier"><input readOnly className="ro" value={fixed.supplier} /></Field>
        : d.mode === 'AGAINST'
          ? <Field label="Supplier" req><Combo items={supplierList.map(s => ({ value: `${s.caseId}:x`, label: `${s.name} (${s.number})` }))} value={d.key ? `${caseId}:x` : ''} onPick={v => setD({ ...blank, mode: 'AGAINST', key: v ?? '', reasonCode: d.reasonCode })} /></Field>
          : <Field label="Supplier and Oracle site" req><Combo items={setup.suppliers.map(s => ({ value: `${s.caseId}:${s.vendorSiteId}`, label: `${s.name} (${s.number}) · ${ouName(s.orgId)} · ${s.siteCode}` }))} value={d.key} onPick={v => setD({ ...d, key: v ?? '', loc: '' })} /></Field>}
      {d.mode === 'AGAINST' && !fixed && <Field label="Invoice / PO" req hint="Portal bills and the supplier's invoices in Oracle; type the invoice or PO number">
        <Combo items={invs.map(x => ({ value: x.key, label: `${x.invoiceNum} · ${fmtD(x.invoiceDate)} · ${ouName(x.orgId)}${x.poNumber ? ` · PO ${x.poNumber}` : ''} · ${x.source}${x.ldSoFar ? ` · LD so far ${inr(x.ldSoFar)}` : ''}` }))}
          value={d.against} onPick={v => setD({ ...d, against: v ?? '', loc: '' })} disabled={!caseId} /></Field>}
      {d.mode === 'AGAINST' && f && <>
        <Field label="Invoice"><input readOnly className="ro" value={`${f.invoiceNum} · ${fmtD(f.invoiceDate)} · ${ouName(f.orgId)} (${f.source})`} /></Field>
        <Field label="PO number" hint={f.source === 'Oracle' ? 'Not in the Oracle read-back: type it if the debit note relates to a PO' : undefined}>
          {f.poNumber ? <input readOnly className="ro" value={f.poNumber} /> : <input value={d.poNumber} onChange={e => setD({ ...d, poNumber: e.target.value })} />}</Field>
        <Field label="Limit"><input readOnly className="ro" value={`${inr(left ?? 0)} left (${f.capBasis} ${inr(f.cap)}, debit notes so far ${inr(f.ldSoFar)})`} /></Field>
      </>}
      {d.mode === 'AGAINST' && f && !f.vendorSiteId && <Field label="Oracle site" req><Combo items={setup.suppliers.filter(s => s.caseId === caseId && s.orgId === f.orgId).map(s => ({ value: `${s.caseId}:${s.vendorSiteId}`, label: s.siteCode }))} value={d.key} onPick={v => setD({ ...d, key: v ?? '' })} /></Field>}
      {f?.ouLocationId
        ? <Field label="Dorf Ketal GSTIN / location" hint={`From ${f.locSource}; sets the company and location of the LD account`}><input readOnly className="ro" value={`${f.dkGstin ?? ''} · ${loc?.name ?? ''}`} /></Field>
        : <Field label="Dorf Ketal GSTIN / location" req hint={d.mode === 'AGAINST' && f ? 'No GST registration found on this invoice: pick it; the debit note carries a warning for the approver' : 'Sets the company and location of the account'}>
            <Combo items={locs.map(l => ({ value: String(l.id), label: `${l.gstin} · ${l.name}` }))} value={d.loc} onPick={v => setD({ ...d, loc: v ?? '' })} disabled={!orgId} /></Field>}
      <Field label={isLd ? 'LD amount (₹)' : 'Amount before GST (₹)'} req hint={isLd ? 'No GST on LD' : `GST ${inr(gstAmt)} · total ${inr((Number(d.amount) || 0) + gstAmt)}`}><input inputMode="decimal" value={d.amount} onChange={e => setD({ ...d, amount: e.target.value })} /></Field>
      {!isLd && (gstKnown
        ? <Field label="GST" hint="As the original invoice; reverses that GST credit"><input readOnly className="ro" value={o.gstType === 'NONE' ? 'No GST on the original invoice' : `${o.gstType} ${o.gstRate}%`} /></Field>
        : <Field label="GST" req hint={d.mode === 'AGAINST' && o?.note ? o.note : 'Standalone: pick the GST type and rate'}><div className="row" style={{ margin: 0, justifyContent: 'flex-start' }}>
            <Select value={String(d.gstType ?? '')} placeholder="—" options={[{ value: `CGST+SGST`, label: `CGST+SGST` }, { value: `IGST`, label: `IGST` }, { value: 'NONE', label: `No GST` }]} onChange={v => setD({ ...d, gstType: v })} />
            {d.gstType && d.gstType !== 'NONE' && <Select value={String(d.gstRate ?? '')} placeholder="%" options={[...[5, 12, 18, 28].map((x) => ({ value: String(x), label: `${x}%` }))]} onChange={v => setD({ ...d, gstRate: v })} />}</div></Field>)}
      {d.mode === 'STANDALONE' && <Field label="PO number" hint="Optional"><input value={d.poNumber} onChange={e => setD({ ...d, poNumber: e.target.value })} /></Field>}
      {isLd && <Field label="LD account"><input readOnly className="ro mono" value={loc?.account ?? 'pick the location'} /></Field>}
      {acctMode === 'ORIGINAL' && <Field full label="Account (from the original invoice)" req hint={origAccts.length > 1 ? 'Only the original invoice\'s accounts; split the amount over them if needed' : 'The original invoice\'s account'}>
        {origAccts.length === 1 ? <input readOnly className="ro mono" value={origAccts[0].account} />
          : <table className="tbl compact"><tbody>{origAccts.map(a => <tr key={a.account}><td className="mono">{a.account}</td><td className="small">on the invoice {inr(a.amount)}</td>
              <td><input inputMode="decimal" placeholder="amount" value={d.split[a.account] ?? ''} onChange={e => setD({ ...d, split: { ...d.split, [a.account]: e.target.value } })} /></td></tr>)}</tbody></table>}
        {!splitOk && <div className="small" style={{ color: 'var(--fail)' }}>The amounts must add up to {inr(Number(d.amount) || 0)}</div>}</Field>}
      {acctMode === 'DEFAULT' && <Field full label="Account" hint={`Invoice booked against a GRN: ${d.reasonCode === 'PRICE' ? 'price variance' : 'quantity difference'} ${f.dnAccounts[d.reasonCode]}; you can change it`}>
        <AcctPick value={d.acct || defAcct} company={loc ? loc.account.split('.')[0] : null} onChange={v => setD({ ...d, acct: v })} /></Field>}
      {acctMode === 'PICK' && !isLd && <Field full label="Account" req hint={d.mode === 'AGAINST' && o?.note ? o.note : 'Pick the full account combination'}>
        <AcctPick value={d.acct} company={loc ? loc.account.split('.')[0] : null} onChange={v => setD({ ...d, acct: v })} /></Field>}
      <Field full label="Reason" req hint="Contract clause, delay, etc. Shown in the Oracle description."><input value={d.reason} maxLength={500} onChange={e => setD({ ...d, reason: e.target.value })} /></Field>
    </div>
    {f && Number(d.amount) > (left ?? 0) + 0.005 && <div className="msg err">More than is left on this invoice after earlier debit notes ({inr(left ?? 0)}).</div>}
    <div className="prow" style={{ marginTop: 10 }}><button className="btn primary" disabled={!ready} onClick={raise}>{isLd ? 'Raise LD debit memo' : 'Raise debit note'}</button>
      <button className="btn ghost" onClick={() => dr.save(dTitle(), d)}>Save</button>
      <button className="btn ghost" onClick={() => { setD({ ...blank }); setF(null); setM(null); dr.setId(null); }}>Cancel</button>
      {dr.note && <span className="small">{dr.note}</span>}</div></div>
    {!fixed && <DraftList d={dr} what="debit note" onOpen={x => { setD({ ...blank, ...x }); setM(null); }} />}</>;
}

export function LdMemos({ me, open }: { me: Me; open: (id: number) => void }) {
  const [rows, setRows] = useState<any[]>([]);
  const load = useCallback(() => api<any[]>('/api/invoices?scope=all&kind=LD').then(setRows).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  return <>
    <div className="head"><div><h1>Debit notes on suppliers</h1><p className="sub">Every deduction Dorf Ketal makes on a supplier is raised here (no manual debit notes in Oracle): LD without GST on &lt;company&gt;.611214; price / rate difference, quantity difference, quality and other <b>with GST</b> at the original invoice's type and rate. Accounts: invoice booked against a GRN – price 611201, quantity 612605, other reasons you pick; non-PO invoice – only the original invoice's accounts. Against an invoice (also from the bill page) or standalone. A second AP Finance user approves it.</p></div></div>
    {has(me, 'AP_FINANCE') && <LdForm onDone={load} />}
    <BillTable rows={rows} open={open} empty="No debit notes yet." />
  </>;
}

/** On a bill: LDs raised against it and, for AP Finance, the LD form with everything taken from the bill. */
export function LdOnBill({ v, me, onDone }: { v: any; me: Me; onDone: () => void }) {
  const [openForm, setOpen] = useState(false);
  const can = has(me, 'AP_FINANCE') && ['NONPO', 'RECURRING'].includes(v.kind ?? 'NONPO') && v.docType !== 'Credit Note' && ['AP_REVIEW', 'IN_ORACLE', 'ORACLE_ERROR'].includes(v.status);
  if (!can && !v.ldMemos?.length) return null;
  return <div className="card"><div className="sec-title"><h3>LD debit memos</h3>
    {can && !openForm && <button className="btn ghost sm" onClick={() => setOpen(true)}>Raise LD debit memo</button>}</div>
    {v.ldMemos?.length ? <table className="tbl"><tbody>{v.ldMemos.map((x: any) => <tr key={x.id}><td className="mono">{x.ref}</td><td>{x.num}</td><td>{x.reason}</td><td className="num">{inr(x.amount)}</td><td>{x.status.replace(/_/g, ' ').toLowerCase()}</td></tr>)}</tbody></table>
      : <p className="hint">No LD raised against this invoice.</p>}
    {openForm && <LdForm fixed={{ caseId: v.caseId, key: `P${v.id}`, supplier: v.supplier }} onDone={() => { setOpen(false); onDone(); }} />}</div>;
}

/** Compact bill list used by the extra pages. */
export function BillTable({ rows, open, empty, extra, id = 'bills.extra' }: { rows: any[]; open?: (id: number) => void; empty: string; extra?: (r: any) => React.ReactNode; id?: string }) {
  return <div style={{ marginTop: 12 }}><DataTable id={id} title="Bills" rows={rows} sticky={2} onRow={open ? r => open(r.id) : undefined} empty={empty} cols={[
    { key: 'status', label: 'Status', value: r => r.statusLabel ?? r.status, render: r => <Pill k={r.status === 'IN_ORACLE' ? 'ok' : ['REJECTED', 'ORACLE_ERROR'].includes(r.status) ? 'bad' : 'info'}>{r.statusLabel ?? r.status}</Pill> },
    { key: 'portal_ref', label: 'Portal ref', render: r => <span className="mono">{r.portal_ref}</span> }, { key: 'supplier', label: 'Vendor' },
    { key: 'invoice_num', label: 'Document', value: r => `${r.doc_type ?? ''} ${r.invoice_num ?? ''}` }, { key: 'invoice_date', label: 'Date', date: true },
    { key: 'total', label: 'Amount', num: true, total: true, value: r => Number(r.total ?? r.invoice_total ?? 0) },
    ...(extra ? [{ key: 'extra', label: '', noFilter: true, value: () => '', render: extra }] : [])]} /></div>;
}

// ------------------------------------------------------------------ Advances (D32) – as in the prototype (v41, Mitesh 23-Nov)
const ADV_BLANK = { caseId: '', orgId: '', against: 'PO', poNumber: '', agreementId: '', amount: '', neededBy: '', expectedInvoiceDate: '', description: '', abgRef: '' };
export function NewAdvance({ done }: { done: () => void }) {
  const [s, setS] = useState<any>(null); const [d, setD] = useState<any>(ADV_BLANK); const [m, setM] = useState<Msg>(null);
  const [proforma, setProforma] = useState<{ fileName: string; mime: string; base64: string } | null>(null);
  const [pos, setPos] = useState<{ pos: any[]; note?: string }>({ pos: [] }); const [agrs, setAgrs] = useState<any[]>([]);
  const [pv, setPv] = useState<any>(null); const [busy, setBusy] = useState(false);
  const dr = useDrafts<any>('advance');
  useEffect(() => { api('/api/advances/setup').then(setS).catch(e => setM({ t: 'err', s: e.message })); }, []);
  const sup = s?.suppliers.find((x: any) => x.key === d.caseId && String(x.orgId) === d.orgId);
  useEffect(() => {
    setPos({ pos: [] }); setAgrs([]);
    if (!sup || !d.orgId) return;
    api(`/api/advances/pos?${sup.caseId ? `caseId=${sup.caseId}` : `supplierNumber=${sup.number}`}&orgId=${d.orgId}`).then(setPos).catch(e => setPos({ pos: [], note: e.message }));
    api<any[]>('/api/lov/agreement').then(l => setAgrs(l.filter(x => x.attrs.supplierNumber === sup?.number && String(x.attrs.orgId) === d.orgId))).catch(() => {});
  }, [d.caseId, d.orgId, sup?.number]);
  const body = () => ({ ...d, caseId: sup?.caseId ?? null, supplierNumber: sup && !sup.caseId ? sup.number : null, orgId: Number(d.orgId), amount: Number(d.amount) || 0, agreementId: d.agreementId ? Number(d.agreementId) : null,
    poNumber: d.poNumber || null, neededBy: d.neededBy || null, abgRef: d.abgRef || null, expectedInvoiceDate: d.expectedInvoiceDate || null });
  useEffect(() => {
    if (!sup || !d.orgId || !(Number(d.amount) > 0)) { setPv(null); return; }
    const t = setTimeout(() => api('/api/advances/preview', { ...body(), hasProforma: !!proforma }).then(setPv).catch(() => setPv(null)), 400);
    return () => clearTimeout(t);
  }, [d, proforma]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!s) return <M m={m} />;
  const right = s.rights.find((r: any) => String(r.orgId) === d.orgId);
  const fails = (pv?.checks ?? []).filter((c: any) => c.result === 'FAIL').length;
  const worstR = fails ? 'FAIL' : (pv?.checks ?? []).some((c: any) => c.result === 'WARN') ? 'WARN' : 'PASS';
  const submit = async () => {
    setM(null); setBusy(true);
    try { await api('/api/advances', { ...body(), proforma }); await dr.done(); done(); }
    catch (e: any) { setM({ t: 'err', s: e.message }); } finally { setBusy(false); }
  };
  const ous = [...new Set(s.rights.map((r: any) => String(r.orgId)))] as string[];
  return <>
    <div className="head"><div><h1>New advance request</h1><p className="sub">DK users only (D32). The supplier does not raise advances. It goes to your approver from the advance requester master, then to AP Finance, who sends it to Oracle as a prepayment and pays it.</p></div></div>
    <M m={m} />
    {!s.rights.length ? <div className="note warn">You are not set up to request advances. AP Finance adds you under Masters › Advance requesters.</div> :
    <div className="split2">
      <div>
        <div className="card"><div className="form">
          <Field label="Operating unit" req><Select value={d.orgId} onChange={v => setD({ ...d, orgId: v, caseId: '', poNumber: '', agreementId: '' })}
            options={ous.map(o => { const r = s.rights.find((x: any) => String(x.orgId) === o); return { value: o, label: `${r?.ouName ?? ouName(o)}${r?.limit ? ` (up to ${inr(r.limit)})` : ''}` }; })} /></Field>
          <Field label="Supplier" req hint={sup && !sup.portal ? 'Not on the portal: the advance is paid on its Oracle site' : undefined}><Combo items={s.suppliers.filter((x: any) => String(x.orgId) === d.orgId).map((x: any) => ({ value: x.key, label: `${x.name} · ${x.number}${x.portal ? '' : ' · Oracle'}` }))}
            value={d.caseId} onPick={v => setD({ ...d, caseId: v ?? '', poNumber: '', agreementId: '' })} disabled={!d.orgId} /></Field>
          <Field label="Against" req><Select placeholder={null} value={d.against} onChange={v => setD({ ...d, against: v, poNumber: '', agreementId: '' })}
            options={[{ value: 'PO', label: 'Purchase order' }, { value: 'AGREEMENT', label: 'Agreement' }, { value: 'NONPO', label: 'Non-PO (no PO or agreement)' }]} /></Field>
          {d.against === 'NONPO' ? <Field label="Proforma invoice (PI) number" hint="If the supplier gave a PI; attach it below"><input value={d.poNumber} maxLength={30} onChange={e => setD({ ...d, poNumber: e.target.value })} /></Field>
          : d.against === 'PO'
            ? <Field label="PO" req hint={pos.note ?? (d.caseId && !pos.pos.length ? 'No open PO of this supplier in the OU' : 'Open POs of the supplier in Oracle')}>
                <Combo items={pos.pos.map((p: any) => ({ value: p.poNumber, label: `PO ${p.poNumber} · ${inr(p.value)} · received ${inr(p.received)}${p.approved ? '' : ' · not approved'}` }))}
                  value={d.poNumber} disabled={!d.caseId} onPick={v => setD({ ...d, poNumber: v ?? '' })} /></Field>
            : <Field label="Agreement" req hint={d.caseId && !agrs.length ? 'No agreement of this supplier in the OU (Masters › Agreements)' : undefined}>
                <Combo items={agrs.map(x => ({ value: x.code, label: x.meaning }))} value={d.agreementId} disabled={!d.caseId} onPick={v => setD({ ...d, agreementId: v ?? '' })} /></Field>}
          <Field label="Advance amount (₹)" req><input inputMode="decimal" placeholder="e.g. 50000" value={d.amount} onChange={e => setD({ ...d, amount: e.target.value })} /></Field>
          <Field label="Needed by"><input type="date" value={d.neededBy} min={today()} onChange={e => setD({ ...d, neededBy: e.target.value })} /></Field>
          {/* v47 (3.50): reminders 7 days before, on the date and weekly after it; a new advance while one is overdue needs the AP Manager and the AVP / VP Finance */}
          <Field label="Supplier's invoice expected by" req hint="The date the supplier's invoice should come in; the supplier sees it as &quot;Invoice due by&quot;"><input type="date" value={d.expectedInvoiceDate ?? ''} min={today()} onChange={e => setD({ ...d, expectedInvoiceDate: e.target.value })} /></Field>
          <Field label="Reason / purpose" req><input placeholder="Why the advance is needed" value={d.description} maxLength={300} onChange={e => setD({ ...d, description: e.target.value })} /></Field>
          <Field label={d.against === 'NONPO' ? 'Proforma invoice (PI), if available' : 'Proforma / quotation (mandatory)'} req={d.against !== 'NONPO'}><span className="prow" style={{ gap: 8 }}>
            <input type="file" accept=".pdf,.jpg,.jpeg,.png" onChange={async e => { const f = e.target.files?.[0]; setProforma(f ? await fileToUpload(f) : null); }} />
            {proforma && <span className="small">{proforma.fileName}</span>}</span></Field>
          <Field label="Advance bank guarantee reference" hint="If the PO / agreement asks for an ABG"><input value={d.abgRef} onChange={e => setD({ ...d, abgRef: e.target.value })} /></Field>
        </div></div>
        <div className="card"><div className="sec-title"><h3>Checks before you submit</h3>{pv && <Pill k={worstR === 'FAIL' ? 'bad' : worstR === 'WARN' ? 'warn' : 'ok'}>{worstR}</Pill>}</div>
          {pv ? <div className="wrap"><table className="tbl"><thead><tr><th>Check</th><th>Result</th><th>Detail</th></tr></thead>
            <tbody>{pv.checks.map((c: any, i: number) => <tr key={i}><td>{c.check}</td><td><Pill k={c.result === 'PASS' ? 'ok' : c.result === 'FAIL' ? 'bad' : c.result === 'WARN' ? 'warn' : 'info'}>{c.result}</Pill></td><td className="small">{c.message}</td></tr>)}</tbody></table></div>
            : <p className="hint">Pick the OU and supplier and type the amount: the checks run as you type.</p>}</div>
      </div>
      <div className="card sticky"><div className="small">SUBMIT</div><div className="big">{inr(Number(d.amount) || 0)}</div>
        <div className="small">Requester</div><div>{s.me?.full_name}{s.me?.department ? ` · ${s.me.department}` : ''}{s.me?.unit ? ` – ${s.me.unit}` : ''}</div>
        <div className="small" style={{ marginTop: 6 }}>Route</div><div>{pv?.route ?? (right ? `L1 ${right.approver} → AP check → Oracle` : '—')}</div>
        {sup && <><div className="small" style={{ marginTop: 6 }}>Supplier</div><div>{sup.name}</div></>}
        <div className="prow" style={{ marginTop: 10, gap: 8 }}><button className="btn primary" disabled={busy || !pv || fails > 0} onClick={submit}>Submit for approval</button>
          <button className="btn ghost" onClick={() => dr.save(`${sup?.name ?? 'No supplier yet'}${d.amount ? ` · ₹${d.amount}` : ''}${d.description ? ` · ${d.description.slice(0, 40)}` : ''}`, d)}>Save</button>
          <button className="btn ghost" onClick={() => { setD(ADV_BLANK); setProforma(null); setPv(null); setM(null); dr.setId(null); }}>Cancel</button></div>
        {dr.note && <div className="small" style={{ marginTop: 6 }}>{dr.note}</div>}
        {pv && fails > 0 && <div className="small" style={{ color: 'var(--fail)', marginTop: 6 }}>{fails} check(s) to fix first.</div>}</div>
    </div>}
    <DraftList d={dr} what="advance request" onOpen={x => { setD({ ...ADV_BLANK, ...x }); setProforma(null); setM(null); }} />
  </>;
}

const advStatus = (r: any) => r.status === 'IN_ORACLE' ? (r.paid ? <Pill k="info">Paid, not applied</Pill> : <Pill k="warn">To pay</Pill>)
  : r.status === 'PENDING_APPROVAL' || r.status === 'QUERY' ? <Pill k="warn">Pending approval</Pill>
  : ['AP_REVIEW', 'POSTING', 'ORACLE_ERROR'].includes(r.status) ? <Pill k="warn">AP check</Pill>
  : <Pill k={r.status === 'REJECTED' ? 'bad' : ''}>{String(r.status).replace(/_/g, ' ').toLowerCase()}</Pill>;
const ageing = (r: any) => r.alert ? <Pill k={r.ageDays >= 180 ? 'bad' : 'warn'}>{r.alert}</Pill> : r.ageDays != null ? <span className="small">{r.ageDays} days</span> : null;
/** Prototype columns: Request · Oracle no. · Supplier · Against · Advance · TDS · Applied · Remaining · Paid on · Status */
function AdvTable({ rows, open, who }: { rows: any[]; open?: (id: number) => void; who: 'ap' | 'mine' | 'supplier' }) {
  const cols: Col<any>[] = [
    { key: 'status', label: 'Status', value: r => r.status, render: r => advStatus(r) },
    { key: 'portal_ref', label: 'Request', render: r => <span className="mono">{r.portal_ref}</span> },
    { key: 'invoice_num', label: 'Oracle no.', value: r => r.status === 'IN_ORACLE' ? r.invoice_num : '' },
    ...(who !== 'supplier' ? [{ key: 'supplier', label: 'Supplier' }] : []), ...(who === 'ap' ? [{ key: 'requester', label: 'Requested by' }] : []),
    { key: 'against', label: 'Against', value: r => r.against_kind === 'AGREEMENT' ? `Agreement ${r.agreement_no}` : r.po_number ? `PO ${r.po_number}` : r.purpose },
    { key: 'total', label: 'Advance', num: true, total: true },
    { key: 'tds', label: 'TDS', value: r => r.status === 'IN_ORACLE' ? 'in Oracle' : 'set by AP' },
    // v47 (3.50 / 3.52): what is still to be covered by an invoice (Oracle V56), and by when the invoice is expected
    { key: 'left_to_apply', label: 'Not yet covered', num: true, value: r => r.status === 'IN_ORACLE' && r.paid ? Number(r.left_to_apply ?? 0) : null },
    { key: 'expected_invoice_date', label: who === 'supplier' ? 'Invoice due by' : 'Invoice expected', date: true },
    { key: 'paid', label: 'Paid', num: true, total: true, value: r => Number(r.paid ?? 0) },
    { key: 'paid_on', label: 'Paid on', date: true, render: r => <>{r.paid_on ? fmtD(r.paid_on) : '—'}{r.utr && <div className="small mono">{r.utr}</div>}</> },
    ...(who === 'ap' ? [{ key: 'ageDays', label: 'Ageing', render: (r: any) => ageing(r) }] : [])];
  return <div style={{ marginTop: 12 }}><DataTable id={`adv.${who}`} title="Advances" rows={rows} cols={cols} sticky={2} onRow={open ? r => open(r.id) : undefined} empty="No advances." /></div>;
}
export function MyAdvances({ go, open }: { go: (p: string) => void; open: (id: number) => void }) {
  const [rows, setRows] = useState<any[]>([]); const [q, setQ] = useState('');
  useEffect(() => { api<any[]>('/api/advances/mine').then(setRows).catch(() => {}); }, []);
  const list = rows.filter(r => !q || JSON.stringify(r).toLowerCase().includes(q.toLowerCase()));
  return <><div className="head"><div><h1>My advance requests</h1><p className="sub">Requests you raised, with approval, Oracle and payment status.</p></div><button className="btn" onClick={() => go('advnew')}>New request</button></div>
    <div className="filters"><div className="fld wide"><label>Search this list</label><input value={q} onChange={e => setQ(e.target.value)} /></div><span className="small cnt">{list.length} rows</span></div>
    <AdvTable rows={list} who="mine" open={open} /></>;
}
/** AP: Advance requests with the prototype's tabs. Opening a row opens the bill page (AP picks the Oracle site and TDS, then sends). */
export function AdvanceRequests({ open }: { open: (id: number) => void }) {
  const [rows, setRows] = useState<any[]>([]); const [tab, setTab] = useState('AP'); const [q, setQ] = useState('');
  useEffect(() => { api<any[]>('/api/advances/ap').then(setRows).catch(() => {}); }, []);
  const TABS: [string, string][] = [['AP', 'AP check'], ['PAY', 'To pay'], ['APPROVERS', 'With approvers'], ['ALL', 'All']];
  const list = rows.filter(r => (tab === 'ALL' || r.tab === tab) && (!q || JSON.stringify(r).toLowerCase().includes(q.toLowerCase())));
  return <><div className="head"><div><h1>Advance requests</h1><p className="sub">After approval, AP checks the request (Oracle site, TDS) and loads it as a PREPAYMENT (PRE-&lt;PO&gt; or PRE-&lt;DDMMYYYY&gt;), then records the Quick payment in Oracle.</p></div></div>
    <div className="tabs" role="tablist">{TABS.map(([k, l]) => { const n = k === 'ALL' ? rows.length : rows.filter(r => r.tab === k).length;
      return <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l} {n > 0 && <span className="cnt">{n}</span>}</button>; })}</div>
    <div className="filters"><div className="fld wide"><label>Search this list</label><input value={q} onChange={e => setQ(e.target.value)} /></div><span className="small cnt">{list.length} rows</span></div>
    <AdvTable rows={list} who="ap" open={open} /></>;
}
export function AdvanceLedger({ open }: { open: (id: number) => void }) {
  const [rows, setRows] = useState<any[]>([]); const [f, setF] = useState('all');
  useEffect(() => { api<any[]>('/api/advances/ledger').then(setRows).catch(() => {}); }, []);
  const FL: Record<string, [string, (r: any) => boolean]> = { all: ['All', () => true], open: ['To approve / send', r => ['PENDING_APPROVAL', 'AP_REVIEW', 'ORACLE_ERROR'].includes(r.status)],
    paid: ['Paid', r => !!r.paid_on], old: ['90+ days', r => (r.ageDays ?? 0) >= 90] };
  const list = rows.filter(FL[f][1]);
  return <><div className="head"><div><h1>Advance ledger</h1><p className="sub">Every supplier advance raised on the portal: approval, Oracle prepayment, payment (UTR), what is not yet covered by an invoice and when the invoice is expected. Advances are applied in the Oracle Invoice Workbench (the bill page shows the open advances and My work reminds AP); ageing and closing: Advances › Advance ageing &amp; closing.</p></div></div>
    <div className="vf" role="group" aria-label="Filter">{Object.entries(FL).map(([k, [l, fn]]) => <button key={k} aria-pressed={f === k} onClick={() => setF(k)}>{l} ({rows.filter(fn).length})</button>)}</div>
    <dl className="kv kv2" style={{ marginTop: 10 }}><div><dt>Paid, open</dt><dd>{inr(rows.filter(r => r.paid_on).reduce((a, r) => a + r.total, 0))}</dd></div>
      <div><dt>90+ days</dt><dd>{inr(rows.filter(r => (r.ageDays ?? 0) >= 90).reduce((a, r) => a + r.total, 0))}</dd></div></dl>
    <AdvTable rows={list} who="ap" open={open} /></>;
}
export function SupplierAdvances() {
  const [rows, setRows] = useState<any[]>([]);
  useEffect(() => { api<any[]>('/api/supplier/advances').then(setRows).catch(() => {}); }, []);
  return <><div className="head"><div><h1>My advances</h1><p className="sub">Advances Dorf Ketal booked for you and their payment. "Invoice due by" is the date your invoice for the advance is expected; please submit it on the portal by then.</p></div></div><AdvTable rows={rows} who="supplier" /></>;
}

// ------------------------------------------------------------------ Month-end provision (I26)
const STEPS = ['Open the cut-off', 'AP main user: month closed', 'Location users: review and finalise', 'Journal sent to GL'];
export function Provision({ me }: { me: Me }) {
  const [runs, setRuns] = useState<any[]>([]); const [v, setV] = useState<any>(null); const [cut, setCut] = useState(() => { const d = new Date(); d.setUTCDate(0); return d.toISOString().slice(0, 10); });
  const [m, setM] = useState<Msg>(null); const [busy, setBusy] = useState(false); const [why, setWhy] = useState<Record<number, string>>({}); const [gl, setGl] = useState<any>(null);
  const list = useCallback(() => api<any[]>('/api/provisions').then(setRuns).catch(() => {}), []);
  useEffect(() => { list(); }, [list]);
  const run = async (f: () => Promise<any>, ok?: string) => { setBusy(true); setM(null); try { const r = await f(); if (r?.lines) setV(r); if (ok) setM({ t: 'ok', s: ok }); list(); } catch (e: any) { setM({ t: 'err', s: e.message }); } finally { setBusy(false); } };
  const ap = has(me, 'AP_FINANCE');
  const byOu = v ? Object.entries(v.lines.filter((l: any) => !l.removed).reduce((a: any, l: any) => ({ ...a, [l.org_id]: (a[l.org_id] ?? 0) + l.amount }), {})) : [];
  return <>
    <div className="head"><div><h1>Month-end provision</h1><p className="sub">Expenses of the month not yet booked in Oracle: non-PO bills still in approval or AP review, and months not billed on fixed monthly agreements. Provision = taxable value. Sent per OU to GL_INTERFACE (source DK AP Portal, category DK EXPENSE PROVISION, auto-reversing); the portal then runs Journal Import. The journal comes in unposted: GL posts it.</p></div></div>
    <M m={m} />
    <div className="card prow" style={{ gap: 10, alignItems: 'end' }}>
      <div><Field label="Cut-off date"><input type="date" value={cut} onChange={e => setCut(e.target.value)} /></Field></div>
      {ap && <button className="btn" disabled={busy} onClick={() => run(() => api('/api/provisions', { cutOff: cut }), 'Lines taken for the cut-off')}>Open / refresh</button>}
      <div style={{ flex: 1 }} /><div className="small">Earlier: {runs.map(r => <button key={r.id} className="btn sm ghost" onClick={() => run(() => api(`/api/provisions/${r.id}`))}>{r.ref ? `${r.ref} · ` : ''}{fmtD(r.cut_off)} · step {r.step}</button>)}</div></div>
    {v && <>
      <div className="steps" style={{ marginTop: 12 }}>{STEPS.map((s, n) => <button key={s} disabled className={n < v.step + 1 && n <= v.step ? 'done' : ''} aria-current={n === v.step + 1 ? 'step' : undefined}>{s}</button>)}</div>
      <div className="card"><div className="sec-title"><h3>{v.ref ? <span className="mono">{v.ref} · </span> : null}Cut-off {fmtD(v.cut_off)}: {v.lines.filter((l: any) => !l.removed).length} lines, {inr(v.total)}</h3>
        <span className="small">{byOu.map(([o, a]: any) => `${ouName(o)}: ${inr(a)}`).join(' · ')}</span></div>
        <dl className="kv kv2"><div><dt>Month closed by</dt><dd>{v.closed_name ?? '—'}</dd></div><div><dt>Finalised by</dt><dd>{v.finalised_name ?? '—'}</dd></div>
          <div><dt>Sent by</dt><dd>{v.sent_name ?? '—'}</dd></div><div><dt>GL groups</dt><dd className="mono">{Object.entries(v.gl_groups ?? {}).map(([o, g]) => `${o}: ${g}`).join(' · ') || '—'}</dd></div>
          <div><dt>Journal Import requests</dt><dd className="mono">{Object.entries(v.gl_requests ?? {}).map(([o, r]) => `${o}: ${r}`).join(' · ') || '—'}</dd></div></dl>
        {v.step < 3 && v.exceptions > 0 && <div className="msg err" style={{ marginTop: 10 }}>{v.exceptions} line(s) {v.strict ? 'have no complete account or an account not finalised by AP' : 'have no complete account'}. Set the account on the line or remove it with a reason; also code the bill under Accounting pending. The report cannot be finalised or sent until then.</div>}
        {v.step < 3 && !v.strict && v.proposed > 0 && <p className="hint small" style={{ marginTop: 6 }}>{v.proposed} line(s) use the account the portal proposed at submission; AP has not finalised them yet (Accounting pending).</p>}
        {ap && v.step < 3 && <div className="prow" style={{ marginTop: 10 }}>
          <button className="btn primary" disabled={busy || (v.step === 1 && Number(v.closed_by) === me.id)} onClick={() => run(() => api(`/api/provisions/${v.id}/step`, {}), v.step === 2 ? 'Journal sent to GL and Journal Import started. Use Check Journal Import to see the journal.' : 'Step done')}>
            {['Confirm month closed', 'Finalise the report', 'Send journal to GL'][v.step]}</button>
          {v.step === 1 && Number(v.closed_by) === me.id && <span className="small" style={{ color: 'var(--fail)' }}>Another AP Finance user finalises the report.</span>}</div>}
        {v.step === 3 && <><div className="prow" style={{ marginTop: 10 }}>
          <button className="btn ghost" onClick={() => api(`/api/provisions/${v.id}/gl`).then(setGl).catch(e => setM({ t: 'err', s: e.message }))}>Check Journal Import</button>
          {ap && Object.keys(v.gl_groups ?? {}).some(o => !(v.gl_requests ?? {})[o]) &&
            <button className="btn" disabled={busy} onClick={() => run(async () => { const r = await api<any>(`/api/provisions/${v.id}/journal-import`, {}); if (r.failed?.length) throw new Error(r.failed.join('; ')); return api(`/api/provisions/${v.id}`); }, 'Journal Import started')}>Run Journal Import again</button>}</div>
          {gl && <div className="wrap" style={{ marginTop: 8 }}><table className="tbl"><thead><tr><th>OU</th><th>Group</th><th>Journal Import</th><th className="num">Rows left in GL_INTERFACE</th><th>Journal</th><th>Status</th><th>Reverses</th><th className="num">Dr</th><th className="num">Cr</th></tr></thead>
            <tbody>{Object.entries(gl).map(([o, g]: any) => {
              const js = g.journals ?? []; const errs = (g.statuses ?? []).filter((x: any) => x.status !== 'NEW' && x.status !== 'PROCESSED');
              const rq = g.request ? `${g.request.id} · ${g.request.phase === 'C' ? (g.request.status === 'C' ? 'Completed' : g.request.status === 'G' ? 'Warning' : 'Error') : 'Running'}` : 'Not submitted';
              return (js.length ? js : [null]).map((j: any, n: number) => <tr key={o + '-' + n}>
                <td>{n === 0 ? o : ''}</td><td className="mono">{n === 0 ? g.groupId : ''}</td><td className="small">{n === 0 ? rq : ''}</td>
                <td className="num">{n === 0 ? g.rowsInInterface : ''}{n === 0 && errs.length > 0 && <div className="small" style={{ color: 'var(--fail)' }}>{errs.map((x: any) => `${x.status}${x.message ? ': ' + x.message : ''}`).join('; ')}</div>}</td>
                <td className="small">{j?.journal ?? '—'}</td><td>{j ? (j.status === 'P' ? 'Posted' : j.status === 'U' ? 'Unposted' : j.status) : '—'}</td>
                <td className="small">{j ? (j.reverse === 'Y' ? (j.reversePeriod ?? 'Yes') : 'No') : ''}</td>
                <td className="num">{j ? inr(Number(j.dr)) : ''}</td><td className="num">{j ? inr(Number(j.cr)) : ''}</td></tr>);
            })}</tbody></table></div>}</>}
        {v.log?.length > 0 && <div className="log" style={{ marginTop: 10 }}>{v.log.map((x: any, i: number) => <div key={i}>{new Date(x.at).toLocaleString('en-IN')} · {ouName(x.org)} · {x.status} · {x.message}</div>)}</div>}
      </div>
      <div className="wrap"><table className="tbl"><thead><tr><th>OU</th><th>Supplier</th><th>Document</th><th>Date</th><th>Stage</th><th>Line</th><th>Dr account</th><th>Accounting</th><th className="num">Provision</th><th /></tr></thead>
        <tbody>{v.lines.length ? v.lines.map((l: any) => <tr key={l.id} style={l.removed ? { opacity: .5, textDecoration: 'line-through' } : undefined}>
          <td>{ouName(l.org_id)}</td><td>{l.supplier_name}</td><td>{l.document}</td><td>{fmtD(l.doc_date)}</td><td>{l.stage}</td><td className="small">{l.line_ref ?? ''}</td>
          <td className="mono small">{ap && v.step === 1 && !l.removed ? <AcctInput value={l.account} onSave={a => run(() => api(`/api/provisions/${v.id}/lines/${l.id}`, { removed: false, account: a }))} />
            : l.account ?? <span style={{ color: 'var(--fail)' }}>no account</span>}</td>
          <td className="small">{({ FINAL: <Pill k="ok">Finalised by AP</Pill>, PROPOSED: <Pill k="warn">Proposed</Pill>, PENDING: <Pill k="bad">Pending</Pill>, AGREEMENT: <Pill>Agreement</Pill> } as any)[l.acct_status] ?? ''}</td>
          <td className="num">{inr(l.amount)}</td>
          <td>{ap && v.step === 1 && (l.removed
            ? <button className="btn sm ghost" onClick={() => run(() => api(`/api/provisions/${v.id}/lines/${l.id}`, { removed: false }))}>Keep</button>
            : <span className="prow" style={{ gap: 4 }}><input placeholder="Reason to remove" style={{ width: 150 }} value={why[l.id] ?? ''} onChange={e => setWhy({ ...why, [l.id]: e.target.value })} />
                <button className="btn sm ghost" disabled={!(why[l.id] ?? '').trim()} onClick={() => run(() => api(`/api/provisions/${v.id}/lines/${l.id}`, { removed: true, reason: why[l.id] }))}>Remove</button></span>)}
            {l.removed && <div className="small">{l.removed_reason}</div>}</td></tr>)
          : <tr><td colSpan={8} className="empty">Nothing to provide for.</td></tr>}</tbody></table></div>
    </>}
  </>;
}

function AcctInput({ value, onSave }: { value: string | null; onSave: (a: string) => void }) {
  const [a, setA] = useState(value ?? '');
  const ok = /^\d{2}\.\d{6}\.\d{4}\.\d{4}\.\d{3}\.\d{3}\.\d{2}\.\d{4}\.\d{3}$/.test(a);
  return <span className="prow" style={{ gap: 4 }}><input className="mono" style={{ width: 230, borderColor: value ? undefined : 'var(--fail)' }} value={a} placeholder="9-segment account" onChange={e => setA(e.target.value)} />
    {a !== (value ?? '') && <button className="btn sm ghost" disabled={!ok} onClick={() => onSave(a)}>Save</button>}</span>;
}

// ------------------------------------------------------------------ Out of office (D33) and Questions to me (point 18)
export function OutOfOffice({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [people, setPeople] = useState<any[]>([]); const [m, setM] = useState<Msg>(null);
  const [d, setD] = useState({ delegateId: '', from: today(), to: today(), reason: '' });
  const load = useCallback(() => api<any[]>('/api/delegations').then(setRows).catch(() => {}), []);
  useEffect(() => { load(); api<any[]>('/api/dk-people').then(setPeople).catch(() => {}); }, [load]);
  const save = async () => { setM(null); try { await api('/api/delegations', { ...d, delegateId: Number(d.delegateId) }); setM({ t: 'ok', s: 'Saved. While it runs, your approvals also appear in the delegate\'s My approvals and are recorded "on behalf of" you.' }); load(); } catch (e: any) { setM({ t: 'err', s: e.message }); } };
  const end = async (id: number) => { try { await api(`/api/delegations/${id}/end`, {}); load(); } catch (e: any) { setM({ t: 'err', s: e.message }); } };
  return <>
    <div className="head"><div><h1>Out of office</h1><p className="sub">Hand your approvals to a colleague for a period. The delegate must hold the Approver role; every approval is recorded as on behalf of you.</p></div></div>
    <M m={m} />
    {has(me, 'APPROVER', 'REQUESTER') && <div className="card"><div className="form">
      <Field label="Delegate" req><Combo items={people.filter(p => p.id !== me.id).map(p => ({ value: String(p.id), label: `${p.name}${p.unit ? ` · ${p.unit}` : ''}` }))} value={d.delegateId} onPick={v => setD({ ...d, delegateId: v ?? '' })} /></Field>
      <Field label="From" req><input type="date" value={d.from} onChange={e => setD({ ...d, from: e.target.value })} /></Field>
      <Field label="To" req><input type="date" value={d.to} onChange={e => setD({ ...d, to: e.target.value })} /></Field>
      <Field label="Reason"><input value={d.reason} onChange={e => setD({ ...d, reason: e.target.value })} /></Field>
    </div><div className="prow" style={{ marginTop: 10 }}><button className="btn primary" disabled={!d.delegateId} onClick={save}>Set out of office</button>
      <button className="btn ghost" onClick={() => setD({ delegateId: '', from: today(), to: today(), reason: '' })}>Cancel</button></div></div>}
    <div className="wrap" style={{ marginTop: 12 }}><table className="tbl"><thead><tr><th>Approver</th><th>Delegate</th><th>From</th><th>To</th><th>Reason</th><th>Status</th><th /></tr></thead>
      <tbody>{rows.length ? <PagedRows rows={rows} render={r => <tr key={r.id}><td>{r.owner}<div className="small mono">{r.ref}</div></td><td>{r.delegate}</td><td>{fmtD(r.from)}</td><td>{fmtD(r.to)}</td><td>{r.reason}</td>
        <td><Pill k={r.status === 'ACTIVE' ? 'info' : ''}>{r.status.toLowerCase()}</Pill></td>
        <td>{r.status === 'ACTIVE' && (r.ownerId === me.id || has(me, 'AP_FINANCE')) && <button className="btn sm ghost" onClick={() => end(r.id)}>End</button>}</td></tr>} />
        : <tr><td colSpan={7} className="empty">No out-of-office periods.</td></tr>}</tbody></table></div>
  </>;
}
export function QuestionsToMe({ open }: { open: (id: number) => void }) {
  const [rows, setRows] = useState<any[]>([]); const [a, setA] = useState<Record<number, string>>({}); const [m, setM] = useState<Msg>(null);
  const load = useCallback(() => api<any[]>('/api/invoice-queries').then(setRows).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  const answer = async (id: number) => { try { await api(`/api/invoice-queries/${id}/answer`, { answer: a[id] }); setA({ ...a, [id]: '' }); load(); dispatchEvent(new Event('dkap:changed')); } catch (e: any) { setM({ t: 'err', s: e.message }); } };
  return <>
    <div className="head"><div><h1>Questions to me</h1><p className="sub">Internal questions colleagues asked you on a bill. The supplier never sees them.</p></div></div>
    <M m={m} />
    {rows.length ? rows.map(q => <div className="card" key={q.id}><div className="sec-title"><h3>{q.supplier} · {q.invoice_num}</h3>
      <button className="btn sm ghost" onClick={() => open(q.invoice_id)}>Open the bill</button></div>
      <p><b>{q.asked_by}</b> ({new Date(q.created_at).toLocaleString('en-IN')}): {q.question}</p>
      {q.answer ? <p className="small">Your answer: {q.answer}</p> : <div className="prow" style={{ gap: 8 }}><input style={{ flex: 1 }} value={a[q.id] ?? ''} placeholder="Your answer" onChange={e => setA({ ...a, [q.id]: e.target.value })} />
        <button className="btn" disabled={!(a[q.id] ?? '').trim()} onClick={() => answer(q.id)}>Answer</button></div>}</div>)
      : <div className="card empty">No questions.</div>}
  </>;
}

// ------------------------------------------------------------------ Supplier: Payments (v44 item 15) and invoice status, Company documents
export function SupplierPayments() {
  const [v, setV] = useState<any>(null); const [checks, setChecks] = useState<any[] | null>(null); const [tab, setTab] = useState<'pay' | 'inv'>('pay');
  useEffect(() => {
    api('/api/supplier/payments').then(setV).catch(() => setV({ invoices: [] }));
    api<any[]>('/api/supplier/payment-list').then(setChecks).catch(() => setChecks([]));
  }, []);
  if (!v || !checks) return null;
  const advice = (c: any) => window.open(`/api/payments/${c.checkId}/advice`, '_blank', 'noopener');
  const adviceXlsx = (c: any) => download(xlsxBlob(`Payment ${c.voucher}`, ['Payment', 'Payment date', 'UTR', 'Document', 'Document date', 'Kind', 'Document amount', 'Settled in this payment'],
    [...c.invoices.map((x: any) => [c.voucher, new Date(c.date), c.utr ?? '', x.invoiceNum, x.invoiceDate ? new Date(x.invoiceDate) : '', x.kind, x.invoiceAmount, x.paid]),
     ['', '', '', '', '', 'Net paid', '', c.total]]), `Payment_advice_${String(c.voucher).replace(/[^\w-]+/g, '_')}.xlsx`);
  const payCols: Col<any>[] = [
    { key: 'date', label: 'Payment date', date: true }, { key: 'voucher', label: 'Payment no.', nowrap: true },
    { key: 'method', label: 'Method' }, { key: 'utr', label: 'UTR', render: c => c.utr ? <span className="mono">{c.utr}</span> : <span className="small">after bank reconciliation</span> },
    { key: 'valueDate', label: 'Value date', date: true, hidden: true },
    { key: 'n', label: 'Invoices', value: c => c.invoices.filter((x: any) => x.kind === 'Invoice').length },
    { key: 'invoicesPaid', label: 'Invoices settled', num: true, total: true }, { key: 'deducted', label: 'TDS / deductions', num: true, total: true },
    { key: 'total', label: 'Net paid', num: true, total: true },
    { key: 'act', label: 'Payment advice', noFilter: true, value: () => '', render: c => <span className="nw">
      <button className="btn ghost sm" onClick={e => { e.stopPropagation(); advice(c); }}>PDF</button> <button className="btn ghost sm" onClick={e => { e.stopPropagation(); adviceXlsx(c); }}>Excel</button></span> },
  ];
  const invCols: Col<any>[] = [
    { key: 'status', label: 'Status', render: r => <Pill k={r.status === 'Paid' ? 'ok' : r.status.startsWith('On hold') ? 'warn' : 'info'}>{r.status}</Pill> },
    { key: 'invoiceNum', label: 'Invoice', value: r => `${r.type === 'STANDARD' ? '' : `${String(r.type).toLowerCase()} `}${r.invoiceNum}`, render: r => <>{r.type === 'STANDARD' ? '' : `${String(r.type).toLowerCase()} `}{r.invoiceNum}{r.portalRef && <div className="small mono">{r.portalRef}</div>}</> },
    { key: 'invoiceDate', label: 'Date', date: true }, { key: 'amount', label: 'Amount', num: true, total: true }, { key: 'dueDate', label: 'Due', date: true },
    { key: 'paid', label: 'Paid', num: true, total: true }, { key: 'remaining', label: 'Balance', num: true, total: true },
    // v47 (D19): GST held while the invoice is not in Dorf Ketal's GSTR-2B, released once it is
    { key: 'gst', label: 'GST', value: r => r.gst ?? '', render: r => r.gst ? <Pill k={r.gst === 'GST released' ? 'ok' : 'warn'}>{r.gst}</Pill> : '' },
    { key: 'utr', label: 'Payments (date · amount · UTR)', value: r => r.payments.map((p: any) => `${p.date ?? ''} ${p.amount} ${p.utr ?? ''}`).join(' '),
      render: r => r.payments.length ? r.payments.map((p: any, i: number) => <div key={i} className="small">{fmtD(p.date)} · {inr(p.amount)} · {p.utr ?? 'UTR after bank reconciliation'}</div>) : '—' },
  ];
  return <>
    <div className="head"><div><h1>Payments</h1><p className="sub">Every payment Dorf Ketal made to you, with the invoices it settled and what was deducted (TDS, debit notes), and the status of each of your invoices in Dorf Ketal's books (Oracle). The bank UTR shows once the payment is reconciled.{v?.visibleFrom ? ` Shown from ${fmtD(v.visibleFrom)}: invoices dated earlier are not listed; a payment made since then lists every invoice it settled.` : ''}</p></div></div>
    <dl className="kv kv2"><div><dt>Outstanding</dt><dd>{inr(v.invoices.reduce((a: number, r: any) => a + r.remaining, 0))}</dd></div>
      <div><dt>Paid</dt><dd>{inr(checks.reduce((a: number, c: any) => a + c.total, 0))}</dd></div></dl>
    <div className="chips" style={{ margin: '12px 0' }}><span className={`chip ${tab === 'pay' ? 'on' : ''}`} onClick={() => setTab('pay')}>Payments ({checks.length})</span>
      <span className={`chip ${tab === 'inv' ? 'on' : ''}`} onClick={() => setTab('inv')}>Invoices ({v.invoices.length})</span></div>
    {tab === 'pay' ? <DataTable id="vpay.checks" title="Payments" rows={checks} cols={payCols} sticky={2} rowKey={c => c.checkId} empty="No payments yet."
        expand={c => <table className="tbl"><thead><tr><th>Document</th><th>Date</th><th>Kind</th><th className="num">Document amount</th><th className="num">Settled in this payment</th></tr></thead>
          <tbody>{c.invoices.map((x: any, i: number) => <tr key={i}><td>{x.invoiceNum}{x.portalRef && <span className="small mono"> {x.portalRef}</span>}</td><td>{fmtD(x.invoiceDate)}</td><td>{x.kind}</td>
            <td className="num">{inr(x.invoiceAmount)}</td><td className="num">{inr(x.paid)}</td></tr>)}</tbody></table>} />
      : <DataTable id="vpay.invoices" title="Invoices" rows={v.invoices} cols={invCols} sticky={2} rowKey={r => `${r.invoiceNum}|${r.invoiceDate}`} empty="No invoices in Oracle yet." />}
  </>;
}
const DOC_KINDS = ['PAN', 'GST certificate', 'MSME certificate', 'Cancelled cheque', 'Bank letter', 'Lower TDS certificate', 'Agreement', 'Other'];
export function CompanyDocuments() {
  const [rows, setRows] = useState<any[]>([]); const [kind, setKind] = useState(''); const [note, setNote] = useState(''); const [m, setM] = useState<Msg>(null);
  const load = useCallback(() => api<any[]>('/api/supplier/documents').then(setRows).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  const up = async (f: File) => { setM(null); try { const u = await fileToUpload(f); await api('/api/supplier/documents', { ...u, kind, note: note || undefined }); setM({ t: 'ok', s: 'Uploaded. Dorf Ketal Finance checks it before it replaces the document on your file.' }); setKind(''); setNote(''); load(); } catch (e: any) { setM({ t: 'err', s: e.message }); } };
  return <>
    <div className="head"><div><h1>Company documents</h1><p className="sub">Documents on your supplier file. Upload a renewed certificate here (for example a new MSME or lower-TDS certificate); bank changes go through Registration › Bank change.</p></div></div>
    <M m={m} />
    <div className="card prow" style={{ gap: 10, alignItems: 'end' }}>
      <div style={{ minWidth: 220 }}><Field label="Document" req><Select value={kind} onChange={setKind} options={DOC_KINDS} /></Field></div>
      <div style={{ flex: 1 }}><Field label="Note"><input value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. valid till 31-Mar-2028" /></Field></div>
      <label className={`btn ${kind ? '' : 'disabled'}`}>Upload file<input type="file" hidden disabled={!kind} accept=".pdf,.jpg,.jpeg,.png" onChange={e => { const f = e.target.files?.[0]; if (f) up(f); e.target.value = ''; }} /></label></div>
    <div className="wrap" style={{ marginTop: 12 }}><table className="tbl"><thead><tr><th>Document</th><th>File</th><th>Uploaded</th><th>Status</th></tr></thead>
      <tbody>{rows.length ? <PagedRows rows={rows} render={r => <tr key={r.id}><td>{String(r.kind).replace(/^UPDATE:/, '')}{r.ref && <div className="small mono">{r.ref}</div>}</td><td><a href={`/api/supplier/documents/${r.id}`} target="_blank" rel="noreferrer">{r.file_name}</a></td>
        <td>{fmtD(r.uploaded_at)}</td><td>{r.pending ? <Pill k="info">With Finance</Pill> : <Pill k="ok">On file</Pill>}</td></tr>} />
        : <tr><td colSpan={4} className="empty">No documents.</td></tr>}</tbody></table></div>
  </>;
}

// ------------------------------------------------------------------ bill parts
/** Documents on a bill: the invoice copy, supporting documents and documents added later (point 17). */
export function DocsCard({ v, url, onAdded, required }: { v: any; url: string; onAdded: (r: any) => void; required?: any[] }) {
  const [name, setName] = useState(''); const [note, setNote] = useState(''); const [err, setErr] = useState<string | null>(null);
  const add = async (f: File) => { setErr(null); try { const u = await fileToUpload(f); onAdded(await api(url, { ...u, docName: name || undefined, note: note || undefined })); setName(''); setNote(''); } catch (e: any) { setErr(e.message); } };
  const have = (v.docs ?? []).map((d: any) => d.doc_name).filter(Boolean);
  return <div className="card"><h3>Documents</h3>
    <table className="tbl"><thead><tr><th>Document</th><th>File</th><th>Added</th><th>Note</th></tr></thead><tbody>
      {(v.docs ?? []).map((d: any) => <tr key={d.id}><td>{d.kind === 'INVOICE' || !d.kind ? 'Invoice copy' : d.doc_name ?? (d.kind === 'LATER' ? 'Added later' : 'Supporting')}</td>
        <td><a href={`/api/invoices/docs/${d.id}`} target="_blank" rel="noreferrer">{d.file_name}</a>{d.ref && <div className="small mono">{d.ref}</div>}</td><td className="small">{fmtD(d.uploaded_at)}{d.uploaded_by ? ` · ${d.uploaded_by}` : ''}</td><td className="small">{d.note ?? ''}</td></tr>)}</tbody></table>
    {required && required.length > 0 && <div style={{ marginTop: 8 }}><b className="small">Checklist for this account (D35)</b>
      {required.map((r: any) => { const ok = r.attached ?? have.includes(r.document);
        return <div key={r.document} className="prow small" style={{ gap: 8, margin: '3px 0' }}>{ok ? '✓' : r.level === 'M' ? '✗' : '•'} {r.document} <span className="hint">({r.level === 'M' ? 'mandatory' : 'warning only'} – Masters › Document checklist)</span>
          {!ok && url.startsWith('/api/invoices/') && <button className="btn sm ghost" onClick={() => api(url.replace(/\/docs$/, '/docs/in-file'), { docName: r.document }).then(onAdded).catch(e => setErr(e.message))}>It is in the invoice file</button>}</div>; })}</div>}
    <div className="prow" style={{ marginTop: 10, gap: 8, alignItems: 'end' }}>
      <div style={{ minWidth: 200 }}><Field label="Document name">{required?.length ? <Select value={name} onChange={setName} options={[...required.map((r: any) => r.document), 'Other']} /> : <input value={name} onChange={e => setName(e.target.value)} />}</Field></div>
      <div style={{ flex: 1 }}><Field label="Note"><input value={note} onChange={e => setNote(e.target.value)} /></Field></div>
      <label className="btn ghost">Add document<input type="file" hidden accept=".pdf,.jpg,.jpeg,.png" onChange={e => { const f = e.target.files?.[0]; if (f) add(f); e.target.value = ''; }} /></label></div>
    {err && <div className="msg err">{err}</div>}</div>;
}

/** Internal questions on a bill (point 18). */
export function QueriesCard({ v, me, onDone }: { v: any; me: Me; onDone: (r: any) => void }) {
  const [people, setPeople] = useState<any[]>([]); const [to, setTo] = useState(''); const [q, setQ] = useState(''); const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api<any[]>('/api/dk-people').then(setPeople).catch(() => {}); }, []);
  const ask = async () => { setErr(null); try { onDone(await api(`/api/invoices/${v.id}/queries`, { toUserId: Number(to), question: q })); setTo(''); setQ(''); } catch (e: any) { setErr(e.message); } };
  return <div className="card"><h3>Internal questions</h3><p className="hint">To a Dorf Ketal colleague; the supplier does not see these.</p>
    {(v.queries ?? []).map((x: any) => <div key={x.id} className="small" style={{ margin: '6px 0' }}>{x.ref && <span className="mono">{x.ref} · </span>}<b>{x.asked_by} → {x.asked_to}</b>: {x.question}
      <div>{x.answer ? <>↳ {x.answer}</> : <span className="hint">waiting for the answer</span>}</div></div>)}
    <div className="prow" style={{ gap: 8, alignItems: 'end', marginTop: 8 }}>
      <div style={{ minWidth: 220 }}><Field label="Ask"><Combo items={people.filter(p => p.id !== me.id).map(p => ({ value: String(p.id), label: `${p.name}${p.department ? ` · ${p.department}` : ''}` }))} value={to} onPick={x => setTo(x ?? '')} /></Field></div>
      <div style={{ flex: 1 }}><Field label="Question"><input value={q} onChange={e => setQ(e.target.value)} /></Field></div>
      <button className="btn ghost" disabled={!to || q.trim().length < 3} onClick={ask}>Ask</button></div>
    {err && <div className="msg err">{err}</div>}</div>;
}

/** Oracle invoice, payments and UTR on a bill (V7 / point 21); v44 item 14: TDS, debit notes and the balance after each payment. */
export function PaymentsCard({ v }: { v: any }) {
  if (!v.oracle && !v.payments?.length && !v.deductions?.length) return null;
  const tds = (v.tdsApplied ?? []).reduce((a: number, t: any) => a + (t.tax || 0), 0);
  const dn = (v.deductions ?? []).filter((x: any) => x.status === 'Booked').reduce((a: number, x: any) => a + x.total, 0);
  const amount = v.oracle?.amount ?? v.total; let paid = 0;
  return <div className="card"><h3>Oracle and payment</h3>
    {v.oracle && <dl className="kv kv2"><div><dt>Oracle invoice</dt><dd>{v.oracle.invoiceNum}</dd></div><div><dt>Due</dt><dd>{fmtD(v.oracle.dueDate)}</dd></div>
      <div><dt>Invoice amount</dt><dd>{inr(amount)}</dd></div>
      <div><dt>TDS deducted</dt><dd>{v.tdsApplied === null || v.tdsApplied === undefined ? <span className="small">read from Oracle after validation</span> : inr(tds)}
        {v.tdsApplied?.length > 0 && <div className="small">{v.tdsApplied.map((t: any) => `${t.section ?? '—'}: ${inr(t.tax)}`).join(' · ')}</div>}</dd></div>
      <div><dt>Debit notes</dt><dd>{inr(dn)}</dd></div>
      <div><dt>Paid</dt><dd>{inr(v.oracle.paid)}</dd></div><div><dt>Balance (Oracle)</dt><dd><b>{inr(v.oracle.remaining)}</b></dd></div></dl>}
    {v.deductions?.length > 0 && <><p className="small">Debit notes Dorf Ketal raised against this invoice (deducted from the payment):</p>
      <table className="tbl" style={{ marginBottom: 8 }}><thead><tr><th>Debit note</th><th>Date</th><th>Reason</th><th className="num">Amount</th><th className="num">GST</th><th className="num">Total</th><th>Status</th></tr></thead>
        <tbody>{v.deductions.map((x: any) => <tr key={x.num}><td className="mono">{x.num}</td><td>{fmtD(x.date)}</td><td>{x.reason}<div className="small">{x.note}</div></td>
          <td className="num">{inr(x.amount)}</td><td className="num">{inr(x.gst)}</td><td className="num">{inr(x.total)}</td><td>{x.status}</td></tr>)}</tbody></table></>}
    {v.payments?.length > 0 ? <table className="tbl" style={{ marginTop: 8 }}><thead><tr><th>Payment date</th><th>Payment no.</th><th className="num">Amount</th><th>Method</th><th>UTR</th><th className="num">Balance after</th><th /></tr></thead>
      <tbody>{v.payments.map((p: any, i: number) => { paid += p.amount; return <tr key={i}><td>{fmtD(p.date)}</td><td className="mono">{p.voucher}</td><td className="num">{inr(p.amount)}</td><td>{p.method}</td>
        <td className="mono">{p.utr ?? <span className="small">after bank reconciliation</span>}</td><td className="num">{inr(Math.max(0, amount - tds - dn - paid))}</td>
        <td>{p.checkId ? <a className="small" href={`/api/payments/${p.checkId}/advice`} target="_blank" rel="noreferrer">Payment advice</a> : null}</td></tr>; })}</tbody></table>
      : v.oracle && <p className="small">No payment yet.</p>}
    {v.payments?.length > 0 && <p className="small">Balance after = invoice amount less TDS, booked debit notes and the payments so far; the Oracle balance above is the figure of record.</p>}</div>;
}

/** Non-PO extras on the bill header: MSME due date, agreement, late GST, kind. */
export function BillFacts({ v }: { v: any }) {
  const left = daysTo(v.msmeDue);
  const items: React.ReactNode[] = [];
  if (v.kind && v.kind !== 'NONPO') items.push(<Pill key="k" k="info">{({ LD: 'LD debit memo', RECURRING: `Recurring bill${v.period ? ` ${v.period}` : ''}`, ADVANCE: 'Advance' } as Record<string, string>)[v.kind] ?? v.kind}</Pill>);
  if (v.raisedBy) items.push(<span key="r" className="small">Raised by {v.raisedBy}</span>);
  if (v.purpose && v.kind !== 'LD') items.push(<span key="p" className="small">Purpose: {v.purpose}{v.poNumber ? ` · PO ${v.poNumber}` : ''}</span>);
  if (v.kind === 'LD' && v.purpose) items.push(<span key="p" className="small">Reason: {v.purpose}</span>);
  if (v.ldAgainst) items.push(<span key="la" className="small">{v.ldAgainst.mode === 'STANDALONE' ? 'Standalone LD' : `Against invoice ${v.ldAgainst.invoiceNum} (${fmtD(v.ldAgainst.invoiceDate)})${v.ldAgainst.oracleInvoiceId ? ', booked in Oracle' : ''}`}</span>);
  if (v.msme) items.push(<Pill key="m" k={left != null && left <= 7 ? 'bad' : 'warn'}>MSME: pay by {fmtD(v.msmeDue)}{left != null ? ` (${left < 0 ? `${-left} days late` : `${left} days`})` : ''}</Pill>);
  if (v.agreement) items.push(<span key="a" className="small">Agreement {v.agreement.no}: {v.agreement.title} (to {fmtD(v.agreement.validTo)})</span>);
  if (v.lateGst) items.push(<Pill key="g" k="warn">Credit note after the GST time limit: processed without GST</Pill>);
  return items.length ? <div className="prow" style={{ gap: 10, flexWrap: 'wrap', marginTop: 8 }}>{items}</div> : null;
}

/** TDS on the coding tab: the site's section (Oracle applies it at validation, D15 1A), the suggestion from the descriptions,
 *  and the Sec 393 code of that section (D23, P2 item 9; 194(C) by PAN type). */
export function TdsCard({ v, vendorSiteId, siteTds, confirm }: { v: any; vendorSiteId: number | null; siteTds?: string; confirm?: { value: string; set: (x: string) => void } }) {
  const m = (v.sec393 ?? []).find((x: any) => x.vendorSiteId === vendorSiteId);
  const sec = (m?.section ?? siteTds ?? '').toUpperCase().replace(/\s+/g, '');
  const differs = v.tdsHint?.length > 0 && sec && !v.tdsHint.some((h: string) => sec.includes(h.toUpperCase().replace(/\s+/g, '')));
  return <div className="card"><h3>TDS</h3>
    {!vendorSiteId ? <p className="small" style={{ color: 'var(--fail)' }}>Pick the Oracle supplier site: its TDS section is the TDS Oracle deducts.</p>
      : <p className="small">Oracle site TDS: <b>{m?.section ?? siteTds ?? 'none'}</b> (applied at validation from the site, D15 1A).
          {m && <> New Sec 393 code: <b>{m.code ?? '—'}</b>{m.note ? <span className="hint"> · {m.note}</span> : null}</>}</p>}
    {differs && <p className="small" style={{ color: 'var(--fail)' }}>Warning: from the line descriptions this looks like <b>{v.tdsHint.join(', ')}</b>, which differs from the site's section: pick the site with the right section.</p>}
    {v.status === 'AP_REVIEW' && v.oracleSites?.length > 1 && <LineTds v={v} />}
    {/* v47i (3.78 / 3.79 point 9): what Oracle will deduct for the picked site (view V23), before sending; tax team review */}
    {vendorSiteId && v.tds && vendorSiteId === (v.vendorSiteId ?? v.oracleSites?.[0]?.vendorSiteId) && (v.tds.expected
      ? v.tds.line ? <p className="small">Oracle will deduct <b>{v.tds.line}</b> <span className="hint">(the Oracle set-up of the site; tax team review)</span></p>   /* v48f rows 30 / 31 */
      : <p className="small">Oracle will deduct <b>{v.tds.expected.section} at {v.tds.expected.rate}%</b>{v.tds.expected.amount != null ? <> ≈ <b>₹{Number(v.tds.expected.amount).toLocaleString('en-IN', { minimumFractionDigits: 2 })}</b> on the taxable value</> : ''}
          {v.tds.expected.lowerDeduction && <> · <b>lower-deduction certificate</b> {v.tds.expected.certificate ?? ''}{v.tds.expected.certificateFrom || v.tds.expected.certificateTo ? ` (${v.tds.expected.certificateFrom ?? '…'} to ${v.tds.expected.certificateTo ?? '…'})` : ''}</>}
          <span className="hint"> · set-up {v.tds.expected.setup}</span></p>
      : v.tds.message && <p className="small hint">{v.tds.message}</p>)}
    {vendorSiteId && v.tds && vendorSiteId !== (v.vendorSiteId ?? v.oracleSites?.[0]?.vendorSiteId) && <p className="small hint">Save the accounting to see the TDS rate of the site you picked.</p>}
    {differs && confirm && <Field label="Send with this site's section anyway – reason (logged)" hint="Needed to send while the section differs from the service; e.g. the supplier's lower-deduction certificate is for this section">
      <input value={confirm.value} onChange={e => confirm.set(e.target.value)} placeholder="Why this section is right" /></Field>}
    {v.directTax && <p className="small" style={{ marginTop: 6 }}><b>Direct Tax review</b> (foreign supplier): {v.directTax.status === 'CONFIRMED'
      ? <>confirmed {v.directTax.review?.section} at {v.directTax.review?.rate}%{v.directTax.review?.treaty === 'YES' ? ' (treaty rate, TRC and Form 10F on file)' : ''}{v.directTax.form15 ? ` · ${v.directTax.form15.kind === 'NOT_NEEDED' ? '15CA / 15CB not needed' : `Form ${v.directTax.form15.kind.replace('_', ' + ')} ${v.directTax.form15.ackNo}`}` : ' · Form 15CA / 15CB to record before payment'}</>
      : <span style={{ color: 'var(--fail)' }}>{v.directTax.status === 'QUERY' ? `query: ${v.directTax.review?.note ?? ''}` : 'waiting for the Direct Tax team'} – cannot be sent to Oracle yet</span>}
      {v.rcmSource === 'ORACLE_SITE' && <> · RCM IGST applied: the supplier's Oracle site is flagged for reverse charge on import of services</>}</p>}
    {v.tdsApplied && <div style={{ marginTop: 6 }}><div className="small"><b>Applied in Oracle</b> (V24, after validation):</div>
      {v.tdsApplied.length ? v.tdsApplied.map((t: any, i: number) => { const ok = !sec || String(t.section ?? '').toUpperCase().replace(/\s+/g, '') === sec;
        return <div key={i} className="small">{t.section ?? '—'} · TDS ₹{Number(t.tax).toLocaleString('en-IN', { minimumFractionDigits: 2 })} on ₹{Number(t.base).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
          {(() => { const pct = Number(t.base) ? Math.round(Number(t.tax) / Number(t.base) * 10000) / 100 : null; const exp = v.tds?.expected?.rate;
            return pct != null ? <> = <b>{pct}%</b>{exp != null && Math.abs(pct - exp) > 0.01 ? <span style={{ color: 'var(--fail)' }}> — the site's set-up says {exp}%: check with the tax team</span>
              : exp != null ? <span className="hint"> (as the site's set-up)</span> : null}</> : null; })()}
          {ok ? '' : <span style={{ color: 'var(--fail)' }}> — not the site's section {m?.section ?? siteTds}</span>}</div>; })
        : <div className="small">No TDS applied on this invoice in Oracle{sec ? ` although the site has ${m?.section ?? siteTds}: check the invoice in Oracle` : ''}.</div>}</div>}</div>;
}

/** Supplier: GST document that reached the portal after the cut-off for its financial year (D12). */
export function LateGstCard({ v, onDone }: { v: any; onDone: (r: any) => void }) {
  const [err, setErr] = useState<string | null>(null);
  if (v.status !== 'SUPPLIER_CONFIRM') return null;
  const hrs = v.confirmDue ? Math.max(0, Math.round((new Date(v.confirmDue).getTime() - Date.now()) / 3_600_000)) : null;
  const go = async (accept: boolean) => { try { onDone(await api(`/api/supplier/invoices/${v.id}/late-gst`, { accept })); } catch (e: any) { setErr(e.message); } };
  return <div className="note warn"><b>Your confirmation is needed.</b> This {String(v.docType).toLowerCase()} reached Dorf Ketal after the GST cut-off for its financial year{v.docType === 'Credit Note' && v.origInvoiceNum ? ` (original invoice ${v.origInvoiceNum}, ${fmtD(v.origInvoiceDate)})` : ''}, so Dorf Ketal can take it only for the taxable value, without GST.
    {hrs != null && <> Reply within {hrs} hours, otherwise it is rejected automatically.</>}
    <div className="prow" style={{ marginTop: 8, gap: 8 }}><button className="btn" onClick={() => go(true)}>Accept without GST</button><button className="btn ghost danger" onClick={() => go(false)}>Reject; I will issue a new document</button></div>
    {err && <div className="msg err">{err}</div>}</div>;
}

/** v48f (tracker row 33): an invoice with two TDS sections - AP marks each line's section; at Send it becomes one Oracle invoice per
 *  section (-A, -B) on the supplier's site that carries it, as AP books it today. */
function LineTds({ v }: { v: any }) {
  const secs = [...new Set((v.oracleSites ?? []).map((s: any) => s.tds).filter((t: string) => t && t !== 'No TDS'))] as string[];
  const [open, setOpen] = useState((v.lines ?? []).some((l: any) => l.tdsSection));
  const [vals, setVals] = useState<Record<number, string>>(() => Object.fromEntries((v.lines ?? []).map((l: any) => [l.lineNo, l.tdsSection ?? ''])));
  const [msg, setMsg] = useState<string | null>(null);
  if (secs.length < 2) return null;
  const save = async () => { try { await api(`/api/invoices/${v.id}/line-tds`, { lines: Object.entries(vals).map(([k, x]) => ({ lineNo: Number(k), section: x || null })) }, 'PUT'); setMsg('Saved: the bill goes to Oracle as one invoice per section'); } catch (e: any) { setMsg(e.message); } };
  return <div style={{ marginTop: 6 }}>
    {!open ? <button className="btn sm ghost" onClick={() => setOpen(true)}>Two TDS sections on this invoice?</button> : <>
      <div className="small"><b>TDS per line</b> – with two sections the bill goes to Oracle as two invoices (-A / -B), each on the site with that section.</div>
      {(v.lines ?? []).map((l: any) => <div key={l.lineNo} className="prow small" style={{ gap: 8 }}>Line {l.lineNo} {String(l.description ?? '').slice(0, 50)}
        <Select value={String(vals[l.lineNo] ?? '')} placeholder="—" options={[...secs.map((x) => ({ value: String(x), label: String(x) }))]} onChange={v => setVals({ ...vals, [l.lineNo]: v })} /></div>)}
      <button className="btn sm" onClick={save}>Save TDS per line</button>{msg && <span className="small"> {msg}</span>}</>}
  </div>;
}
