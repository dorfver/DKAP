import { PagedRows } from '../components/Paged';
import { DataTable } from '../components/DataTable';
// Vendor › Vendor onboarding: the queue and the review page (prototype VIEWS.onq / reqDetail; FSD A3-A4)
import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, has, setActingCase, type Me, ouName, showIds } from '../api';
import { SupplierRegistration } from './SupplierPortal';
import { AreaPill, type Check, CheckTable, Field, HistoryCard, Pill, Select, StatusPill, fmtD, pillKind, worst } from '../components/Ui';

type Row = { id: number; ref: string; kind: string; status: string; statusLabel: string; changeKind: string | null; supplier: string; ous: string[]; invitedBy: string;
  checks: { worst: string; toReview: number } | null };
export const DOC_LABEL: Record<string, string> = { PAN: 'PAN card', GST: 'GST registration certificate', GST_DECL: 'GST non-registration declaration', CHEQUE: 'Cancelled cheque / bank letter',
  UDYAM: 'Udyam certificate', MSME_DECL: 'MSME non-registration declaration', LDC: 'Lower-deduction certificate', INCORPORATION: 'Incorporation certificate', TRC: 'TRC / Form 10F',
  QUALITY: 'Quality certificate', BANK_LETTER: 'Bank change letter' };
const SECS: [string, string][] = [['co', 'Company details'], ['bank', 'Bank details'], ['gst', 'GST addresses'], ['ct', 'Contacts'], ['chk', 'Checks'], ['ver', 'Verification'], ['dk', 'DK-only fields']];

