import { useEffect, useState } from 'react';
import { api, fmt } from '../api';

type Mail = { id: number; to_address: string; subject: string; body: string; created_at: string };

/** Local test version only: the e-mails the portal would have sent. */
export function DevMail() {
  const [rows, setRows] = useState<Mail[]>([]); const [err, setErr] = useState('');
  const load = () => api<Mail[]>('/api/dev/mail').then(setRows).catch(e => setErr(e.message));
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, []);
  const linkify = (t: string) => t.split(/(https?:\/\/\S+)/g).map((p, i) => /^https?:/.test(p) ? <a key={i} href={p}>{p}</a> : p);
  return <main style={{ maxWidth: 900, margin: '0 auto' }}>
    <div className="msg warn">Test mailbox – local test version only. On UAT and PROD these e-mails go to the real inbox and this page does not exist.</div>
    <h1>Test mailbox</h1><p className="sub">Refreshes every 3 seconds. Newest first. <a href="/">Go to sign-in</a></p>
    {err && <div className="msg err">{err === 'Not found' ? 'This page is only available in the local test version.' : err}</div>}
    {rows.map(m => <div key={m.id} className="card" style={{ marginBottom: 10 }}>
      <div className="small">{fmt(m.created_at)} · to <b>{m.to_address}</b></div>
      <div style={{ fontWeight: 600, margin: '4px 0 6px' }}>{m.subject}</div>
      <div style={{ whiteSpace: 'pre-wrap', fontSize: 14 }}>{linkify(m.body)}</div>
    </div>)}
  </main>;
}
