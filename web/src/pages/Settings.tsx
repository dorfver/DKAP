// v48e (Decision Log 4.32, Mitesh 15-Dec 13:09 / 13:14): Settings as proper pages - grouped, one form per setting with labelled
// fields, an explanation and the unit, Add / Change / Remove for lists, pending changes and history. AP Admin changes and approves
// the business settings, IT Admin (role Admin) the IT ones; a change waits for a second user of that role (maker-checker).
// The value is still stored as JSON behind the form; the JSON is shown read-only to IT Admin only.
import { useEffect, useMemo, useState } from 'react';
import { api, has, OU_NAMES, type Me } from '../api';
import { Modal } from './Users';
import { History } from '../components/History';
import { Pill, Select } from '../components/Ui';
import { Lov, useLov } from '../components/Lov';

type Row = { key: string; value: unknown; description: string; updated_at?: string };
type Meta = { owners: Record<string, string>; workTypes: { code: string; label: string }[] };
const OU_IDS = Object.keys(OU_NAMES);
const ROLE: Record<string, string> = { AP_ADMIN: 'AP Admin', ADMIN: 'IT Admin' };

/** Groups, in the order shown; the first rule that matches a key wins. */
const GROUPS: [string, RegExp][] = [
  ['My work and e-mails', /^(work_|ap_unit_contacts$|gst_paid_digest$|draft_keep$)/],
  ['PO bills', /^po_/],
  ['GST and reconciliation', /^(gstr2b$|recon$|late_gst|msme_alert_days$|cvr_rules$)/],
  ['Customs master', /^customs_/],
  ['Advances and provision', /^(advance_|provision_|oracle_open_prepay_minutes$)/],
  ['Suppliers and onboarding', /^(supplier_|invite_link_days$|onboarding_fields$|sanction_(?!download)|doc_expiry|po_attachment|agreement_|wrong_requester$)/],
  ['Bills, accounts and checks', /^(invoice_|tds_|gl_product|expense_line|freight_|lcm_|ld_account|dn_accounts|portal_go_live)/],
  ['Oracle connection (IT)', /^oracle_/],
  ['AI reading service (IT)', /^ai_/],
  ['Mail (IT)', /^mail_/],
  ['Sign-in and security (IT)', /^(password_|login_|lock_minutes|idle_minutes|otp_|setpw_|inactive_|kyc_provider|portal_display|sanction_download)/],
];
const groupOf = (k: string) => GROUPS.find(([, r]) => r.test(k))?.[0] ?? 'Other';