export function VendorOnboarding({ me }: { me: Me }) {
  const [rows, setRows] = useState<Row[]>([]); const [sel, setSel] = useState<number | null>(null);
  const [q, setQ] = useState(''); const [st, setSt] = useState('');
  const load = useCallback(() => api<Row[]>(`/api/suppliers/cases?q=${encodeURIComponent(q)}&status=${st}`).then(setRows).catch(() => {}), [q, st]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  // v44 item 3: AP fills the foreign supplier's form with the supplier's own pages
  const [fill, setFill] = useState<Row | null>(null);
  if (fill) return <><div className="head"><div><h1>Foreign supplier: {fill.supplier}</h1><p className="sub">You fill this registration for the supplier ({fill.ref}). Submit it at the end; a second Finance user approves it.</p></div>
    <button className="btn ghost" onClick={() => { setActingCase(0); setFill(null); load(); }}>Back to the list</button></div><SupplierRegistration /></>;
  if (sel) return <Review id={sel} me={me} back={() => { setSel(null); load(); }} />;
  return <>
    <div className="head"><div><h1>Vendor onboarding</h1><p className="sub">Requests from invite to Active. Open one to review the supplier's details, documents and checks.</p></div></div>
    <div className="filters">
      <div className="fld wide"><label>Search</label><input value={q} onChange={e => setQ(e.target.value)} placeholder="supplier, e-mail, request or supplier no." /></div>
      <div className="fld"><label>Status</label><Select placeholder="All" value={st} onChange={setSt} options={[{ value: 'SUBMITTED', label: 'Submitted (to review)' }, { value: 'PENDING_INVITE', label: 'Invite awaiting approval' },
        { value: 'INVITED,DRAFT', label: 'Invited / draft' }, { value: 'RETURNED', label: 'Changes requested' }, { value: 'APPROVED,CREATING,ORACLE_ERROR', label: 'With Master Data' },
        { value: 'ACTIVE', label: 'Active' }, { value: 'REJECTED', label: 'Rejected' }]} /></div>
</div>
    <DataTable id="onboarding" title="Vendor onboarding" rows={rows} sticky={2} onRow={r => setSel(r.id)} empty="No requests." cols={[
      { key: 'status', label: 'Status', value: r => r.statusLabel ?? r.status, render: r => <StatusPill s={r.status} label={r.statusLabel} /> },
      { key: 'ref', label: 'Request', render: r => <span className="mono">{r.ref}</span> },
      { key: 'supplier', label: 'Supplier', render: r => <>{r.supplier}{(r as any).internalEntry && <> <Pill k="info">foreign</Pill></>}
          {(r as any).internalEntry && (r as any).invitedById === me.id && ['DRAFT', 'RETURNED', 'INVITED'].includes(r.status) && <> <button className="btn sm" onClick={e => { e.stopPropagation(); setActingCase(r.id); setFill(r); }}>Fill in the form</button></>}
          {r.changeKind && <> <Pill k="info">{r.changeKind === 'ADD_SITE' ? 'new GST site' : 'new unit'}</Pill></>}</>, width: 200 },
      { key: 'ous', label: 'OU', value: r => r.ous.join(', ') },
      // v48a points 17 / 18 (Decision Log 4.05 / 4.06): who has it now, and the Oracle supplier number once there is one
      { key: 'withWhom', label: 'With', value: r => (r as any).withWhom ?? '' },
      { key: 'supplierNumber', label: 'Supplier no.', render: r => <span className="mono">{(r as any).supplierNumber ?? ''}</span> },
      { key: 'invitedBy', label: 'Invited by' },
      { key: 'checks', label: 'Checks', value: r => r.checks ? r.checks.toReview : '', render: r => r.checks ? <Pill k={pillKind(r.checks.worst)}>{r.checks.toReview} to review</Pill> : <span className="hint">Not submitted</span> },
    ]} />
  </>;
}

/** v48a point 21 (Decision Log 4.05 / 4.06): what an invitation asks for, shown before Approve invitation */
function InviteAsked({ v }: { v: any }) {
  const dk = v.dk ?? {}; const newOus: number[] = v.newOuIds ?? [];
  const gst = (v.gst ?? []).filter((g: any) => g.gstin || g.regType);
  const tds = [...(dk.tdsList ?? []), ...(dk.goods194q ? ['SEC. 194(Q) – goods'] : []), ...(dk.plainSite ? ['No TDS (plain site)'] : [])];
  const ouN = (o: number) => ouName(o);
  return <div className="card"><h3>What this invitation asks for</h3>
    <dl className="kv kv3">
      <div><dt>Kind</dt><dd>{v.changeKind === 'NEW_OU' ? 'Active supplier – new unit(s)' : v.kind === 'EXISTING' ? 'Existing Oracle supplier – portal access' : 'New supplier'}</dd></div>
      <div><dt>Supplier e-mail</dt><dd className="mono">{v.email}</dd></div>
      <div><dt>Units</dt><dd>{newOus.length ? <>New: <b>{newOus.map(ouN).join(', ')}</b>{(v.ouIds ?? []).filter((o: number) => !newOus.includes(o)).length ? <> · already: {(v.ouIds ?? []).filter((o: number) => !newOus.includes(o)).map(ouN).join(', ')}</> : null}</> : v.ous.join(', ')}</dd></div>
      <div><dt>Purpose</dt><dd>{v.purpose}</dd></div><div><dt>Sponsor</dt><dd>{v.sponsor}</dd></div><div><dt>Justification</dt><dd>{v.justification}</dd></div>
      {(v.bank?.masked || v.d?.oracleBank) && <div><dt>Bank account to assign</dt><dd className="mono">{v.bank?.masked || v.d?.oracleBank}</dd></div>}
    </dl>
    {newOus.length > 0 && gst.length > 0 && <><h4 style={{ marginTop: 10 }}>Oracle sites to be created</h4>
      <div className="wrap"><table className="tbl compact"><thead><tr><th>New unit</th><th>GSTIN</th><th>City</th><th>TDS</th></tr></thead>
        <tbody>{newOus.flatMap(o => gst.flatMap((g: any, i: number) => (tds.length ? tds : ['as decided by Finance at review']).map((t: string, j: number) =>
          <tr key={`${o}-${i}-${j}`}><td>{ouN(o)}</td><td className="mono">{g.gstinMasked ?? g.regType}</td><td>{g.city ?? ''}</td><td>{t}</td></tr>)))}</tbody></table></div>
      <p className="hint small">One site per GST registration, unit and TDS choice. The TDS choice and bank assignment are confirmed at the Finance review after this approval.</p></>}
  </div>;
}

function Review({ id, me, back }: { id: number; me: Me; back: () => void }) {
  const [v, setV] = useState<any>(null); const [t, setT] = useState('co'); const [why, setWhy] = useState(''); const [sure, setSure] = useState(false);
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const load = useCallback(() => api(`/api/suppliers/cases/${id}`).then(setV).catch(e => setMsg({ t: 'err', s: e.message })), [id]);
  useEffect(() => { load(); }, [load]);
  if (!v) return msg ? <div className="msg err">{msg.s}</div> : null;
  const d = v.d ?? {}, dk = v.dk ?? {}, cs: Check[] = v.checks ?? [];
  const area = (a: string) => cs.filter(c => c.area.startsWith(a));
  const fails = cs.filter(c => c.result === 'FAIL').length;
  const can = v.status === 'SUBMITTED' && has(me, 'AP_FINANCE');
  const ti = SECS.findIndex(s => s[0] === t);
  // submitted = the status says so (Mitesh 21-Nov: a request on an older form showed "not submitted" while History said Submitted)
  // an existing Oracle supplier's invitation shows its Oracle data before it is approved (Mitesh 24-Nov)
  const submitted = !['INVITED', 'PENDING_INVITE', 'DRAFT'].includes(v.status) || (v.kind === 'EXISTING' && v.status === 'PENDING_INVITE');
  const fromOracle = v.kind === 'EXISTING' && v.status === 'PENDING_INVITE';
  const act = async (path: string, body: object = {}) => {
    setBusy(true); setMsg(null);
    try { const r = await api<{ status?: string; checks?: unknown[] }>(`/api/suppliers/cases/${id}/${path}`, body);
      setMsg({ t: 'ok', s: !r.status ? 'Checks run again' : `Done: ${r.status === 'APPROVED' ? 'approved and sent to Master Data for the Oracle duplicate check and load' : r.status.toLowerCase().replace(/_/g, ' ')}` }); setWhy(''); await load(); }
    catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } finally { setBusy(false); }
  };
  const saveDk = async (patch: object) => {
    setMsg(null);
    try { const r = await api<{ dk: object; block: string }>(`/api/suppliers/cases/${id}/dk`, { ...dk, ...patch }, 'PUT'); setV({ ...v, dk: r.dk, block: r.block }); }
    catch (e) { setMsg({ t: 'err', s: (e as Error).message }); }
  };
  const msmeCap = d.msme === 'Yes' && ['Micro', 'Small'].includes(d.enterprise);
  const termDays = v.lists.terms.find((x: any) => x.meaning === dk.terms)?.days;
  const kv = (k: string, val: React.ReactNode, mono = false) => <div><dt>{k}</dt><dd className={mono ? 'mono' : ''}>{val || '—'}</dd></div>;

  let body: React.ReactNode = null;
  if (!submitted) body = <div className="card empty">{v.status === 'PENDING_INVITE' ? `A second Finance user approves this ${v.kind === 'EXISTING' ? 'existing-supplier' : ''} invitation before the supplier gets access.` : 'The supplier has not submitted yet. Reminder emails go on day 3 and day 6; the link expires on day 7.'}</div>;
  else if (t === 'co') body = <>
    {fromOracle && <div className="note">Read from Oracle for this invitation (supplier {v.supplierNumber}): company, MSME, GST sites, Oracle sites, bank and the DK-only set-up. The supplier confirms its contacts and missing documents after the invitation is approved.</div>}
    <div className="card"><div className="sec-title"><h3>Company details</h3><AreaPill checks={[...area('PAN'), ...area('Company'), ...area('MSME'), ...area('Form')]} /></div>
      <dl className="kv kv2">{kv('Legal name', d.legalName)}{kv('Trade name', d.trade)}{kv('Constitution', `${d.constitution ?? ''} · ${d.domestic ?? ''}`)}{kv('Business', `${d.business ?? '—'} · ${d.goods ?? ''}`)}
        {kv(d.domestic === 'Import' ? 'Tax ID' : 'PAN', d.pan, true)}{kv(d.constitution === 'LLP' ? 'LLPIN' : 'CIN', d.cin, true)}{kv('194Q applicable', d.s194q)}{kv('Currency', d.currency)}
        {kv('Business purpose', d.purpose)}{kv('IEC', d.iec === 'Yes' ? <span className="mono">{d.iecCode}</span> : 'Not enlisted')}{d.tan && kv('TAN', d.tan, true)}{d.domestic === 'Import' && kv('Country', d.country)}
        {kv('MSME', d.msme === 'Yes' ? <>{d.enterprise} · {d.activity} · <span className="mono">{d.udyam}</span></> : `Not MSME · declaration ${v.docs.some((x: any) => x.kind === 'MSME_DECL') ? 'received' : 'missing'}`)}
        {kv('Purpose / sponsor', `${v.purpose} · ${v.sponsor}`)}{kv('Business justification', v.justification)}</dl>
      <ToReview checks={[...area('PAN'), ...area('Company'), ...area('MSME'), ...area('Form')]} />
      <Docs docs={v.docs} gst={v.gst} kinds={['PAN', 'INCORPORATION', 'QUALITY', 'LDC', 'TRC', 'UDYAM', 'MSME_DECL']} /></div>
    <div className="card"><h3>MSME details as they go to Oracle</h3><p className="hint">Supplier header descriptive flexfield, context MSME.</p>
      <dl className="kv kv2" style={{ marginTop: 10 }}>{([['MSME registered', 'ATTRIBUTE1'], ['Udyam (MSME) number', 'ATTRIBUTE2'], ['Type of enterprise', 'ATTRIBUTE3'], ['Classification year', 'ATTRIBUTE4'], ['Classification date', 'ATTRIBUTE5'], ['Major activity', 'ATTRIBUTE6']] as const)
        .map(([l, a]) => <div key={a}><dt>{l} <span className="hint">{a}</span></dt><dd className={a === 'ATTRIBUTE2' ? 'mono' : ''}>{a === 'ATTRIBUTE5' && v.msmeDff[a] ? fmtD(v.msmeDff[a]) : v.msmeDff[a] ?? '—'}</dd></div>)}</dl>
      <p className="hint">Values as in DK_EBS_MSME_DFF_Values.xlsx; proved in CRP TC-OB-01.</p></div></>;
  else if (t === 'bank') body = <div className="card"><div className="sec-title"><h3>Bank details</h3><AreaPill checks={area('Bank')} /></div>
    {!v.bank && d.oracleBank ? <dl className="kv kv2">{kv('Account in Oracle', d.oracleBank, true)}{kv('Source', 'Oracle supplier bank account (V12), masked')}</dl> : v.bank ? <dl className="kv kv2">{kv('Account', v.bank.masked, true)}{kv(d.domestic === 'Import' ? 'SWIFT / IBAN' : 'IFSC', d.domestic === 'Import' ? `${v.bank.swift ?? ''} · ${v.bank.iban ?? ''}` : v.bank.ifsc, true)}
      {kv('Name on account', v.bank.holder)}{kv('Bank / branch', `${v.bank.bank ?? '—'} · ${v.bank.branch ?? ''}`)}{kv('Bank address', v.bank.bankAddr)}{kv('Account type', v.bank.type)}</dl> : <p className="hint">No account yet.</p>}
    {v.gst.filter((g: any) => g.bank).map((g: any) => <p key={g.id} className="small">Site {v.gst.indexOf(g) + 1} ({g.gstinMasked || g.regType}, {g.city}) is paid into its own account <span className="mono">{g.bank.masked}</span> · IFSC <span className="mono">{g.bank.ifsc}</span> · {g.bank.holder}</p>)}
    <p className="hint" style={{ marginTop: 8 }}>Penny drop by DK's bank (Decision Log 2.23). In Oracle the IFSC is read from the bank branch party (HZ_PARTIES.ATTRIBUTE21); the account is created with IBY_EXT_BANKACCT_PUB and assigned with Set_Payee_Instr_Assignment.</p>
    <ToReview checks={area('Bank')} />
    <Docs docs={v.docs} gst={v.gst} kinds={['CHEQUE', 'SITE_CHEQUE']} />
    <div style={{ marginTop: 10 }}><CheckTable checks={area('Bank')} /></div></div>;
  else if (t === 'gst') body = <div className="card"><div className="sec-title"><h3>GST addresses</h3><AreaPill checks={area('GST')} /></div>
    <div className="wrap"><table className="tbl"><thead><tr><th>#</th><th>Type</th><th>GSTIN</th><th>State</th><th>Address</th><th>Oracle site / registration</th></tr></thead>
      <tbody>{v.gst.map((g: any, n: number) => <tr key={g.id}><td>{n + 1}</td><td>{g.regType}</td><td className="mono">{g.regType === 'Unregistered' ? 'URD' : g.regType === 'Importer' ? 'IMPORT' : g.gstinMasked}</td>
        <td>{g.stateCode ?? ''}</td><td>{[g.addressLine1, g.addressLine2, g.addressLine3, g.addressLine4].filter(Boolean).join(', ')}, {g.city} {g.pin}</td>
        <td className="small">{g.oracleKnown ? 'Already in Oracle' : `One site per GSTIN per OU; GST line ${g.regType === 'Unregistered' ? 'URD' : g.regType === 'Importer' ? 'IMPORT' : 'with PAN as secondary'}`}</td></tr>)}</tbody></table></div>
    <ToReview checks={area('GST')} />
    {fromOracle && v.oracleSites.length > 0 && <><h3 style={{ marginTop: 14 }}>Oracle sites</h3><OracleSites sites={v.oracleSites} /></>}
    <Docs docs={v.docs} gst={v.gst} kinds={['GST', 'GST_DECL']} />
    <div style={{ marginTop: 10 }}><CheckTable checks={area('GST')} /></div></div>;
  else if (t === 'ct') body = <div className="card"><h3>Contacts</h3><dl className="kv kv2" style={{ marginTop: 10 }}>
    {kv('Name', [d.first, d.middle, d.last].filter(Boolean).join(' '))}{kv('Job title / department', `${d.title ?? ''} · ${d.dept ?? ''}`)}{kv('Phone', `${d.phone ?? ''}${d.ext ? ` ext ${d.ext}` : ''}`)}
    {kv('Fax', d.fax)}{kv('Email 1 (the invited e-mail, portal admin)', d.cemail)}{kv('Other emails', [d.email2, d.email3, d.email4].filter(Boolean).join(', '))}</dl></div>;
  else if (t === 'chk') body = <div className="card"><div className="sec-title"><h3>Automated checks</h3>
    <div className="prow"><Pill k={pillKind(worst(cs))}>{fails ? `${fails} fail` : 'No fails'}</Pill>{can && <button className="btn sm ghost" disabled={busy} onClick={() => act('recheck')}>Run checks again</button>}</div></div>
    <CheckTable checks={cs} /></div>;
  else if (t === 'ver') body = <VerificationCard id={id} canAct={has(me, 'AP_FINANCE')} />;
  else if (t === 'dk') body = <div className="card"><h3>DK-only fields</h3><p className="hint">{dk.fromOracle ? 'As set up in Oracle on the supplier\'s site; never shown to the supplier.' : 'Filled by Finance; never shown to the supplier.'}</p>
    <div className="form" style={{ marginTop: 10 }}>
      <Field label="Pay group"><Select value={dk.payGroup} disabled={!can} onChange={x => saveDk({ payGroup: x || undefined })} options={v.lists.payGroups.map((p: any) => ({ value: p.code, label: p.meaning }))} /></Field>
      <Field label="Payment terms" hint={msmeCap && termDays > 45 ? undefined : msmeCap ? 'Micro/Small: max 45 days (MSMED Act; Tax to confirm).' : undefined}>
        <Select value={dk.terms} disabled={!can} onChange={x => saveDk({ terms: x || undefined })} options={v.lists.terms.map((p: any) => p.meaning)} />
        {msmeCap && termDays > 45 && <span><Pill k="bad">FAIL: {d.enterprise} enterprise, terms over 45 days</Pill></span>}</Field>
      <Field label="Payment method"><Select value={dk.method} disabled={!can} onChange={x => saveDk({ method: x || undefined })} options={v.lists.methods.map((p: any) => ({ value: p.code, label: p.meaning }))} /></Field>
      <Field full label={<>Oracle sites and TDS <span className="req">*</span> <span className="hint">TDS list for {v.lists.tdsType} ({d.constitution ?? ''})</span></>}
        hint="One Oracle site per GST registration, OU and choice below (Mitesh 21-Nov): any number of service TDS sections, a goods site with SEC. 194(Q), and / or a plain site without TDS. Tax to confirm rates.">
        <TdsSites dk={dk} can={can} lists={v.lists} goods={d.goods} save={saveDk} /></Field>
      <Field label="Auto-invoicing (ERS)" hint="Always Yes for DK (Mitesh, 06-Nov)."><input value="Yes" readOnly className="ro" /></Field>
      <Field label="Liability account" req hint={dk.liability ? `CCID per OU from Settings (supplier_site_defaults)` : undefined}><Select value={dk.liability} disabled={!can} onChange={x => saveDk({ liability: x || undefined })} options={v.lists.liability.map((a: any) => ({ value: a.code, label: a.meaning }))} /></Field>
      <Field label="Advance account"><Select value={dk.advance} disabled={!can} onChange={x => saveDk({ advance: x || undefined })} options={v.lists.advance.map((a: any) => ({ value: a.code, label: a.meaning }))} /></Field>
      <Field label="Create debit memo for returns"><Select value={dk.dmReturns ?? 'Yes'} placeholder={null} disabled={!can} onChange={x => saveDk({ dmReturns: x })} options={['Yes', 'No']} /></Field>
      <Field label="Currency / vendor type"><input readOnly className="ro" value={`${d.currency || 'INR'} · ${d.constitution || ''} · ${d.domestic || ''}`} /></Field>
    </div>
    {v.oracleSites.length > 0 && <><h3 style={{ marginTop: 16 }}>Oracle sites</h3><p className="hint">One site per GST registration, OU and TDS treatment (D08, D15, 2.12). Site codes are set when Master Data loads them.</p>
      <OracleSites sites={v.oracleSites} /></>}</div>;

  const nav = submitted && <div className="prow between" style={{ marginTop: 14 }}><button className="btn ghost" disabled={ti === 0} onClick={() => setT(SECS[Math.max(0, ti - 1)][0])}>Back</button>
    {ti < SECS.length - 1 && <button className="btn" onClick={() => setT(SECS[ti + 1][0])}>Next: {SECS[ti + 1][1]}</button>}</div>;
  const block = !can ? '' : v.block;
  return <>
    <div className="prow"><button className="btn sm ghost" onClick={back}>← Vendor onboarding</button><span className="hint">Vendor onboarding review › {d.legalName || v.legalName || v.email}</span></div>
    <div className="head" style={{ marginTop: 10 }}><div><h1>{d.legalName || v.legalName || v.email}</h1>
      <p className="sub"><StatusPill s={v.status} label={v.statusLabel} /> {v.ref} · invited by {v.invitedBy} on {fmtD(v.invitedAt)} · {v.ous.join(', ')}{v.supplierNumber ? ` · supplier ${v.supplierNumber}` : ''}
        {v.changeKind && <> · <Pill k="info">{v.changeKind === 'ADD_SITE' ? 'new GST site' : 'new unit'}</Pill></>}</p></div></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {v.sanctionStale && <div className="note warn" style={{ marginBottom: 12 }}><b>Approval on hold – sanction lists are out of date.</b> {v.sanctionStale} Retry the failed list in Vendors › Sanction screening.</div>}
    <div className="review"><div className="stack">
      {submitted && <div className="card"><div className="stepper">{SECS.map(([k, l], n) => <button key={k} className={`st ${n < ti ? 'done' : n === ti ? 'cur' : ''}`} onClick={() => setT(k)}><b>{n < ti ? '✓' : n + 1}</b>{l}</button>)}</div></div>}
      {body}{nav}
      {v.reviewNote && <div className="note warn"><b>Last note:</b> {v.reviewNote}</div>}
      {v.status === 'PENDING_INVITE' && <InviteAsked v={v} />}
      <HistoryCard rows={v.history} /></div>
      <aside className="rrail">
        {v.whereNow && <div className="card"><div className="cap">Where it is now</div>
          <div><b>{v.whereNow.stage}</b>{v.whereNow.step ? <span className="small"> · step {v.whereNow.step}</span> : null}</div>
          <div className="small" style={{ marginTop: 4 }}>With: {v.whereNow.with}{v.whereNow.people?.length ? <> – {v.whereNow.people.join(', ')}</> : null}</div>
          {v.whereNow.since && <div className="small">Since {fmtD(v.whereNow.since)}</div>}</div>}
        <div className="card"><h3>Review decision</h3><p className="hint">Approve to send the details to Master Data for the Oracle duplicate check and load; Return for changes sends it back to the supplier; Reject closes it.</p>
        {can ? <>
          <Field label="Note to the supplier (needed to return or reject)"><textarea rows={3} value={why} onChange={e => setWhy(e.target.value)} placeholder="Explain what the supplier needs to update…" /></Field>
          <button className="btn wide" disabled={!!block || busy} onClick={() => act('approve')}>✓ Approve vendor</button>
          {block && <p className="small" style={{ color: 'var(--fail)' }}>{block}</p>}
          {/* v48a point 16 (Decision Log 4.05 / 4.06): Return for changes (back to the supplier) and a final Reject */}
          {v.changeKind !== 'NEW_OU' && <button className="btn ghost wide" disabled={busy} onClick={() => why.trim().length < 3 ? setMsg({ t: 'err', s: 'Write what the supplier must change first' }) : act('return', { note: why })}>↩ Return for changes</button>}
          {!v.changeKind && <button className="btn danger ghost wide" disabled={busy} onClick={() => why.trim().length < 3 ? setMsg({ t: 'err', s: 'Write the rejection reason first' })
            : setSure(true)}>✕ Reject</button>}
          {!v.changeKind && sure && <div className="confirmbar"><span className="small">Reject this supplier? The request is closed, the supplier is told and its login is closed. This cannot be undone.</span>
            <button className="btn danger sm" disabled={busy} onClick={() => { setSure(false); act('reject', { note: why }); }}>Reject</button><button className="btn ghost sm" onClick={() => setSure(false)}>No</button></div>}
          {v.changeKind && <button className="btn danger ghost wide" disabled={busy} onClick={() => why.trim().length < 3 ? setMsg({ t: 'err', s: 'Write the reason first' }) : act('reject', { note: why })}>Turn down this {v.changeKind === 'ADD_SITE' ? 'site' : 'unit'} request</button>}
        </> : v.status === 'PENDING_INVITE' && has(me, 'AP_FINANCE') ? <>
          {v.invitedById === me.id ? <p className="small" style={{ color: 'var(--fail)' }}>You raised this invitation: a second Finance user approves it.</p>
            : <button className="btn wide" disabled={busy} onClick={() => act('approve-invite')}>✓ Approve invitation</button>}
        </> : <p><StatusPill s={v.status} label={v.statusLabel} /></p>}
        {['PENDING_INVITE', 'INVITED', 'DRAFT', 'RETURNED'].includes(v.status) && has(me, 'AP_FINANCE') && <details style={{ marginTop: 8 }}><summary className="small">Close this request</summary>
          <Field label="Reason"><textarea rows={2} value={why} onChange={e => setWhy(e.target.value)} /></Field>
          <button className="btn danger ghost wide" disabled={busy || why.trim().length < 3} onClick={() => act('reject', { note: why })}>Close request</button></details>}
        <button className="btn ghost wide" onClick={back}>Back to queue</button></div>
        {cs.length > 0 && <div className="card"><div className="cap">Checks</div><div className="prow"><Pill k="ok">{cs.filter(c => c.result === 'PASS').length} pass</Pill>
          <Pill k="warn">{cs.filter(c => c.result === 'WARN').length} warn</Pill><Pill k="bad">{fails} fail</Pill></div></div>}
        <div className="card"><div className="cap">Segregation of duties</div><div className="small" style={{ color: 'var(--ink)' }}>Invited by <b>{v.invitedBy}</b> · approver must be a different Finance user · Master Data loads to Oracle.
          {v.approvedBy && <> Approved by <b>{v.approvedBy}</b>.</>}{v.masterBy && <> Loaded by <b>{v.masterBy}</b>.</>}</div></div></aside></div>
  </>;
}

