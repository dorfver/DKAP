import { useEffect, useState } from 'react';
import { api, fmt } from '../api';
import { Modal } from '../pages/Users';

// Readable before → after for one audit entry: only the fields that changed (Mitesh 20-Nov: the audit
// trail must be usable, and every screen needs a button with the record's complete history).
const SKIP = new Set(['updated_at', 'created_at', 'id', 'updated_by', 'created_by']);
const show = (v: unknown) => v === null || v === undefined || v === '' ? '(empty)' : typeof v === 'object' ? JSON.stringify(v) : String(v).replace(/T00:00:00(\.000)?Z$/, '');

export function changes(r: { action: string; old_value: any; new_value: any }): { field: string; before?: string; after?: string }[] {
  const o = r.old_value && typeof r.old_value === 'object' ? r.old_value : {};
  let n = r.new_value && typeof r.new_value === 'object' ? r.new_value : {};
  const extra: { field: string; after: string }[] = [];
  if (r.action === 'CHANGE_REQUESTED' && n.values) {
    if (n.reason) extra.push({ field: 'reason', after: n.reason });
    n = n.values;
  }
  const keys = [...new Set([...Object.keys(o), ...Object.keys(n)])].filter(k => !SKIP.has(k));
  const diff = r.old_value && r.new_value
    ? keys.filter(k => k in n && show(o[k]) !== show(n[k])).map(k => ({ field: k, before: show(o[k]), after: show(n[k]) }))
    : keys.map(k => ({ field: k, after: show(k in n ? n[k] : o[k]) }));
  return [...diff, ...extra];
}

export function Changes({ r }: { r: { action: string; old_value: any; new_value: any } }) {
  const c = changes(r);
  if (!c.length) return null;
  return <div className="small">{c.slice(0, 12).map(x => <div key={x.field}>
    <b>{x.field.replace(/^seg_/, '').replace(/_/g, ' ')}</b>: {x.before !== undefined ? <><s>{x.before}</s> → </> : null}{x.after}</div>)}
    {c.length > 12 && <div>… {c.length - 12} more</div>}</div>;
}

const ACTIONS: Record<string, string> = {
  ROW_INSERT: 'Record created', ROW_UPDATE: 'Fields changed', ROW_DELETE: 'Record removed', AUDIT_CHAIN_START: 'Audit lock started', AUDIT_CHAIN_VERIFIED: 'Audit trail verified',
  CHANGE_REQUESTED: 'Change requested', CHANGE_APPROVED: 'Approved and applied', CHANGE_REJECTED: 'Rejected',
  CHANGE_WITHDRAWN: 'Withdrawn', USER_CREATED: 'User created', USER_DETAILS_CHANGED: 'Details changed',
  ROLE_REQUESTED: 'Role requested', ROLE_GRANTED: 'Role granted', ROLE_REJECTED: 'Role rejected', ROLE_REVOKED: 'Role removed',
  SETPW_LINK_SENT: 'Set-password link sent', PASSWORD_SET: 'Password set', PASSWORD_CHANGED: 'Password changed',
  LOGIN: 'Signed in', LOGOUT: 'Signed out', LOGIN_FAILED: 'Sign-in failed', ACCOUNT_LOCKED: 'Locked', USER_UNLOCKED: 'Unlocked',
  USER_ENDED: 'User ended', USER_ENDED_VALIDITY: 'Ended (valid-until date)', USER_DISABLED_INACTIVE: 'Disabled (inactive)',
};
export const actionName = (a: string) => ACTIONS[a] ?? a;

/** "History" button content: every request, approval and change for one record. */
export function History({ entity, keyValue, title, onClose }: { entity: string; keyValue: string; title: string; onClose: () => void }) {
  const [rows, setRows] = useState<any[] | null>(null); const [err, setErr] = useState('');
  useEffect(() => { api<any[]>(`/api/history/${entity}/${encodeURIComponent(keyValue)}`).then(setRows).catch(e => setErr(e.message)); }, [entity, keyValue]);
  return <Modal title={`History – ${title}`} onClose={onClose}>
    {err && <div className="msg err">{err}</div>}
    {rows && rows.length === 0 && <p className="small">No history yet.</p>}
    {rows && rows.length > 0 && <div className="wrap" style={{ maxHeight: '60vh', overflow: 'auto' }}><table className="tbl">
      <thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th></tr></thead>
      <tbody>{rows.map(r => <tr key={r.id}><td className="small" style={{ whiteSpace: 'nowrap' }}>{fmt(r.at)}</td>
        <td className="small">{r.actor_name ?? r.actor ?? 'system'}</td><td><span className="tag">{actionName(r.action)}</span></td>
        <td><Changes r={r} /></td></tr>)}</tbody></table></div>}
    <div className="row"><button className="btn ghost" onClick={onClose}>Close</button></div>
  </Modal>;
}
