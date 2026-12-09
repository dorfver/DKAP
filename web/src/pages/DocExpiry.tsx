import { DataTable } from '../components/DataTable';
// P5 company document expiry (Mitesh 24-Nov): supplier certificates with a validity that expire soon or have expired.
import { useEffect, useState } from 'react';
import { api, has, type Me } from '../api';
import { Pill, fmtD } from '../components/Ui';

const NAME: Record<string, string> = { LDC: 'Lower deduction certificate', TRC: 'Tax residency certificate', FORM10F: 'Form 10F', QUALITY: 'Quality certificate', MSME_DECL: 'MSME declaration', UDYAM: 'Udyam certificate' };

export function DocExpiry({ me, openCase }: { me: Me; openCase?: (id: number) => void }) {
  const [days, setDays] = useState(60); const [rows, setRows] = useState<any[] | null>(null); const [msg, setMsg] = useState<{ t: string; s: string } | null>(null);
  const [edit, setEdit] = useState<Record<number, string>>({});
  const load = () => api<any[]>(`/api/doc-expiry?days=${days}`).then(setRows).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, [days]);
  const fin = has(me, 'AP_FINANCE');
  return <>
    <div className="head"><div><h1>Document expiry</h1><p className="sub">Supplier certificates with a validity (lower deduction certificate, TRC, Form 10F, quality certificate, MSME declaration).
      The supplier and AP Finance get an e-mail 30 days before (setting doc_expiry_alert_days) and on expiry; the supplier uploads the renewed one under Registration.</p></div></div>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="toolbar">{[30, 60, 90, 365].map(d => <button key={d} className={`btn sm ${days === d ? '' : 'ghost'}`} onClick={() => setDays(d)}>Next {d} days</button>)}</div>
    {rows && <DataTable id="docexp" title="Document expiry" rows={rows} sticky={2} empty={`No document expires in the next ${days} days.`} cols={[
      { key: 'daysLeft', label: 'Status', value: r => r.daysLeft, render: r => r.daysLeft < 0 ? <Pill k="bad">expired {-r.daysLeft} days ago</Pill> : <Pill k={r.daysLeft <= 30 ? 'warn' : ''}>{r.daysLeft} days left</Pill> },
      { key: 'legal_name', label: 'Supplier', value: r => `${r.legal_name} ${r.supplier_number ?? r.portal_ref ?? ''}`, render: r => <>{openCase ? <a href="#" onClick={e => { e.preventDefault(); openCase(r.caseId); }}>{r.legal_name}</a> : r.legal_name}<div className="small">{r.supplier_number ?? r.portal_ref} · {r.contact_email}</div></> },
      { key: 'kind', label: 'Document', value: r => NAME[r.kind] ?? r.kind, render: r => <>{NAME[r.kind] ?? r.kind}<div className="small">{r.file_name}</div></> },
      { key: 'valid_to', label: 'Valid until', date: true },
      { key: 'alerted', label: 'Alert sent', value: r => r.alerted === 'EXPIRED' ? 'On expiry' : r.alerted === 'SOON' ? 'Before expiry' : '' },
      ...(fin ? [{ key: 'fix', label: 'Correct the date', noFilter: true, value: () => '', render: (r: any) => <span className="nw"><input type="date" style={{ width: 150 }} value={edit[r.id] ?? r.valid_to} onChange={e => setEdit({ ...edit, [r.id]: e.target.value })} />{' '}
          <button className="btn sm ghost" disabled={!edit[r.id] || edit[r.id] === r.valid_to} onClick={() => api(`/api/suppliers/docs/${r.id}/valid-to`, { validTo: edit[r.id] }, 'PUT')
            .then(() => { setMsg({ t: 'ok', s: 'Date corrected' }); load(); }).catch(e => setMsg({ t: 'err', s: e.message }))}>Save</button></span> }] : [])]} />}
  </>;
}
