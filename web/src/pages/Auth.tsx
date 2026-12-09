import { useEffect, useState } from 'react';
import { api } from '../api';

const RULES = 'At least 12 characters, three of: lower case, upper case, digit, symbol; not your user ID; not one of your last 5 passwords.';

/** v44a login page (Option C, Mitesh 26-Nov): full-colour DK green to grey, the logo on a white plate, the sign-in card at the
 *  right a little above the bottom, milex ("our brand") at the foot of the card. Brand files from Marketing only; no website images. */
function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  useEffect(() => { document.documentElement.dataset.theme = 'green'; }, []);
  return <div className="login">
    <div className="login-tri" aria-hidden="true" />
    <div className="login-logo"><img src="/brand/dorf-ketal.png" alt="Dorf Ketal" /></div>
    <div className="login-hero"><div className="login-tag">Accounts payable</div><h1>Dorf Ketal<br />Supplier Portal</h1>
      <p>One place for supplier registration, invoices and payments.</p></div>
    <div className="login-card"><h2>{title}</h2>{children}
      <div className="login-brand"><span>Our brand</span><img src="/brand/milex.png" alt="milex" /></div></div>
    <div className="login-foot">© {new Date().getFullYear()} Dorf-Ketal Chemicals India Limited</div>
  </div>;
}

function DevMailLink() {
  const [on, setOn] = useState(false);
  useEffect(() => { fetch('/api/dev/mail').then(r => setOn(r.ok)).catch(() => {}); }, []);
  return on ? <div className="msg info" style={{ marginTop: 14 }}>Local test version: login codes and links are in the <a href="/dev/mail" target="_blank">test mailbox</a>.</div> : null;
}