/** Titles in words; keys not listed get their name in words. */
const TITLE: Record<string, string> = { brs_activities: 'BRS activities (Oracle)', advance_terms_pct: 'Advance % of PO payment terms',
  work_sla: 'My work SLAs and escalations', work_digest: 'My work daily e-mail', ap_unit_contacts: 'AP e-mail of each unit', gst_paid_digest: '"Paid while not in GSTR-2B" daily e-mail',
  draft_keep: 'Unsaved drafts', po_match: 'PO bill matching', po_copy: 'PO copy to the supplier', po_contacts: 'Fallback contacts for Oracle fixes', po_months: 'POs shown (months)',
  po_reminders: 'PO reminders to suppliers', gstr2b: 'GSTR-2B / 6A matching', recon: 'Portal ↔ Oracle reconciliation', customs_master: 'ICEGATE mails and our PAN',
  customs_unit_ports: 'Usual export ports per unit', advance_control: 'Open advances follow-up', oracle_open_prepay_minutes: 'Open prepayments read from Oracle',
  wrong_requester: 'Wrong Dorf Ketal person on bills', supplier_visible_from: 'Suppliers see invoices / POs from', supplier_validate: 'Supplier "Validate my details"',
  onboarding_fields: 'Onboarding form fields', ai_reading: 'AI reading', ai_prices: 'AI price list (USD per million tokens)', mail_intake: 'E-mailed bills (mailbox intake)',
  oracle_copy: 'Oracle copy job', oracle_batch: 'Oracle batch send', mail_allow_to: 'Test mail: allowed receivers', mail_test_mailbox: 'UAT test mailbox (mails to everyone else kept in the portal)',
};
/** Field labels and units, by "setting.field" or by field name. */
const FIELD: Record<string, [string, string?]> = {
  'mail_test_mailbox.keepDays': ['Keep login codes and links for', 'days (1 – 30), then wiped'],
  days: ['Days'], time: ['Time of day', 'IST, HH:MM'], enabled: ['Switched on'], minutes: ['Every', 'minutes'], intervalMinutes: ['Every', 'minutes'], everyMinutes: ['Every', 'minutes'],
  maxAttempts: ['Attempts before it stops'], maxTries: ['Attempts before "not readable"'], readEveryMinutes: ['Reader runs every', 'minutes'],
  'po_match.autoScore': ['Auto-match score', 'points out of 100; a candidate GRN at or above this is picked by itself'], 'po_match.lead': ['Lead over the next GRN', 'points'],
  'po_match.shortQtyPct': ['Small quantity difference', '% – accepted with an adjustment'], 'po_match.gstTolerance': ['GST tolerance', '₹ per bill'],
  'po_match.dateWindowDays': ['Receipt date window', 'days around the bill date'], 'po_match.unclaimedDays': ['GRN not billed – remind after', 'days'],
  'po_match.deliveryAlertDays': ['Received but not delivered – alert after', 'days'], 'po_match.fixReminderDays': ['Oracle fix request – remind every', 'days'],
  'po_match.receiptTermsWords': ['Words that mean "payment from receipt"'], 'po_match.qcWaitStatuses': ['Lot statuses that mean "waiting for QC"'],
  'po_copy.attachPdf': ['Attach the PDF'], 'po_copy.emailSupplier': ['E-mail the supplier'],
  'po_contacts.stores': ['Stores e-mail per unit', 'used when Masters › Stores and QC contacts has no row'], 'po_contacts.qc': ['QC e-mail per unit', 'used when the master has no QC row'],
  'po_contacts.buyerFallback': ['Buyer fallback e-mail', 'when the PO has no buyer e-mail; empty = the AP review owner redirects'],
  'advance_control.oldAdvanceDays': ['Advance is "old" after', 'days'], 'advance_control.oldDigestWeekday': ['Weekly list of old advances on', '0 = Sunday … 6 = Saturday'],
  'advance_control.remindBeforeDays': ['Remind before the due date', 'days'], 'advance_control.escalateAfterDays': ['Escalate after', 'days overdue'],
  'customs_master.senders': ['ICEGATE sender addresses'], 'customs_master.subjects': ['Subject words (one per line)', 'case and spaces ignored'],
  'customs_master.processedFolder': ['Folder for read mails'], 'customs_master.backlogFolder': ['One-time backlog folder'],
  'customs_master.ourPans': ['Dorf Ketal PANs', 'documents with another PAN are "other company" (check B)'],
  'gstr2b.uploadDay': ['Upload due by day of month'], 'gstr2b.excludeGstins': ['GSTINs not matched against 2B', 'e.g. HO ISD (matched against 6A)'],
  'gstr2b.notIn2bMonths': ['"Not in 2B for months" after', 'months'], 'gstr2b.amountTolerance': ['Amount tolerance', '₹'],
  'gstr2b.holdDaysBeforeDue': ['Decide on the hold before the due date', 'days'], 'gstr2b.supplierReminderDay': ['Supplier reminder on day of month'],
  'recon.mailHour': ['Daily mail at', 'hour, IST'], 'recon.cutoffHours': ['Differences older than', 'hours'],
  'wrong_requester.days': ['Look-back', 'days'], 'wrong_requester.warnAt': ['Warn from the', 'th time'], 'wrong_requester.returnAt': ['May return from the', 'th time'],
  'draft_keep.remindDays': ['Remind after', 'days'], 'draft_keep.removeDays': ['Remove after', 'days'], 'supplier_validate.maxTries': ['Tries per supplier'],
};
const words = (k: string) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
const fieldOf = (path: string[], k: string): [string, string?] => FIELD[[path[0], k].join('.')] ?? FIELD[k] ?? [OU_NAMES[k] ? `${OU_NAMES[k]} (${k})` : k === '*' ? 'Any other' : words(k)];
const isOuMap = (v: Record<string, unknown>, key: string) => key === 'customs_unit_ports' || (Object.keys(v).length > 0 && Object.keys(v).every(k => OU_IDS.includes(k) || k === '*'));
const isFreeMap = (v: Record<string, unknown>) => Object.keys(v).length > 0 && Object.keys(v).some(k => !/^[a-z][A-Za-z0-9]*$/.test(k));

