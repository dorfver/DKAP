// v48c1 (Decision Log 4.20, Mitesh 14-Dec 14:18 "it will show the portal pulled data instead of live data"): screens always read the
// portal's copy of Oracle data; when that copy falls behind (Oracle not answering, server was off), every Dorf Ketal user sees how old it is.
import { useEffect, useState } from 'react';
import { api } from '../api';

type Age = { minutes: number | null; asOf: string | null; warnAfter: number; enabled: boolean };
const ago = (m: number) => m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 1440)} day(s)`;
const fmt = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }).replace(',', '');

export function OracleCopyBanner({ staff }: { staff: boolean }) {
  const [a, setA] = useState<Age | null>(null);
  useEffect(() => {
    if (!staff) return;
    let live = true;
    const load = () => api<Age>('/api/oracle/copy-age').then(x => { if (live) setA(x); }).catch(() => undefined);
    load();
    const t = setInterval(load, 300_000);
    return () => { live = false; clearInterval(t); };
  }, [staff]);
  if (!a || !a.enabled || a.minutes == null || !a.asOf || a.minutes < a.warnAfter) return null;
  return <div className="msg warn" role="status" style={{ margin: '0 0 12px' }}>
    Oracle data on the portal is as of <b>{fmt(a.asOf)} IST</b> ({ago(a.minutes)} ago): Oracle is not answering, or the copy is catching up.
    Screens show this copy; steps that go to Oracle (send to Oracle, supplier creation) may fail until it is current again.
  </div>;
}