/** Finance's choice of Oracle sites: the six cases of Mitesh 21-Nov (194Q with / without a plain or service-TDS site;
 *  no 194Q with a plain site, one or several service-TDS sites). Older requests had one "tds" value. */
function TdsSites({ dk, can, lists, goods, save }: { dk: any; can: boolean; lists: any; goods?: string; save: (p: object) => void }) {
  const legacy = dk.tds && !dk.tdsList;
  const list: string[] = legacy ? (dk.tds === 'No Taxes Applicable' ? [] : [dk.tds]) : dk.tdsList ?? [];
  const plain = legacy ? dk.tds === 'No Taxes Applicable' : !!dk.plainSite;
  const [reason, setReason] = useState<string>(dk.plainReason ?? '');
  const label = (c: string) => lists.tds.find((x: any) => x.code === c)?.label ?? c;
  const free = lists.tds.filter((x: any) => !list.includes(x.code)).map((x: any) => ({ value: x.code, label: x.label }));
  const n = list.length + (dk.goods194q ? 1 : 0) + (plain ? 1 : 0);
  return <div className="stack" style={{ gap: 8 }}>
    {list.map(c => <div key={c} className="prow between" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '6px 10px' }}>
      <span>Service TDS site: <b>{label(c)}</b></span>{can && <button type="button" className="btn sm ghost" onClick={() => save({ tdsList: list.filter(x => x !== c), plainSite: plain })}>Remove</button>}</div>)}
    {can && <Select value="" placeholder="Add a service TDS section (type to search)" onChange={x => x && save({ tdsList: [...list, x], plainSite: plain })} options={free} />}
    <label className="chk"><input type="checkbox" disabled={!can} checked={!!dk.goods194q} onChange={e => save({ goods194q: e.target.checked, tdsList: list, plainSite: plain })} />
      Goods site with SEC. 194(Q){goods && goods !== 'Services' ? '' : <span className="hint"> (the supplier said it supplies services only)</span>}</label>
    <label className="chk"><input type="checkbox" disabled={!can} checked={plain} onChange={e => save({ plainSite: e.target.checked, tdsList: list })} />
      Plain site without TDS (Finance approval)</label>
    {plain && <Field label="Reason for the site without TDS" req><input value={reason} disabled={!can} onChange={e => setReason(e.target.value)}
      onBlur={() => reason !== (dk.plainReason ?? '') && save({ plainReason: reason, tdsList: list, plainSite: plain })} placeholder="e.g. reimbursements only, Finance mail of …" /></Field>}
    <span className="hint">{n ? `${n} Oracle site(s) per GST registration and OU.` : 'Choose at least one.'}</span>
  </div>;
}