/** Readable value in the list (no JSON). */
function Summary({ v, k }: { v: unknown; k: string }): React.ReactNode {
  if (v === null || v === undefined || v === '') return <span className="hint">(empty)</span>;
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (Array.isArray(v)) return v.length ? v.map(x => typeof x === 'object' ? JSON.stringify(x) : String(x)).join(', ') : <span className="hint">(none)</span>;
  if (typeof v === 'object') {
    const e = Object.entries(v as object);
    if (!e.length) return <span className="hint">(none set)</span>;
    return <div>{e.slice(0, 8).map(([a, b]) => <div key={a}><b>{fieldOf([k], a)[0]}</b>: {typeof b === 'object' && b !== null && !Array.isArray(b)
      ? Object.entries(b).map(([c, d]) => `${words(c)} ${d === null ? '–' : Array.isArray(d) ? d.join(', ') : String(d)}`).join(' · ') : Array.isArray(b) ? b.join(', ') : b === '' ? '–' : String(b)}</div>)}
      {e.length > 8 && <div className="hint">… {e.length - 8} more</div>}</div>;
  }
  return String(v);
}

export function SettingsPage({ me, only }: { me: Me; only?: string }) {
  const [rows, setRows] = useState<Row[] | null>(null); const [pending, setPending] = useState<string[]>([]); const [meta, setMeta] = useState<Meta | null>(null);
  const [q, setQ] = useState(''); const [edit, setEdit] = useState<Row | null>(null); const [hist, setHist] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null); const [json, setJson] = useState(false);
  const load = () => Promise.all([api<any>('/api/masters/setting?limit=1000'), api<Meta>('/api/settings/meta')])
    .then(([d, m]) => { setRows(d.rows); setPending(d.pending); setMeta(m); }).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, []);
  const it = has(me, 'ADMIN');
  const canEdit = (k: string) => !me.readOnly && has(me, meta?.owners[k] ?? 'AP_ADMIN');
  const shown = useMemo(() => (rows ?? []).filter(r => only ? r.key === only : !q || `${r.key} ${TITLE[r.key] ?? ''} ${r.description}`.toLowerCase().includes(q.toLowerCase())), [rows, q, only]);
  const groups = [...GROUPS.map(g => g[0]), 'Other'].map(g => [g, shown.filter(r => groupOf(r.key) === g)] as const).filter(([, rs]) => rs.length);
  if (!rows || !meta) return <>{msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}<p className="small">Loading…</p></>;

  return <>
    <h1>{only === 'work_sla' ? 'My work SLAs' : 'Settings'}</h1>
    <p className="sub">{only === 'work_sla'
      ? 'How many working days (Monday to Saturday) each kind of work may wait, who is told when it is overdue (level 1, then level 2 two working days later), and which work is reminded every day. Changed by an AP Admin, approved by a second AP Admin.'
      : 'The rules the portal runs by. Business settings are changed by an AP Admin and approved by a second AP Admin; the IT settings (Oracle, AI reading, mail, sign-in) by the IT Admins. A change applies once approved.'}</p>
    {!only && <div className="filters"><div className="fld wide"><label>Search</label><input placeholder="any word of a setting or its explanation" value={q} onChange={e => setQ(e.target.value)} /></div>
      {it && <label className="small" style={{ alignSelf: 'end' }}><input type="checkbox" checked={json} onChange={e => setJson(e.target.checked)} /> Show the stored value (JSON, IT)</label>}</div>}
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {!has(me, 'AP_ADMIN', 'ADMIN') && <div className="msg info">View only. Settings are changed by AP Admins (business) and IT Admins (IT settings).</div>}
    {groups.map(([g, rs]) => <div key={g} className="card" style={{ marginTop: 14 }}><h3>{g}</h3>
      <table className="tbl" style={{ marginTop: 8 }}><tbody>{rs.map(r => { const pend = pending.includes(r.key);
        return <tr key={r.key} className={pend ? 'chg' : undefined}>
          <td style={{ width: '28%' }}><b>{TITLE[r.key] ?? words(r.key)}</b><div className="small mono hint">{r.key}</div>
            <div style={{ marginTop: 4 }}><Pill k="">{ROLE[meta.owners[r.key]] ?? 'AP Admin'}</Pill>{pend && <> <Pill k="warn">change waiting</Pill></>}</div></td>
          <td className="small" style={{ width: '34%' }}>{r.description}</td>
          <td className="small">{r.key === 'work_sla' ? <SlaSummary v={r.value as any} meta={meta} /> : <Summary v={r.value} k={r.key} />}
            {json && <pre className="mono small" style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{JSON.stringify(r.value, null, 1)}</pre>}</td>
          <td className="nw" style={{ width: 150 }}>{!pend && canEdit(r.key) && <button className="btn ghost sm" onClick={() => { setMsg(null); setEdit(r); }}>Change</button>}{' '}
            <button className="btn ghost sm" onClick={() => setHist(r.key)}>History</button></td></tr>; })}</tbody></table></div>)}
    {hist && <History entity="setting" keyValue={hist} title={TITLE[hist] ?? hist} onClose={() => setHist(null)} />}
    {edit && <SettingEdit row={edit} meta={meta} onClose={() => setEdit(null)} onSaved={s => { setEdit(null); setMsg({ t: 'ok', s }); load(); }} />}
  </>;
}

