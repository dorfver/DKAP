// Supplier › Home and Registration (prototype VIEWS.vhome / vreg; FSD A2, A5, A6)
import { useCallback, useEffect, useState } from 'react';
import { Combo, loadLov, type LovItem } from '../components/Lov';
import { api } from '../api';
import { type Check, CheckTable, Field, Pill, Select, StatusPill, Upload, fileToUpload } from '../components/Ui';
import { OracleSites } from './VendorOnboarding';

type Doc = { id: number; kind: string; ref_id: number | null; file_name: string; valid_to?: string | null };
type Gst = { id?: number; regType: string; gstin?: string; addressLine1?: string; addressLine2?: string; addressLine3?: string; addressLine4?: string; city?: string; stateCode?: string; province?: string; pin?: string;
  oracleKnown?: boolean; planned?: boolean; bank?: { id: number; ifsc: string; holder: string; acctType: string; masked: string } | null };
type View = { id: number; ref: string; kind: string; status: string; statusLabel: string; changeKind: string | null; step: number; reviewNote: string | null; supplierNumber: string | null;
  ous: string[]; locked: string[]; d: Record<string, any>; gst: Gst[]; docs: Doc[]; bank: { masked: string; bank: string | null; branch: string | null; address: string | null; known: boolean | null } | null;
  checks: Check[]; fields: Record<string, 'H' | 'O' | 'R'>; editable: boolean; requests: any[]; sites: any[];
  lists: { constitutions: string[]; business: string[]; regTypes: string[]; enterprise: string[]; activity: string[]; acctTypes: string[]; currencies: string[];
           states: Record<string, string>; steps: string[]; stepAreas: string[][]; provinces?: Record<string, Record<string, string>> } };

const COUNTRIES: [string, string][] = [['US', 'United States of America'], ['GB', 'United Kingdom'], ['FR', 'France'], ['DE', 'Germany'], ['NL', 'Netherlands'], ['IT', 'Italy'], ['ES', 'Spain'],
  ['BE', 'Belgium'], ['CH', 'Switzerland'], ['SE', 'Sweden'], ['SG', 'Singapore'], ['AE', 'United Arab Emirates'], ['SA', 'Saudi Arabia'], ['QA', 'Qatar'], ['CN', 'China'], ['JP', 'Japan'],
  ['KR', 'South Korea'], ['MY', 'Malaysia'], ['TH', 'Thailand'], ['ID', 'Indonesia'], ['AU', 'Australia'], ['CA', 'Canada'], ['BR', 'Brazil'], ['ZA', 'South Africa']];
const FINYEARS = Array.from({ length: 16 }, (_, i) => `${2019 + i}-${String(20 + i).padStart(2, '0')}`);

export function SupplierHome({ go }: { go: (id: string) => void }) {
  const [v, setV] = useState<View | null>(null);
  useEffect(() => { api<View>('/api/supplier/registration').then(setV).catch(() => {}); }, []);
  if (!v) return null;
  if (v.status !== 'ACTIVE' && !v.changeKind) return <>
    <div className="head"><div><h1>Welcome</h1><p className="sub">Dorf Ketal has invited you to register as a supplier. It takes about 15 minutes. Keep your PAN, GST certificate(s), MSME certificate or declaration and a cancelled cheque ready.</p></div></div>
    <div className="card prow between"><span>Your registration: <StatusPill s={v.status} label={v.status === 'INVITED' ? 'Not started' : v.status === 'SUBMITTED' ? 'DK review' : v.statusLabel} /></span>
      <button className="btn" onClick={() => go('registration')}>{v.status === 'INVITED' ? 'Start registration' : ['DRAFT', 'RETURNED'].includes(v.status) ? 'Continue registration' : 'View registration'}</button></div></>;
  return <>
    <div className="head"><div><h1>{v.d.legalName}</h1><p className="sub">Supplier no. <span className="mono">{v.supplierNumber}</span> · GSTIN {v.gst.filter(g => g.gstin).map(g => g.gstin).join(', ') || '—'} · units {v.ous.join(', ')}</p></div></div>
    <div className="tiles"><div className="tile" onClick={() => go('vupload')}><span className="small">Submit invoice</span><b>→</b></div>
      <div className="tile" onClick={() => go('vinv')}><span className="small">My invoices</span><b>→</b></div>
      <div className="tile" onClick={() => go('registration')}><span className="small">Registration and change requests</span><b>→</b></div></div>
    <div className="card"><p>Non-PO invoices: submit them here; they go to the Dorf Ketal person who used the service, then to Accounts Payable. Purchase orders, payments and advances open here with the next releases.</p></div></>;
}

export function SupplierRegistration() {
  const [v, setV] = useState<View | null>(null); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null);
  const load = useCallback(() => api<View>('/api/supplier/registration').then(setV).catch(e => setMsg({ t: 'err', s: e.message })), []);
  useEffect(() => { load(); }, [load]);
  if (!v) return msg ? <div className="msg err">{msg.s}</div> : null;
  if (v.status === 'ACTIVE' || v.changeKind) return <Registered v={v} reload={load} />;
  // after submission the supplier still sees the whole form (read-only) and the checks (Mitesh 21-Nov)
  if (!v.editable) return <Wizard v={v} setV={setV} ro />;
  return <Wizard v={v} setV={setV} />;
}