/** The documents behind one section, shown beside the details they support (Mitesh 21-Nov). */
function Docs({ docs, gst, kinds, site }: { docs: any[]; gst: any[]; kinds: string[]; site?: number }) {
  const list = docs.filter(x => kinds.includes(x.kind) && (site === undefined ? !(x.kind === 'CHEQUE' && x.ref_id) || kinds.includes('SITE_CHEQUE') : Number(x.ref_id) === site));
  if (!list.length) return null;
  return <div className="docs" style={{ marginTop: 10 }}>{list.map(x => { const ref = x.ref_id ? gst.findIndex((g: any) => g.id === x.ref_id) + 1 : 0;
    return <div className="doc" key={x.id}><b>{DOC_LABEL[x.kind] ?? x.kind}{ref ? ` · site ${ref}` : ''}</b><span className="fn">{x.file_name}</span>
      <div className="prow"><span className="hint">{Math.round(x.size_bytes / 1024)} KB · {fmtD(x.uploaded_at)}</span>
        <a className="btn sm ghost" href={`/api/suppliers/docs/${x.id}`} target="_blank" rel="noreferrer">Open in tab</a>
        <a className="btn sm ghost" href={`/api/suppliers/docs/${x.id}?download=1`}>Download</a></div></div>; })}</div>;
}

