// v46f (Mitesh 30-Nov 23:44 "finalized"): version at the bottom right, About page, one-time "what changed" note, TEST / UAT label.
import { useEffect, useState } from 'react';
import { api } from '../api';

export type About = { version: string; buildTime: string | null; envLabel: string | null; date?: string; notes?: string[]; startedAt?: string;
  migration?: { name: string; applied_at: string } | null; seen?: string | null; showNote?: boolean; oracle?: any; testMailbox?: boolean };

const ist = (d: string) => new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '');

// v48e (Decision Log 4.23): read again each time About is opened (refresh > 0), so a new Oracle check shows without reloading the page
export function useAbout(signedIn: boolean, refresh = 0) {
  const [a, setA] = useState<About | null>(null);
  useEffect(() => { fetch('/api/about', { credentials: 'same-origin' }).then(r => r.ok ? r.json() : null).then(setA).catch(() => setA(null)); }, [signedIn, refresh]);
  return [a, setA] as const;
}

/** Bottom right of every page (sign-in page too). Click = About page when signed in. */
export function VersionLine({ a, onOpen }: { a: About | null; onOpen?: () => void }) {
  if (!a) return null;
  const text = `DK AP Portal ${a.version}${a.buildTime ? ` · built ${ist(a.buildTime)} IST` : ''}`;
  // v47i (3.78 point 2): signed in, the version sits at the bottom of the left menu rail, never over the page (Submit bar)
  return onOpen ? <button className="verline side-ver" onClick={onOpen} title={`${text} – About the portal`}>
      <span>AP Portal</span><b>{a.version}</b>{a.buildTime && <span>{ist(a.buildTime)}</span>}</button>
    : <span className="verline">{text}</span>;
}

/** TEST / UAT label in the top bar (setting portal_display.envLabel; empty on production). */
export function EnvLabel({ a }: { a: About | null }) {
  return a?.envLabel ? <span className="envlabel" title="This is not the production portal">{a.envLabel}</span> : null;
}

/** Shown once per user after a new version is installed. */
export function UpdateNote({ a, onClose }: { a: About | null; onClose: () => void }) {
  const notes = (a as any)?.newNotes ?? a?.notes ?? [];   // v47i (3.78 point 1): only the versions since the note was last closed
  if (!a?.showNote || !notes.length) return null;
  const close = () => { api('/api/about/seen', {}).catch(() => {}); onClose(); };
  return <div className="msg ok updnote"><div className="prow between"><b>Portal updated to {a.version} – what changed</b><button className="btn sm ghost" onClick={close}>Close</button></div>
    <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{notes.map((n: string, i: number) => <li key={i}>{n}</li>)}</ul>
    <div className="small hint" style={{ marginTop: 4 }}>Earlier versions: My account › About the portal.</div></div>;
}

export function AboutPage({ a }: { a: About | null }) {
  if (!a) return null;
  const o = a.oracle;
  const kv = (k: string, v: React.ReactNode) => <div><dt>{k}</dt><dd>{v ?? '—'}</dd></div>;
  return <>
    <h1>About the portal</h1>
    <div className="card"><dl className="kv kv2">
      {kv('Portal version', <b>{a.version}</b>)}{kv('Released', a.date ? new Date(a.date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : null)}
      {kv('Built', a.buildTime ? `${ist(a.buildTime)} IST` : null)}{kv('Server started', a.startedAt ? `${ist(a.startedAt)} IST` : null)}
      {kv('Database update level', a.migration ? `${a.migration.name.replace(/\.sql$/, '')} (${ist(a.migration.applied_at)} IST)` : null)}
      {kv('Environment', a.envLabel || 'Production')}
      {o?.configured && <>{kv('Oracle package XXDK_AP_PORTAL_PKG', <>{o.pkg ?? o.pkgNote ?? '—'} {o.pkgOld ? <span className="pill bad">needs {o.needs.pkg}</span> : <span className="pill ok">OK</span>}</>)}
        {kv('Oracle views', <>{o.views ? `v${o.views}` : 'no version comment yet'} {o.viewsOld ? <span className="pill bad">needs v{o.needs.views}</span> : <span className="pill ok">OK</span>}</>)}</>}
    </dl></div>
    {a.notes?.length ? <div className="card" style={{ marginTop: 12 }}><h3>What changed in {a.version}</h3><ul>{a.notes.map((n, i) => <li key={i}>{n}</li>)}</ul></div> : null}
    <p className="hint small" style={{ marginTop: 10 }}>The release log (version, date, installed by, change reference, UAT sign-off) starts at go-live.</p>
  </>;
}

/** v47 (Decision Log 3.47 points 1 and 2): About as a pop-up over the page (unsaved work stays as it is). */
export function AboutModal({ a, onClose }: { a: About | null; onClose: () => void }) {
  return <div className="modal-bg" role="dialog" aria-modal="true" aria-label="About the portal" onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
    <div className="modal about"><div className="prow between"><span /><button className="btn sm ghost" autoFocus onClick={onClose} aria-label="Close">✕ Close</button></div>
      <AboutPage a={a} /></div></div>;
}