// ---------------------------------------------------------------- 7-step wizard
function Wizard({ v, setV, ro = false }: { v: View; setV: (v: View) => void; ro?: boolean }) {
  const [step, setStep] = useState(ro ? 0 : Math.min(v.step, 6));
  const [d, setD] = useState<Record<string, any>>({ constitution: 'Company', domestic: 'Domestic', currency: 'INR', ...v.d });
  const [gst, setGst] = useState<Gst[]>(v.gst.length ? v.gst : [{ regType: v.d.domestic === 'Import' ? 'Importer' : 'Registered' }]);
  const [acct, setAcct] = useState({ acct: '', acct2: '' });
  const [siteBank, setSiteBank] = useState<Record<number, { use: boolean; acct?: string; acct2?: string; ifsc?: string; holder?: string; acctType?: string }>>(
    Object.fromEntries(v.gst.filter(g => g.bank).map(g => [g.id!, { use: true, ifsc: g.bank!.ifsc, holder: g.bank!.holder, acctType: g.bank!.acctType }])));
  const [errors, setErrors] = useState<Record<string, string>>({}); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null);
  const [busy, setBusy] = useState(false); const [ifsc, setIfsc] = useState<{ bank?: string; branch?: string; address?: string; known?: boolean | null; message?: string | null } | null>(
    v.bank ? { bank: v.bank.bank ?? undefined, branch: v.bank.branch ?? undefined, address: v.bank.address ?? undefined, known: v.bank.known } : null);
  const F = v.fields, imp = d.domestic === 'Import';
  const show = (k: string) => (F[k] ?? 'O') !== 'H';
  const reqF = (k: string) => (F[k] ?? 'O') === 'R';
  const set = (k: string) => (val: any) => setD({ ...d, [k]: val });
  const locked = (k: string) => v.locked.includes(k);
  const docOf = (kind: string, ref?: number | null) => v.docs.find(x => x.kind === kind && (ref === undefined ? x.ref_id == null : x.ref_id === ref));

  const save = async (s: number, goTo: number): Promise<(View & { errors: Record<string, string> }) | null> => {
    setBusy(true); setMsg(null);
    try {
      const body: any = { d, goTo };
      if (s === 2) body.gst = gst;
      if (s === 4) { body.account = acct.acct ? acct : undefined; body.siteBanks = v.gst.filter(g => g.id).map(g => ({ ...siteBank[g.id!], siteId: g.id, use: !!siteBank[g.id!]?.use })); }
      const r = await api<View & { errors: Record<string, string> }>(`/api/supplier/registration/${s}`, body, 'PUT');
      setV(r); setErrors(r.errors);
      if (s === 2) setGst(r.gst);
      if (s === 4 && acct.acct) setAcct({ acct: '', acct2: '' });
      return r;
    } catch (e) { setMsg({ t: 'err', s: (e as Error).message }); return null; } finally { setBusy(false); }
  };
  const go = async (to: number) => {
    if (ro) { setStep(to); window.scrollTo(0, 0); return; }
    const r = await save(step, Math.max(step, to));
    if (!r) return;
    if (to > step && Object.keys(r.errors).length) { setMsg({ t: 'err', s: 'Please complete the fields marked in red before going on.' }); return; }
    setErrors({}); setStep(to); window.scrollTo(0, 0);
  };
  // P5: certificates with a validity carry their valid-to date (alerts before expiry)
  const [vt, setVt] = useState<Record<string, string>>({});
  const upload = async (kind: string, f: File, refId?: number) => {
    setMsg(null);
    if (EXP_KINDS.includes(kind) && !vt[kind] && !docOf(kind)?.valid_to) { setMsg({ t: 'err', s: 'Enter the "valid until" date of the certificate first, then upload it' }); return; }
    try { const r = await api<View>('/api/supplier/docs', { kind, refId, validTo: vt[kind] || docOf(kind)?.valid_to || undefined, ...(await fileToUpload(f)) }); setV(r); setErrors(e => Object.fromEntries(Object.entries(e).filter(([k]) => !/doc|cheque|Decl/i.test(k)))); }
    catch (e) { setMsg({ t: 'err', s: (e as Error).message }); }
  };
  const uploadGst = async (n: number, f: File) => {
    let row = gst[n];
    if (!row.id) { const r = await save(2, step); if (!r) return; row = r.gst[n]; }
    await upload(row.regType === 'Unregistered' ? 'GST_DECL' : 'GST', f, row.id);
  };
  const submit = async () => {
    setBusy(true); setMsg(null);
    try { await save(6, 6); await api('/api/supplier/submit', {}); setV({ ...(await api<View>('/api/supplier/registration')) }); }
    catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } finally { setBusy(false); }
  };
  const lookIfsc = async (code: string) => { if (code.length === 11) setIfsc(await api('/api/supplier/ifsc?code=' + code).catch(() => null)); else setIfsc(null); };

  const T = (k: string, label: string, o: { req?: boolean; ph?: string; max?: number; type?: string; full?: boolean; upper?: boolean } = {}) =>
    <Field key={k} label={label} req={o.req} err={errors[k]} full={o.full}><input type={o.type ?? 'text'} value={d[k] ?? ''} maxLength={o.max} placeholder={o.ph} disabled={locked(k)}
      onChange={e => set(k)(o.upper ? e.target.value.toUpperCase() : e.target.value)} /></Field>;
  const S = (k: string, label: string, opts: (string | { value: string; label: string })[], req?: boolean) =>
    <Field key={k} label={label} req={req} err={errors[k]}><Select value={d[k]} onChange={set(k)} options={opts} /></Field>;

  // checks while typing (prototype): the typed values are checked on the server without saving, 0.4 s after the last key
  const [live, setLive] = useState<Check[] | null>(null);
  useEffect(() => {
    if (ro) return;
    const t = setTimeout(() => {
      api<{ checks: Check[] }>('/api/supplier/preview', { d, gst, account: acct.acct ? acct : undefined }).then(r => setLive(r.checks)).catch(() => {});
    }, 400);
    return () => clearTimeout(t);
  }, [d, gst, acct, ro, v.docs.length, v.docs.map(x => x.id).join()]);   // v48a point 22: a new upload re-runs the checks (was FAIL until the next save)
  const cs = ro ? v.checks : live ?? v.checks;
  const stepChecks = cs.filter(c => (v.lists.stepAreas[step] ?? []).some(a => c.area.startsWith(a)));
  const fails = cs.filter(c => c.result === 'FAIL').length;
  let body: React.ReactNode = null;
  if (step === 0) body = <><div className="form">
    {T('legalName', 'Legal name (as per PAN)', { req: true })}
    {show('trade') && T('trade', 'Trade name', { req: reqF('trade') })}
    {S('constitution', 'Constitution / vendor type', v.lists.constitutions, true)}
    {S('domestic', 'Domestic or import', ['Domestic', 'Import'], true)}
    {show('business') && S('business', 'Type of business', v.lists.business, reqF('business'))}
    {S('goods', 'Supplies', ['Goods', 'Services', 'Both'], true)}
    {!imp ? (show('cin') || ['Company', 'LLP'].includes(d.constitution)) && T('cin', d.constitution === 'LLP' ? 'LLPIN' : 'CIN', { req: ['Company', 'LLP'].includes(d.constitution) || reqF('cin'), max: 21, ph: d.constitution === 'LLP' ? 'e.g. AAB-1234' : 'e.g. U24100MH1992PTC069296', upper: true })
      : S('country', 'Country', COUNTRIES.map(([c, n]) => ({ value: c, label: n })), true)}
    {!imp && show('tan') && T('tan', 'TAN', { req: reqF('tan'), max: 10, upper: true })}
    {S('currency', 'Invoice currency', v.lists.currencies.length ? v.lists.currencies : ['INR'], true)}
    {T('purpose', 'Business purpose (what you will supply)', { req: true, ph: 'e.g. Catalyst raw material, CFS handling' })}
    {S('iec', 'IEC enlisted (import-export code)?', ['No', 'Yes'])}
    {d.iec === 'Yes' && T('iecCode', 'IEC code', { req: true, max: 10, upper: true })}
    {!imp && show('incorporation') && ['Company', 'LLP', 'Firm'].includes(d.constitution) && <Field label="Incorporation certificate / partnership deed" req={reqF('incorporation')} err={errors.incorporationDoc} full>
      <Upload label="Upload certificate" file={docOf('INCORPORATION')?.file_name} docId={docOf('INCORPORATION')?.id} onFile={f => upload('INCORPORATION', f)} /></Field>}
    {imp && <Field label="Company registration certificate (if any)" err={errors.incorporationDoc} full hint="Certificate of incorporation or registration in the supplier's country">
      <Upload label="Upload certificate" file={docOf('INCORPORATION')?.file_name} docId={docOf('INCORPORATION')?.id} onFile={f => upload('INCORPORATION', f)} /></Field>}
    {show('quality') && <Field label="Quality certificates" req={reqF('quality')} err={errors.qualityDoc} full><Upload label="Upload certificate" file={docOf('QUALITY')?.file_name} docId={docOf('QUALITY')?.id} onFile={f => upload('QUALITY', f)} /><ValidTo kind="QUALITY" vt={vt} setVt={setVt} cur={docOf('QUALITY')?.valid_to} /></Field>}
  </div><p className="hint" style={{ marginTop: 8 }}><span className="req">*</span> mandatory. Excise ID from the old vendor form is not asked (pre-GST, not used).</p></>;
  if (step === 1) body = <div className="form">
    {T('pan', imp ? 'Tax ID in your country (if any)' : 'PAN', { req: !imp, max: imp ? 30 : 10, upper: true })}
    {!imp && show('s194q') && S('s194q', '194Q applicable (turnover over ₹10 crore)', ['Yes', 'No'], reqF('s194q'))}
    {!imp && <Field label="PAN copy" req err={errors.panDoc} full><Upload label="Upload PAN copy" file={docOf('PAN')?.file_name} docId={docOf('PAN')?.id} onFile={f => upload('PAN', f)} /></Field>}
    {!imp && show('ldc') && <Field label="Lower / nil deduction certificate (if you have one)" req={reqF('ldc')} err={errors.ldcDoc} full>
      <Upload label="Upload certificate" file={docOf('LDC')?.file_name} docId={docOf('LDC')?.id} onFile={f => upload('LDC', f)} /><ValidTo kind="LDC" vt={vt} setVt={setVt} cur={docOf('LDC')?.valid_to} /></Field>}
    {imp && show('trc') && <Field label="TRC / Form 10F (treaty benefit)" req={reqF('trc')} err={errors.trcDoc} full><Upload label="Upload TRC" file={docOf('TRC')?.file_name} docId={docOf('TRC')?.id} onFile={f => upload('TRC', f)} /><ValidTo kind="TRC" vt={vt} setVt={setVt} cur={docOf('TRC')?.valid_to} /></Field>}
  </div>;
  if (step === 2) {
    const setG = (n: number, k: keyof Gst, val: string) => setGst(gst.map((g, i) => i === n ? { ...g, [k]: k === 'gstin' ? val.toUpperCase() : val } : g));
    const e = (n: number, k: string) => errors[`gst.${n}.${k}`];
    body = <><p className="hint">One row per state registration. Each becomes a separate supplier site at Dorf Ketal.</p>
      {errors.gst && <div className="msg err">{errors.gst}</div>}
      {gst.map((g, n) => <div className="card" key={g.id ?? `n${n}`} style={{ marginTop: 10 }}><div className="sec-title"><h3>Site {n + 1}{g.oracleKnown && <> <Pill k="ok">already with Dorf Ketal</Pill></>}</h3>
        {gst.length > 1 && !g.oracleKnown && <button className="btn sm ghost" type="button" onClick={() => setGst(gst.filter((_, i) => i !== n))}>Remove</button>}</div>
        <fieldset disabled={g.oracleKnown} style={{ border: 0, padding: 0, margin: 0 }}><div className="form">
          <Field label="Registration type" req err={e(n, 'regType')}><Select value={g.regType} placeholder={null} onChange={x => setG(n, 'regType', x)} options={v.lists.regTypes} /></Field>
          <Field label="GSTIN" req={!['Unregistered', 'Importer'].includes(g.regType)} err={e(n, 'gstin')}><input value={g.gstin ?? ''} maxLength={15} disabled={['Unregistered', 'Importer'].includes(g.regType)} onChange={x => setG(n, 'gstin', x.target.value)} /></Field>
          <Field label="Address line 1 (room / building)" req err={e(n, 'addressLine1')}><input value={g.addressLine1 ?? ''} maxLength={240} onChange={x => setG(n, 'addressLine1', x.target.value)} /></Field>
          <Field label="Address line 2 (landmark / street)"><input value={g.addressLine2 ?? ''} maxLength={240} onChange={x => setG(n, 'addressLine2', x.target.value)} /></Field>
          <Field label="Address line 3 (area)"><input value={g.addressLine3 ?? ''} maxLength={240} onChange={x => setG(n, 'addressLine3', x.target.value)} /></Field>
          <Field label="Address line 4 (village)"><input value={g.addressLine4 ?? ''} maxLength={240} onChange={x => setG(n, 'addressLine4', x.target.value)} /></Field>
          {!imp && <Field label="State" req err={e(n, 'stateCode')}><Select value={g.stateCode} onChange={x => setGst(gst.map((r, i) => i === n ? { ...r, stateCode: x, city: r.stateCode === x ? r.city : '' } : r))} options={Object.entries(v.lists.states).map(([k, s]) => ({ value: k, label: `${k} ${s}` }))} /></Field>}
          {imp && (v.lists.provinces?.[d.country] ? <Field label={(d.country) === 'CA' ? 'Province' : 'State'} req err={e(n, 'province')}>
              <Select value={g.province} onChange={x => setG(n, 'province', x)} options={Object.entries(v.lists.provinces![d.country]).map(([k, s]) => ({ value: k, label: `${k} ${s}` }))} /></Field>
            : <Field label="State / province" req err={e(n, 'province')}><input value={g.province ?? ''} maxLength={150} onChange={x => setG(n, 'province', x.target.value)} /></Field>)}
          {show('city') && <Field label="City" req={reqF('city')} err={e(n, 'city')} hint={imp ? undefined : !g.stateCode ? 'Pick the state first' : undefined}>
            <CityPick state={imp ? null : g.stateCode ?? null} value={g.city ?? ''} onChange={x => setG(n, 'city', x)} /></Field>}
          {show('pin') && <Field label={imp ? 'Postal code' : 'PIN / postal code'} req={reqF('pin')} err={e(n, 'pin')}><input value={g.pin ?? ''} maxLength={imp ? 10 : 6} onChange={x => setG(n, 'pin', x.target.value)} /></Field>}
          {!g.oracleKnown && g.regType !== 'Importer' && <Field label={g.regType === 'Unregistered' ? 'GST non-registration declaration' : 'GST registration certificate'} req err={e(n, 'doc')} full>
            <Upload label="Upload" file={v.docs.find(x => x.ref_id === g.id && ['GST', 'GST_DECL'].includes(x.kind))?.file_name} docId={v.docs.find(x => x.ref_id === g.id && ['GST', 'GST_DECL'].includes(x.kind))?.id} onFile={f => uploadGst(n, f)} /></Field>}
        </div></fieldset></div>)}
      <div className="prow" style={{ marginTop: 10 }}><button className="btn ghost" type="button" onClick={() => setGst([...gst, { regType: imp ? 'Importer' : 'Registered' }])}>+ Add another GSTIN</button>
        {/* v48f (tracker row 7): another supply address of the same GSTIN - each address becomes its own Dorf Ketal supplier site */}
        {!imp && gst.some((g: any) => g.gstin) && <button className="btn ghost" type="button" onClick={() => { const last: any = [...gst].reverse().find((g: any) => g.gstin) ?? {}; setGst([...gst, { regType: last.regType, gstin: last.gstin, stateCode: last.stateCode }]); }}>+ Add another address for the same GSTIN</button>}</div>
      {!imp && <p className="hint small">Supplying from more than one address under one GSTIN? Add each address: the certificate is uploaded once for the GSTIN, and your invoices pick the address printed on them.</p>}</>;
  }
  if (step === 3) body = imp ? <div className="msg info">MSME (Udyam) registration applies to Indian enterprises only; nothing to fill for a foreign supplier.</div> : <div className="form">
    {S('msme', 'Registered under MSMED Act (Udyam)?', ['Yes', 'No'], true)}
    {d.msme === 'Yes' && <>
      {T('udyam', 'Udyam number', { req: true, ph: 'UDYAM-MH-33-0012345', upper: true })}
      {S('enterprise', 'Type of enterprise', v.lists.enterprise, true)}
      {show('activity') && S('activity', 'Major activity', v.lists.activity, reqF('activity'))}
      {show('year') && S('year', 'Classification year', FINYEARS, reqF('year'))}
      {T('msmeDate', 'Classification date', { type: 'date' })}
      <Field label="Udyam certificate" req err={errors.udyamDoc} full><Upload label="Upload certificate" file={docOf('UDYAM')?.file_name} docId={docOf('UDYAM')?.id} onFile={f => upload('UDYAM', f)} /></Field></>}
    {d.msme === 'No' && <Field label="MSME non-registration declaration (DK format)" req err={errors.msmeDecl} full><Upload label="Upload signed declaration" file={docOf('MSME_DECL')?.file_name} docId={docOf('MSME_DECL')?.id} onFile={f => upload('MSME_DECL', f)} /><ValidTo kind="MSME_DECL" vt={vt} setVt={setVt} cur={docOf('MSME_DECL')?.valid_to} /></Field>}
  </div>;
  if (step === 4) body = <><div className="form">
    <Field label="Account number" req={!v.bank} err={errors.acct} hint={v.bank ? `Saved: ${v.bank.masked}. Type it again only to change it.` : undefined}><input inputMode={imp ? 'text' : 'numeric'} autoComplete="off" value={acct.acct} onChange={e => setAcct({ ...acct, acct: e.target.value.replace(/\s/g, '') })} /></Field>
    <Field label="Confirm account number" req={!v.bank} err={errors.acct2}><input inputMode={imp ? 'text' : 'numeric'} autoComplete="off" value={acct.acct2} onChange={e => setAcct({ ...acct, acct2: e.target.value.replace(/\s/g, '') })} /></Field>
    {T('bankName', 'Name on bank account', { req: true })}
    {show('acctType') && S('acctType', 'Account type', v.lists.acctTypes, reqF('acctType'))}
    {imp ? <>{T('swift', 'SWIFT code', { req: true, max: 11, upper: true })}{T('iban', 'IBAN', { upper: true, max: 34 })}{T('bank', 'Bank name')}{T('branch', 'Branch')}{T('bankAddr', 'Bank address', { full: true })}</>
      : <><Field label="IFSC" req err={errors.ifsc}><input value={d.ifsc ?? ''} maxLength={11} onChange={e => { const x = e.target.value.toUpperCase(); set('ifsc')(x); lookIfsc(x); }} /></Field>
        <Field label={<>Bank name <span className="hint">from IFSC</span></>}><input readOnly className="ro" value={ifsc?.bank ?? ''} /></Field>
        <Field label={<>Branch <span className="hint">from IFSC</span></>}><input readOnly className="ro" value={ifsc?.branch ?? ''} /></Field>
        <Field label={<>Bank address <span className="hint">from IFSC</span></>}><input readOnly className="ro" value={ifsc?.address ?? ''} /></Field>
        {ifsc && <div className="f full hint">{ifsc.known ? <Pill k="ok">Bank branch found</Pill> : ifsc.message ? <Pill k={ifsc.known === false ? 'bad' : ''}>{ifsc.message}</Pill> : null}</div>}</>}
    {d.iec === 'Yes' && T('adCode', 'Bank AD code (IEC registered)')}
    {/* v48a point 22 (Decision Log 4.05): a foreign supplier gives the bank's letter confirming the account, not a cheque */}
    <Field label={imp ? "Bank letter (the bank's confirmation of the account)" : 'Cancelled cheque or bank letter'} req err={errors.cheque} full><Upload label="Upload" file={docOf('CHEQUE')?.file_name} docId={docOf('CHEQUE')?.id} onFile={f => upload('CHEQUE', f)} /></Field>
  </div>
    {!imp && v.gst.filter(g => g.id).length > 0 && <div className="card" style={{ marginTop: 14 }}><h3>Different bank account for a site (optional)</h3>
      <p className="hint">Each GST site becomes a supplier site in the Dorf Ketal unit (OU) that buys from it. If a site is paid into a different account, enter it here; it gets its own penny-drop and is assigned to that site only.</p>
      {v.gst.filter(g => g.id).map((g, n) => { const sb = siteBank[g.id!] ?? { use: false }; const upd = (p: object) => setSiteBank({ ...siteBank, [g.id!]: { ...sb, ...p } });
        return <div key={g.id} style={{ borderTop: '1px solid var(--line)', padding: '8px 0' }}>
          <label className="chk"><input type="checkbox" checked={sb.use} onChange={e => upd({ use: e.target.checked })} /> Site {n + 1}: {g.gstin ?? g.regType} {g.city} – use a different account</label>
          {sb.use && <div className="form" style={{ marginTop: 8 }}>
            <Field label="Account number" req={!g.bank} hint={g.bank ? `Saved: ${g.bank.masked}` : undefined}><input inputMode="numeric" value={sb.acct ?? ''} onChange={e => upd({ acct: e.target.value.replace(/\s/g, '') })} /></Field>
            <Field label="Confirm account number" req={!g.bank}><input inputMode="numeric" value={sb.acct2 ?? ''} onChange={e => upd({ acct2: e.target.value.replace(/\s/g, '') })} /></Field>
            <Field label="IFSC" req><input value={sb.ifsc ?? ''} maxLength={11} onChange={e => upd({ ifsc: e.target.value.toUpperCase() })} /></Field>
            <Field label="Name on bank account" req><input value={sb.holder ?? ''} onChange={e => upd({ holder: e.target.value })} /></Field>
            {g.bank && <Field label="Cancelled cheque of this account" req err={errors[`site.${n}.cheque`]} full>
              <Upload label="Upload" file={v.docs.find(x => x.kind === 'CHEQUE' && x.ref_id === g.id)?.file_name} docId={v.docs.find(x => x.kind === 'CHEQUE' && x.ref_id === g.id)?.id} onFile={f => upload('CHEQUE', f, g.id)} /></Field>}
            {!g.bank && <p className="hint f full">Click Next to save the account, then upload its cancelled cheque here.</p>}</div>}</div>; })}</div>}</>;
  if (step === 5) body = <div className="form">
    {show('contact') && T('first', 'First name', { req: reqF('contact'), max: 15 })}{T('middle', 'Middle name', { max: 15 })}{show('contact') && T('last', 'Last name', { req: reqF('contact'), max: 20 })}
    {show('title') && T('title', 'Job title', { req: reqF('title'), max: 30 })}{T('dept', 'Department', { max: 60 })}
    {show('phone') && T('phone', 'Phone', { req: reqF('phone'), max: 16 })}{T('ext', 'Phone extension', { max: 6 })}{T('fax', 'Fax', { max: 15 })}
    {T('cemail', 'Email 1 (the invited e-mail – becomes portal admin)', { req: true, type: 'email' })}{show('email2') && T('email2', 'Email 2 (accounts / remittance advice)', { req: reqF('email2'), type: 'email' })}
    {T('email3', 'Email 3', { type: 'email' })}{T('email4', 'Email 4', { type: 'email' })}
  </div>;
  if (step === 6) body = <><CheckTable checks={cs} />
    {!ro && <ValidateMine save={() => save(6, 6)} />}
    <label className="chk" style={{ marginTop: 12 }}><input type="checkbox" checked={d.decl === true} onChange={e => set('decl')(e.target.checked)} /> I declare that the information is true and correct, and I will inform Dorf Ketal of any change within 15 days.</label>
    {errors.decl && <span className="ferr">{errors.decl}</span>}</>;

  return <>
    {ro ? <div className="head"><div><h1>Registration submitted</h1><p className="sub">Request {v.ref} · <StatusPill s={v.status} label={v.status === 'SUBMITTED' ? 'DK review' : v.statusLabel} /> · Dorf Ketal Finance is reviewing it. You'll get an e-mail if anything needs fixing. The form below is read-only.</p></div></div>
      : <div className="head"><div><h1>Supplier registration</h1><p className="sub">Invited by Dorf Ketal · request {v.ref} · draft saves automatically on every step.</p></div></div>}
    {v.status === 'RETURNED' && v.reviewNote && <div className="note warn" style={{ marginBottom: 14 }}><b>Dorf Ketal asked for a change:</b> {v.reviewNote}</div>}
    <div className="steps">{v.lists.steps.map((s, n) => <button key={s} type="button" aria-current={n === step ? 'step' : 'false'} className={n < step ? 'done' : ''}
      disabled={busy || (!ro && n > Math.max(v.step, step))} onClick={() => n !== step && go(n)}>{n + 1}. {s}</button>)}</div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="card">{ro ? <fieldset disabled className="ro-form" style={{ border: 0, padding: 0, margin: 0 }}>{body}</fieldset> : body}</div>
    {stepChecks.length > 0 && step < 6 && <div className="card"><h3>Checks on this step</h3><div style={{ marginTop: 8 }}><CheckTable checks={stepChecks} /></div></div>}
    {/* v47g (point 2b): the Back / Next / Submit bar stays at the bottom of the screen, with the failed checks or the error in it */}
    <div className="submitbar"><div className={`submitbar-row ${(!ro && step === 6 && fails > 0) || msg?.t === 'err' ? 'stopped' : ''}`}><button className="btn ghost" disabled={step === 0 || busy} onClick={() => go(step - 1)}>Back</button>
      {msg?.t === 'err' ? <span className="bad-text small">{msg.s}</span> : !ro && step === 6 && fails > 0 ? <span className="bad-text small"><b>{fails} check(s) failed</b> – fix them before submitting (see the checks above).</span> : null}
      {step < 6 ? <button className="btn" disabled={busy} onClick={() => go(step + 1)}>Next</button>
        : !ro && <button className="btn" disabled={busy || fails > 0 || d.decl !== true} onClick={submit}>Submit registration</button>}</div></div>
  </>;
}

