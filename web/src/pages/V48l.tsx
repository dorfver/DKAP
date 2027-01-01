// v48l pages (tracker rows 64 / 65, Decision Log 5.99zzzz14 / 5.99zzzz13; Mitesh 31-Dec 21:12 "finalized", 21:13 "please build v48l"):
//  - AR receipts › Invoice Sales Persons: the sales person of each outstanding invoice by the AR sales person rules; the AR preparer
//    confirms the invoices no rule covers or whose rules disagree (answer 2, 20:32)
//  - Masters / Administration group pages: the menus show function groups; each group opens a page of its pages as tiles (row 65)
import { useEffect, useState } from 'react';
import { api, has, type Me } from '../api';
import { DataTable } from '../components/DataTable';
import { Field, InPage, Pill, RefreshButton, Select } from '../components/Ui';
import { Lov } from '../components/Lov';

const STATUS: Record<string, [string, string]> = { TO_CONFIRM: ['To confirm – rules disagree', 'warn'], NO_RULE: ['No rule', 'bad'], RULE: ['By rule', 'ok'], CONFIRMED: ['Confirmed by AR', 'ok'] };
const amt = (n: number, c: string) => `${c} ${Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function ArSalesInvoices({ me }: { me: Me }) {
  const [d, setD] = useState<{ rows: any[]; counts: Record<string, number> } | null>(null);
  const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const [show, setShow] = useState('OPEN'); const [open, setOpen] = useState<any>(null);
  const load = () => api<any>('/api/ar/sales-invoices').then(setD).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, []);
  const rows = (d?.rows ?? []).filter(r => show === 'ALL' ? true : show === 'OPEN' ? ['TO_CONFIRM', 'NO_RULE'].includes(r.status) : r.status === show);
  if (open) return <ConfirmSales row={open} me={me} onClose={() => setOpen(null)} onDone={s => { setOpen(null); setMsg({ t: 'ok', s }); load(); }} />;
  return <>
    <h1>Invoice Sales Persons</h1>
    <p className="sub">The sales person and region of each outstanding invoice, by Masters › AR Receipts › AR Sales Person Rules. Invoices no rule covers, or whose rules give different persons, are left out of the statements until the AR team confirms them here.</p>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {d && <div className="prow" style={{ gap: 8, flexWrap: 'wrap', margin: '8px 0 12px' }}>
      {[['OPEN', `To confirm or no rule (${(d.counts.TO_CONFIRM ?? 0) + (d.counts.NO_RULE ?? 0)})`], ['TO_CONFIRM', `Rules disagree (${d.counts.TO_CONFIRM ?? 0})`], ['NO_RULE', `No rule (${d.counts.NO_RULE ?? 0})`],
        ['RULE', `By rule (${d.counts.RULE ?? 0})`], ['CONFIRMED', `Confirmed (${d.counts.CONFIRMED ?? 0})`], ['ALL', 'All']].map(([k, l]) =>
        <button key={k} className={`btn sm ${show === k ? 'primary' : 'ghost'}`} aria-pressed={show === k} onClick={() => setShow(k)}>{l}</button>)}</div>}
    {!d && !msg && <p className="small">Reading the outstanding invoices from Oracle…</p>}
    {d && <DataTable<any> id="ar.salesinv" rows={rows} title="AR_invoice_sales_persons" rowKey={r => r.customerTrxId} onRow={r => setOpen(r)} tools={<RefreshButton onRefresh={load} />}
      cols={[{ key: 'status', label: 'Status', render: r => <Pill k={STATUS[r.status]?.[1] ?? ''}>{STATUS[r.status]?.[0] ?? r.status}</Pill> },
        { key: 'trxNumber', label: 'Invoice' }, { key: 'trxDate', label: 'Date', date: true }, { key: 'unit', label: 'Unit' }, { key: 'customerName', label: 'Customer' },
        { key: 'location', label: 'Location' }, { key: 'item', label: 'Item' }, { key: 'balance', label: 'Balance', num: true, render: r => amt(r.balance, r.currency) },
        { key: 'salesPersons', label: 'Sales person(s)', render: r => r.noStatement ? <span className="hint">No statement</span> : r.salesPersons || '—' }, { key: 'region', label: 'Region' }]} />}
  </>;
}

function ConfirmSales({ row, me, onClose, onDone }: { row: any; me: Me; onClose: () => void; onDone: (s: string) => void }) {
  const [p1, setP1] = useState<string | null>(null); const [p2, setP2] = useState<string | null>(null);
  const [no, setNo] = useState(false); const [region, setRegion] = useState(''); const [ruleId, setRuleId] = useState<number | null>(null);
  const [note, setNote] = useState(''); const [err, setErr] = useState('');
  const can = !me.readOnly && has(me, 'AR_TEAM', 'AR_APPROVER', 'AR_HEAD');
  const use = (c: any) => { setP1(c.salesPersonIds[0] ? String(c.salesPersonIds[0]) : null); setP2(c.salesPersonIds[1] ? String(c.salesPersonIds[1]) : null); setNo(!!c.noStatement); setRegion(c.region ?? ''); setRuleId(c.ruleId); };
  const save = async () => { setErr(''); try {
    await api(`/api/ar/sales-invoices/${row.customerTrxId}/confirm`, { salesPersonIds: no ? [] : [p1, p2].filter(Boolean).map(Number), noStatement: no, region: region || null, ruleId, orgId: row.orgId, trxNumber: row.trxNumber, note });
    onDone(`Invoice ${row.trxNumber}: sales person confirmed`); } catch (e: any) { setErr(e.message); } };
  const clear = async () => { setErr(''); try { await api(`/api/ar/sales-invoices/${row.customerTrxId}/clear`, {}); onDone(`Invoice ${row.trxNumber}: back to the rules`); } catch (e: any) { setErr(e.message); } };
  return <InPage title={`Invoice Sales Persons › ${row.trxNumber}`} onClose={onClose}>
    <dl className="kv kv2"><div><dt>Customer</dt><dd>{row.customerName}</dd></div><div><dt>Unit</dt><dd>{row.unit}</dd></div><div><dt>Location</dt><dd>{row.location ?? '—'}</dd></div>
      <div><dt>Item</dt><dd>{row.item ?? '—'}</dd></div><div><dt>Balance</dt><dd>{amt(row.balance, row.currency)}</dd></div><div><dt>Now</dt><dd>{STATUS[row.status]?.[0] ?? row.status}{row.salesPersons ? ` · ${row.salesPersons}` : ''}</dd></div></dl>
    {row.candidates.length > 0 && <><h3 style={{ marginTop: 14 }}>Rules that fit this invoice</h3>
      <table className="tbl"><thead><tr><th>Order</th><th>Sales person(s)</th><th>Region</th><th /></tr></thead><tbody>{row.candidates.map((c: any) =>
        <tr key={c.ruleId}><td>{c.priority}</td><td>{c.noStatement ? 'No statement' : c.salesPersons || '—'}</td><td>{c.region ?? ''}</td>
          <td>{can && <button className="btn sm ghost" onClick={() => use(c)}>Use this</button>}</td></tr>)}</tbody></table></>}
    {can && <><h3 style={{ marginTop: 14 }}>Confirm</h3>
      <div className="form4">
        <Field label="Sales person 1"><Lov set="ar_sales_person_id" value={p1} showCode={false} disabled={no} onPick={c => setP1(c || null)} /></Field>
        <Field label="Sales person 2" hint="Both get the statement"><Lov set="ar_sales_person_id" value={p2} showCode={false} disabled={no} onPick={c => setP2(c || null)} /></Field>
        <Field label="No statement" hint="FPS, Intercompany, Scrap"><Select placeholder={null} value={no ? 'Y' : 'N'} options={[{ value: 'N', label: 'No' }, { value: 'Y', label: 'Yes' }]} onChange={v => setNo(v === 'Y')} /></Field>
        <Field label="Region"><input value={region} onChange={e => setRegion(e.target.value)} /></Field>
        <div className="span4"><Field label="Why" req><input value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. Kochi refinery invoice with SR-1259 – Girish Nayak (rule file)" /></Field></div>
      </div>
      {err && <div className="msg err">{err}</div>}
      <div className="row"><button className="btn ghost" onClick={onClose}>Cancel</button>
        {row.status === 'CONFIRMED' && <button className="btn ghost" onClick={clear}>Back to the rules</button>}
        <button className="btn primary" disabled={note.trim().length < 3 || (!no && !p1)} onClick={save}>Confirm</button></div></>}
  </InPage>;
}

// ------------------------------------------------------------------ row 65: menu groups
export type MenuTile = { id: string; label: string; desc?: string };
export function MenuGroupPage({ crumb, title, desc, tiles, go }: { crumb: string; title: string; desc: string; tiles: MenuTile[]; go: (id: string) => void }) {
  return <>
    <div className="small hint" style={{ marginBottom: 4 }}>{crumb}</div>
    <h1>{title}</h1>
    <p className="sub">{desc}</p>
    <div className="tiles">{tiles.map(t => <button key={t.id} className="tile" onClick={() => go(t.id)}>
      <span className="tile-t">{t.label}</span>{t.desc && <span className="tile-d">{t.desc}</span>}</button>)}</div>
    {!tiles.length && <p className="small">Nothing here for your roles.</p>}
  </>;
}
