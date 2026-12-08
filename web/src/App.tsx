import { DirectTax } from './pages/DirectTax';
import { DocExpiry } from './pages/DocExpiry';
import { installDirtyTracking, isDirty, setDirty, LeaveDialog } from './components/Dirty';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, has, type Me } from './api';
import { ChangePassword, Login, SetPassword } from './pages/Auth';
import { DevMail } from './pages/DevMail';
import { Users } from './pages/Users';
import { Approvals, Audit } from './pages/Approvals';
import { MASTERS, Masters } from './pages/Masters';
import { DocChecklist } from './pages/DocChecklist';
import { Recurring } from './pages/Recurring';
import { roleName } from './pages/Users';
import { OracleSync } from './pages/Oracle';
import { VendorInvite } from './pages/VendorInvite';
import { VendorOnboarding } from './pages/VendorOnboarding';
import { BankChanges, OnboardingFields, Sanctions } from './pages/VendorAdmin';
import { MasterData } from './pages/MasterData';
import { SupplierHome, SupplierRegistration } from './pages/SupplierPortal';
import { AccountingPending, BillById, Bills, MyInvoices, UploadInvoices } from './pages/Invoices';
import { AiService, IndexerQueue } from './pages/Indexer';
import { AgreementChase, Agreements } from './pages/Agreements';
import { AdvanceLedger, AdvanceRequests, CompanyDocuments, LdMemos, MyAdvances, NewAdvance, OutOfOffice, Provision, QuestionsToMe, SupplierAdvances, SupplierPayments } from './pages/NonPO';