function SlaSummary({ v, meta }: { v: Record<string, any>; meta: Meta }) {
  const lab = (c: string | null) => c ? ESC.find(e => e[0] === c)?.[1] ?? c : 'nobody';
  return <div>{meta.workTypes.filter(w => v[w.code]).map(w => <div key={w.code}><b>{w.label}</b>: {v[w.code].days} day(s){v[w.code].daily ? ', daily reminder' : ''} → {lab(v[w.code].esc1)}{v[w.code].esc2 ? ` → ${lab(v[w.code].esc2)}` : ''}</div>)}</div>;
}

/** The form: one field per value, lists with Add / Remove, per-unit tables; the work_sla one as a table of activities. */
function SettingEdit({ row, meta, onClose, onSaved }: { row: Row; meta: Meta; onClose: () => void; onSaved: (s: string) => void }) {
  const [v, setV] = useState<any>(() => structuredClone(row.value ?? null)); const [reason, setReason] = useState(''); const [err, setErr] = useState('');
  const changed = JSON.stringify(v) !== JSON.stringify(row.value);
  const save = async () => {
    setErr('');
    const bad = check(v); if (bad) return setErr(bad);
    try { const r = await api<any>('/api/masters/setting/requests', { action: 'UPDATE', key: row.key, values: { value: v }, reason });
      onSaved(`Request #${r.id} sent: ${TITLE[row.key] ?? row.key} changes once a second ${ROLE[meta.owners[row.key]] ?? 'AP Admin'} approves it`); }
    catch (e) { setErr((e as Error).message); }
  };
  return <Modal title={`Change – ${TITLE[row.key] ?? words(row.key)}`} onClose={onClose}>
    <p className="small">{row.description}</p>
    {row.key === 'work_sla' ? <SlaTable v={v} set={setV} meta={meta} /> : row.key === 'brs_activities' ? <BrsActivitiesEdit v={v ?? {}} set={setV} />
      : row.key === 'advance_terms_pct' ? <TermsPctEdit v={v ?? {}} set={setV} /> : <ValueEdit v={v} set={setV} path={[row.key]} />}
    <div style={{ marginTop: 12 }}><label>Reason for the change *</label><input value={reason} onChange={e => setReason(e.target.value)} placeholder="Who asked, e-mail or decision" /></div>
    {err && <div className="msg err" role="alert">{err}</div>}
    <div className="row"><button className="btn ghost" onClick={onClose}>Cancel</button>
      <button className="btn" disabled={!changed || reason.trim().length < 3} title={!changed ? 'Nothing changed yet' : undefined} onClick={save}>Send for approval</button></div>
  </Modal>;
}
/** Plain checks before sending (the server checks the kind of value again). */
function check(v: unknown, at = ''): string | null {
  if (typeof v === 'number' && !Number.isFinite(v)) return `${at || 'Value'}: enter a number`;
  if (Array.isArray(v)) { for (const x of v) { const e = check(x, at); if (e) return e; } return null; }
  if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) { const e = check(x, words(k)); if (e) return e; } }
  return null;
}