/** The registered supplier's own details, read only (Mitesh 24-Nov: registration information not visible after registration).
 *  Changes go through the change requests above (bank, GST site) or Dorf Ketal. */
function RegSummary({ v }: { v: View }) {
  const d = v.d ?? {};
  const kv = (k: string, val: React.ReactNode, mono = false) => <div><dt>{k}</dt><dd className={mono ? 'mono' : ''}>{val || '—'}</dd></div>;
  const DOCN: Record<string, string> = { PAN: 'PAN copy', GST: 'GST certificate', GST_DECL: 'GST declaration', CHEQUE: 'Cancelled cheque / bank letter', UDYAM: 'Udyam certificate', MSME_DECL: 'MSME declaration',
    LDC: 'Lower deduction certificate', INCORPORATION: 'Incorporation certificate', TRC: 'Tax residency certificate', QUALITY: 'Quality certificate', FORM10F: 'Form 10F' };
  const st = (c?: string) => c ? `${c} ${v.lists.states[c] ?? ''}` : '';
  return <div className="card"><div className="prow between"><h3>Your registration</h3><span className="small">{v.ref}{v.supplierNumber ? ` · Supplier no. ${v.supplierNumber}` : ''}</span></div>
    <h4 style={{ margin: '12px 0 6px' }}>Company</h4>
    <dl className="kv kv2">{kv('Legal name', d.legalName)}{kv('Trade name', d.trade)}{kv('Constitution', [d.constitution, d.domestic].filter(Boolean).join(' · '))}
      {kv('Business', [d.business, d.goods].filter(Boolean).join(' · '))}{kv(d.domestic === 'Import' ? 'Tax ID' : 'PAN', d.pan, true)}{kv(d.constitution === 'LLP' ? 'LLPIN' : 'CIN', d.cin, true)}
      {kv('Currency', d.currency)}{kv('194Q applicable', d.s194q)}{kv('IEC', d.iec === 'Yes' ? d.iecCode : d.iec)}
      {kv('MSME', d.msme === 'Yes' ? `${d.enterprise ?? ''} · ${d.activity ?? ''} · ${d.udyam ?? ''}` : d.msme === 'No' ? 'Not MSME' : '')}</dl>
    <h4 style={{ margin: '14px 0 6px' }}>GST registrations</h4>
    <div className="wrap"><table className="tbl compact"><thead><tr><th>Type</th><th>GSTIN</th><th>Address</th><th>State</th></tr></thead>
      <tbody>{v.gst.map((g, i) => <tr key={g.id ?? i}><td>{g.regType}</td><td className="mono">{g.gstin ?? '—'}</td>
        <td>{[g.addressLine1, g.addressLine2, g.addressLine3, g.addressLine4, g.city, g.pin].filter(Boolean).join(', ')}</td><td>{st(g.stateCode)}</td></tr>)}</tbody></table></div>
    <h4 style={{ margin: '14px 0 6px' }}>Bank</h4>
    <dl className="kv kv2">{v.bank ? <>{kv('Account', v.bank.masked, true)}{kv('IFSC', d.ifsc, true)}{kv('Bank / branch', [v.bank.bank, v.bank.branch].filter(Boolean).join(' · '))}{kv('Name on account', d.bankName)}</>
      : kv('Account', d.oracleBank ? `${d.oracleBank} (as in Dorf Ketal's records)` : '')}</dl>
    {v.gst.filter(g => g.bank).map((g, i) => <p key={i} className="small">GST site {g.gstin ?? g.city}: paid into {g.bank!.masked} · IFSC {g.bank!.ifsc} · {g.bank!.holder}</p>)}
    <h4 style={{ margin: '14px 0 6px' }}>Contact</h4>
    <dl className="kv kv2">{kv('Name', [d.first, d.middle, d.last].filter(Boolean).join(' '))}{kv('Job title / department', [d.title, d.dept].filter(Boolean).join(' · '))}
      {kv('Phone', d.phone)}{kv('E-mail', d.cemail)}{kv('Other e-mails', [d.email2, d.email3, d.email4].filter(Boolean).join(', '))}</dl>
    <h4 style={{ margin: '14px 0 6px' }}>Documents</h4>
    {v.docs.length ? <div className="wrap"><table className="tbl compact"><tbody>{v.docs.map(x => <tr key={x.id}><td>{DOCN[x.kind] ?? x.kind}</td>
      <td><a href={`/api/suppliers/docs/${x.id}`} target="_blank" rel="noreferrer">{x.file_name}</a></td><td className="small">{x.valid_to ? `valid until ${new Date(x.valid_to).toLocaleDateString('en-IN')}` : ''}</td></tr>)}</tbody></table></div>
      : <p className="hint">No documents on the portal{v.kind === 'EXISTING' ? ' (your details were taken from Dorf Ketal\'s records)' : ''}.</p>}
    <p className="hint" style={{ marginTop: 8 }}>To change the bank account or add a GST registration use the buttons above; for any other change write to Dorf Ketal Accounts Payable.</p>
  </div>;
}

