import { useEffect, useRef, useState } from 'react';
import { api, fmt } from '../api';

type Mail = { id: number; to_address: string; subject: string; body: string; created_at: string };

/** v48j (Decision Log 5.99zzzv): Administration › Test mailbox (UAT). Admins only; never in PROD. The mails the portal kept instead
 *  of sending (addresses not on mail_allow_to) – login codes and set-password links for the test logins. */
export function TestMailbox() {
  const [rows, setRows] = useState<Mail[]>([]); const [keep, setKeep] = useState(7); const [err, setErr] = useState(''); const [to, setTo] = useState('');
  const first = useRef(true);
  const load = () => api<{ keepDays: number; rows: Mail[] }>(`/api/test-mailbox?to=${encodeURIComponent(to)}${first.current ? '&open=1' : ''}`)
    .then(r => { first.current = false; setRows(r.rows); setKeep(r.keepDays); setErr(''); }).catch(e => setErr(e.message));
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [to]);
  const linkify = (t: string) => t.split(/(https?:\/\/\S+)/g).map((p, i) => /^https?:/.test(p) ? <a key={i} href={p} target="_blank" rel="noreferrer">{p}</a> : p);
  return <>
    <h1>Test mailbox (UAT)</h1>
    <div className="msg warn">UAT only. Mails to addresses that are not on <b>mail_allow_to</b> are kept here and are <b>not sent</b>. Login codes and set-password links are wiped after {keep} days, or at once when the test mailbox is switched off. Opening this page is recorded in the audit trail. Open a set-password link in another (private) browser window so your own session stays signed in.</div>
    <p className="sub">Refreshes every 3 seconds. Newest first, last 100.</p>
    <label>Filter by receiver <input value={to} onChange={e => setTo(e.target.value)} placeholder="part of an e-mail address" style={{ maxWidth: 320 }} /></label>
    {err && <div className="msg err">{err}</div>}
    {!err && !rows.length && <p className="sub">Nothing kept yet.</p>}
    {rows.map(m => <div key={m.id} className="card" style={{ marginBottom: 10 }}>
      <div className="small">{fmt(m.created_at)} · to <b>{m.to_address}</b></div>
      <div style={{ fontWeight: 600, margin: '4px 0 6px' }}>{m.subject}</div>
      <div style={{ whiteSpace: 'pre-wrap', fontSize: 14 }}>{linkify(m.body)}</div>
    </div>)}
  </>;
}