function ValueEdit({ v, set, path }: { v: any; set: (x: any) => void; path: string[] }): React.ReactElement {
  const key = path[0];
  if (typeof v === 'boolean') return <Select value={v ? 'Y' : 'N'} placeholder={null} options={[{ value: 'Y', label: `Yes` }, { value: 'N', label: `No` }]} onChange={v => set(v === 'Y')} />;
  if (typeof v === 'number') return <input type="number" value={Number.isFinite(v) ? v : ''} onChange={e => set(e.target.value === '' ? NaN : Number(e.target.value))} style={{ maxWidth: 160 }} />;
  if (typeof v === 'string' || v === null) {
    const s = v ?? '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(s) || /(_from|_go_live|cutoff)/.test(key)) return <input type="date" value={s} onChange={e => set(e.target.value)} style={{ maxWidth: 180 }} />;
    if (/^\d{2}:\d{2}$/.test(s)) return <input type="time" value={s} onChange={e => set(e.target.value)} style={{ maxWidth: 140 }} />;
    return <input value={s} onChange={e => set(v === null && e.target.value === '' ? null : e.target.value)} />;
  }
  if (Array.isArray(v)) {
    if (v.every(x => typeof x !== 'object' || x === null)) return <ListEdit v={v} set={set} />;
    return <textarea className="mono" rows={6} defaultValue={JSON.stringify(v, null, 1)} onChange={e => { try { set(JSON.parse(e.target.value)); } catch { /* finished when valid */ } }} />;
  }
  if (v && typeof v === 'object') {
    if (isOuMap(v, key) && path.length === 1 || (path.length > 1 && isOuMap(v, ''))) {
      // per unit: every unit gets a row (an empty one is left out when saving)
      const sample = Object.values(v)[0]; const blank = key === 'customs_unit_ports' ? [] : Array.isArray(sample) ? [] : typeof sample === 'number' ? 0 : '';
      return <table className="tbl compact"><tbody>{OU_IDS.map(o => <tr key={o}><td style={{ width: 170 }}>{OU_NAMES[o]} <span className="small mono hint">{o}</span></td>
        <td><ValueEdit v={o in v ? v[o] : blank} path={[...path, o]} set={x => { const n = { ...v }; if (Array.isArray(x) && !x.length && key === 'customs_unit_ports') delete n[o]; else n[o] = x; set(n); }} /></td></tr>)}
        {'*' in v && <tr><td>Any other</td><td><ValueEdit v={v['*']} path={[...path, '*']} set={x => set({ ...v, '*': x })} /></td></tr>}</tbody></table>;
    }
    // next version (5.99zzzy): an empty table-type setting (e.g. advance_terms_pct = {}) showed no field to add a row
    if (isFreeMap(v) || (path.length === 1 && Object.keys(v).length === 0)) return <MapEdit v={v} set={set} path={path} />;
    return <div className="form" style={{ gridTemplateColumns: 'repeat(2, minmax(0,1fr))', gap: 10 }}>{Object.entries(v).map(([k, x]) => {
      const [label, unit] = fieldOf(path, k); const wide = x !== null && typeof x === 'object';
      return <div key={k} style={wide ? { gridColumn: '1 / -1' } : undefined}><label>{label}</label>
        <ValueEdit v={x} path={[...path, k]} set={y => set({ ...v, [k]: y })} />{unit && <div className="small hint">{unit}</div>}</div>; })}</div>;
  }
  return <input value={String(v ?? '')} onChange={e => set(e.target.value)} />;
}