const DOC_NAME: Record<string, string> = { LDC: 'Lower deduction certificate', TRC: 'Tax residency certificate', FORM10F: 'Form 10F', QUALITY: 'Quality certificate', MSME_DECL: 'MSME declaration' };
/** P5: the registered supplier's certificates with a validity, and the upload of a renewed one. */
function ExpiringDocs({ v, reload, setMsg }: { v: View; reload: () => void; setMsg: (m: { t: string; s: string } | null) => void }) {
  const docs = v.docs.filter(d => EXP_KINDS.includes(d.kind));
  const [date, setDate] = useState<Record<string, string>>({});
  if (!docs.length) return null;
  const today = new Date().toISOString().slice(0, 10);
  const soon = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  return <div className="card"><h3>Your certificates with a validity</h3>
    <div className="wrap" style={{ marginTop: 8 }}><table className="tbl compact"><thead><tr><th>Document</th><th>File</th><th>Valid until</th><th /><th>Renewed certificate</th></tr></thead>
      <tbody>{docs.map(d => <tr key={d.id}><td>{DOC_NAME[d.kind] ?? d.kind}</td><td className="small">{d.file_name}</td><td>{d.valid_to ? new Date(d.valid_to).toLocaleDateString('en-IN') : '—'}</td>
        <td>{!d.valid_to ? <Pill k="warn">date missing</Pill> : d.valid_to < today ? <Pill k="bad">expired</Pill> : d.valid_to <= soon ? <Pill k="warn">expires soon</Pill> : <Pill k="ok">valid</Pill>}</td>
        <td><span className="prow" style={{ gap: 6 }}><input type="date" style={{ width: 160 }} value={date[d.kind] ?? ''} onChange={e => setDate({ ...date, [d.kind]: e.target.value })} />
          <Upload label="Upload renewed" onFile={async f => { if (!date[d.kind]) { setMsg({ t: 'err', s: 'Enter the new "valid until" date first' }); return; }
            setMsg(null); try { await api('/api/supplier/docs', { kind: d.kind, validTo: date[d.kind], ...(await fileToUpload(f)) }); setMsg({ t: 'ok', s: `${DOC_NAME[d.kind] ?? d.kind} renewed` }); reload(); }
            catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } }} /></span></td></tr>)}</tbody></table></div></div>;
}