/** What "n to review" means: every check of the section that is not PASS, with its detail (Mitesh 21-Nov). */
function ToReview({ checks }: { checks: Check[] }) {
  const open = checks.filter(c => c.result !== 'PASS');
  if (!open.length) return null;
  return <div className="note warn" style={{ marginTop: 10 }}><b>To review in this section ({open.length})</b>
    <ul style={{ margin: '6px 0 0 18px' }}>{open.map((c, i) => <li key={i}><Pill k={pillKind(c.result)}>{c.result}</Pill> <b>{c.area} · {c.check}</b>: {c.message} <span className="hint">({c.owner})</span></li>)}</ul></div>;
}

export function OracleSites({ sites }: { sites: any[] }) {
  return <div className="wrap"><table className="tbl"><thead><tr><th>OU</th><th>GST registration</th><th>City</th><th>TDS</th><th>Site code</th><th>Oracle</th></tr></thead>
    <tbody>{sites.map(s => <tr key={s.id}><td>{s.ou}{showIds() && <span className="hint"> {s.orgId}</span>}</td><td className="mono">{s.regType === 'Unregistered' ? 'URD' : s.regType === 'Importer' ? 'IMPORT' : s.gstin}</td>
      <td>{s.city}</td><td className="small">{s.tdsName ?? s.tdsSection ?? 'No TDS'}</td><td className="mono">{s.siteCode ?? '—'}</td>
      <td>{s.vendorSiteId ? <Pill k="ok">{showIds() ? `site ${s.vendorSiteId}` : 'created'}</Pill> : s.status ? <Pill k="info">{s.status}</Pill> : <Pill>to create</Pill>}</td></tr>)}</tbody></table></div>;
}

