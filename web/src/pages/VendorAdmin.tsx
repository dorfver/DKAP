// Vendor › Onboarding fields, Sanction screening, Bank change requests (prototype VIEWS.obf / sanction / bankchg)
import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, has, type Me } from '../api';
import { Field, Pill, Select, fmtD } from '../components/Ui';

// ---------------------------------------------------------------- Onboarding fields (H / O / R; locked = statutory or needed by Oracle)
type Fd = [string, string | null];   // label, setting key (null = locked, always Required)
const ONB: { step: string; fields: Fd[] }[] = [
  { step: 'Company details', fields: [['Legal name (as per PAN)', null], ['Trade name', 'trade'], ['Constitution', null], ['Domestic or import', null], ['Type of business', 'business'], ['CIN / LLPIN', 'cin'], ['TAN', 'tan']] },
  { step: 'Tax identity', fields: [['PAN', null], ['PAN copy', null], ['194Q applicable (turnover over ₹10 crore)', 's194q'], ['Lower-deduction certificate', 'ldc']] },
  { step: 'GST addresses', fields: [['Registration type', null], ['GSTIN (repeatable)', null], ['Address (repeatable)', null], ['City', 'city'], ['State', null], ['PIN code', 'pin'], ['GST certificate', null]] },
  { step: 'MSME', fields: [['Udyam registered?', null], ['Udyam number', null], ['Enterprise type', null], ['Major activity', 'activity'], ['Classification year', 'year'], ['Udyam certificate / declaration', null]] },
  { step: 'Bank details', fields: [['Account number', null], ['IFSC', null], ['Name on account', null], ['Account type', 'acctType'], ['Cancelled cheque / bank letter', null]] },
  { step: 'Contacts', fields: [['Contact name', 'contact'], ['Job title', 'title'], ['Phone', 'phone'], ['Email (portal admin)', null], ['Second email (accounts / remittance)', 'email2']] },
  { step: 'Documents', fields: [['Incorporation certificate', 'incorporation'], ['TRC / Form 10F (import, treaty)', 'trc'], ['Quality certificates', 'quality']] },
];
const COVER: string[][] = [
 ['Purpose','Invite (Finance)','Request / pay site flags','Covered'],['Existing vendor + vendor number','Invite: Existing Oracle supplier','No new supplier; new site per OU','Added 06-Nov'],['Vendor name','Company details (supplier)','AP_SUPPLIERS_INT.VENDOR_NAME','Covered'],
 ['Address lines 1–4, city, state code, state, country, postal code','GST addresses (supplier)','AP_SUPPLIER_SITES_INT address fields','Added 06-Nov'],['Type of purchase for TDS / TDS applicable','DK-only fields: TDS section (Finance)','JAI party registration, Default TDS Section','Covered'],
 ['In case of import, payment to resident of India','Company details: domestic or import','Supplier type / pay group','Covered'],['Operating unit','Invite: tick one or more OUs','One site per OU (ORG_ID)','Added 06-Nov'],['Pay group','DK-only fields','Site PAY_GROUP_LOOKUP_CODE','Covered'],
 ['Vendor type (Company, Individual, HUF, Firm, AOP, BOI, LLP…)','Company details: constitution / vendor type','VENDOR_TYPE_LOOKUP_CODE; limits TDS list','Covered'],['Business purpose','Company details','Supplier attribute / note','Added 06-Nov'],['Currency','Company details','Site INVOICE/PAYMENT_CURRENCY_CODE','Added 06-Nov'],
 ['Payment terms','DK-only fields (MSME 45-day cap)','Site TERMS_NAME','Covered'],['PAN / Tax ID (+ copy)','Tax identity','JAI registration: TDS / PAN Number','Covered'],['Type of vendor (domestic / foreign)','Company details','VENDOR_TYPE / site country','Covered'],
 ['Type of business (manufacturer / trader / dealer / service provider / indentor)','Company details','Supplier attribute','Covered'],['GST type of registration','GST addresses','JAI GST line (registered / URD / IMPORT)','Covered'],['GST number / VAT ID (+ certificate)','GST addresses','JAI registration: GST India / GST Number','Covered'],
 ['Excise ID','—','Not used after GST','Not carried (obsolete)'],['IEC enlisted / IEC code','Company details','Supplier attribute','Added 06-Nov'],['MSME registered, number, type, year, date, major activity','MSME (supplier)','Supplier DFF, context MSME (ATTRIBUTE1–6)','Covered'],
 ['Date of submission / created by / approved by','Automatic (portal log)','Request history, approval','Covered'],['Account number / name on account','Bank (supplier)','IBY_EXT_BANKACCT_PUB','Covered'],['Bank name, branch, bank address 1–4','Auto from IFSC (read only)','Oracle bank branch (HZ party, IFSC in ATTRIBUTE21)','Added 06-Nov'],
 ['IFSC / MICR','Bank: IFSC typed, MICR auto','Bank branch','Added 06-Nov'],['Type of account','Bank','Bank account type','Covered'],['SWIFT / IBAN','Bank (import suppliers)','IBY bank account','Added 06-Nov'],['Bank AD code (if IEC)','Bank (IEC = Yes)','Bank account attribute','Added 06-Nov'],
 ['Cancelled cheque','Bank (upload)','Attachment','Covered'],['Contact last / first / middle name, job title, department','Contacts','AP_SUP_SITE_CONTACT_INT','Added 06-Nov'],['Phone, extension, fax','Contacts','Contact phones','Added 06-Nov'],['Email addresses 1–4','Contacts (email 1 = portal admin)','Contact email; remittance email','Added 06-Nov'],
 ['Auto invoicing','DK-only: always Yes','Site PAY_ON_CODE (ERS)','Added 06-Nov'],['Create DM for returns','DK-only fields','Site CREATE_DEBIT_MEMO_FLAG','Added 06-Nov'],['Payment method','DK-only fields','IBY payee default payment method','Covered'],
 ['Liability account','DK-only: dropdown with description','Site ACCTS_PAY_CODE_COMBINATION_ID','Added 06-Nov'],['Advance account','DK-only: dropdown with description','Site PREPAY_CODE_COMBINATION_ID','Added 06-Nov'],['Service type (105-x)','DK-only (optional)','Old service-tax code: confirm if still needed','Added 06-Nov']];