const EXP_KINDS = ['LDC', 'TRC', 'FORM10F', 'QUALITY', 'MSME_DECL'];
function ValidTo({ kind, vt, setVt, cur }: { kind: string; vt: Record<string, string>; setVt: (x: Record<string, string>) => void; cur?: string | null }) {
  return <span className="prow" style={{ gap: 6, marginTop: 4 }}><span className="small">Valid until *</span>
    <input type="date" style={{ width: 170 }} value={vt[kind] ?? cur ?? ''} onChange={e => setVt({ ...vt, [kind]: e.target.value })} />
    <span className="hint">Dorf Ketal reminds you 30 days before it expires.</span></span>;
}

/** City of a GST site: picked from the Oracle city list of the chosen state (HZ_GEOGRAPHIES, view V25; Mitesh 21-Nov).
 *  A state without a list in the portal yet, an import site, or "not in the list" falls back to typing the city. */
function CityPick({ state, value, onChange }: { state: string | null; value: string; onChange: (v: string) => void }) {
  const [list, setList] = useState<LovItem[] | null>(null); const [other, setOther] = useState(false);
  useEffect(() => { setList(null); if (state) loadLov('city', state).then(setList).catch(() => setList([])); }, [state]);
  useEffect(() => { if (list && list.length && value && !list.some(c => c.meaning.toUpperCase() === value.toUpperCase())) setOther(true); }, [list, value]);
  if (!state || !list || !list.length || other) return <>
    <input value={value} maxLength={60} onChange={e => onChange(e.target.value)} placeholder={state && list?.length ? 'Type the city' : undefined} />
    {other && list && list.length > 0 && <button type="button" className="btn sm ghost" style={{ marginTop: 4 }} onClick={() => { setOther(false); onChange(''); }}>Pick from the list instead</button>}</>;
  const items = [...[...new Set(list.map(c => c.meaning))].sort().map(c => ({ value: c, label: c })), { value: '__other', label: 'Not in the list – type the city' }];
  return <Combo items={items} value={value} placeholder={`Type to search ${list.length} cities`} onPick={x => x === '__other' ? (setOther(true), onChange('')) : onChange(x ?? '')} />;
}

