import { DataTable } from '../components/DataTable';
// v43 Agreements & rate contracts as in the prototype (contracts / contractDetail; D31, D35; coverage s.4 A1-A9).
// List → detail (facts bar, billing by period, agreed charges / rate card, invoices booked, versions); new agreement from its file
// (AI reads it, an AP Finance user checks and confirms, a second AP Finance user approves); amend = new version; chase list.
import { Fragment, useEffect, useMemo, useState } from 'react';
import { api, has, type Me, ouName } from '../api';
import { Lov } from '../components/Lov';
import { AcctPick } from '../components/AcctPick';
import { ConfirmAction, Field, Pill, Select, fileToUpload, fmtD } from '../components/Ui';

const amt = (n?: number | null) => n == null ? '—' : Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtM = (p: string) => new Date(p + '-01T00:00:00').toLocaleDateString('en-IN', { month: 'short', year: '2-digit' }).replace(' ', '-');
const STATUS: Record<string, [string, string]> = { ACTIVE: ['ok', 'Active'], DRAFT: ['', 'Draft'], PENDING_APPROVAL: ['warn', 'Waiting for approval'],
  SUPERSEDED: ['', 'Replaced by a newer version'], ENDED: ['', 'Ended'], REJECTED: ['bad', 'Discarded'] };
const VALIDITY: Record<string, [string, string] | null> = { EXPIRED: ['bad', 'Expired'], RENEWAL_DUE: ['warn', 'Renewal due'], OPEN_ENDED: ['', 'Open-ended'], OK: null };
const CELL: Record<string, string> = { BOOKED: 'Booked', IN_PROCESS: 'In process', DUP: 'Billed twice', MISSING: 'Not received', DUE: 'Due', FUTURE: 'Future' };
const TYPES = ['Period contract', 'Rate contract', 'Service agreement', 'Rate card', 'Rate letter', 'Lane rate contract', 'Lease / rent agreement'];
const FREQS = ['Monthly', 'Per transaction', 'Per order', 'Quarterly', 'Yearly', 'One-time'];

export function Agreements({ me, openBill }: { me: Me; openBill: (id: number) => void }) {
  const [sel, setSel] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [tab, setTab] = useState<'ACTIVE' | 'OPEN' | 'ALL'>('ACTIVE');
  const [q, setQ] = useState(''); const [rows, setRows] = useState<any[] | null>(null); const [err, setErr] = useState('');
  const fin = has(me, 'AP_FINANCE');
  const load = () => api<any[]>(`/api/agreements?status=${tab}&q=${encodeURIComponent(q)}`).then(setRows).catch(e => setErr(e.message));
  useEffect(() => { load(); }, [tab]);
  if (creating) return <NewAgreement onDone={id => { setCreating(false); if (id) setSel(id); load(); }} />;
  if (sel) return <AgreementDetail id={sel} me={me} openBill={openBill} onBack={() => { setSel(null); load(); }} onOpen={setSel} />;
  return <>
    <div className="head"><div><h1>Agreements & rate contracts</h1>
      <p className="sub">Contract master per supplier (D31). AI reads the agreement into its charges or rate card once; an AP Finance user confirms it and a second one approves it.
        Every bill from that supplier is then checked against it and linked to it, so you can see what has been billed for each period.</p></div>
      {fin && <button className="btn" onClick={() => setCreating(true)}>+ New agreement</button>}</div>
    {err && <div className="msg err">{err}</div>}
    <div className="toolbar">
      {(['ACTIVE', 'OPEN', 'ALL'] as const).map(t => <button key={t} className={`btn sm ${tab === t ? '' : 'ghost'}`} onClick={() => setTab(t)}>{t === 'ACTIVE' ? 'In force' : t === 'OPEN' ? 'Drafts & waiting for approval' : 'All'}</button>)}
      <input placeholder="Agreement, supplier or title – press Enter" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') load(); }} style={{ minWidth: 280 }} />
    </div>
    {rows && <DataTable id={`agr.${tab}`} title="Agreements" rows={rows} sticky={2} onRow={a => setSel(a.id)} empty={tab === 'ACTIVE' ? 'No agreements in force yet. + New agreement reads one from its file.' : 'None.'} cols={[
      { key: 'status', label: 'Status', value: a => a.status === 'ACTIVE' ? (VALIDITY[a.validity]?.[1] ?? 'In force') : STATUS[a.status]?.[1] ?? a.status,
        render: a => a.status === 'ACTIVE' ? (VALIDITY[a.validity] ? <Pill k={VALIDITY[a.validity]![0]}>{VALIDITY[a.validity]![1]}</Pill> : <Pill k="ok">In force</Pill>) : <Pill k={STATUS[a.status]?.[0]}>{STATUS[a.status]?.[1] ?? a.status}</Pill> },
      { key: 'ref', label: 'Reference', render: a => <span className="mono">{a.ref}{a.versionNo > 1 && <span className="small"> v{a.versionNo}</span>}</span> },
      { key: 'agreementNo', label: 'Agreement no.', render: a => <span className="mono">{a.agreementNo}</span> },
      { key: 'supplierName', label: 'Supplier', value: a => `${a.supplierName} ${a.supplierNumber ?? ''}`, render: a => <>{a.supplierName}<div className="small mono">{a.supplierNumber}</div></> },
      { key: 'contractType', label: 'Type / billing basis', value: a => `${a.contractType ?? ''} ${a.billingBasis ?? a.title ?? ''}`, render: a => <>{a.contractType}<div className="small">{a.billingBasis ?? a.title}</div></> },
      { key: 'ouName', label: 'OU', value: a => a.ouName ?? a.orgId },
      { key: 'validFrom', label: 'Valid from', date: true }, { key: 'validTo', label: 'Valid to', date: true, render: a => a.validTo ? fmtD(a.validTo) : 'open-ended' },
      { key: 'booked', label: 'Booked to date', num: true, total: true }, { key: 'valueCap', label: 'Value cap', num: true },
      { key: 'usedPct', label: 'Used', render: a => a.usedPct == null ? '—' : <Pill k={a.usedPct > 90 ? 'bad' : a.usedPct > 70 ? 'warn' : 'ok'}>{a.usedPct}%</Pill> },
      { key: 'invoices', label: 'Bills' }]} />}
  </>;
}