/** v44 item 4 (screenshot 3): PAN / GSTIN / Udyam / bank verification - once at submission, AP can run one again or record a manual check. */
const VTYPE: Record<string, string> = { PAN: 'PAN', GSTIN: 'GSTIN active and name', UDYAM: 'Udyam (MSME)', BANK: 'Bank account (penny-drop)' };
const VSTAT: Record<string, [string, string]> = { PASS: ['ok', 'Verified'], FAIL: ['bad', 'Failed'], ERROR: ['warn', 'Service error'], MANUAL: ['info', 'Verify manually'], NOT_RUN: ['warn', 'Limit reached'] };
function VerificationCard({ id, canAct }: { id: number; canAct: boolean }) {
  const [v, setV] = useState<any>(null); const [m, setM] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const [man, setMan] = useState<{ hash: string; type: string; ok: boolean; note: string } | null>(null); const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => api(`/api/suppliers/cases/${id}/verifications`).then(setV).catch(e => setM({ t: 'err', s: e.message })), [id]);
  useEffect(() => { load(); }, [load]);
  const act = async (body: object) => { setM(null); try { const r = await api<any>(`/api/suppliers/cases/${id}/verifications`, body); setV({ ...v, items: r.items }); setMan(null); setM({ t: 'ok', s: 'Recorded' }); } catch (e: any) { setM({ t: 'err', s: e.message }); } };
  if (!v) return null;
  return <div className="card"><div className="sec-title"><h3>Verification</h3><span className="small">{v.provider?.enabled ? `Service: ${v.provider.name}` : 'No verification service connected yet'}</span></div>
    <p className="hint">Run once when the supplier submits the registration; again only for an item the supplier changed after a return, when you run it again, or on a bank change. Format and check-digit checks run while the supplier types (Checks tab).</p>
    {m && <div className={`msg ${m.t}`}>{m.s}</div>}
    <div className="wrap"><table className="tbl"><thead><tr><th>Check</th><th>Value</th><th>Result</th><th>Details</th><th>Reference</th><th>When / by</th><th></th></tr></thead>
      <tbody>{v.items.length ? v.items.map((r: any) => <Fragment key={r.hash}>
        <tr key={r.hash}><td>{VTYPE[r.type] ?? r.type}{r.ref && <div className="small mono">{r.ref}</div>}{!r.current && <div className="small">(no longer on the registration)</div>}</td><td className="mono small">{r.subject}</td>
          <td><Pill k={(VSTAT[r.status] ?? ['info'])[0] as any}>{(VSTAT[r.status] ?? [r.status, r.status])[1]}</Pill></td><td className="small">{r.message}</td>
          <td className="mono small">{r.reference ?? '—'}</td><td className="small">{fmtD(r.at)}{r.by ? ` · ${r.by}` : ''}<div>{r.trigger.toLowerCase().replace('_', ' ')}</div></td>
          <td className="prow">{canAct && r.current && <><button className="btn sm ghost" onClick={() => act({ type: r.type, hash: r.hash, action: 'RERUN' })} disabled={!v.provider?.enabled}>Run again</button>
            <button className="btn sm ghost" onClick={() => setMan({ hash: r.hash, type: r.type, ok: true, note: '' })}>Record manual check</button></>}
            {r.history.length > 1 && <button className="btn sm ghost" onClick={() => setOpen(open === r.hash ? null : r.hash)}>History ({r.history.length})</button>}</td></tr>
        {open === r.hash && <tr key={r.hash + 'h'}><td colSpan={7}>{r.history.map((h: any, i: number) => <div key={i} className="small">{fmtD(h.at)} · {h.by ?? 'system'} · {h.trigger.toLowerCase()} · {(VSTAT[h.status] ?? [h.status, h.status])[1]}: {h.message}</div>)}</td></tr>}
        {man?.hash === r.hash && <tr key={r.hash + 'm'}><td colSpan={7}><div className="prow" style={{ gap: 10, alignItems: 'end' }}>
          <Field label="Result"><Select value={man!.ok ? 'Verified' : 'Failed'} onChange={x => setMan({ ...man!, ok: x === "Verified" })} options={['Verified', 'Failed']} /></Field>
          <div style={{ flex: 1 }}><Field label="What you checked" req><input value={man!.note} maxLength={300} placeholder="GST portal: active, legal name matches" onChange={e => setMan({ ...man!, note: e.target.value })} /></Field></div>
          <button className="btn sm" onClick={() => act({ type: man!.type, hash: man!.hash, action: "MANUAL", ok: man!.ok, note: man!.note })}>Save</button><button className="btn sm ghost" onClick={() => setMan(null)}>Cancel</button></div></td></tr>}
      </Fragment>) : <tr><td colSpan={7} className="empty">Nothing verified yet: the checks run when the supplier submits.</td></tr>}</tbody></table></div></div>;
}
