// Vendor › Invite supplier (prototype VIEWS.invite; FSD A1)
import { useEffect, useState } from 'react';
import { api, type Me } from '../api';
import { ConfirmAction, Field, Pill, Select } from '../components/Ui';
import { DraftList, useDrafts } from '../components/Drafts';
import { Lov } from '../components/Lov';

export const OU_LIST = [{ id: 722, name: 'Taloja / Mumbai' }, { id: 102, name: 'Dadra' }, { id: 1193, name: 'Dahej' }, { id: 1499, name: 'Lote' }, { id: 1801, name: 'Mundra' }];
type Found = { vendorId: number; supplierNumber: string; name: string; pan: string; gstins: string[]; bank: string; siteOus: number[]; portal: { portal_ref: string; status: string; email?: string | null } | null;
  sites?: { orgId: number; siteCode: string; gstin: string | null; city: string | null; state: string | null; tds: string | null }[]; issues?: string[] };

export function VendorInvite({ me }: { me: Me }) {
  const blank = { name: '', email: '', purpose: 'PURCHASE & PAYMENT', sponsor: me.fullName, why: '', cc1: '', cc2: '' };
  const [mode, setMode] = useState<'new' | 'existing' | 'foreign' | 'noportal'>('new');
  const [ous, setOus] = useState<number[]>([722]);
  const [f, setF] = useState(blank);
  const [ex, setEx] = useState(''); const [found, setFound] = useState<Found | null | undefined>(undefined); const [matches, setMatches] = useState<{ supplierNumber: string; name: string }[]>([]);
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const dr = useDrafts<{ f: typeof blank; mode: 'new' | 'existing' | 'foreign' | 'noportal'; ous: number[]; ex: string }>('invite');
  const set = (k: keyof typeof blank) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });

  useEffect(() => {
    if (mode !== 'existing' || ex.trim().length < 3) { setFound(undefined); return; }
    const t = setTimeout(() => api<{ found: Found | null; matches?: { supplierNumber: string; name: string }[] }>(`/api/suppliers/oracle-lookup?q=${encodeURIComponent(ex.trim())}`)
      .then(r => { setFound(r.matches ? undefined : r.found); setMatches(r.matches ?? []); }).catch(e => { setFound(null); setMsg({ t: 'err', s: e.message }); }), 400);
    return () => clearTimeout(t);
  }, [ex, mode]);

  // v48a point 20 (Decision Log 4.05): a supplier already on the portal keeps its login e-mail – shown, not asked again
  const portalMail = mode === 'existing' && found?.portal?.email ? found.portal.email : null;
  const send = async (e: React.FormEvent) => {
    e.preventDefault(); setMsg(null); setBusy(true);
    try {
      const r = await api<{ ref: string; status: string }>('/api/suppliers/invite', { kind: mode === 'existing' ? 'EXISTING' : 'NEW', internalEntry: mode === 'foreign' || mode === 'noportal', internalKind: mode === 'noportal' ? 'NO_PORTAL' : 'FOREIGN', legalName: f.name, email: portalMail ?? f.email, ouIds: ous,
        purpose: f.purpose, sponsor: f.sponsor, justification: f.why, ccEmails: [f.cc1, f.cc2].map(x => x.trim()).filter(Boolean), oracleKey: mode === 'existing' ? ex.trim() : undefined });
      setMsg({ t: 'ok', s: r.status === 'DRAFT' ? `${mode === 'noportal' ? 'Supplier without portal access' : 'Foreign supplier'} ${r.ref} created. Fill in its form from Vendor onboarding (your request › Fill in the form).` : r.status === 'INVITED' ? `Invite sent (${r.ref}). The link expires in 7 days.` : `Request ${r.ref} saved. A second Finance user approves it in Vendor onboarding before the supplier gets access.` });
      setF(blank); setEx(''); setFound(undefined); await dr.done();
    } catch (x) { setMsg({ t: 'err', s: (x as Error).message }); } finally { setBusy(false); }
  };

  return <>
    <div className="head"><div><h1>Invite a supplier</h1><p className="sub">A second Finance user approves the invitation, then the supplier gets a one-time link. You become the requester and cannot approve this supplier (maker-checker). <span className="req">*</span> = mandatory.</p></div></div>
    <div className="card">
      <div className="vf" role="group" aria-label="Supplier type">
        <button type="button" aria-pressed={mode === 'new'} onClick={() => setMode('new')}>New supplier</button>
        <button type="button" aria-pressed={mode === 'existing'} onClick={() => setMode('existing')}>Existing Oracle supplier (portal access / new OU)</button>
        <button type="button" aria-pressed={mode === 'foreign'} onClick={() => setMode('foreign')}>Foreign supplier (our team fills the form)</button>
        <button type="button" aria-pressed={mode === 'noportal'} onClick={() => setMode('noportal')}>Supplier without portal access – our team fills the form</button></div>
      {/* v48f (tracker row 10): low-volume Indian supplier - same KYC checks and documents (uploaded by AP), same maker-checker, no login; bills by e-mail intake */}
      {mode === 'noportal' && <div className="note" style={{ marginTop: 10 }}><b>Supplier without portal access:</b> no invitation e-mail and no supplier login. You fill its registration yourself with the same KYC checks (PAN, GSTIN, MSME, bank) and upload its documents (Vendor onboarding › your request › Fill in the form). A second Finance user approves it as for any supplier. Its bills come through e-mail intake.</div>}
      {mode === 'foreign' && <div className="note" style={{ marginTop: 10 }}><b>Foreign supplier:</b> no invitation e-mail and no supplier login. You fill its registration yourself (Vendor onboarding › your request › Fill in the form): regular fields, no PAN, GST or MSME; bank as per international standard (account number, SWIFT, IBAN, bank name and address); company registration certificate if any. Then a second Finance user approves it as for any supplier. The e-mail is the supplier's contact for remittance advice.</div>}
      {mode === 'existing' && <>
        <div className="form" style={{ marginTop: 12 }}>
          <Field label="Oracle supplier number, PAN or name" req><input value={ex} onChange={e => setEx(e.target.value)} placeholder="e.g. 10050, AAAFA4634L or Wowtruck" />
            {matches.length > 0 && <div className="lov-list" style={{ position: 'static', marginTop: 4 }}>{matches.map(m => <div key={m.supplierNumber} className="lov-opt" onClick={() => { setEx(m.supplierNumber); setMatches([]); }}>{m.name} · {m.supplierNumber}</div>)}</div>}
            {ex.trim().length >= 3 && !/^\d+$/.test(ex.trim()) && !matches.length && found === undefined && <span className="hint">No Oracle supplier with this name</span>}</Field>
          <div className="f">{found ? <><label>Found in Oracle</label><div className="card" style={{ padding: '8px 10px' }}><b>{found.name}</b>
            <div className="hint">{found.supplierNumber} · PAN {found.pan || '—'} · GSTIN {found.gstins.join(', ') || '—'} · bank {found.bank}</div>
            {found.portal && <div className="hint">Portal request {found.portal.portal_ref} ({found.portal.status})</div>}
            {found.issues && found.issues.length > 0 && <div className="msg err" style={{ marginTop: 6 }}><b>Correct in Oracle first:</b> {found.issues.join('; ')}</div>}</div></>
            : found === null && ex.trim().length >= 3 ? <><label>&nbsp;</label><Pill k="bad">No active supplier with this number or PAN</Pill></> : null}</div></div>
        {found?.sites && found.sites.length > 0 && <div className="wrap" style={{ marginTop: 10 }}><table className="tbl compact"><thead><tr><th>OU</th><th>Site</th><th>GSTIN</th><th>City / state</th><th>TDS</th></tr></thead>
          <tbody>{found.sites.map((x, i) => <tr key={i}><td>{OU_LIST.find(o => o.id === x.orgId)?.name ?? x.orgId}</td><td className="mono">{x.siteCode}</td><td className="mono">{x.gstin ?? '—'}</td>
            <td>{[x.city, x.state].filter(Boolean).join(', ')}</td><td>{x.tds ?? 'No TDS'}</td></tr>)}</tbody></table></div>}
        <div className="note" style={{ marginTop: 10 }}><b>How it works for an existing supplier:</b> no new supplier is created. The invite gives the supplier portal access with its Oracle details pre-filled (read only). The supplier only confirms its contacts and uploads any missing documents. If you tick an OU where the supplier has no site yet, the request also creates the new site(s); Finance reviews only the new site, its TDS section and bank assignment (TC-OB-02b route). Changes to name, PAN, GSTIN or bank go through the normal change request.</div>
      </>}
    </div>
    <form className="card form" onSubmit={send}>
      {mode !== 'existing' && <Field label="Supplier name" req><input value={f.name} onChange={set('name')} placeholder="As per PAN" required /></Field>}
      {portalMail ? <Field label="Supplier email" hint="Already on the portal: its login stays; only the new units are added"><input className="ro" readOnly value={portalMail} /></Field>
        : <Field label="Supplier email" req><input type="email" value={f.email} onChange={set('email')} placeholder="accounts@supplier.com" required /></Field>}
      <div className="f full"><label>Operating unit(s) <span className="req">*</span> <span className="hint">tick all OUs that will buy from this supplier; one site per OU</span></label>
        <div className="prow">{OU_LIST.map(o => <label key={o.id} className="ouchk"><input type="checkbox" checked={ous.includes(o.id)}
          onChange={e => setOus(e.target.checked ? [...ous, o.id] : ous.filter(x => x !== o.id))} /> {o.name} <span className="hint">{o.id}</span>
          {found && (found.siteOus.includes(o.id) ? <Pill k="ok">has site</Pill> : <Pill k="info">new site</Pill>)}</label>)}</div></div>
      <Field label="Purpose" req><Select placeholder={null} value={f.purpose} onChange={x => setF({ ...f, purpose: x })} options={['PURCHASE & PAYMENT', 'ONLY PAYMENT']} /></Field>
      <Field label="Sponsoring buyer" req hint="From the employee master"><Lov set="employee_name" value={f.sponsor || null} showCode={false} onPick={c => setF({ ...f, sponsor: c ?? '' })} /></Field>
      <Field label="Business justification" req full><input value={f.why} onChange={set('why')} placeholder="e.g. New CFS for Mundra imports" required /></Field>
      {/* v48k: copies go to Dorf Ketal people picked from the employee master (their e-mail on record), never typed */}
      <Field label="Copy to (Dorf Ketal person)"><Lov set="employee_dk_email" value={f.cc1 || null} showCode={false} onPick={c => setF({ ...f, cc1: c ?? '' })} /></Field>
      <Field label="Second copy to (Dorf Ketal person)"><Lov set="employee_dk_email" value={f.cc2 || null} showCode={false} onPick={c => setF({ ...f, cc2: c ?? '' })} /></Field>
      {msg && <div className={`msg ${msg.t} f full`}>{msg.s}</div>}
      <div className="f full prow"><button className="btn" type="submit" disabled={busy || !ous.length || (mode === 'existing' && (!found || !!found.issues?.length))}>Send invite</button>
        <button className="btn ghost" type="button" onClick={() => dr.save(`${mode === 'existing' ? `Existing ${found?.name ?? ex}` : f.name || 'New supplier'}${f.email ? ` · ${f.email}` : ''}`, { f, mode, ous, ex })}>Save</button>
        {/* v48f (tracker row 20): Cancel closes the form; asks first (on the page, v48k) when something was typed */}
        {JSON.stringify(f) !== JSON.stringify(blank) || ex.trim() !== ''
          ? <ConfirmAction label="Cancel" question="Close the form? What you typed is not kept." yesLabel="Close" onConfirm={() => { setF(blank); setOus([722]); setEx(''); dr.setId(null); location.hash = 'onboarding'; }} />
          : <button className="btn ghost" type="button" onClick={() => { dr.setId(null); location.hash = 'onboarding'; }}>Cancel</button>}
        <span className="hint">Link expires in 7 days (configurable).</span>{dr.note && <span className="small">{dr.note}</span>}</div>
    </form>
    <DraftList d={dr} what="invitation" onOpen={x => { setMode(x.mode); setF({ ...blank, ...x.f }); setOus(x.ous); setEx(x.ex); setMsg(null); }} />
  </>;
}
