import { DataTable } from '../components/DataTable';
// Direct Tax review of foreign-supplier invoices (coverage C5, decision 10o – for Direct Tax team review, not final).
import { Fragment, useEffect, useState } from 'react';
import { api, has, type Me } from '../api';
import { Field, Pill, Select, fmtD } from '../components/Ui';

const amt = (n: number, c = 'INR') => `${c === 'INR' ? '₹' : c + ' '}${Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function DirectTax({ me, open }: { me: Me; open: (id: number) => void }) {
  const [tab, setTab] = useState<'PENDING' | 'FORM15' | 'ALL'>('PENDING'); const [rows, setRows] = useState<any[] | null>(null);
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [sel, setSel] = useState<number | null>(null);
  const dt = has(me, 'DIRECT_TAX');
  const load = () => api<any[]>(`/api/direct-tax?tab=${tab}`).then(setRows).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { setSel(null); load(); }, [tab]);
  return <>
    <div className="head"><div><h1>Direct Tax review</h1><p className="sub">Invoices of foreign suppliers (Sec 195 / 393). The Direct Tax team confirms the TDS section and rate and whether a treaty rate applies
      (TRC and Form 10F on file) as soon as the invoice is submitted; AP cannot send it to Oracle before that. Form 15CA / 15CB is recorded before payment. <b>Tax treatment for Direct Tax team confirmation; not final.</b></p></div></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="toolbar">{(['PENDING', 'FORM15', 'ALL'] as const).map(t => <button key={t} className={`btn sm ${tab === t ? '' : 'ghost'}`} onClick={() => setTab(t)}>
      {t === 'PENDING' ? 'To review' : t === 'FORM15' ? '15CA / 15CB to record' : 'All'}</button>)}</div>
    {sel && rows?.find(r => r.id === sel) && (() => { const r = rows.find(x => x.id === sel)!; return <div className="card" style={{ background: 'var(--soft)', marginBottom: 10 }}>
      <div className="sec-title"><h3>{r.portal_ref} · {r.legal_name} · {r.invoice_num}</h3><button className="btn sm ghost" onClick={() => setSel(null)}>Close</button></div>
      {r.dt_status !== 'CONFIRMED' ? <ReviewForm r={r} done={s => { setMsg({ t: 'ok', s }); setSel(null); load(); }} fail={s => setMsg({ t: 'err', s })} />
        : <Form15 r={r} done={s => { setMsg({ t: 'ok', s }); setSel(null); load(); }} fail={s => setMsg({ t: 'err', s })} />}</div>; })()}
    {rows && <DataTable id={`dtax.${tab}`} title="Direct Tax review" rows={rows} sticky={2} empty="Nothing here." cols={[
      { key: 'dt_status', label: 'Direct Tax', value: r => r.dt_status === 'CONFIRMED' ? 'Confirmed' : r.dt_status === 'QUERY' ? 'Query' : 'To review',
        render: r => <><Pill k={r.dt_status === 'CONFIRMED' ? 'ok' : r.dt_status === 'QUERY' ? 'bad' : 'warn'}>{r.dt_status === 'CONFIRMED' ? 'Confirmed' : r.dt_status === 'QUERY' ? 'Query' : 'To review'}</Pill>
          {r.dt_review?.section && <div className="small">{r.dt_review.section} · {r.dt_review.rate}%{r.dt_review.treaty === 'YES' ? ' · treaty' : ''}</div>}</> },
      { key: 'portal_ref', label: 'Bill', render: r => <a className="mono" href="#" onClick={e => { e.preventDefault(); open(r.id); }}>{r.portal_ref}</a> },
      { key: 'legal_name', label: 'Supplier', value: r => `${r.legal_name} ${r.supplier_number ?? ''} ${r.country ?? ''}`, render: r => <>{r.legal_name}<div className="small">{r.supplier_number}{r.country ? ` · ${r.country}` : ''}</div></> },
      { key: 'invoice_num', label: 'Invoice' }, { key: 'invoice_date', label: 'Invoice date', date: true },
      { key: 'total', label: 'Amount', num: true, render: r => amt(r.total, r.currency) }, { key: 'currency', label: 'Currency', hidden: true },
      { key: 'site_tds', label: 'Site TDS', value: r => r.site_tds ?? 'none on the site' },
      { key: 'form15', label: '15CA / 15CB', value: r => r.form15 ? (r.form15.kind === 'NOT_NEEDED' ? 'Not needed' : `${r.form15.kind.replace('_', ' + ')} ${r.form15.ackNo}`) : r.dt_status === 'CONFIRMED' ? 'before payment' : '',
        render: r => <span className="small">{r.form15 ? (r.form15.kind === 'NOT_NEEDED' ? 'Not needed' : `${r.form15.kind.replace('_', ' + ')} ${r.form15.ackNo}`) : r.dt_status === 'CONFIRMED' ? <Pill k="warn">before payment</Pill> : '—'}</span> },
      { key: 'act', label: '', noFilter: true, value: () => '', render: r => dt ? <button className="btn sm ghost" onClick={() => setSel(sel === r.id ? null : r.id)}>{sel === r.id ? 'Close' : r.dt_status === 'CONFIRMED' ? '15CA / 15CB' : 'Review'}</button> : null }]} />}
    {!dt && <p className="small">View only: the Direct Tax role reviews these (Admin grants it in Users).</p>}
  </>;
}

function ReviewForm({ r, done, fail }: { r: any; done: (s: string) => void; fail: (s: string) => void }) {
  const [f, setF] = useState<any>({ section: r.dt_review?.section ?? r.site_tds ?? '', rate: r.dt_review?.rate ?? '', treaty: r.dt_review?.treaty ?? 'NO', trc: !!r.dt_review?.trc, form10f: !!r.dt_review?.form10f,
    pe: r.dt_review?.pe ?? 'NO', note: '' });
  const go = (decision: 'CONFIRMED' | 'QUERY') => api(`/api/direct-tax/${r.id}/review`, { ...f, decision, rate: f.rate === '' ? undefined : Number(f.rate) })
    .then(() => done(decision === 'CONFIRMED' ? `${r.portal_ref}: TDS confirmed; AP can send it to Oracle` : `${r.portal_ref}: query raised`)).catch(e => fail(e.message));
  return <div className="form4">
    <Field label="TDS section" req><input value={f.section} onChange={e => setF({ ...f, section: e.target.value })} placeholder="e.g. SEC. 195 / 393" /></Field>
    <Field label="Rate %" req><input type="number" step="0.01" value={f.rate} onChange={e => setF({ ...f, rate: e.target.value })} /></Field>
    <Field label="Treaty (DTAA) rate"><Select placeholder={null} value={f.treaty} onChange={x => setF({ ...f, treaty: x })} options={[{ value: 'NO', label: 'No – Act rate' }, { value: 'YES', label: 'Yes – treaty rate' }]} /></Field>
    <Field label="Permanent establishment in India"><Select placeholder={null} value={f.pe} onChange={x => setF({ ...f, pe: x })} options={['NO', 'YES']} /></Field>
    <Field label="Documents on file"><label className="chk"><input type="checkbox" checked={f.trc} onChange={e => setF({ ...f, trc: e.target.checked })} /> TRC</label>
      <label className="chk"><input type="checkbox" checked={f.form10f} onChange={e => setF({ ...f, form10f: e.target.checked })} /> Form 10F</label></Field>
    <div className="span2"><Field label="Note / query"><input value={f.note} onChange={e => setF({ ...f, note: e.target.value })} /></Field></div>
    <div className="crumbs" style={{ alignSelf: 'end' }}><button className="btn sm" onClick={() => go('CONFIRMED')}>Confirm TDS</button><button className="btn sm ghost" onClick={() => go('QUERY')}>Raise query</button></div>
  </div>;
}

function Form15({ r, done, fail }: { r: any; done: (s: string) => void; fail: (s: string) => void }) {
  const [f, setF] = useState<any>({ kind: '15CA_15CB', ackNo: '', date: '', note: '' });
  return <div className="form4">
    <Field label="Form"><Select placeholder={null} value={f.kind} onChange={x => setF({ ...f, kind: x })} options={[{ value: '15CA_15CB', label: '15CA + 15CB' }, { value: '15CA', label: '15CA only' }, { value: '15CB', label: '15CB only' }, { value: 'NOT_NEEDED', label: 'Not needed' }]} /></Field>
    <Field label="Acknowledgement no."><input value={f.ackNo} disabled={f.kind === 'NOT_NEEDED'} onChange={e => setF({ ...f, ackNo: e.target.value })} /></Field>
    <Field label="Date"><input type="date" value={f.date} disabled={f.kind === 'NOT_NEEDED'} onChange={e => setF({ ...f, date: e.target.value })} /></Field>
    <Field label="Note (why not needed)"><input value={f.note} onChange={e => setF({ ...f, note: e.target.value })} /></Field>
    <div className="crumbs"><button className="btn sm" onClick={() => api(`/api/direct-tax/${r.id}/form15`, { ...f, ackNo: f.ackNo || undefined, date: f.date || undefined, note: f.note || undefined })
      .then(() => done(`${r.portal_ref}: Form 15CA / 15CB recorded`)).catch(e => fail(e.message))}>Record</button></div>
  </div>;
}