export function Login({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<'pw' | 'code' | 'forgot'>('pw');
  const [loginId, setLoginId] = useState(''); const [pw, setPw] = useState(''); const [code, setCode] = useState('');
  const [ch, setCh] = useState<{ challengeId: string; sentTo: string } | null>(null);
  const [err, setErr] = useState(''); const [info, setInfo] = useState(''); const [busy, setBusy] = useState(false);
  const run = async (f: () => Promise<void>) => { setErr(''); setBusy(true); try { await f(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };

  if (step === 'forgot') return <Shell title="Forgot password">
    <form onSubmit={e => { e.preventDefault(); run(async () => { const r = await api('/api/auth/forgot', { loginId }); setInfo(r.message); }); }}>
      <label>User ID (your e-mail)</label><input value={loginId} onChange={e => setLoginId(e.target.value)} autoFocus />
      {err && <div className="msg err">{err}</div>}{info && <div className="msg ok">{info}</div>}
      <div className="row"><button type="button" className="btn ghost" onClick={() => { setStep('pw'); setInfo(''); }}>Back</button>
        <button className="btn" disabled={busy || !loginId}>Send reset link</button></div>
    </form></Shell>;

  if (step === 'code' && ch) return <Shell title="Enter your login code">
    <p className="sub">We have e-mailed a 6-digit code to {ch.sentTo}. It is valid for 10 minutes.</p><DevMailLink />
    <form onSubmit={e => { e.preventDefault(); run(async () => { await api('/api/auth/verify', { challengeId: ch.challengeId, code }); onDone(); }); }}>
      <label>Login code</label>
      <input value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" autoFocus className="mono" />
      {err && <div className="msg err">{err}</div>}
      <div className="row"><button type="button" className="btn ghost" onClick={() => { setStep('pw'); setCode(''); setErr(''); }}>Start again</button>
        <button className="btn" disabled={busy || code.length !== 6}>Sign in</button></div>
    </form></Shell>;

  return <Shell title="Sign in">
    <form onSubmit={e => { e.preventDefault(); run(async () => { setCh(await api('/api/auth/login', { loginId, password: pw })); setPw(''); setStep('code'); }); }}>
      <label>User ID (your e-mail)</label><input value={loginId} onChange={e => setLoginId(e.target.value)} autoComplete="username" autoFocus />
      <label>Password</label><input type="password" value={pw} onChange={e => setPw(e.target.value)} autoComplete="current-password" />
      {err && <div className="msg err">{err}</div>}
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <button type="button" className="btn ghost" onClick={() => { setStep('forgot'); setErr(''); }}>Forgot password?</button>
        <button className="btn" disabled={busy || !loginId || !pw}>Continue</button></div>
    </form>
    <DevMailLink />
    <p className="small" style={{ marginTop: 16 }}>Suppliers and Dorf Ketal staff use the user ID and password set up for this portal. A login code is e-mailed every time you sign in...</p>
  </Shell>;
}

function NewPassword({ onSubmit, current }: { onSubmit: (pw: string, cur?: string) => Promise<void>; current?: boolean }) {
  const [cur, setCur] = useState(''); const [a, setA] = useState(''); const [b, setB] = useState('');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  return <form onSubmit={async e => {
    e.preventDefault(); setErr('');
    if (a !== b) return setErr('The two passwords do not match');
    setBusy(true); try { await onSubmit(a, cur); } catch (x) { setErr((x as Error).message); } finally { setBusy(false); }
  }}>
    {current && <><label>Current password</label><input type="password" value={cur} onChange={e => setCur(e.target.value)} autoComplete="current-password" /></>}
    <label>New password</label><input type="password" value={a} onChange={e => setA(e.target.value)} autoComplete="new-password" />
    <label>New password again</label><input type="password" value={b} onChange={e => setB(e.target.value)} autoComplete="new-password" />
    <p className="small">{RULES}</p>
    {err && <div className="msg err">{err}</div>}
    <div className="row"><button className="btn" disabled={busy || !a || !b || (current && !cur)}>Save password</button></div>
  </form>;
}

export function SetPassword() {
  const token = new URLSearchParams(location.search).get('token') ?? '';
  const [done, setDone] = useState(false);
  // v44 (item 1): an invited supplier first enters the code e-mailed to the invited address
  const [gate, setGate] = useState<{ needed: boolean; sentTo?: string } | null>(null); const [code, setCode] = useState(''); const [err, setErr] = useState('');
  const send = () => { setErr(''); api<any>('/api/auth/invite-code', { token }).then(setGate).catch(e => { setErr(e.message); setGate({ needed: false }); }); };
  useEffect(() => { send(); }, []);
  if (!gate) return <Shell title="Set your password"><p className="small">One moment…</p></Shell>;
  return <Shell title={gate.needed ? 'Open your supplier registration' : 'Set your password'}>
    {done ? <><div className="msg ok">Password saved. You can now sign in.</div><div className="row"><a className="btn" href="/">Sign in</a></div></>
      : <>{err && <div className="msg err">{err}</div>}
        {gate.needed && <><p className="small">For your security we sent a 6-digit code to <b>{gate.sentTo}</b>, the address Dorf Ketal invited. Enter it with your new password.</p>
          <div className="fld"><label>Code from the e-mail</label><input inputMode="numeric" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} /></div>
          <p className="small"><button className="btn ghost sm" type="button" onClick={send}>Send a new code</button></p></>}
        <NewPassword onSubmit={async pw => { await api('/api/auth/set-password', { token, password: pw, ...(gate.needed ? { code } : {}) }); history.replaceState(null, '', '/set-password'); setDone(true); }} /></>}
  </Shell>;
}

export function ChangePassword({ forced, onDone }: { forced?: boolean; onDone: () => void }) {
  const [ok, setOk] = useState(false);
  const body = ok ? <div className="msg ok">Password changed. Your other sessions have been signed out.</div>
    : <NewPassword current onSubmit={async (pw, cur) => { await api('/api/auth/change-password', { current: cur, password: pw }); setOk(true); onDone(); }} />;
  if (forced) return <Shell title="Change your password"><div className="msg warn">Your password is more than 90 days old. Please set a new one.</div>{body}</Shell>;
  return <><h1>Change password</h1><p className="sub">Signed-in sessions on other devices end when you change it.</p><div className="card" style={{ maxWidth: 460 }}>{body}</div></>;
}