/** A list of words / numbers: each one a chip with ×, and a box to add one. */
function ListEdit({ v, set }: { v: (string | number)[]; set: (x: any) => void }) {
  const [t, setT] = useState(''); const nums = v.length > 0 && v.every(x => typeof x === 'number');
  const add = () => { const s = t.trim(); if (!s) return; const x = nums ? Number(s) : s; if (nums && !Number.isFinite(x)) return; if (!v.includes(x)) set([...v, x]); setT(''); };
  return <div>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{v.map((x, i) => <span key={i} className="tag mono">{String(x)}
      <button type="button" className="btn ghost sm" aria-label={`Remove ${x}`} style={{ marginLeft: 4, padding: '0 4px' }} onClick={() => set(v.filter((_, j) => j !== i))}>×</button></span>)}
      {!v.length && <span className="small hint">(none)</span>}</div>
    <div className="bar" style={{ marginTop: 6 }}><input value={t} onChange={e => setT(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} placeholder="Add a value" style={{ maxWidth: 260 }} />
      <button type="button" className="btn ghost sm" onClick={add}>Add</button></div>
  </div>;
}

/** A map with free keys (e.g. a TDS section → words, a field → Hidden / Optional / Required): Add / Remove entries. */
function MapEdit({ v, set, path }: { v: Record<string, any>; set: (x: any) => void; path: string[] }) {
  const [k, setK] = useState(''); const sample = Object.values(v)[0];
  const blank = path[0] === 'advance_terms_pct' ? 0 : Array.isArray(sample) ? [] : typeof sample === 'number' ? 0 : typeof sample === 'boolean' ? false : '';
  return <div><table className="tbl compact"><tbody>{Object.entries(v).map(([a, x]) => <tr key={a}><td style={{ width: 220 }} className="mono small">{a}</td>
    <td>{path[0] === 'onboarding_fields' ? <Select value={String(x)} placeholder={null} options={[{ value: 'R', label: `Required` }, { value: 'O', label: `Optional` }, { value: 'H', label: `Hidden` }]} onChange={sv => set({ ...v, [a]: sv })} />
      : <ValueEdit v={x} path={[...path, a]} set={y => set({ ...v, [a]: y })} />}</td>
    <td style={{ width: 80 }}><button type="button" className="btn ghost sm" onClick={() => { const n = { ...v }; delete n[a]; set(n); }}>Remove</button></td></tr>)}</tbody></table>
    <div className="bar" style={{ marginTop: 6 }}><input value={k} onChange={e => setK(e.target.value)} placeholder={path[0] === 'advance_terms_pct' ? 'Oracle payment terms name, exactly' : 'New entry name'} style={{ maxWidth: 260 }} />
      <button type="button" className="btn ghost sm" disabled={!k.trim() || k.trim() in v} onClick={() => { set({ ...v, [k.trim()]: structuredClone(blank) }); setK(''); }}>Add</button></div></div>;
}

const ESC: [string, string][] = [['REPORTING_MANAGER', 'Reporting manager of the owner'], ['NEXT_APPROVER', 'Next approver of the bill'], ['HOD', 'HOD of the owner\'s department'],
  ['AP_MANAGER', 'AP Manager of the unit'], ['CFO', 'CFO'], ['SENDER', 'AP user who sent it back']];
/** What each kind of work is, for the SLA table. */
const WORK_HELP: Record<string, string> = {
  INDEXING: 'An e-mailed or uploaded bill waits for the Indexer', APPROVAL: 'A bill waits for the approver at its level', AP_REVIEW: 'A bill waits for AP checks, coding and sending to Oracle',
  DIRECT_TAX: 'A bill waits for the Direct Tax review (TDS)', ORACLE_ERROR: 'Oracle rejected a bill; AP corrects and sends again', SUPPLIER_REPLY: 'A question or return waits for the supplier',
  MSME_UPDATE: 'Oracle\'s MSME field must be updated for a supplier', REGISTRATION: 'A supplier registration waits for approval', ORACLE_SUPPLIER_ERROR: 'Creating a supplier in Oracle failed',
  BANK_CHANGE: 'A supplier bank change waits for AP', SANCTION: 'A possible sanction-list match waits for AP / CFO', DOC_EXPIRY: 'A supplier document expires',
  CHANGE_REQUEST: 'A master or setting change waits for the second user (maker-checker)', ROLE_GRANT: 'A role grant or removal waits for the second Admin',
  PO_COPY_FAILED: 'Oracle could not print a PO copy; Master Data gets the cause fixed and prints again', GST_HOLD: 'GST not in GSTR-2B: decide whether to hold it',
  GST_RELEASE: 'In 2B now: release the held GST', GST_PAID_NOT_IN_2B: 'A bill was paid while its GST is not in GSTR-2B', GST_2B_OVERDUE: 'Not in GSTR-2B for months',
  ADVANCE_APPLY: 'Open advances to apply against bills in Oracle', ADVANCE_CLOSE: 'An advance closing (refund / write-off / debit note) waits for the AP Manager',
  BUYER_FLAG: 'A PO question waits for the buyer', INTAKE_SUPPLIER: 'An e-mailed bill needs the supplier / GST site added',
};
function SlaTable({ v, set, meta }: { v: Record<string, any>; set: (x: any) => void; meta: Meta }) {
  const row = (c: string) => v[c] ?? { days: 2, esc1: 'AP_MANAGER', esc2: null };
  const put = (c: string, p: Record<string, unknown>) => { const n = { ...row(c), ...p }; if (!n.daily) delete n.daily; set({ ...v, [c]: n }); };
  const pick = (c: string, f: 'esc1' | 'esc2') => <Select value={String(row(c)[f] ?? '')} placeholder="Nobody" options={[...ESC.map(([k, l]) => ({ value: String(k), label: String(l) }))]} onChange={v => put(c, { [f]: v || null })} />;
  return <div className="wrap"><table className="tbl compact"><thead><tr><th>Work</th><th>Working days</th><th>Level 1 (when overdue)</th><th>Level 2 (2 working days later)</th><th title="A reminder every day until it is done, to every owner">Daily reminder</th></tr></thead>
    <tbody>{meta.workTypes.map(w => <tr key={w.code} className={v[w.code] ? undefined : 'muted'}>
      <td><b>{w.label}</b><div className="small hint">{WORK_HELP[w.code] ?? ''}{!v[w.code] && ' · not set: 2 days, then the AP Manager'}</div></td>
      <td><input type="number" min={0} max={60} value={row(w.code).days} onChange={e => put(w.code, { days: e.target.value === '' ? NaN : Number(e.target.value) })} style={{ width: 70 }} /></td>
      <td>{pick(w.code, 'esc1')}</td><td>{pick(w.code, 'esc2')}</td>
      <td className="c"><input type="checkbox" checked={!!row(w.code).daily} onChange={e => put(w.code, { daily: e.target.checked })} /></td></tr>)}</tbody></table>
    <p className="small hint">Working days are Monday to Saturday. The owner gets a reminder on the due day; level 1 is told when it is overdue, level 2 two working days after level 1. All of it goes in the one daily e-mail at the My work e-mail time.</p></div>;
}


// ------------------------------------------------------------------ v48k (review L7, Mitesh's notes C1 / C6): Oracle lists, not typed ids
const BRS_KINDS: [string, string, string][] = [['BANK', 'Bank charges', 'MISCCASH'], ['BG', 'Bank guarantee charges', 'MISCCASH'], ['EXPORT', 'Export bank charges', 'MISCCASH'],
  ['IMPORT', 'Import bank charges', 'MISCCASH'], ['GST', 'GST on bank charges', 'MISCCASH'], ['DRAWBACK', 'Drawback (ICEGATE scrolls)', 'MISCCASH']];
/** Settings › BRS activities: per unit the Receivables activity of each charge kind and the receipt method of each BRS bank account,
 *  all picked from Oracle (views v1.46 V80 / V83). An account without a method here uses its row of Masters › AR receipt methods. */
function BrsActivitiesEdit({ v, set }: { v: Record<string, any>; set: (x: any) => void }) {
  const [accts, setAccts] = useState<any[]>([]);
  useEffect(() => { api<any[]>('/api/brs/accounts').then(setAccts).catch(() => setAccts([])); }, []);
  const put = (o: string, k: string, x: unknown) => { const u = { ...(v[o] ?? {}) }; if (x === null || x === '') delete u[k]; else u[k] = x; set({ ...v, [o]: u }); };
  const putM = (o: string, id: string, x: string | null) => { const u = { ...(v[o] ?? {}) }; const m = { ...(u.methods ?? {}) }; if (x) m[id] = Number(x); else delete m[id]; u.methods = m; set({ ...v, [o]: u }); };
  return <div>
    {OU_IDS.map(o => { const u = v[o] ?? {}; const mine = accts.filter(a => a.bank_account_id && (a.org_id == null || String(a.org_id) === o));
      return <details key={o} className="card" style={{ marginTop: 8 }} open={o === OU_IDS[0]}><summary><b>{OU_NAMES[o]}</b> <span className="small mono hint">{o}</span>
        <span className="small hint"> · {BRS_KINDS.filter(([k]) => u[k]).length} of {BRS_KINDS.length} activities · {Object.keys(u.methods ?? {}).length} methods set</span></summary>
        <div className="form" style={{ gridTemplateColumns: 'repeat(2, minmax(0,1fr))', gap: 10, marginTop: 8 }}>
          {BRS_KINDS.map(([k, label, type]) => <div key={k}><label>{label}</label>
            <Lov set="ora_ar_activity_of" parent={`${o}:${type}`} value={u[k] != null ? String(u[k]) : null} showCode onPick={c => put(o, k, c ? Number(c) : null)} /></div>)}</div>
        <h4 style={{ margin: '12px 0 4px' }}>Receipt method per bank account</h4>
        {!mine.length ? <div className="small hint">No BRS bank account with an Oracle bank account id for this unit.</div>
          : <table className="tbl compact"><tbody>{mine.map(a => <tr key={a.id}><td style={{ width: 260 }}>{a.bank_name} {String(a.account_num).replace(/.(?=.{4})/g, 'X')} <span className="small hint">{a.currency}</span></td>
            <td><Lov set="ora_receipt_method_of" parent={`${o}:${a.bank_account_id}`} value={u.methods?.[String(a.bank_account_id)] != null ? String(u.methods[String(a.bank_account_id)]) : null}
              showCode={false} placeholder="(Masters › AR receipt methods)" onPick={c => putM(o, String(a.bank_account_id), c)} /></td></tr>)}</tbody></table>}
      </details>; })}
  </div>;
}

/** Settings › Advance terms pct: Oracle payment terms (picked, never typed) → advance % when the terms text does not say it. */
function TermsPctEdit({ v, set }: { v: Record<string, number>; set: (x: any) => void }) {
  const [k, setK] = useState<string | null>(null); const { items } = useLov('ora_ap_terms_name');
  return <div>
    <table className="tbl compact"><thead><tr><th>Oracle payment terms</th><th style={{ width: 140 }}>Advance %</th><th style={{ width: 80 }} /></tr></thead><tbody>
      {Object.entries(v).map(([a, x]) => <tr key={a}><td>{a}{items.length > 0 && !items.some(i => i.code === a) && <div className="small" style={{ color: 'var(--fail)' }}>Not in Oracle's terms list any more</div>}</td>
        <td><input type="number" min={0} max={100} value={Number.isFinite(x) ? x : ''} onChange={e => set({ ...v, [a]: e.target.value === '' ? NaN : Number(e.target.value) })} /></td>
        <td><button type="button" className="btn ghost sm" onClick={() => { const n = { ...v }; delete n[a]; set(n); }}>Remove</button></td></tr>)}
      {!Object.keys(v).length && <tr><td colSpan={3} className="small hint">No terms yet.</td></tr>}</tbody></table>
    <div className="bar" style={{ marginTop: 6, alignItems: 'end' }}><div style={{ minWidth: 340 }}><label className="small">Add terms</label>
      <Lov set="ora_ap_terms_name" value={k} showCode={false} filter={i => !(i.code in v)} onPick={c => setK(c)} /></div>
      <button type="button" className="btn ghost sm" disabled={!k} onClick={() => { if (k) { set({ ...v, [k]: 0 }); setK(null); } }}>Add</button></div>
  </div>;
}