// ---------------------------------------------------------------- registered supplier: change requests
function Registered({ v, reload }: { v: View; reload: () => void }) {
  const [open, setOpen] = useState<'bank' | 'site' | null>(null);
  const [msg, setMsg] = useState<{ t: string; s: string } | null>(null); const [busy, setBusy] = useState(false);
  const [b, setB] = useState({ acct: '', acct2: '', ifsc: '', holderName: v.d.legalName ?? '', acctType: 'Current', reason: '' }); const [letter, setLetter] = useState<File | null>(null);
  // v48a point 24 (Decision Log 4.05): bank and branch names from the IFSC, as on the registration page
  const [bi, setBi] = useState<any>(null);
  const lookBank = (code: string) => { if (code.length === 11) api('/api/supplier/ifsc?code=' + code).then(setBi).catch(() => setBi(null)); else setBi(null); };
  const draft = v.status === 'ACTIVE' ? v.gst.find(g => !g.oracleKnown && !g.planned) : undefined;   // a new GST site being entered
  const [g, setG] = useState<Gst>(draft ?? { regType: 'Registered' }); const [gErr, setGErr] = useState<Record<string, string>>({});
  const openBank = v.requests.find(r => r.status === 'OPEN');
  const sendBank = async () => {
    if (!letter) { setMsg({ t: 'err', s: 'Upload the cancelled cheque or bank letter' }); return; }
    setBusy(true); setMsg(null);
    try { await api('/api/supplier/bank-change', { ...b, letter: await fileToUpload(letter) }); setMsg({ t: 'ok', s: 'Request sent. Dorf Ketal will call a known contact to confirm it; your next payment is held until Finance releases it.' }); setOpen(null); reload(); }
    catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } finally { setBusy(false); }
  };
  const saveSite = async (submit: boolean) => {
    setBusy(true); setMsg(null);
    try { const r = await api<any>('/api/supplier/add-site', { gst: [g], submit }); if (submit) { setMsg({ t: 'ok', s: 'Sent to Dorf Ketal for review.' }); setOpen(null); reload(); } else { setG({ ...g, id: r.siteId }); setGErr(r.errors); setMsg({ t: 'ok', s: 'Saved. Upload the certificate and send it when ready; it stays under Registration as "Saved, not sent yet".' }); reload(); } }
    catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } finally { setBusy(false); }
  };
  const doc = v.docs.find(x => g.id && x.ref_id === g.id && ['GST', 'GST_DECL'].includes(x.kind));
  return <>
    <div className="head"><div><h1>Registration</h1><p className="sub">You are registered. Changes to name, PAN, GSTIN or bank go through the same checks and Finance approval. A bank change also triggers penny-drop, a callback and a hold on your next payment.</p></div></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {v.changeKind && <div className="note" style={{ marginBottom: 14 }}>{v.changeKind === 'ADD_SITE' ? 'Your new GST site' : 'A new Dorf Ketal unit'} is with Dorf Ketal: <StatusPill s={v.status} label={v.statusLabel} /></div>}
    <div className="card prow between"><span>Request a change to your registered details</span><div className="prow">
      <button className="btn ghost" disabled={!!openBank || v.status !== 'ACTIVE' && !v.changeKind} onClick={() => setOpen(open === 'bank' ? null : 'bank')}>Change bank account</button>
      <button className="btn ghost" disabled={v.status !== 'ACTIVE'} onClick={() => setOpen(open === 'site' ? null : 'site')}>Add a GST site</button></div></div>
    {open === 'bank' && <div className="card"><h3>Change bank account</h3><p className="hint">For every Dorf Ketal unit you supply. The account must be in your company's own name.</p>
      <div className="form" style={{ marginTop: 10 }}>
        <Field label="New account number" req><input inputMode="numeric" autoComplete="off" value={b.acct} onChange={e => setB({ ...b, acct: e.target.value.replace(/\s/g, '') })} /></Field>
        <Field label="Confirm account number" req err={b.acct2 && b.acct !== b.acct2 ? 'Account numbers do not match' : undefined}><input inputMode="numeric" autoComplete="off" value={b.acct2} onChange={e => setB({ ...b, acct2: e.target.value.replace(/\s/g, '') })} /></Field>
        <Field label="IFSC" req><input maxLength={11} value={b.ifsc} onChange={e => { const x = e.target.value.toUpperCase(); setB({ ...b, ifsc: x }); lookBank(x); }} /></Field>
        <Field label={<>Bank name <span className="hint">from IFSC</span></>}><input readOnly className="ro" value={bi?.bank ?? ''} /></Field>
        <Field label={<>Branch <span className="hint">from IFSC</span></>}><input readOnly className="ro" value={bi?.branch ?? ''} /></Field>
        {bi && <div className="f full hint">{bi.known ? <Pill k="ok">Bank branch found</Pill> : bi.message ? <Pill k={bi.known === false ? 'bad' : ''}>{bi.message}</Pill> : null}</div>}
        <Field label="Name on bank account" req><input value={b.holderName} onChange={e => setB({ ...b, holderName: e.target.value })} /></Field>
        <Field label="Account type"><Select value={b.acctType} placeholder={null} onChange={x => setB({ ...b, acctType: x })} options={v.lists.acctTypes} /></Field>
        <Field label="Reason for the change" req><input value={b.reason} onChange={e => setB({ ...b, reason: e.target.value })} /></Field>
        <Field label="Cancelled cheque or bank letter of the new account" req full><Upload label="Choose file" file={letter?.name} onFile={f => setLetter(f)} /></Field>
        <div className="f full prow"><button className="btn" disabled={busy} onClick={sendBank}>Send request</button><button className="btn ghost" onClick={() => setOpen(null)}>Cancel</button></div></div></div>}
    {open === 'site' && <div className="card"><h3>Add a GST site</h3><p className="hint">One row per state registration; it becomes a supplier site in every Dorf Ketal unit you supply ({v.ous.join(', ')}). Dorf Ketal reviews it before it is used.</p>
      <div className="form" style={{ marginTop: 10 }}>
        <Field label="Registration type" req><Select value={g.regType} placeholder={null} onChange={x => setG({ ...g, regType: x })} options={v.lists.regTypes.filter(x => x !== 'Importer')} /></Field>
        <Field label="GSTIN" req={g.regType !== 'Unregistered'} err={gErr['new.gstin']}><input maxLength={15} disabled={g.regType === 'Unregistered'} value={g.gstin ?? ''} onChange={e => setG({ ...g, gstin: e.target.value.toUpperCase() })} /></Field>
        <Field label="Address line 1 (room / building)" req err={gErr['new.addressLine1']}><input value={g.addressLine1 ?? ''} onChange={e => setG({ ...g, addressLine1: e.target.value })} /></Field>
        <Field label="Address line 2 (landmark / street)"><input value={g.addressLine2 ?? ''} onChange={e => setG({ ...g, addressLine2: e.target.value })} /></Field>
        <Field label="State" req err={gErr['new.stateCode']}><Select value={g.stateCode} onChange={x => setG({ ...g, stateCode: x, city: x !== g.stateCode ? '' : g.city })} options={Object.entries(v.lists.states).map(([k, s]) => ({ value: k, label: `${k} ${s}` }))} /></Field>
        <Field label="City" req err={gErr['new.city']}><CityPick state={g.stateCode ?? null} value={g.city ?? ''} onChange={x => setG({ ...g, city: x })} /></Field>
        <Field label="PIN code" req err={gErr['new.pin']}><input maxLength={6} value={g.pin ?? ''} onChange={e => setG({ ...g, pin: e.target.value })} /></Field>
        <Field label={g.regType === 'Unregistered' ? 'GST non-registration declaration' : 'GST registration certificate'} req err={gErr['new.doc']} full>
          {g.id ? <Upload label="Upload" file={doc?.file_name} docId={doc?.id} onFile={async f => { setMsg(null); try { await api('/api/supplier/docs', { kind: g.regType === 'Unregistered' ? 'GST_DECL' : 'GST', refId: g.id, ...(await fileToUpload(f)) }); setMsg({ t: 'ok', s: `${f.name} uploaded` }); reload(); } catch (e) { setMsg({ t: 'err', s: (e as Error).message }); } }} />
            : <span className="hint">Save the site first, then upload.</span>}</Field>
        <div className="f full prow"><button className="btn ghost" disabled={busy} onClick={() => saveSite(false)}>Save</button>
          <button className="btn" disabled={busy || !g.id} onClick={() => saveSite(true)}>Send to Dorf Ketal</button><button className="btn ghost" onClick={() => setOpen(null)}>Cancel</button></div></div></div>}
    {draft && open !== 'site' && <div className="card"><div className="prow between"><div><h3>Saved, not sent yet</h3>
      <p className="hint">New GST site {draft.gstin ?? 'URD'} · {draft.city ?? ''} {draft.stateCode ? v.lists.states[draft.stateCode] ?? '' : ''} · certificate {v.docs.some(x => x.ref_id === draft.id && ['GST', 'GST_DECL'].includes(x.kind)) ? 'uploaded' : 'not uploaded'}</p></div>
      <button className="btn" onClick={() => { setG(draft); setOpen('site'); }}>Continue</button></div></div>}
    <RegSummary v={v} />
    <ExpiringDocs v={v} reload={reload} setMsg={setMsg} />
    {v.sites.length > 0 && <div className="card"><h3>Your sites with Dorf Ketal</h3><div style={{ marginTop: 8 }}><OracleSites sites={v.sites} /></div></div>}
    {v.requests.length > 0 && <div className="card"><h3>Bank change requests</h3><div className="wrap" style={{ marginTop: 8 }}><table className="tbl"><thead><tr><th>Request</th><th>Date</th><th>New account</th><th>Status</th></tr></thead>
      <tbody>{v.requests.map(r => <tr key={r.ref}><td className="mono">{r.ref}</td><td>{new Date(r.requested_at).toLocaleDateString('en-IN')}</td><td className="mono">XXXXXX{r.account_last4} · {r.ifsc}</td>
        <td><Pill k={r.status === 'DONE' ? 'ok' : r.status === 'REJECTED' ? 'bad' : 'warn'}>{r.status === 'OPEN' ? (r.hold_status === 'HELD' ? 'Changed; first payment held' : 'With Dorf Ketal') : r.status === 'DONE' ? 'Completed' : 'Not accepted'}</Pill></td></tr>)}</tbody></table></div></div>}
  </>;
}