function AgreementDetail({ id, me, onBack, onOpen, openBill }: { id: number; me: Me; onBack: () => void; onOpen: (id: number) => void; openBill: (id: number) => void }) {
  const [a, setA] = useState<any>(null); const [err, setErr] = useState(''); const [ok, setOk] = useState('');
  const [edit, setEdit] = useState(false); const [note, setNote] = useState(''); const [allRates, setAllRates] = useState<any[] | null>(null); const [rq, setRq] = useState('');
  const fin = has(me, 'AP_FINANCE');
  const load = () => api(`/api/agreements/${id}`).then(setA).catch(e => setErr(e.message));
  useEffect(() => { setA(null); setEdit(false); setAllRates(null); load(); }, [id]);
  const act = async (path: string, body: any = {}, done?: string) => { setErr(''); setOk(''); try { const r = await api<any>(`/api/agreements/${id}/${path}`, body); if (done) setOk(done); if (r.id && r.id !== id) onOpen(r.id); else load(); } catch (e: any) { setErr(e.message); } };
  if (!a) return <>{err ? <div className="msg err">{err}</div> : <p className="small">Loading…</p>}</>;
  if (edit) return <AgreementForm initial={{ header: a, charges: a.charges, rates: null }} agreementId={id} fileUrl={a.readingId ? `/api/agreements/${id}/file` : null}
    onDone={() => { setEdit(false); load(); }} />;
  const u = a.usage; const st = STATUS[a.status];
  const days = a.validTo ? Math.round((Date.parse(a.validTo) - Date.now()) / 86_400_000) : null;
  const facts: [string, React.ReactNode, React.ReactNode][] = [
    ['Supplier', a.supplierName, a.supplierNumber],
    ['Type', a.contractType, a.billingBasis ?? a.billingFrequency ?? ''],
    ['Period', <>{fmtD(a.validFrom)}<br />to {a.validTo ? fmtD(a.validTo) : 'no end date'}</>, days == null ? `Renewal alert ${a.renewalAlertDays} days before expiry` : days < 0 ? 'Expired' : `${days} days left · alert ${a.renewalAlertDays} days before`],
    ['Owner / OU', a.ownerName ?? '—', a.ouName ?? (a.orgId ? ouName(a.orgId) : 'not set')],
    ['Booked to date', `₹${amt(u.total)}`, a.valueCap ? `of ₹${amt(a.valueCap)} cap · ${u.pct}% used` : 'no value cap'],
  ];
  return <>
    <div className="crumbs"><button className="btn sm ghost" onClick={onBack}>← Agreements & rate contracts</button><span className="small">Agreements › {a.ref} · {a.agreementNo}</span></div>
    {err && <div className="msg err">{err}</div>}{ok && <div className="msg ok">{ok}</div>}
    <div className="card sumbar">
      <div className="sb1"><div><span className="small">AGREEMENT{a.versionNo > 1 ? ` · VERSION ${a.versionNo}` : ''}</span>
        <h2 style={{ margin: '2px 0' }}><span className="mono">{a.ref}</span>{a.versionNo > 1 ? ` v${a.versionNo}` : ''} · {a.agreementNo} <Pill k={a.status === 'ACTIVE' && days != null && days < 0 ? 'bad' : st[0]}>{a.status === 'ACTIVE' && days != null && days < 0 ? 'Expired' : st[1]}</Pill></h2>
        <div className="small">{a.title}{a.documentKind ? ` · ${a.documentKind}` : ''}{a.parentRef ? ` · changes ${a.parentRef}` : ''}</div></div>
        <div className="sbr">
          {fin && a.status === 'ACTIVE' && <button className="btn sm" onClick={() => act('amend', {}, 'Amendment started as a new version (draft)')}>Amend</button>}
          {a.readingId && <a className="btn sm ghost" href={`/api/agreements/${id}/file`} target="_blank" rel="noreferrer">View agreement</a>}
          {Array.from({ length: a.extraFiles ?? 0 }, (_, k) => <a key={k} className="btn sm ghost" href={`/api/agreements/${id}/file?n=${k + 1}`} target="_blank" rel="noreferrer">File {k + 2}</a>)}
          {fin && a.status === 'DRAFT' && <><button className="btn sm ghost" onClick={() => setEdit(true)}>Change</button>
            <button className="btn sm" onClick={() => act('confirm', {}, 'Confirmed: a second AP Finance user approves it')}>Confirm</button>
            <ConfirmAction className="btn sm ghost" label="Discard" question="Discard this draft?" yesLabel="Discard" onConfirm={() => act('discard', {}, 'Draft discarded')} /></>}
          {fin && a.canApprove && <button className="btn sm" onClick={() => act('approve', {}, a.previousId ? 'Approved: this version is now in force; the previous one is kept' : 'Approved: the agreement is in force')}>Approve</button>}
        </div></div>
      <div className="facts">{facts.map(([k, v, s]) => <div key={k} className="fact"><div className="k">{k}</div><div className="v">{v}</div><div className="s">{s}</div></div>)}</div>
      {a.status === 'DRAFT' && a.reviewNote && <div className="msg warn">Sent back: {a.reviewNote}</div>}
      {a.approveNote && <div className="msg info">{a.approveNote}.</div>}
      {fin && a.canApprove && <div className="row" style={{ marginTop: 8 }}><input placeholder="What to correct (to send it back)" value={note} onChange={e => setNote(e.target.value)} style={{ flex: 1 }} />
        <button className="btn sm ghost" disabled={note.trim().length < 3} onClick={() => act('send-back', { note }, 'Sent back to the maker')}>Send back</button></div>}
      {a.readingWarnings?.length > 0 && a.status !== 'ACTIVE' && <div className="msg warn"><b>From the reading – check against the file:</b><ul style={{ margin: '4px 0 0 18px' }}>{a.readingWarnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul></div>}
    </div>

    {a.grid && <div className="card" style={{ marginTop: 12 }}><div className="cardhead"><h3>Billing by period</h3>
      <span className="legend">{['booked', 'in_process', 'missing', 'due', 'future'].map(k => <span key={k}><i className={`mcell ${k}`} />{CELL[k.toUpperCase()]}</span>)}</span></div>
      <p className="small">Last 12 months, this month and the next 3 (inside the agreement period). One bill per month; a month not received after the {a.chaseDay ?? 15}th of the next month is on the chase list.</p>
      <div className="mgrid">{a.grid.map((c: any) => <div key={c.period} className={`mcell ${c.state.toLowerCase()}`} title={c.invoices.join(', ')}><b>{fmtM(c.period)}</b><span>{CELL[c.state]}</span></div>)}</div></div>}

    <div className="grid32" style={{ marginTop: 12 }}>
      <div className="card"><h3>{a.charges.length ? 'Agreed charges' : 'Rate card'}</h3>
        {a.charges.length > 0 && <div className="wrap"><table className="tbl compact"><thead><tr><th>Charge</th><th>Basis</th><th className="num">Agreed fee</th><th>Valid</th></tr></thead>
          <tbody>{a.charges.map((c: any) => <tr key={c.id}><td>{c.charge}{c.remarks && <div className="small">{c.remarks}</div>}
              <div className="mono small" title="Account proposed on bill lines that match this charge">{c.glAccount ?? a.glAccount ?? ''}</div></td>
            <td>{c.basis}{c.quantity != null && <div className="small">{c.quantity} {c.quantityUom}</div>}</td>
            <td className="num">{c.fee != null ? `${c.currency !== 'INR' ? c.currency + ' ' : ''}${amt(c.fee)}` : c.pct != null ? `${c.pct}%` : c.atActual ? 'At actual' : c.rateText ?? '—'}</td>
            <td className="small nw">{c.validFrom || c.validTo ? `${c.validFrom ? fmtD(c.validFrom) : '…'} – ${c.validTo ? fmtD(c.validTo) : '…'}` : 'whole period'}</td></tr>)}</tbody></table></div>}
        {a.rateCount > 0 && <>
          {a.charges.length > 0 && <h3 style={{ marginTop: 12 }}>Rate card</h3>}
          <div className="row"><input placeholder="Search items / lanes" value={rq} onChange={e => setRq(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') api<any[]>(`/api/agreements/${id}/rates?q=${encodeURIComponent(rq)}`).then(setAllRates); }} /></div>
          <div className="wrap" style={{ maxHeight: 420 }}><table className="tbl compact"><thead><tr><th>Item / lane</th><th>Make / vehicle</th><th>UOM</th><th className="num">Contract rate</th><th>GST</th></tr></thead>
            <tbody>{(allRates ?? a.rates).map((r: any) => <tr key={r.id}><td>{r.item}{r.from && r.to && !String(r.item).includes(r.from) && <div className="small">{r.from} → {r.to}</div>}</td>
              <td className="small">{[r.make, r.vehicleType].filter(Boolean).join(' · ')}</td><td>{r.uom}</td>
              <td className="num">{r.currency && r.currency !== 'INR' ? r.currency + ' ' : ''}{amt(r.rate)}</td><td>{r.gstRate != null ? `${r.gstRate}%` : ''}</td></tr>)}
              {!allRates && a.rateCount > a.rates.length && <tr><td colSpan={5} className="small">… {a.rateCount - a.rates.length} more rows – search to find them</td></tr>}</tbody></table></div></>}
        </div>
      <div className="card"><h3>Terms</h3>
        <dl className="terms">
          {([['GST', a.gstTreatment], ['Currency', a.rateCurrency !== a.billingCurrency ? `Rates in ${a.rateCurrency}, billed in ${a.billingCurrency}: ${a.exchangeRateRule ?? 'Oracle Corporate rate'}` : a.billingCurrency],
            ['Payment', [a.paymentTerms, a.paymentTermsDays ? `${a.paymentTermsDays} days` : null].filter(Boolean).join(' · ') || null], ['Billing basis', a.billingBasis],
            ['Monthly amount', a.monthlyAmount != null ? `₹${amt(a.monthlyAmount)} (provision when not billed)` : null], ['Escalation', a.escalationPct != null ? `${a.escalationPct}%` : null],
            ['Minimum billing', a.minimumBilling], ['Lock-in', a.lockIn], ['Renewal notice', a.renewalNotice], ['Termination notice', a.terminationNotice], ['LD', a.ldClause],
            ['Agreement account', a.glAccount ? <span className="mono">{a.glAccount}</span> : null], ['Documents with each bill', a.documentsWithBill?.length ? a.documentsWithBill.join(', ') : null],
            ['Billing rules', a.billingRules?.length ? a.billingRules.join('; ') : null]] as [string, React.ReactNode][]).filter(([, v]) => v).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}
        </dl></div></div>

    <div className="grid-main" style={{ marginTop: 12 }}>
      <div className="card"><h3>Bills booked against this agreement</h3>
        {u.oracleNote && <p className="small">{u.oracleNote}</p>}
        <div className="wrap"><table className="tbl compact"><thead><tr><th>Period</th><th>Invoice</th><th>Date</th><th className="num">Amount (excl. GST)</th><th>Status</th><th>From</th></tr></thead>
          <tbody>{u.rows.map((r: any, i: number) => <tr key={i}><td className="nw">{fmtM(r.period)}</td><td className="mono nw">{r.invoiceId ? <a href="#" onClick={e => { e.preventDefault(); openBill(r.invoiceId); }}>{r.invoiceNum}</a> : r.invoiceNum}</td>
            <td className="nw">{fmtD(r.date)}</td><td className="num">{amt(r.amount)}</td><td><Pill k={['Paid', 'Validated'].includes(r.status) ? 'ok' : ''}>{r.status}</Pill></td>
            <td className="small">{r.source === 'ORACLE' ? <span title="Same supplier and OU, dated in the agreement period: not proof that it belongs to this agreement">Oracle (by period)</span> : 'Portal'}</td></tr>)}
            {!u.rows.length && <tr><td colSpan={6} className="small">No bills yet.</td></tr>}</tbody>
          <tfoot><tr><td colSpan={3}>Total booked</td><td className="num">{amt(u.total)}</td><td colSpan={2} /></tr></tfoot></table></div>
        {a.versions.length > 1 && <><h3 style={{ marginTop: 14 }}>Versions</h3>
          <table className="tbl compact"><tbody>{a.versions.map((v: any) => <tr key={v.id} className={v.id === id ? '' : 'click'} onClick={() => v.id !== id && onOpen(v.id)}>
            <td>v{v.versionNo}</td><td>{v.documentKind ?? ''}</td><td>{fmtD(v.validFrom)} – {v.validTo ? fmtD(v.validTo) : 'open-ended'}</td><td><Pill k={STATUS[v.status][0]}>{STATUS[v.status][1]}</Pill></td></tr>)}</tbody></table></>}
        <p className="small" style={{ marginTop: 8 }}>Created by {a.createdBy ?? '—'}{a.confirmedBy && <> · confirmed by {a.confirmedBy}</>}{a.approvedBy && <> · approved by {a.approvedBy} {fmtD(a.approvedAt)}</>}</p>
      </div></div>
  </>;
}

/** A6: upload the file → AI reads it → draft form. "Enter by hand" skips the reading. */
function NewAgreement({ onDone }: { onDone: (id: number | null) => void }) {
  const [state, setState] = useState<'pick' | 'reading' | 'form'>('pick'); const [err, setErr] = useState(''); const [draft, setDraft] = useState<any>(null); const [fileName, setFileName] = useState('');
  // several files of one agreement (Inward / Outward / Export sheets) are read together into one draft (Mitesh 25-Nov)
  const start = async (files: File[]) => {
    setErr(''); setFileName(files.map(f => f.name).join(', ')); setState('reading');
    try {
      const ids: number[] = [];
      for (const f of files) {
        const u = await fileToUpload(f);
        const mime = f.name.toLowerCase().endsWith('.xlsx') ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : u.mime;
        ids.push((await api<any>('/api/reading', { purpose: 'AGREEMENT', file: { ...u, mime } })).id);
      }
      for (let i = 0; i < 150; i++) {
        await new Promise(r => setTimeout(r, i < 5 ? 2000 : 4000));
        const rs = await Promise.all(ids.map(id => api<any>(`/api/reading/${id}`)));
        const bad = rs.findIndex(r => r.status === 'FAILED');
        if (bad >= 0) throw new Error(`${files[bad].name} could not be read (${rs[bad].error ?? 'error'}): remove it or enter the agreement by hand`);
        if (rs.every(r => r.status === 'DONE')) {
          setDraft(await api(ids.length === 1 ? `/api/agreements/draft-from-reading/${ids[0]}` : `/api/agreements/draft-from-readings?ids=${ids.join(',')}`)); setState('form'); return;
        }
      }
      throw new Error('Reading takes longer than expected: open it again from Drafts later, or enter it by hand');
    } catch (e: any) { setErr(e.message); setState('pick'); }
  };
  if (state === 'form') return <AgreementForm initial={draft} onDone={onDone} fileUrl={draft?.readingId ? `/api/reading/${draft.readingId}/file` : null} />;
  return <>
    <div className="crumbs"><button className="btn sm ghost" onClick={() => onDone(null)}>← Agreements & rate contracts</button></div>
    <div className="card"><h2>New agreement</h2>
      <p className="sub">Upload the agreement, addendum, rate letter or rate sheet (PDF, scan, or .xlsx) – several files of one agreement at once (e.g. Inward, Outward and Export rate sheets) make one agreement, each rate tagged with its file. AI reads the parties, period, charges and rates; you check them against the file and confirm. A second AP Finance user approves before bills are checked against it.</p>
      {err && <div className="msg err">{err}</div>}
      {state === 'reading' ? <div className="msg info">Reading {fileName}… long scans take up to a few minutes.</div>
        : <div className="row"><label className="btn">Choose file(s)<input type="file" hidden multiple accept=".pdf,.jpg,.jpeg,.png,.xlsx" onChange={e => { const f = Array.from(e.target.files ?? []).slice(0, 10); e.target.value = ''; if (f.length) start(f); }} /></label>
          <button className="btn ghost" onClick={() => { setDraft({ header: { contractType: 'Service agreement', rateCurrency: 'INR', billingCurrency: 'INR' }, charges: [], rates: [] }); setState('form'); }}>Enter by hand</button></div>}
    </div></>;
}

type Charge = { charge: string; basis?: string | null; fee?: number | null; pct?: number | null; atActual?: boolean; rateText?: string | null; quantity?: number | null;
  quantityUom?: string | null; currency?: string | null; validFrom?: string | null; validTo?: string | null; hsnSac?: string | null; gstRate?: number | null; remarks?: string | null; glAccount?: string | null };

/** Draft form (new or edit). Rates from a reading are kept as read (shown, not retyped); on edit they stay unless replaced by a new reading. */
function AgreementForm({ initial, agreementId, onDone, fileUrl }: { initial: any; agreementId?: number; onDone: (id: number | null) => void; fileUrl: string | null }) {
  const h0 = initial.header ?? {};
  const [h, setH] = useState<any>({ openEnded: false, renewalAlertDays: 90, documentsWithBill: [], billingRules: [], ...h0,
    supplierNumber: h0.supplierNumber ?? initial.supplierCandidates?.[0]?.code ?? '', orgId: h0.orgId ?? null });
  const [charges, setCharges] = useState<Charge[]>(initial.charges ?? []);
  const rates: any[] | null = initial.rates ?? null;
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false); const [openAcct, setOpenAcct] = useState<number | null>(null);
  const set = (k: string, v: any) => setH((x: any) => ({ ...x, [k]: v }));
  const setC = (i: number, k: keyof Charge, v: any) => setCharges(cs => cs.map((c, j) => j === i ? { ...c, [k]: v } : c));
  const company = useMemo(() => ({ 722: '11', 102: '12', 1193: '13', 1499: '14', 1801: '21' } as Record<number, string>)[Number(h.orgId)] ?? null, [h.orgId]);
  const save = async () => {
    setErr(''); setBusy(true);
    try {
      const header = { ...h, validTo: h.openEnded ? null : h.validTo || null, glAccount: h.glAccount && h.glAccount.split('.').every(Boolean) ? h.glAccount : null,
        documentsWithBill: (h.documentsWithBill ?? []).filter(Boolean), billingRules: (h.billingRules ?? []).filter(Boolean) };
      const body = { header, charges: charges.filter(c => c.charge?.trim()).map(c => ({ ...c, fee: c.fee === null || (c.fee as any) === '' ? null : Number(c.fee), pct: c.pct === null || (c.pct as any) === '' ? null : Number(c.pct),
        quantity: c.quantity === null || (c.quantity as any) === '' ? null : Number(c.quantity),
        glAccount: c.glAccount && c.glAccount.split('.').every(Boolean) ? c.glAccount : header.glAccount })), rates: agreementId ? rates : rates ?? [] };
      if (agreementId) { await api(`/api/agreements/${agreementId}`, body, 'PUT'); onDone(agreementId); }
      else { const r = await api<any>('/api/agreements', { ...body, readingId: initial.readingId ?? null, extraReadingIds: initial.extraReadingIds ?? [] }); onDone(r.id); }
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  const inp = (k: string, props: any = {}) => <input value={h[k] ?? ''} onChange={e => set(k, e.target.value)} {...props} />;
  return <>
    <div className="crumbs"><button className="btn sm ghost" onClick={() => onDone(agreementId ?? null)}>← Back</button>{fileUrl && <a className="btn sm ghost" href={fileUrl} target="_blank" rel="noreferrer">Open the file</a>}</div>
    <div className="card"><h2>{agreementId ? `Change draft ${h.agreementNo ?? ''}` : `New agreement${initial.fileName ? ` – ${initial.fileName}` : ''}`}</h2>
      {initial.warnings?.length > 0 && <div className="msg warn"><b>Check these against the file:</b><ul style={{ margin: '4px 0 0 18px' }}>{initial.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul></div>}
      {initial.header?.supplierNameRead && <p className="small">Supplier as read: <b>{initial.header.supplierNameRead}</b>{initial.header.supplierGstin ? ` · GSTIN ${initial.header.supplierGstin}` : ''}</p>}
      <section className="fsec"><h3>1 · Supplier and document</h3>
        <div className="form4">
          <Field label="Supplier (Oracle)" req><Lov set="supplier" value={h.supplierNumber || null} onPick={c => set('supplierNumber', c ?? '')} /></Field>
          <Field label="Operating unit" req><Lov set="ou" value={h.orgId != null ? String(h.orgId) : null} onPick={c => set('orgId', c ? Number(c) : null)} /></Field>
          <Field label="Agreement number" req>{inp('agreementNo', { placeholder: 'As on the document, e.g. AG-ARUNA-2026' })}</Field>
          <Field label="Type" req><Select value={h.contractType ?? ''} onChange={v => set('contractType', v)} options={TYPES} placeholder={null} /></Field>
          <div className="span2"><Field label="Title" req>{inp('title')}</Field></div>
          <Field label="Document">{inp('documentKind', { placeholder: 'Agreement / Addendum / Letter' })}</Field>
          <Field label="Executed on"><input type="date" value={h.executedOn ?? ''} onChange={e => set('executedOn', e.target.value)} /></Field>
          <div className="span2"><Field label="Changes (for an addendum)">{inp('parentRef', { placeholder: 'Agreement no. / date it changes' })}</Field></div>
          <Field label="Owner at Dorf Ketal">{inp('ownerName')}</Field>
          <Field label="Note">{inp('note')}</Field>
        </div></section>

      <section className="fsec"><h3>2 · Period and billing</h3>
        <div className="form4">
          <Field label="Valid from" req><input type="date" value={h.validFrom ?? ''} onChange={e => set('validFrom', e.target.value)} /></Field>
          <Field label="Valid to" req={!h.openEnded}><input type="date" disabled={h.openEnded} value={h.openEnded ? '' : h.validTo ?? ''} onChange={e => set('validTo', e.target.value)} /></Field>
          <Field label="No end date"><label className="chk"><input type="checkbox" checked={!!h.openEnded} onChange={e => set('openEnded', e.target.checked)} /> Open-ended</label></Field>
          <Field label="Renewal alert (days before expiry)">{inp('renewalAlertDays', { type: 'number' })}</Field>
          <Field label="Billing"><Select value={h.billingFrequency ?? ''} onChange={v => set('billingFrequency', v)} options={FREQS} /></Field>
          <div className="span2"><Field label="Billing basis">{inp('billingBasis', { placeholder: 'e.g. per KL of tank capacity per month' })}</Field></div>
          <Field label="Monthly amount (₹)">{inp('monthlyAmount', { type: 'number', step: '0.01', placeholder: 'Provision if not billed' })}</Field>
          <Field label="Value cap (₹)">{inp('valueCap', { type: 'number', step: '0.01' })}</Field>
          <Field label="Rates in (currency)">{<input value={h.rateCurrency ?? 'INR'} maxLength={3} onChange={e => set('rateCurrency', e.target.value.toUpperCase())} />}</Field>
          <Field label="Billed in (currency)">{<input value={h.billingCurrency ?? 'INR'} maxLength={3} onChange={e => set('billingCurrency', e.target.value.toUpperCase())} />}</Field>
          {h.rateCurrency !== h.billingCurrency ? <Field label="Exchange rate rule">{inp('exchangeRateRule', { placeholder: 'Blank = Oracle Corporate rate' })}</Field> : <div />}
          <div className="span4"><Field label="Documents with each bill (one per line)">
            <textarea rows={2} value={(h.documentsWithBill ?? []).join('\n')} onChange={e => set('documentsWithBill', e.target.value.split('\n'))} /></Field></div>
        </div></section>

      <section className="fsec"><h3>3 · Commercial terms</h3>
        <div className="form4">
          <Field label="GST">{inp('gstTreatment', { placeholder: 'e.g. 18% extra' })}</Field>
          <Field label="Payment terms">{inp('paymentTerms')}</Field>
          <Field label="Payment days">{inp('paymentTermsDays', { type: 'number' })}</Field>
          <Field label="Escalation %">{inp('escalationPct', { type: 'number', step: '0.01' })}</Field>
          <Field label="Minimum billing">{inp('minimumBilling')}</Field>
          <Field label="Lock-in">{inp('lockIn')}</Field>
          <Field label="Renewal notice">{inp('renewalNotice', { placeholder: 'e.g. 90 days before expiry' })}</Field>
          <Field label="Termination notice">{inp('terminationNotice')}</Field>
          <div className="span2"><Field label="LD clause">{inp('ldClause')}</Field></div>
        </div></section>

      <section className="fsec"><h3>4 · Account</h3>
        <p className="small">The agreement's account. Each charge below starts with it and can be changed. Used for the month-end provision and proposed on the bill lines; product, client, cost centre and location cannot be 0 on an expense account.</p>
        <AcctPick value={h.glAccount ?? ''} company={company} onChange={v => {
          const old = h.glAccount; set('glAccount', v);
          setCharges(cs => cs.map(c => !c.glAccount || c.glAccount === old ? { ...c, glAccount: v } : c));
        }} /></section>

      <section className="fsec"><h3>5 · Agreed charges</h3>
      <div className="wrap"><table className="tbl compact charges"><thead><tr><th style={{ minWidth: 200 }}>Charge</th><th>Basis</th><th>Fee</th><th>%</th><th>At actual</th><th>Fixed qty / unit</th><th>Valid from</th><th>Valid to</th><th>SAC</th><th>GST %</th><th>Account</th><th /></tr></thead>
        <tbody>{charges.map((c, i) => <Fragment key={i}><tr>
          <td><input value={c.charge ?? ''} onChange={e => setC(i, 'charge', e.target.value)} />{c.rateText && <div className="small">{c.rateText}</div>}</td>
          <td><input value={c.basis ?? ''} onChange={e => setC(i, 'basis', e.target.value)} /></td>
          <td><input style={{ width: 90 }} type="number" step="0.0001" value={c.fee ?? ''} onChange={e => setC(i, 'fee', e.target.value)} /></td>
          <td><input style={{ width: 60 }} type="number" step="0.01" value={c.pct ?? ''} onChange={e => setC(i, 'pct', e.target.value)} /></td>
          <td style={{ textAlign: 'center' }}><input type="checkbox" checked={!!c.atActual} onChange={e => setC(i, 'atActual', e.target.checked)} /></td>
          <td className="nw"><input style={{ width: 70 }} type="number" step="0.001" value={c.quantity ?? ''} onChange={e => setC(i, 'quantity', e.target.value)} /> <input style={{ width: 50 }} value={c.quantityUom ?? ''} onChange={e => setC(i, 'quantityUom', e.target.value)} /></td>
          <td><input type="date" value={c.validFrom ?? ''} onChange={e => setC(i, 'validFrom', e.target.value || null)} /></td>
          <td><input type="date" value={c.validTo ?? ''} onChange={e => setC(i, 'validTo', e.target.value || null)} /></td>
          <td><input style={{ width: 70 }} value={c.hsnSac ?? ''} onChange={e => setC(i, 'hsnSac', e.target.value)} /></td>
          <td><input style={{ width: 50 }} type="number" value={c.gstRate ?? ''} onChange={e => setC(i, 'gstRate', e.target.value === '' ? null : Number(e.target.value))} /></td>
          <td className="nw"><span className="mono small">{c.glAccount && c.glAccount.split('.').every(Boolean) ? c.glAccount : 'as the agreement'}</span>{' '}
            <button className="btn sm ghost" onClick={() => setOpenAcct(openAcct === i ? null : i)}>{openAcct === i ? 'Done' : 'Change'}</button></td>
          <td><button className="btn sm ghost" onClick={() => setCharges(cs => cs.filter((_, j) => j !== i))}>Remove</button></td></tr>
          {openAcct === i && <tr><td colSpan={12} style={{ background: 'var(--soft)' }}><AcctPick value={c.glAccount || h.glAccount || ''} company={company} onChange={v => setC(i, 'glAccount', v)} /></td></tr>}
        </Fragment>)}</tbody></table></div>
      <button className="btn sm ghost" style={{ marginTop: 6 }} onClick={() => setCharges(cs => [...cs, { charge: '', currency: h.rateCurrency ?? 'INR', glAccount: h.glAccount ?? null }])}>+ Charge</button>
      </section>

      {rates && rates.length > 0 && <><h3 style={{ marginTop: 16 }}>Rate card read from the file ({rates.length} rows)</h3>
        <p className="small">Read as is from the file (spreadsheet rows are read by the portal, not retyped by AI). Check a few rows against the file; to correct many rows, fix the file and read it again.</p>
        <div className="wrap" style={{ maxHeight: 300 }}><table className="tbl compact"><thead><tr><th>Item / lane</th><th>Make / vehicle</th><th>UOM</th><th className="num">Rate</th><th>GST</th><th>Source</th></tr></thead>
          <tbody>{rates.slice(0, 100).map((r, i) => <tr key={i}><td>{r.item}</td><td className="small">{[r.make, r.vehicleType].filter(Boolean).join(' · ')}</td><td>{r.uom}</td>
            <td className="num">{amt(r.rate)}</td><td>{r.gstRate != null ? `${r.gstRate}%` : ''}</td><td className="small mono">{r.source}</td></tr>)}
            {rates.length > 100 && <tr><td colSpan={6} className="small">… {rates.length - 100} more rows</td></tr>}</tbody></table></div></>}

      {err && <div className="msg err">{err}</div>}
      <div className="crumbs" style={{ marginTop: 16 }}><button className="btn" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save draft'}</button>
        <span className="small">After saving, check it once more and Confirm; a second AP Finance user approves it.</span></div>
    </div></>;
}

/** A9 pending invoices chase list: monthly agreements with months not received after the chase day. */
export function AgreementChase({ me, openBill }: { me: Me; openBill: (id: number) => void }) {
  const [d, setD] = useState<any>(null); const [err, setErr] = useState(''); const [open, setOpen] = useState<number | null>(null);
  useEffect(() => { api('/api/agreements-chase').then(setD).catch(e => setErr(e.message)); }, []);
  if (open) return <AgreementDetail id={open} me={me} openBill={openBill} onBack={() => setOpen(null)} onOpen={setOpen} />;
  return <>
    <div className="head"><div><h1>Bills not received</h1><p className="sub">Monthly agreements with a month not billed after the {d?.chaseDay ?? 15}th of the next month. Chase the supplier; the month-end provision books these months from the agreement's account.</p></div></div>
    {err && <div className="msg err">{err}</div>}
    <div className="wrap"><table className="tbl"><thead><tr><th>Agreement</th><th>Supplier</th><th>OU</th><th>Owner</th><th className="num">Monthly amount</th><th>Months not received</th></tr></thead>
      <tbody>{d?.rows.map((r: any) => <tr key={r.id} className="click" onClick={() => setOpen(r.id)}><td className="mono">{r.agreementNo}<div className="small">{r.title}</div></td>
        <td>{r.supplierName}</td><td>{r.ouName}</td><td>{r.ownerName ?? '—'}</td><td className="num">{amt(r.monthlyAmount)}</td>
        <td>{r.months.map((m: string) => <Pill key={m} k="bad">{fmtM(m)}</Pill>)}</td></tr>)}
        {d && !d.rows.length && <tr><td colSpan={6} className="small">Every monthly agreement is billed up to date.</td></tr>}</tbody></table></div>
  </>;
}