type Page = { id: string; label: string; group: string; roles: string[] };
const PAGES: Page[] = [
  { id: 'home', label: 'Home', group: '', roles: [] },
  // Vendor menu as in the prototype (Finance): Invite supplier, Vendor onboarding, Onboarding fields, Sanction screening, Bank change requests
  { id: 'invite', label: 'Invite supplier', group: 'Vendor', roles: ['AP_FINANCE'] },
  { id: 'onboarding', label: 'Vendor onboarding', group: 'Vendor', roles: ['AP_FINANCE'] },
  { id: 'obfields', label: 'Onboarding fields', group: 'Vendor', roles: ['AP_FINANCE'] },
  { id: 'sanctions', label: 'Sanction screening', group: 'Vendor', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'bankchg', label: 'Bank change requests', group: 'Vendor', roles: ['AP_FINANCE'] },
  { id: 'docexp', label: 'Document expiry', group: 'Vendor', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'mdready', label: 'Ready for Oracle', group: 'Master data', roles: ['MASTER_DATA'] },
  { id: 'mddone', label: 'Created / linked', group: 'Master data', roles: ['MASTER_DATA'] },
  { id: 'registration', label: 'Registration', group: 'Supplier', roles: ['SUPPLIER'] },
  // Release 3, option A: non-PO invoices (prototype vupload / vinv, inbox / done, apq / allinv)
  { id: 'vupload', label: 'Submit invoice', group: 'Invoices', roles: ['SUPPLIER'] },
  { id: 'vinv', label: 'My invoices', group: 'Invoices', roles: ['SUPPLIER'] },
  { id: 'vpay', label: 'Payments & status', group: 'Invoices', roles: ['SUPPLIER'] },
  { id: 'vadv', label: 'My advances', group: 'Invoices', roles: ['SUPPLIER'] },
  { id: 'vdocs', label: 'Company documents', group: 'Supplier', roles: ['SUPPLIER'] },
  { id: 'inbox', label: 'My approvals', group: 'Approvals', roles: ['APPROVER', 'REQUESTER'] },
  { id: 'done', label: 'Approved by me', group: 'Approvals', roles: ['APPROVER', 'REQUESTER'] },
  { id: 'askme', label: 'Questions to me', group: 'Approvals', roles: ['APPROVER', 'REQUESTER', 'AP_FINANCE', 'CFO'] },
  { id: 'ooo', label: 'Out of office', group: 'Approvals', roles: ['APPROVER', 'REQUESTER', 'AP_FINANCE'] },
  { id: 'advnew', label: 'New advance request', group: 'Advances', roles: ['REQUESTER'] },
  { id: 'advmine', label: 'My advance requests', group: 'Advances', roles: ['REQUESTER'] },
  { id: 'advreq', label: 'Advance requests', group: 'Advances', roles: ['AP_FINANCE'] },
  { id: 'advled', label: 'Advance ledger & ageing', group: 'Advances', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'indexq', label: 'Indexer queue', group: 'Intake', roles: ['INDEXER', 'AP_FINANCE'] },
  { id: 'apq', label: 'AP review queue', group: 'Invoices', roles: ['AP_FINANCE'] },
  { id: 'acctq', label: 'Accounting pending', group: 'Invoices', roles: ['AP_FINANCE'] },
  { id: 'allinv', label: 'Bills', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'agr', label: 'Agreements & rate contracts', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'agrchase', label: 'Bills not received', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'dtax', label: 'Direct Tax review', group: 'Invoices', roles: ['DIRECT_TAX', 'AP_FINANCE'] },
  { id: 'recur', label: 'Recurring bills', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'ld', label: 'Debit notes on suppliers', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'msme', label: 'MSME 45-day tracking', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'prov', label: 'Month-end provision', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'approvals', label: 'Waiting for approval', group: 'Administration', roles: ['AP_FINANCE', 'ADMIN'] },
  { id: 'users', label: 'Users and roles', group: 'Administration', roles: ['ADMIN'] },
  ...MASTERS.filter(m => !['agreement', 'agreement_rate'].includes(m.entity)).map(m => ({ id: 'm:' + m.entity, label: m.title, group: 'Masters', roles: m.entity === 'setting' ? ['AP_FINANCE', 'ADMIN'] : ['AP_FINANCE', 'ADMIN', 'MASTER_DATA'] })),
  { id: 'audit', label: 'Audit trail', group: 'Administration', roles: ['ADMIN'] },
  { id: 'oracle', label: 'Oracle connection', group: 'Administration', roles: ['ADMIN', 'AP_FINANCE'] },
  { id: 'aisvc', label: 'AI reading service', group: 'Administration', roles: ['ADMIN', 'AP_FINANCE'] },
  { id: 'account', label: 'Change password', group: 'My account', roles: [] },
];

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [page, setPage] = useState(() => location.hash.slice(1) || 'home');
  const pageRef = useRef(page); pageRef.current = page;
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  useEffect(() => { installDirtyTracking(); }, []);
  useEffect(() => { setDirty(false); }, [page]);
  const [bill, setBill] = useState<number | null>(null);
  useEffect(() => { setBill(null); }, [page]);
  const [pending, setPending] = useState(0);
  const [vend, setVend] = useState<Record<string, number>>({});
  const [menu, setMenu] = useState<{ all: boolean; last: string | null }>({ all: false, last: null });
  const menuKey = () => `dkap-menu-${me?.id ?? 0}`;
  const saveMenu = (m: { all: boolean; last: string | null }) => { setMenu(m); try { localStorage.setItem(menuKey(), JSON.stringify(m)); } catch { /* memory only */ } };
  const refresh = useCallback(() => api<Me>('/api/auth/me').then(setMe).catch(() => setMe(null)), []);
  // what waits for THIS user: role grants for an Admin, master changes for AP Finance (not their own requests)
  const count = useCallback(() => {
    if (!me) return;
    const roles = has(me, 'ADMIN') ? api<any[]>('/api/access-requests').then(a => a.filter(g => g.requestedById != me.id && g.loginId !== me.loginId).length) : Promise.resolve(0);
    const crs = has(me, 'AP_FINANCE') ? api<any[]>('/api/change-requests').then(b => b.filter(c => c.requested_by != me.id).length) : Promise.resolve(0);
    Promise.all([roles, crs]).then(([a, b]) => setPending(a + b)).catch(() => {});
    // menu counts as in the prototype: what waits in each vendor queue
    const n: Record<string, number> = {};
    const jobs: Promise<unknown>[] = [];
    if (has(me, 'AP_FINANCE')) {
      jobs.push(api<any[]>('/api/suppliers/cases?status=SUBMITTED,PENDING_INVITE').then(r => { n.onboarding = r.length; }));
      jobs.push(api<any[]>('/api/bank-changes').then(r => { n.bankchg = r.filter(b => b.status === 'OPEN').length; }));
    }
    if (has(me, 'AP_FINANCE', 'CFO')) jobs.push(api<any>('/api/sanctions?status=OPEN').then(r => { n.sanctions = r.hits.filter((h: any) => h.status === (has(me, 'CFO') ? 'AWAITING_CFO' : 'POSSIBLE')).length; }));
    if (has(me, 'AP_FINANCE')) jobs.push(api<any[]>('/api/invoices?scope=ap').then(r => { n.apq = r.length; }));
    if (has(me, 'APPROVER', 'REQUESTER')) jobs.push(api<any[]>('/api/invoices?scope=approvals').then(r => { n.inbox = r.length; }));
    if (!has(me, 'SUPPLIER')) jobs.push(api<any[]>('/api/invoice-queries').then(r => { n.askme = r.filter(q => !q.answer).length; }));
    if (has(me, 'SUPPLIER')) jobs.push(api<any[]>('/api/supplier/invoices').then(r => { n.vinv = r.filter(x => ['QUERY', 'SUPPLIER_CONFIRM'].includes(x.status)).length; }));
    if (has(me, 'MASTER_DATA')) jobs.push(api<any[]>('/api/suppliers/cases?status=APPROVED,ORACLE_ERROR').then(r => { n.mdready = r.length; }));
    Promise.allSettled(jobs).then(() => setVend(n));
  }, [me]);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => { if (me) try { const m = JSON.parse(localStorage.getItem(menuKey()) ?? 'null'); if (m) setMenu(m); } catch { /* ignore */ } }, [me?.id]);
  useEffect(() => {
    const out = () => setMe(null), pw = () => setMe(m => m ? { ...m, mustChangePassword: true } : m);
    // browser Back / Forward with unsaved changes: stay on the page and ask (Mitesh 23-Nov)
    const h = () => {
      const next = location.hash.slice(1) || 'home';
      if (next === pageRef.current) return;
      if (isDirty()) { history.pushState(null, '', '#' + pageRef.current); setLeaveTo(next); return; }
      setPage(next);
    };
    addEventListener('dkap:signedout', out); addEventListener('dkap:pwchange', pw); addEventListener('hashchange', h);
    return () => { removeEventListener('dkap:signedout', out); removeEventListener('dkap:pwchange', pw); removeEventListener('hashchange', h); };
  }, []);
  useEffect(() => { if (me && has(me, 'AP_FINANCE', 'ADMIN', 'MASTER_DATA', 'CFO', 'APPROVER', 'REQUESTER', 'SUPPLIER') && !me.mustChangePassword) count(); }, [me, page, count]);
  // menu counts follow every change (re-screen, download, decisions, approvals) and a 60-second refresh,
  // so a count never stays on the old figure until the user leaves the page (Mitesh 21-Nov)
  useEffect(() => {
    if (!me || !has(me, 'AP_FINANCE', 'ADMIN', 'MASTER_DATA', 'CFO', 'APPROVER', 'REQUESTER', 'SUPPLIER') || me.mustChangePassword) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { clearTimeout(t); t = setTimeout(count, 300); };
    addEventListener('dkap:changed', soon);
    const iv = setInterval(() => { if (document.visibilityState === 'visible') count(); }, 60_000);
    return () => { removeEventListener('dkap:changed', soon); clearTimeout(t); clearInterval(iv); };
  }, [me, count]);

  if (location.pathname.startsWith('/set-password')) return <SetPassword />;
  if (location.pathname.startsWith('/dev/mail')) return <DevMail />;
  if (me === undefined) return null;
  if (!me) return <Login onDone={refresh} />;
  if (me.mustChangePassword) return <ChangePassword forced onDone={refresh} />;

  const sup = has(me, 'SUPPLIER');
  const mine = PAGES.filter(p => !p.roles.length || has(me, ...p.roles)).map(p => p.id === 'home' && sup ? { ...p, group: 'Supplier' } : p);
  const cur = mine.find(p => p.id === page) ?? mine[0];
  const groups = [...new Set(mine.map(p => p.group))];
  const go = (id: string) => { if (id !== page && isDirty()) { setLeaveTo(id); return; } location.hash = id; };
  const logout = async () => { if (isDirty()) { setLeaveTo('__logout'); return; } await api('/api/auth/logout', {}).catch(() => {}); setMe(null); };
  const leave = async () => {
    const to = leaveTo; setLeaveTo(null); setDirty(false);
    if (to === '__logout') { await api('/api/auth/logout', {}).catch(() => {}); setMe(null); } else if (to) location.hash = to;
  };

  const counts: Record<string, number> = { approvals: pending, ...vend };
  const groupCount = (g: string) => mine.filter(p => p.group === g).reduce((n, p) => n + (counts[p.id] ?? 0), 0);
  const folding = mine.length > 9;                     // roles with up to 9 pages keep every section open (v2.7e)
  const isOpen = (g: string) => !g || !folding || menu.all || g === cur.group || g === menu.last;
  const toggle = (g: string) => saveMenu(isOpen(g) && g !== cur.group ? { all: false, last: null } : { all: false, last: g });

  const toggleAll = () => saveMenu(menu.all ? { all: false, last: null } : { all: true, last: null });

  return <div className="shell">
    {leaveTo && <LeaveDialog onStay={() => setLeaveTo(null)} onLeave={leave} />}
    <header className="top"><div className="brand">Dorf Ketal · AP Portal</div>
      <div className="who"><span><b>{me.fullName}</b> · {[...new Set(me.roles.map(r => roleName(r.role)))].join(', ') || 'No role yet'}</span>
        <button className="btn sm" onClick={logout}>Sign out</button></div></header>
    <nav className="side">
      {folding && <div className="ntools"><button onClick={toggleAll} title={menu.all ? 'Show only the current group' : 'Open every group'}>{menu.all ? 'Collapse all' : 'Expand all'}</button></div>}
      {groups.map(g => { const open = isOpen(g); const n = groupCount(g);
        return <div key={g}>
          {g && (folding
            ? <button className={`grp fold ${g === cur.group ? 'cur' : ''}`} aria-expanded={open} onClick={() => toggle(g)}>
                <span className="chev">›</span>{g}{!open && n > 0 && <span className="tag PENDING" style={{ marginLeft: 'auto' }}>{n}</span>}</button>
            : <div className="grp">{g}</div>)}
          {mine.filter(p => p.group === g).map(p => <button key={p.id} className={`nav ${p.id === cur.id ? 'on' : ''} ${open ? '' : 'hid'} ${g ? '' : 'top-item'}`} onClick={() => go(p.id)}>
            {p.label}{(counts[p.id] ?? 0) > 0 && <span className="tag PENDING">{counts[p.id]}</span>}</button>)}
        </div>; })}
    </nav>
    <main id="main">
      {cur.id === 'home' && (sup ? <SupplierHome go={go} /> : <Home me={me} pending={pending} go={go} />)}
      {cur.id === 'invite' && <VendorInvite me={me} />}
      {cur.id === 'obfields' && <OnboardingFields me={me} />}
      {cur.id === 'sanctions' && <Sanctions me={me} />}
      {cur.id === 'bankchg' && <BankChanges me={me} />}
      {cur.id === 'mdready' && <MasterData key="r" me={me} view="ready" />}
      {cur.id === 'mddone' && <MasterData key="d" me={me} view="done" />}
      {cur.id === 'users' && <Users me={me} />}
      {cur.id === 'approvals' && <Approvals me={me} onCount={count} />}
      {cur.id === 'audit' && <Audit />}
      {cur.id === 'oracle' && <OracleSync me={me} />}
      {cur.id === 'onboarding' && <VendorOnboarding me={me} />}
      {cur.id === 'registration' && <SupplierRegistration />}
      {cur.id === 'vupload' && <UploadInvoices key={page} done={() => go('vinv')} />}
      {cur.id === 'vinv' && <MyInvoices go={go} />}
      {cur.id === 'inbox' && <Bills key="inbox" me={me} scope="approvals" />}
      {cur.id === 'done' && <Bills key="done" me={me} scope="approved" />}
      {cur.id === 'apq' && <Bills key="apq" me={me} scope="ap" />}
      {cur.id === 'indexq' && <IndexerQueue />}
      {cur.id === 'aisvc' && <AiService />}
      {cur.id === 'allinv' && <Bills key="all" me={me} scope="all" />}
      {cur.id === 'account' && <ChangePassword onDone={() => {}} />}
      {cur.id === 'vpay' && <SupplierPayments />}
      {cur.id === 'vadv' && <SupplierAdvances />}
      {cur.id === 'vdocs' && <CompanyDocuments />}
      {bill ? <BillById id={bill} me={me} back={() => setBill(null)} /> : <>
        {cur.id === 'askme' && <QuestionsToMe open={setBill} />}
        {cur.id === 'acctq' && <AccountingPending open={setBill} />}
        {cur.id === 'agr' && <Agreements me={me} openBill={setBill} />}
        {cur.id === 'agrchase' && <AgreementChase me={me} openBill={setBill} />}
        {cur.id === 'dtax' && <DirectTax me={me} open={setBill} />}
        {cur.id === 'docexp' && <DocExpiry me={me} />}
        {cur.id === 'ld' && <LdMemos me={me} open={setBill} />}
        {cur.id === 'advmine' && <MyAdvances go={go} open={setBill} />}
        {cur.id === 'advled' && <AdvanceLedger open={setBill} />}
        {cur.id === 'advreq' && <AdvanceRequests open={setBill} />}</>}
      {cur.id === 'ooo' && <OutOfOffice me={me} />}
      {cur.id === 'advnew' && <NewAdvance done={() => go('advmine')} />}
      {cur.id === 'recur' && <Recurring key="recur" me={me} />}
      {cur.id === 'msme' && <Bills key="msme" me={me} scope="all" kind="NONPO" msme title={['MSME 45-day tracking', 'Micro and small enterprise bills: pay within 45 days of the invoice date (Sec 43B(h), D22; Tax team to confirm the basis). Filter "MSME not yet paid" for the open ones, earliest due first.']} />}
      {cur.id === 'prov' && <Provision me={me} />}
      {cur.id === 'm:doc_checklist' && <DocChecklist key={cur.id} me={me} />}
      {cur.id.startsWith('m:') && cur.id !== 'm:doc_checklist' && <Masters key={cur.id} me={me} entity={cur.id.slice(2)} />}
    </main>
  </div>;
}