/** v48d (Decision Log 4.21 point 4, Mitesh 14-Dec): "Validate my details" – the supplier runs the online GSTIN / PAN / MSME /
 *  bank checks on what it saved and sees the result before submitting; at most maxTries (2), then only Submit is left. */
function ValidateMine({ save }: { save: () => Promise<unknown> }) {
  const [v, setV] = useState<any>(null); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  useEffect(() => { api('/api/supplier/validate').then(setV).catch(() => setV(null)); }, []);
  if (!v) return null;
  const run = async () => {
    setBusy(true); setErr('');
    try { await save(); setV(await api('/api/supplier/validate', {})); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const ST: Record<string, [string, string]> = { PASS: ['ok', 'Matches'], FAIL: ['bad', 'Does not match'], ERROR: ['warn', 'Could not check'], NOT_CHECKED: ['', 'Not validated yet'] };
  return <div className="card" style={{ marginTop: 12 }} role="region" aria-label="Validate my details">
    <div className="sec-title"><h3>Validate my details</h3>
      {v.connected && <Pill k={v.left ? 'info' : ''}>{v.left ? `${v.left} of ${v.maxTries} validation(s) left` : 'No validation left'}</Pill>}</div>
    {!v.connected ? <p className="small hint">Online validation of GSTIN, PAN, MSME and bank account is not connected yet. Dorf Ketal checks these details after you submit.</p>
      : <><p className="small">Check your GSTIN, PAN, MSME registration and bank account online before you submit and see what the registries return. You can do this at most {v.maxTries} time(s); a detail you have not changed is not checked again. After that, submit – Dorf Ketal checks the details again.</p>
        <table className="tbl compact" style={{ marginTop: 6 }}><thead><tr><th>Detail</th><th>Value</th><th>Result</th><th>What was found</th></tr></thead>
          <tbody>{v.items.map((i: any, n: number) => <tr key={n}><td>{i.label}</td><td className="mono small">{i.subject}</td>
            <td><Pill k={ST[i.status]?.[0] ?? ''}>{ST[i.status]?.[1] ?? i.status}</Pill></td>
            <td className="small">{i.message ?? '—'}{i.details && Object.keys(i.details).length > 0 && <div className="hint">{Object.entries(i.details).map(([k, x]) => `${k}: ${x ?? '—'}`).join(' · ')}</div>}</td></tr>)}</tbody></table>
        <div className="prow" style={{ gap: 8, marginTop: 8 }}>
          <button type="button" className="btn ghost" disabled={busy || !v.left} onClick={run}>{busy ? 'Validating…' : v.left ? 'Validate my details' : 'Validation used – please submit'}</button>
          {err && <span className="bad-text small">{err}</span>}</div></>}
  </div>;
}