export function OnboardingFields({ me }: { me: Me }) {
  const [cur, setCur] = useState<Record<string, string>>({}); const [draft, setDraft] = useState<Record<string, string>>({});
  const [pend, setPend] = useState<any | null>(null); const [st, setSt] = useState(0); const [why, setWhy] = useState('');
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null);
  const load = useCallback(async () => {
    const r = await api<{ rows: any[] }>('/api/masters/setting?q=onboarding_fields');
    const v = r.rows.find(x => x.key === 'onboarding_fields')?.value ?? {};
    setCur(v); setDraft(v);
    const crs = await api<any[]>('/api/change-requests').catch(() => []);
    setPend(crs.find(c => c.entity === 'setting' && c.entity_key === 'onboarding_fields') ?? null);
  }, []);
  useEffect(() => { load().catch(e => setMsg({ t: 'err', s: e.message })); }, [load]);
  const mode = (k: string | null) => k ? (draft[k] ?? 'O') : 'R';
  const cnt = (s: typeof ONB[0]) => ({ R: s.fields.filter(f => mode(f[1]) === 'R').length, O: s.fields.filter(f => mode(f[1]) === 'O').length });
  const changed = Object.keys({ ...cur, ...draft }).filter(k => cur[k] !== draft[k]);
  const s = ONB[st];
  const submit = async () => {
    setMsg(null);
    try { await api('/api/masters/setting/requests', { action: 'UPDATE', key: 'onboarding_fields', values: { key: 'onboarding_fields', value: draft }, reason: why });
      setMsg({ t: 'ok', s: 'Sent for approval: a second Finance user approves it before it applies to new invitations.' }); setWhy(''); await load(); }
    catch (e) { setMsg({ t: 'err', s: (e as Error).message }); }
  };
  const decide = async (verdict: string) => {
    try { await api(`/api/change-requests/${pend.id}/${verdict}`, {}); setMsg({ t: 'ok', s: verdict === 'approve' ? 'Approved and applied' : 'Done' }); await load(); }
    catch (e) { setMsg({ t: 'err', s: (e as Error).message }); }
  };
  const W: Record<string, string> = { H: 'Hidden', O: 'Optional', R: 'Required' };
  return <>
    <div className="head"><div><h1>Vendor portal onboarding fields</h1><p className="sub">Choose what suppliers see in each onboarding step. <b>Hidden</b>: not shown · <b>Optional</b>: can be skipped · <b>Required</b>: must be filled to submit. Locked fields are statutory or needed by Oracle.</p></div></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {pend && <div className="note warn" style={{ marginBottom: 14 }}><b>Change waiting for approval</b> (requested by {pend.requested_by_login}, {fmtD(pend.requested_at)}): {Object.entries(pend.payload?.value ?? {}).filter(([k, x]) => cur[k] !== x).map(([k, x]) => `${k} ${W[cur[k] ?? 'O']} → ${W[x as string]}`).join(', ') || 'no difference'}. Reason: {pend.reason}
      {has(me, 'AP_FINANCE') && <div className="prow" style={{ marginTop: 6 }}>{Number(pend.requested_by) === me.id
        ? <><span className="hint">Another Finance user must approve.</span><button className="btn sm ghost" onClick={() => decide('withdraw')}>Withdraw</button></>
        : <><button className="btn sm" onClick={() => decide('approve')}>Approve</button><button className="btn sm ghost" onClick={() => decide('reject')}>Reject</button></>}</div>}</div>}
    <div className="review" style={{ gridTemplateColumns: '240px minmax(0,1fr)' }}>
      <div className="card" style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>{ONB.map((x, n) => { const c = cnt(x);
        return <button key={x.step} className="btn ghost" style={{ textAlign: 'left', color: 'var(--ink)', fontWeight: 400, ...(st === n ? { borderColor: 'var(--accent)', background: 'var(--accent-soft)' } : { borderColor: 'var(--line)' }) }} onClick={() => setSt(n)}>
          <b>{n + 1}. {x.step}</b><div className="hint">{c.R} required · {c.O} optional</div></button>; })}</div>
      <div className="card"><div className="sec-title"><h3>{s.step}</h3><span className="hint">{cnt(s).R} required</span></div>
        <div className="wrap"><table className="tbl"><tbody>{s.fields.map(([label, k]) => <tr key={label}><td>{label}{!k && <span className="hint"> 🔒 locked</span>}</td>
          <td style={{ textAlign: 'right' }}><span className="seg">{([['H', 'Hidden', 'h'], ['O', 'Optional', 'o'], ['R', 'Required', 'r']] as const).map(([m, l, c]) =>
            <button key={m} className={c} aria-pressed={mode(k) === m} disabled={!k || !!pend || !has(me, 'AP_FINANCE')} onClick={() => k && setDraft({ ...draft, [k]: m })}>{l}</button>)}</span></td></tr>)}</tbody></table></div>
        <p className="hint" style={{ marginTop: 8 }}>Changes apply to new registrations. A change here is logged and needs a second Finance user to approve.</p>
        {changed.length > 0 && !pend && <div className="form" style={{ marginTop: 8 }}><Field label="Reason for the change" req full><input value={why} onChange={e => setWhy(e.target.value)} /></Field>
          <div className="f full prow"><button className="btn" disabled={why.trim().length < 3} onClick={submit}>Submit for approval ({changed.length} field{changed.length > 1 ? 's' : ''})</button>
            <button className="btn ghost" onClick={() => setDraft(cur)}>Undo</button></div></div>}</div></div>
    <div className="card"><div className="sec-title"><div><h3>Vendor Master Creation Template: field coverage</h3><div className="hint">Every field of the current form (Process Documents › Vendor onboard form.zip) and where it now lives.</div></div>
      <div className="prow"><Pill k="ok">{COVER.filter(c => c[3] === 'Covered').length} covered</Pill><Pill k="info">{COVER.filter(c => c[3] === 'Added 06-Nov').length} added now</Pill><Pill>{COVER.filter(c => c[3].startsWith('Not')).length} not carried</Pill></div></div>
      <div className="wrap"><table className="tbl"><thead><tr><th>Form field</th><th>Portal (who fills)</th><th>Oracle target</th><th>Status</th></tr></thead>
        <tbody>{COVER.map(c => <tr key={c[0]}><td>{c[0]}</td><td>{c[1]}</td><td className="small">{c[2]}</td><td><Pill k={c[3] === 'Covered' ? 'ok' : c[3] === 'Added 06-Nov' ? 'info' : ''}>{c[3]}</Pill></td></tr>)}</tbody></table></div></div>
  </>;
}