function Home({ me, pending, go }: { me: Me; pending: number; go: (id: string) => void }) {
  const admin = has(me, 'AP_FINANCE', 'ADMIN');
  return <>
    <h1>Welcome, {me.fullName.split(' ')[0]}</h1>
    <p className="sub">{has(me, 'SUPPLIER') ? 'Dorf Ketal supplier portal. Register, then submit your non-PO invoices and follow them to Oracle. Purchase orders and payments follow in the next releases.' : 'Vendor onboarding, non-PO invoices to Oracle, users and roles, masters, audit trail and Oracle read-back. PO invoices come in the next release.'}</p>
    {has(me, 'MASTER_DATA') && !admin ? <div className="tiles"><div className="tile" onClick={() => go('mdready')}><span className="small">Ready for Oracle</span><b>→</b></div></div>
      : has(me, 'CFO') && !admin ? <div className="tiles"><div className="tile" onClick={() => go('sanctions')}><span className="small">Sanction screening</span><b>→</b></div></div>
      : admin ? <div className="tiles">
      <div className="tile" onClick={() => go('approvals')}><span className="small">Waiting for approval</span><b>{pending}</b></div>
      {has(me, 'ADMIN') && <div className="tile" onClick={() => go('users')}><span className="small">Users and roles</span><b>→</b></div>}
      {has(me, 'AP_FINANCE') && <div className="tile" onClick={() => go('onboarding')}><span className="small">Vendor onboarding</span><b>→</b></div>}
      {has(me, 'AP_FINANCE') && <div className="tile" onClick={() => go('apq')}><span className="small">AP review queue</span><b>→</b></div>}
      <div className="tile" onClick={() => go('m:employee')}><span className="small">Employee master</span><b>→</b></div>
      {has(me, 'ADMIN') && <div className="tile" onClick={() => go('audit')}><span className="small">Audit trail</span><b>→</b></div>}
    </div> : has(me, 'SUPPLIER') ? <div className="tiles"><div className="tile" onClick={() => go('registration')}><span className="small">My registration</span><b>→</b></div></div>
      : has(me, 'APPROVER', 'REQUESTER') ? <div className="tiles"><div className="tile" onClick={() => go('inbox')}><span className="small">My approvals</span><b>→</b></div></div>
      : <div className="msg info">{me.roles.length ? 'Your pages will appear here as the next releases go live.' : 'Your account has no role yet. Ask AP Finance to request one for you.'}</div>}
  </>;
}