// ---------------------------------------------------------------- Sanction screening (D34)
export function Sanctions({ me }: { me: Me }) {
  const [v, setV] = useState<any>(null); const [f, setF] = useState('OPEN'); const [reasons, setReasons] = useState<Record<number, string>>({});
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const [mha, setMha] = useState({ name: '', kind: 'Entity', program: '' }); const [showMha, setShowMha] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const load = useCallback(() => api(`/api/sanctions?status=${f}`).then(setV).catch(e => setMsg({ t: 'err', s: e.message })), [f]);
  useEffect(() => { load(); }, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg({ t: 'ok', s: ok }); await load(); } catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } finally { setBusy(false); }
  };
  const rescreening = !!v?.run && !v.run.finished_at && Date.now() - new Date(v.run.started_at).getTime() < 3 * 3600_000;
  useEffect(() => { if (!rescreening) return; const t = setInterval(load, 10_000); return () => clearInterval(t); }, [rescreening, load]);   // until it ends
  if (!v) return msg ? <div className="msg err">{msg.s}</div> : null;
  const fin = has(me, 'AP_FINANCE'), cfo = has(me, 'CFO'); const cfoOnly = cfo && !fin;
  const SK: Record<string, [string, string]> = { POSSIBLE: ['warn', 'Possible match'], AWAITING_CFO: ['warn', 'Awaiting CFO'], TRUE_MATCH: ['bad', 'True match – blocked'], FALSE_POSITIVE: ['ok', 'False positive'] };
  return <>
    <div className="head"><div><h1>Sanction screening</h1><p className="sub">D34 option A: free official lists downloaded daily; every active supplier re-screened weekly; supplier entity only. A possible match stops the supplier until Finance clears it; a true match needs the CFO and puts the Oracle sites on payment hold through AP_VENDOR_PUB_PKG.</p></div></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {v.stale && <div className="note warn" style={{ marginBottom: 14 }}>{v.stale}</div>}
    {/* v47h (3.75 point 5): when the suppliers were last screened, at the top */}
    {/* v48a point 23 (Decision Log 4.05 / 4.06): the CFO sees only the possible matches (the tiles and lists repeat what is below) */}
    {!cfoOnly && (() => { const r = v.run, dl = (v.runs ?? []).find((x: any) => x.kind === 'DOWNLOAD');
      const dt = (x: any) => x ? new Date(x).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
      return <div className="tiles" style={{ marginBottom: 14 }}>
        <div className="tile"><span>Last re-screen of all suppliers</span><b style={{ fontSize: 17 }}>{rescreening ? 'Running…' : r ? dt(r.finished_at ?? r.started_at) : 'Not yet'}</b><small>weekly, every {['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][v.rescreenDay ?? 1]}</small></div>
        <div className="tile"><span>Suppliers screened</span><b>{r?.screened ?? '—'}</b><small>portal and active Oracle suppliers</small></div>
        <div className="tile"><span>New possible matches</span><b>{r?.hits ?? '—'}</b><small>in the last re-screen</small></div>
        <div className="tile"><span>Next re-screen</span><b style={{ fontSize: 17 }}>{v.nextRescreen ?? '—'}</b><small>lists last downloaded {dt(dl?.finished_at ?? dl?.started_at)}</small></div>
      </div>; })()}
    {!cfoOnly && <><p className="hint small" style={{ marginTop: -6 }}>A new supplier is also screened at once when its onboarding is submitted (and when Finance presses Re-check); its matches appear under Possible matches.</p>
    <div className="card"><div className="sec-title"><h3>Lists</h3>{fin && <div className="prow">
      <button className="btn sm ghost" disabled={busy} onClick={() => run(() => api('/api/sanctions/download', {}), 'Download finished: see the status of each list')}>Download now</button>
      <button className="btn sm ghost" disabled={busy || rescreening} onClick={() => run(() => api('/api/sanctions/rescreen', {}), 'Re-screen started on the server: you can leave this page; the result shows here when it is done')}>
        {rescreening ? 'Re-screen running…' : 'Re-screen all suppliers now'}</button></div>}</div>
      <div className="wrap"><table className="tbl"><thead><tr><th>List</th><th>Source</th><th>Names</th><th>Last good copy</th><th>Status</th></tr></thead>
        <tbody>{v.lists.map((l: any) => <tr key={l.code}><td>{l.name}</td><td className="small">{l.source}</td><td>{l.entries}</td><td>{l.last_ok_at ? fmtD(l.last_ok_at) : '—'}</td>
          <td>{l.manual ? <Pill k="info">Kept by Finance</Pill> : <Pill k={l.status === 'OK' ? 'ok' : l.status === 'FAILED' ? 'bad' : ''}>{l.status === 'NEVER' ? 'Not downloaded yet' : l.status}</Pill>}
            {l.error && <div className="hint">{l.error}</div>}
            {fin && !l.manual && l.status !== 'OK' && <button className="btn sm ghost" style={{ marginTop: 4 }} disabled={busy}
              onClick={() => run(() => api('/api/sanctions/download', { code: l.code }), `${l.name}: downloaded again`)}>{l.status === 'FAILED' ? 'Retry this list' : 'Download this list'}</button>}</td></tr>)}</tbody></table></div>
      <p className="hint">{rescreening ? `Re-screen running since ${new Date(v.run.started_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} – it continues on the server if you leave this page.` : v.run ? `Last weekly re-screen: ${fmtD(v.run.started_at)} · ${v.run.screened ?? 0} suppliers · ${v.run.hits ?? 0} new possible match(es)${v.run.detail ? ` · ${v.run.detail}` : ''}.` : 'No weekly re-screen yet.'} If a download fails the last good copy is used and its date shown; after 3 days onboarding approvals wait.</p>
      <details style={{ marginTop: 8 }}><summary>Screening runs (last {(v.runs ?? []).length})</summary>
        <div className="wrap"><table className="tbl" style={{ marginTop: 8 }}><thead><tr><th>Run</th><th>Started</th><th>Finished</th><th className="num">Suppliers</th><th className="num">New matches</th><th>Detail</th></tr></thead>
          <tbody>{(v.runs ?? []).map((x: any) => <tr key={x.id}><td>{x.kind === 'WEEKLY' ? 'Re-screen of all suppliers' : 'List download'}</td>
            <td>{new Date(x.started_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
            <td>{x.finished_at ? new Date(x.finished_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'running'}</td>
            <td className="num">{x.kind === 'WEEKLY' ? x.screened ?? '' : ''}</td><td className="num">{x.kind === 'WEEKLY' ? x.hits ?? '' : ''}</td>
            <td className="small">{x.kind === 'DOWNLOAD' ? (() => { try { const d = JSON.parse(x.detail ?? '{}'); return Object.entries(d).map(([k, y]: any) => `${k}: ${y?.status ?? y}`).join(' · '); } catch { return x.detail ?? ''; } })() : x.detail ?? ''}</td></tr>)}</tbody></table></div></details>
      {fin && <details open={showMha} onToggle={e => setShowMha((e.target as HTMLDetailsElement).open)}><summary className="small">India MHA (UAPA) list kept by Finance ({v.mha.length} names)</summary>
        <div className="form" style={{ marginTop: 8 }}><Field label="Name as on the MHA page" req><input value={mha.name} onChange={e => setMha({ ...mha, name: e.target.value })} /></Field>
          <Field label="Type"><Select placeholder={null} value={mha.kind} onChange={x => setMha({ ...mha, kind: x })} options={['Entity', 'Individual']} /></Field>
          <Field label="Schedule / notification"><input value={mha.program} onChange={e => setMha({ ...mha, program: e.target.value })} placeholder="e.g. UAPA First Schedule, item 12" /></Field>
          <div className="f" style={{ justifyContent: 'flex-end' }}><button className="btn" disabled={busy || mha.name.trim().length < 3} onClick={() => run(() => api('/api/sanctions/mha', { ...mha, program: mha.program || undefined }).then(() => setMha({ name: '', kind: 'Entity', program: '' })), 'Added to the MHA list')}>Add to the list</button></div></div>
        {v.mha.length > 0 && <div className="wrap" style={{ marginTop: 8 }}><table className="tbl"><thead><tr><th>Name</th><th>Type</th><th>Schedule</th><th>Added</th><th></th></tr></thead>
          <tbody>{v.mha.map((m: any) => <tr key={m.id}><td>{m.name}</td><td>{m.kind}</td><td>{m.program}</td><td className="small">{m.added_by} · {fmtD(m.added_at)}</td>
            <td><button className="btn sm ghost" disabled={busy} onClick={() => run(() => api(`/api/sanctions/mha/${m.id}`, undefined, 'DELETE'), 'Removed')}>Remove</button></td></tr>)}</tbody></table></div>}</details>}</div></>}
    <div className="card"><div className="sec-title"><h3>Possible matches</h3>
      <div className="vf">{[['OPEN', 'Open'], ['FALSE_POSITIVE', 'False positives'], ['ALL', 'All']].map(([k, l]) => <button key={k} aria-pressed={f === k} onClick={() => setF(k)}>{l}</button>)}</div></div>
      <div className="wrap"><table className="tbl"><thead><tr><th>Ref</th><th>Name screened</th><th>Context</th><th>List entry</th><th>Score</th><th>Status</th><th>Action</th></tr></thead>
        <tbody>{v.hits.length ? v.hits.map((x: any) => <Fragment key={x.id}><tr><td className="mono">{x.hit_ref}<div className="small">{x.ref}</div><div><button className="btn sm ghost" style={{ marginTop: 4 }} onClick={() => setOpen(open === x.id ? null : x.id)}>{open === x.id ? 'Hide details' : 'Details'}</button></div></td><td>{x.name}{x.country ? ` · ${x.country}` : ''}</td><td className="small">{x.context}</td>
          <td className="small">{x.entry_name}<br />{x.list_code} · {x.program ?? ''}{x.list_date ? ` · list of ${fmtD(x.list_date)}` : ''}</td><td>{x.score}</td>
          <td><Pill k={SK[x.status][0]}>{SK[x.status][1]}</Pill>{x.reason && <div className="hint">{x.reason} · {x.decided_by_name}</div>}{x.cfo_note && <div className="hint">CFO: {x.cfo_note} · {x.cfo_name}</div>}
            {x.hold_status && <div className="hint">Oracle hold: {x.hold_status}{x.hold_message ? ` (${x.hold_message.slice(0, 120)})` : ''}</div>}</td>
          <td>{x.status === 'POSSIBLE' && fin ? (x.mine ? <span className="hint">You invited or approved this supplier: another Finance user decides.</span> : <div className="prow">
              <input aria-label="Reason" placeholder="Reason" style={{ width: 150 }} value={reasons[x.id] ?? ''} onChange={e => setReasons({ ...reasons, [x.id]: e.target.value })} />
              <button className="btn sm ghost" disabled={busy || (reasons[x.id] ?? '').trim().length < 3} onClick={() => run(() => api(`/api/sanctions/hits/${x.id}/false-positive`, { reason: reasons[x.id] }), 'Marked false positive')}>False positive</button>
              <button className="btn sm danger" disabled={busy || (reasons[x.id] ?? '').trim().length < 3} onClick={() => run(() => api(`/api/sanctions/hits/${x.id}/true-match`, { reason: reasons[x.id] }), 'Sent to the CFO')}>True match</button></div>)
            : x.status === 'AWAITING_CFO' && cfo ? <div className="prow">
              <input aria-label="CFO note" placeholder="Note" style={{ width: 150 }} value={reasons[x.id] ?? ''} onChange={e => setReasons({ ...reasons, [x.id]: e.target.value })} />
              <button className="btn sm danger" disabled={busy || (reasons[x.id] ?? '').trim().length < 3} onClick={() => run(() => api(`/api/sanctions/hits/${x.id}/cfo`, { confirm: true, note: reasons[x.id] }), 'Confirmed: supplier blocked and Oracle sites on hold')}>Confirm true match</button>
              <button className="btn sm ghost" disabled={busy || (reasons[x.id] ?? '').trim().length < 3} onClick={() => run(() => api(`/api/sanctions/hits/${x.id}/cfo`, { confirm: false, note: reasons[x.id] }), 'Not a match')}>Not a match</button></div>
            : x.status === 'TRUE_MATCH' && cfo ? <div className="prow">
              <input aria-label="Reason" placeholder="Reason" style={{ width: 150 }} value={reasons[x.id] ?? ''} onChange={e => setReasons({ ...reasons, [x.id]: e.target.value })} />
              <button className="btn sm ghost" disabled={busy || (reasons[x.id] ?? '').trim().length < 3} onClick={() => run(() => api(`/api/sanctions/hits/${x.id}/lift`, { reason: reasons[x.id] }), 'Block lifted; Oracle holds released')}>Lift block</button></div>
            : '—'}</td></tr>
          {open === x.id && <tr><td colSpan={7} style={{ background: 'var(--soft)' }}><MatchDetails id={x.id} /></td></tr>}</Fragment>) : <tr><td colSpan={7} className="empty">No matches.</td></tr>}</tbody></table></div>
      <p className="hint">The onboarding approver cannot clear their own supplier’s match. Results kept 8 years with list version, score, reviewer and reason. No supplier data leaves the portal.</p></div>
  </>;
}

// ---------------------------------------------------------------- Bank change requests (FSD A6, TC-OB-05)
export function BankChanges({ me }: { me: Me }) {
  const [rows, setRows] = useState<any[]>([]); const [notes, setNotes] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<any[]>('/api/bank-changes').then(setRows).catch(e => setMsg({ t: 'err', s: e.message })), []);
  useEffect(() => { load(); }, [load]);
  const act = async (b: any, path: string, ok: string) => {
    setBusy(true); setMsg(null);
    try { await api(`/api/bank-changes/${b.id}/${path}`, { note: notes[`${b.id}n`] ?? '', contact: notes[`${b.id}c`] }); setMsg({ t: 'ok', s: `${b.ref}: ${ok}` }); setNotes({}); await load(); }
    catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } finally { setBusy(false); }
  };
  const kv = (k: string, v: React.ReactNode) => <div><dt>{k}</dt><dd>{v || '—'}</dd></div>;
  return <>
    <div className="head"><div><h1>Bank change requests</h1><p className="sub">Highest fraud risk: request from an authorised supplier contact, penny-drop by the bank, callback to a known contact (not the one in the request), Finance maker-checker, Oracle update through IBY_EXT_BANKACCT_PUB, then a hold on the first payment run.</p></div></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {rows.length ? rows.map(b => {
      const steps: [string, string, boolean, string | null][] = [
        ['penny', 'Penny-drop by bank', !!b.penny_at, b.penny_at ? `${b.penny_by_name}, ${fmtD(b.penny_at)}: ${b.penny_note}` : null],
        ['callback', 'Callback to known contact', !!b.callback_at, b.callback_at ? `${b.callback_by_name} called ${b.callback_contact}, ${fmtD(b.callback_at)}: ${b.callback_note}` : null],
        ['approve', 'Finance approval (checker)', !!b.approved_at, b.approved_at ? `${b.approved_by_name}, ${fmtD(b.approved_at)}` : null],
        ['oracle-retry', 'Oracle bank update (IBY API)', b.oracle_status === 'DONE', b.oracle_message],
      ];
      const nxt = b.status === 'OPEN' ? steps.find(s => !s[2]) : undefined;
      const fails = (b.checks ?? []).filter((c: any) => c.result !== 'PASS');
      return <div className="card" key={b.id}><div className="sec-title"><h3>{b.ref} · {b.supplier}{b.supplier_number ? ` (${b.supplier_number})` : ''}</h3>
        <Pill k={b.status === 'DONE' ? 'ok' : b.status === 'REJECTED' ? 'bad' : 'warn'}>{b.status === 'OPEN' ? (b.hold_status === 'HELD' ? 'Payment run held' : 'Open') : b.status === 'DONE' ? 'Completed' : 'Rejected'}</Pill></div>
        <dl className="kv kv2">{kv('Requested', `${fmtD(b.requested_at)} by ${b.requested_by_name} (${b.requested_by_login})`)}{kv('Reason', b.reason)}{kv('Old account', b.old_account)}
          {kv('New account', <><span className="mono">{b.newAccount}</span> · {b.ifsc}</>)}{kv('Bank', `${b.bank_name ?? '—'} · ${b.branch_name ?? ''}`)}{kv('Name on account', b.holder_name)}
          {kv('Evidence', <a href={`/api/suppliers/docs/${b.letter_doc_id}`} target="_blank" rel="noreferrer">{b.letter_name}</a>)}{kv('Known contacts for the callback', b.contacts.join(', '))}</dl>
        {fails.length > 0 && <div style={{ marginTop: 8 }}>{fails.map((c: any, i: number) => <div key={i} className="small"><Pill k={c.result === 'FAIL' ? 'bad' : 'warn'}>{c.result}</Pill> {c.check}: {c.message}</div>)}</div>}
        <div className="wrap" style={{ marginTop: 8 }}><table className="tbl"><tbody>{steps.map(([k, l, done, info]) => <tr key={k}><td style={{ width: '32%' }}>{l}</td>
          <td><Pill k={done ? 'ok' : b.oracle_status === 'ERROR' && k === 'oracle-retry' ? 'bad' : 'warn'}>{done ? 'Done' : b.oracle_status === 'ERROR' && k === 'oracle-retry' ? 'Error' : 'Pending'}</Pill>{info && <span className="small"> {info}</span>}</td></tr>)}
          <tr><td>First payment run after the change</td><td><Pill k={b.hold_status === 'HELD' ? 'warn' : b.hold_status === 'RELEASED' ? 'ok' : ''}>{b.hold_status === 'RELEASED' ? `Released by ${b.released_by_name}, ${fmtD(b.released_at)}` : b.hold_status === 'HELD' ? 'Held for Finance release' : 'Held once Oracle is updated'}</Pill></td></tr>
          {b.status === 'REJECTED' && <tr><td>Rejected</td><td>{b.reject_reason}</td></tr>}</tbody></table></div>
        {has(me, 'AP_FINANCE') && (nxt || b.hold_status === 'HELD') && <div className="form" style={{ marginTop: 10 }}>
          {nxt?.[0] === 'callback' && <Field label="Known contact called (name, role, number)" req><input value={notes[`${b.id}c`] ?? ''} onChange={e => setNotes({ ...notes, [`${b.id}c`]: e.target.value })} /></Field>}
          <Field label={nxt ? (nxt[0] === 'penny' ? 'Penny-drop result from the bank' : nxt[0] === 'callback' ? 'What the contact confirmed' : 'Note') : 'Note on the first payment run'} req>
            <input value={notes[`${b.id}n`] ?? ''} onChange={e => setNotes({ ...notes, [`${b.id}n`]: e.target.value })} /></Field>
          <div className="f full prow">
            {nxt && <button className="btn" disabled={busy} onClick={() => act(b, nxt[0], `${nxt[1]} done`)}>{nxt[0] === 'oracle-retry' ? 'Retry the Oracle update' : nxt[0] === 'approve' ? 'Approve (checker)' : `Mark “${nxt[1]}” done`}</button>}
            {b.hold_status === 'HELD' && <button className="btn" disabled={busy} onClick={() => act(b, 'release', 'payment hold released')}>Release the payment hold</button>}
            {b.status === 'OPEN' && b.oracle_status !== 'DONE' && <button className="btn ghost danger" disabled={busy} onClick={() => act(b, 'reject', 'rejected')}>Reject</button>}</div></div>}
      </div>; }) : <div className="card empty">No requests.</div>}
  </>;
}

const LABEL: Record<string, string> = { legalName: 'Legal name', tradeName: 'Trade name', supplierNumber: 'Supplier number', supplierType: 'Supplier type', constitution: 'Constitution',
  domesticOrImport: 'Domestic / import', country: 'Country', pan: 'PAN', cin: 'CIN', business: 'Type of business', purpose: 'Business purpose', contact: 'Contact', email: 'E-mail',
  request: 'Portal request', status: 'Status', source: 'Source', note: 'Note', name: 'Name' };
const pretty = (k: string) => k.replace(/^(Entity|NameAlias|Address|BirthDate|Citizenship|Identification)_/i, (_m, g) => `${g} – `).replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');

/** What the list says about the listed party next to what DK holds about its supplier (read-only), so Finance can
 *  tell whether it is the same party before marking a false positive or a true match. */
function MatchDetails({ id }: { id: number }) {
  const [v, setV] = useState<any>(null); const [err, setErr] = useState('');
  useEffect(() => { api(`/api/sanctions/hits/${id}/details`).then(setV).catch(e => setErr(e.message)); }, [id]);
  if (err) return <div className="msg err">{err}</div>;
  if (!v) return <p className="hint">Loading…</p>;
  const det: Record<string, string[] | string> = v.entry.details ?? {};
  const sup = v.supplier;
  return <div className="form" style={{ alignItems: 'start' }}>
    <div className="card"><h3>On the list: {v.entry.name}</h3>
      <p className="hint">{v.list?.name} · {v.list?.source} · copy of {fmtD(v.list?.last_ok_at)}{v.entry.ref ? ` · reference ${v.entry.ref}` : ''}
        {v.entry.link && <> · <a href={v.entry.link} target="_blank" rel="noreferrer">open on the OFAC site</a></>}</p>
      <dl className="kv" style={{ marginTop: 8 }}>
        <dt>Programme</dt><dd>{v.entry.program ?? '—'}</dd>
        <dt>All names on the list</dt><dd>{v.entry.names.length ? v.entry.names.map((n: any) => n.name).join(' · ') : v.entry.name}</dd>
        {Object.entries(det).filter(([k]) => !/^(programme|type)$/i.test(k) || k === 'Type').map(([k, x]) => <Fragment key={k}><dt>{pretty(k)}</dt><dd>{Array.isArray(x) ? x.join(' | ') : x}</dd></Fragment>)}
      </dl>
      {!v.entry.details && <p className="hint">The list's other details are filled at the next download (Download now, or tonight's job).</p>}</div>
    <div className="card"><h3>Our supplier: {sup.legalName ?? sup.name}</h3><p className="hint">{sup.source ?? ''}</p>
      <dl className="kv" style={{ marginTop: 8 }}>
        {Object.entries(sup).filter(([k, x]) => !['sites', 'source', 'name', 'legalName'].includes(k) && x).map(([k, x]) => <Fragment key={k}><dt>{LABEL[k] ?? k}</dt><dd>{String(x)}</dd></Fragment>)}
        {(sup.sites ?? []).map((st: any, i: number) => <Fragment key={i}><dt>{st.site ? `Site ${st.site}${st.ou ? ` (${st.ou})` : ''}` : `GST site ${i + 1}`}</dt>
          <dd>{st.gstin ? <span className="mono">{st.gstin}</span> : null}{st.gstin ? ' · ' : ''}{st.address}{st.inactive ? ' · inactive' : ''}</dd></Fragment>)}
      </dl>
      <p className="hint" style={{ marginTop: 8 }}>Compare country, address, registration numbers and dates of birth (people). Same name but a different country or business is usually a false positive; record what you compared in the reason.</p></div>
  </div>;
}
