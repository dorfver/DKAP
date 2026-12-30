// v48h employee expenses, stage 1 (design §5d): the HR employee file (Employee Master v2 layout: sheet "Employee", header row with
// EMPLOYEE CODE, Email ID, EmpStatus, MobileNo, Grade_Code ...) is read into a load with a report; a second person approves and only then
// the Employee master changes (maker-checker). Active = EmpStatus Existing or NewJoinee; everyone else is ended (no login, no claims).
// Employee sign-ins for Expenses are created in one batch after a second Admin approves (role EMPLOYEE, set-password link to the e-mail
// on record - company or personal, E3).
import ExcelJS from 'exceljs';
import type { Q } from '../../db.js';
import { audit } from '../audit.js';
import { levelOfGrade, orgOfEmployee } from './master.js';

export type EmpRow = { code: string; name: string; unit: string | null; location: string | null; department: string | null; business_line: string | null;
  seg_company: string | null; seg_product: string | null; seg_client: string | null; seg_cost_centre: string | null; seg_location: string | null;
  seg_intercompany: string | null; seg_future1: string | null; seg_future2: string | null; reporting_manager: string | null; reporting_manager_code: string | null;
  email: string | null; hr_status: string | null; mobile: string | null; grade_code: string | null; active: boolean };

const ACTIVE = ['EXISTING', 'NEWJOINEE', 'NEW JOINEE'];
const txt = (v: any): string | null => {
  if (v == null) return null;
  if (typeof v === 'object') v = v.text ?? v.result ?? (Array.isArray(v.richText) ? v.richText.map((x: any) => x.text).join('') : v.hyperlink ?? String(v));
  const s = String(v).trim();
  return s === '' || /^(#N\/A|NA|N\/A|-|NULL)$/i.test(s) ? null : s;
};
const seg = (v: any, n: number) => { const s = txt(v); if (!s) return null; const d = s.replace(/\.0+$/, ''); return /^\d+$/.test(d) ? d.padStart(n, '0') : d; };
export const emailOk = (e: string | null | undefined) => !!e && /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(e.trim());
export const mobileOk = (m: string | null | undefined) => !!m && /^[6-9]\d{9}$/.test(String(m).replace(/\D/g, '').replace(/^91(?=\d{10}$)/, ''));
export const isCompanyMail = (e: string) => /@dorfketal\.com$/i.test(e.trim());

/** Reads the HR file. Columns are found by their header (the file has Location, Department and SAP twice: first = employee's, second =
 *  GL location / manager's department). */
export async function parseEmployeeFile(buf: Buffer): Promise<{ rows: EmpRow[]; problems: string[] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any);
  const ws = wb.getWorksheet('Employee') ?? wb.worksheets[0];
  if (!ws) return { rows: [], problems: ['No sheet in the file'] };
  let hdrRow = 0; let cols: string[] = [];
  for (let r = 1; r <= Math.min(ws.rowCount, 6); r++) {
    const vals = (ws.getRow(r).values as any[]).slice(1).map(v => (txt(v) ?? '').toUpperCase());
    if (vals.includes('EMPLOYEE CODE')) { hdrRow = r; cols = vals; break; }
  }
  if (!hdrRow) return { rows: [], problems: ['Header row with "EMPLOYEE CODE" not found in the first 6 rows'] };
  const at = (name: string, nth = 1) => { let k = 0; for (let i = 0; i < cols.length; i++) if (cols[i].replace(/\s+/g, ' ').trim() === name) { k++; if (k === nth) return i; } return -1; };
  const need = { code: at('EMPLOYEE CODE'), name: at('EMPLOYEE NAME'), email: at('EMAIL ID'), status: at('EMPSTATUS'), mobile: at('MOBILENO'), grade: at('GRADE_CODE') };
  const missing = Object.entries(need).filter(([, i]) => i < 0).map(([k]) => k);
  if (missing.length) return { rows: [], problems: [`Columns not found: ${missing.join(', ')} (expected EMPLOYEE CODE, EMPLOYEE NAME, Email ID, EmpStatus, MobileNo, Grade_Code)`] };
  const c = { unit: at('UNIT'), loc: at('LOCATION'), dept: at('DEPARTMENT'), bl: at('BUSINESS LINE'), co: at('COMPANY'), prod: at('PRODUCT'), client: at('CLIENT'), cc: at('COST CENTRE'),
    gloc: at('LOCATION', 2), ic: at('INTERCOMPANY'), f1: at('F1'), f2: at('F2'), mgr: at('REPORTINGMANAGER'), mgrCode: at('EMP CODE') };
  const rows: EmpRow[] = []; const problems: string[] = [];
  for (let r = hdrRow + 1; r <= ws.rowCount; r++) {
    const v = (ws.getRow(r).values as any[]).slice(1);
    const g = (i: number) => i >= 0 ? v[i] : null;
    const code = txt(g(need.code))?.toUpperCase();
    if (!code) continue;
    const status = txt(g(need.status));
    const mob = txt(g(need.mobile))?.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '').replace(/^0(?=\d{10}$)/, '') ?? null;
    rows.push({ code, name: txt(g(need.name)) ?? code, unit: txt(g(c.unit)), location: txt(g(c.loc)), department: txt(g(c.dept)), business_line: txt(g(c.bl)),
      seg_company: seg(g(c.co), 2), seg_product: seg(g(c.prod), 4), seg_client: seg(g(c.client), 4), seg_cost_centre: seg(g(c.cc), 3), seg_location: seg(g(c.gloc), 3),
      seg_intercompany: seg(g(c.ic), 2) ?? '00', seg_future1: seg(g(c.f1), 4) ?? '0000', seg_future2: seg(g(c.f2), 3) ?? '000',
      reporting_manager: txt(g(c.mgr)), reporting_manager_code: txt(g(c.mgrCode))?.toUpperCase() ?? null,
      email: txt(g(need.email))?.toLowerCase() ?? null, hr_status: status, mobile: mob || null, grade_code: txt(g(need.grade))?.toUpperCase() ?? null,
      active: ACTIVE.includes(String(status ?? '').toUpperCase().replace(/\s+/g, ' ')) || ACTIVE.includes(String(status ?? '').toUpperCase().replace(/\s+/g, '')) });
  }
  return { rows, problems };
}

/** The load report: counts per unit and grade, and every row that needs HR / Master Data before go-live (design §5d, plan point 2). */
export async function loadReport(db: Q, rows: EmpRow[]) {
  const byCode = new Map<string, EmpRow[]>();
  for (const r of rows) byCode.set(r.code, [...(byCode.get(r.code) ?? []), r]);
  const active = rows.filter(r => r.active);
  const activeCodes = new Set(active.map(r => r.code));
  const allCodes = new Set(rows.map(r => r.code));
  const emails = new Map<string, number>(); for (const r of active) if (r.email) emails.set(r.email, (emails.get(r.email) ?? 0) + 1);
  const mobiles = new Map<string, number>(); for (const r of active) if (r.mobile) mobiles.set(r.mobile, (mobiles.get(r.mobile) ?? 0) + 1);
  const list = (f: (r: EmpRow) => string | null) => active.map(r => { const why = f(r); return why ? { code: r.code, name: r.name, unit: r.unit, why } : null; }).filter(Boolean) as { code: string; name: string; unit: string | null; why: string }[];
  const levels: Record<string, number> = {}; const noLevel: string[] = [];
  for (const r of active) { const l = await levelOfGrade(db, r.grade_code); if (l) levels[l] = (levels[l] ?? 0) + 1; else noLevel.push(r.code); }
  const count = (f: (r: EmpRow) => string | null) => { const o: Record<string, number> = {}; for (const r of active) { const k = f(r) ?? '(empty)'; o[k] = (o[k] ?? 0) + 1; } return o; };
  return {
    rows: rows.length, active: active.length, leavers: rows.length - active.length,
    byUnit: count(r => r.unit), byGrade: count(r => r.grade_code), byLevel: levels, byHrStatus: (() => { const o: Record<string, number> = {}; for (const r of rows) { const k = r.hr_status ?? '(empty)'; o[k] = (o[k] ?? 0) + 1; } return o; })(),
    email: { company: active.filter(r => r.email && emailOk(r.email) && isCompanyMail(r.email)).length, personal: active.filter(r => r.email && emailOk(r.email) && !isCompanyMail(r.email)).length,
      missing: list(r => !r.email ? 'No e-mail' : !emailOk(r.email) ? `E-mail not valid: ${r.email}` : (emails.get(r.email) ?? 0) > 1 ? `E-mail used by ${emails.get(r.email)} active employees` : null) },
    mobile: list(r => !r.mobile ? 'No mobile' : !/^[6-9]\d{9}$/.test(r.mobile) ? `Not a 10-digit mobile: ${r.mobile}` : (mobiles.get(r.mobile) ?? 0) > 1 ? 'Mobile used by another active employee' : null),
    manager: list(r => !r.reporting_manager_code ? 'No reporting manager code' : r.reporting_manager_code === r.code ? 'Own reporting manager'
      : !allCodes.has(r.reporting_manager_code) ? `Manager code ${r.reporting_manager_code} not in the file` : !activeCodes.has(r.reporting_manager_code) ? `Manager ${r.reporting_manager_code} has left` : null),
    grade: list(r => !r.grade_code ? 'No grade' : noLevel.includes(r.code) ? `Grade ${r.grade_code} not in the grade map (Masters › Expense grade map)` : null),
    company: list(r => !r.seg_company ? 'No company segment' : !orgOfEmployee(r) ? `Company ${r.seg_company} is not one of the 5 India units` : null),
    duplicates: [...byCode.entries()].filter(([, v]) => v.length > 1).map(([code, v]) => ({ code, rows: v.length, active: v.filter(x => x.active).length })),
  };
}

/** Step 1 (maker): the file is read and kept with its report; nothing changes yet. */
export async function uploadLoad(db: Q, f: { name: string; sha: string; buf: Buffer }, by: number): Promise<{ id: number; report: any; problems: string[] }> {
  const { rows, problems } = await parseEmployeeFile(f.buf);
  if (!rows.length) throw Object.assign(new Error(problems.join('; ') || 'No employees found in the file'), { status: 400 });
  if ((await db.query(`SELECT 1 FROM exp_emp_load WHERE status='PENDING'`)).rowCount) throw Object.assign(new Error('An earlier employee file waits for approval: approve or reject it first'), { status: 400 });
  // a later row of the same code wins only when it is the active one (the HR file has a leaver row and a re-joiner row)
  const keep = new Map<string, EmpRow>(); for (const r of rows) { const ex = keep.get(r.code); if (!ex || (r.active && !ex.active)) keep.set(r.code, r); }
  const report = await loadReport(db, rows);
  const id = Number((await db.query(`INSERT INTO exp_emp_load(file_name, sha256, rows, report, uploaded_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [f.name, f.sha, JSON.stringify([...keep.values()]), JSON.stringify({ ...report, problems }), by])).rows[0].id);
  await audit(db, { actorId: by, action: 'EXP_EMPLOYEE_FILE_UPLOADED', entity: 'exp_emp_load', entityKey: String(id), newValue: { file: f.name, rows: rows.length, active: report.active } });
  return { id, report, problems };
}

/** Step 2 (checker, never the uploader): the Employee master gets the rows - new codes added, changes applied, leavers ended. */
export async function decideLoad(db: Q, id: number, by: number, ok: boolean, note: string): Promise<any> {
  const l = (await db.query(`SELECT * FROM exp_emp_load WHERE id=$1 FOR UPDATE`, [id])).rows[0];
  if (!l || l.status !== 'PENDING') throw Object.assign(new Error('Nothing waiting'), { status: 400 });
  if (Number(l.uploaded_by) === by) throw Object.assign(new Error('The person who loaded the file cannot approve it'), { status: 403 });
  if (!ok) {
    await db.query(`UPDATE exp_emp_load SET status='REJECTED', decided_by=$2, decided_at=now(), decision_note=$3 WHERE id=$1`, [id, by, note]);
    await audit(db, { actorId: by, action: 'EXP_EMPLOYEE_FILE_REJECTED', entity: 'exp_emp_load', entityKey: String(id), newValue: { note } });
    return { status: 'REJECTED' };
  }
  const res = { added: 0, changed: 0, ended: 0, reopened: 0, unchanged: 0, loginsEnded: 0 };
  const fields = ['name', 'unit', 'location', 'department', 'business_line', 'seg_company', 'seg_product', 'seg_client', 'seg_cost_centre', 'seg_location', 'seg_intercompany',
    'seg_future1', 'seg_future2', 'reporting_manager', 'reporting_manager_code', 'email', 'hr_status', 'mobile', 'grade_code'] as const;
  for (const r of l.rows as EmpRow[]) {
    const ex = (await db.query(`SELECT * FROM employee WHERE code=$1`, [r.code])).rows[0];
    const email = r.email && emailOk(r.email) ? r.email : ex?.email ?? null;
    const vals: Record<string, any> = { ...Object.fromEntries(fields.map(k => [k, (r as any)[k] ?? null])), email, email_personal: !!email && !isCompanyMail(email) };
    if (!ex) {
      if (!r.active) continue;                                   // a leaver never in the master: not added
      const k = Object.keys(vals);
      await db.query(`INSERT INTO employee(code, ${k.join(',')}, status, load_ref) VALUES ($1, ${k.map((_, i) => `$${i + 2}`).join(',')}, 'ACTIVE', $${k.length + 2})`, [r.code, ...Object.values(vals), l.ref]);
      res.added++; continue;
    }
    const diff = Object.entries(vals).filter(([k, v]) => String(ex[k] ?? '') !== String(v ?? ''));
    const status = r.active ? 'ACTIVE' : 'ENDED';
    if (!diff.length && ex.status === status) { res.unchanged++; continue; }
    const set = [...diff.map(([k], i) => `${k}=$${i + 2}`), `status=$${diff.length + 2}`, `end_date=$${diff.length + 3}`, `load_ref=$${diff.length + 4}`, 'updated_at=now()'];
    await db.query(`UPDATE employee SET ${set.join(', ')} WHERE code=$1`, [r.code, ...diff.map(([, v]) => v), status, status === 'ENDED' ? (ex.end_date ?? new Date()) : null, l.ref]);
    if (status === 'ENDED' && ex.status !== 'ENDED') {
      res.ended++;
      // a leaver's Employee role ends with them (other portal roles are handled in Users and roles)
      const u = (await db.query(`UPDATE role_grant g SET status='REVOKED', revoked_by=$2, revoked_at=now() FROM app_user u WHERE u.id=g.app_user_id AND u.employee_code=$1 AND g.role_code='EMPLOYEE' AND g.status='ACTIVE' RETURNING g.id`, [r.code, by])).rowCount ?? 0;
      res.loginsEnded += u;
    } else if (status === 'ACTIVE' && ex.status === 'ENDED') res.reopened++;
    else res.changed++;
  }
  await db.query(`UPDATE exp_emp_load SET status='APPROVED', decided_by=$2, decided_at=now(), decision_note=$3, applied=$4 WHERE id=$1`, [id, by, note, JSON.stringify(res)]);
  await audit(db, { actorId: by, action: 'EXP_EMPLOYEE_FILE_APPLIED', entity: 'exp_emp_load', entityKey: String(id), newValue: res });
  return { status: 'APPROVED', ...res };
}

/** Who can get an Expenses sign-in now: active, grade with claims (not L0), a usable e-mail not used by another login, no login yet. */
export async function loginCandidates(db: Q): Promise<{ ready: any[]; blocked: any[] }> {
  const emps = (await db.query(`SELECT e.code, e.name, e.email, e.grade_code, e.unit, u.id AS user_id, u.status AS user_status,
                                       (SELECT 1 FROM role_grant g WHERE g.app_user_id=u.id AND g.role_code='EMPLOYEE' AND g.status IN ('ACTIVE','PENDING') LIMIT 1) AS has_role,
                                       (SELECT id FROM app_user x WHERE lower(x.login_id)=lower(e.email) AND (x.employee_code IS DISTINCT FROM e.code) LIMIT 1) AS other_login,
                                       -- v48k: an ended login with this e-mail (a leaver who came back): a new login would clash; the Admin reopens it in Users
                                       (SELECT id FROM app_user x WHERE lower(x.login_id)=lower(e.email) AND x.status='ENDED' LIMIT 1) AS ended_login
                                  FROM employee e LEFT JOIN app_user u ON u.employee_code=e.code AND u.status <> 'ENDED' WHERE e.status='ACTIVE' ORDER BY e.code`)).rows;
  const ready: any[] = [], blocked: any[] = [];
  for (const e of emps) {
    if (e.has_role) continue;
    const level = await levelOfGrade(db, e.grade_code);
    const why = !level ? `Grade ${e.grade_code ?? '(empty)'} not in the grade map` : level === 'NO_CLAIMS' ? null
      : !emailOk(e.email) ? 'No usable e-mail in the employee master (Master Data)' : e.other_login ? `E-mail ${e.email} is the login of another user`
      : !e.user_id && e.ended_login ? `E-mail ${e.email} belongs to an ended login – reopen it in Users (Change access)` : null;
    if (level === 'NO_CLAIMS') continue;                         // L0: no claims, no login for Expenses (E5)
    (why ? blocked : ready).push({ code: e.code, name: e.name, email: e.email, unit: e.unit, grade: e.grade_code, level, userId: e.user_id ? Number(e.user_id) : null, why });
  }
  return { ready, blocked };
}

export async function requestLogins(db: Q, codes: string[], by: number): Promise<number> {
  if (!codes.length) throw Object.assign(new Error('Pick the employees'), { status: 400 });
  if ((await db.query(`SELECT 1 FROM exp_login_batch WHERE status='PENDING'`)).rowCount) throw Object.assign(new Error('An earlier batch of sign-ins waits for approval'), { status: 400 });
  const id = Number((await db.query(`INSERT INTO exp_login_batch(codes, requested_by) VALUES ($1,$2) RETURNING id`, [JSON.stringify([...new Set(codes)]), by])).rows[0].id);
  await audit(db, { actorId: by, action: 'EXP_LOGINS_REQUESTED', entity: 'exp_login_batch', entityKey: String(id), newValue: { count: codes.length } });
  return id;
}

/** A second Admin approves: an existing staff login gets the Employee role; others get a new login (set-password link to the e-mail on record). */
export async function decideLogins(db: Q, id: number, by: number, ok: boolean, note: string, issueLink: (db: Q, userId: number, login: string) => Promise<void>): Promise<any> {
  const b = (await db.query(`SELECT * FROM exp_login_batch WHERE id=$1 FOR UPDATE`, [id])).rows[0];
  if (!b || b.status !== 'PENDING') throw Object.assign(new Error('Nothing waiting'), { status: 400 });
  if (Number(b.requested_by) === by) throw Object.assign(new Error('The Admin who asked for the sign-ins cannot approve them'), { status: 403 });
  if (!ok) { await db.query(`UPDATE exp_login_batch SET status='REJECTED', decided_by=$2, decided_at=now(), decision_note=$3 WHERE id=$1`, [id, by, note]); return { status: 'REJECTED' }; }
  const { ready } = await loginCandidates(db);
  const ok1 = new Map(ready.map(r => [r.code, r]));
  const res = { created: 0, roleAdded: 0, skipped: [] as string[] };
  for (const code of b.codes as string[]) {
    const r = ok1.get(code);
    if (!r) { res.skipped.push(code); continue; }
    let uid = r.userId as number | null;
    if (!uid) {
      uid = Number((await db.query(`INSERT INTO app_user(login_id, full_name, user_type, employee_code, created_by, request_ref) VALUES ($1,$2,'STAFF',$3,$4,$5) RETURNING id`,
        [r.email, r.name, code, by, `Expenses sign-ins batch ${id}`])).rows[0].id);
      await audit(db, { actorId: by, action: 'USER_CREATED', entity: 'app_user', entityKey: r.email, newValue: { employee: code, via: `exp_login_batch ${id}` } });
      await issueLink(db, uid, r.email);
      res.created++;
    } else res.roleAdded++;
    await db.query(`INSERT INTO role_grant(app_user_id, role_code, status, reason, requested_by, decided_by, decided_at) VALUES ($1,'EMPLOYEE','ACTIVE',$2,$3,$4,now())`,
      [uid, `Expenses sign-ins batch ${id}`, b.requested_by, by]);
  }
  await db.query(`UPDATE exp_login_batch SET status='APPROVED', decided_by=$2, decided_at=now(), decision_note=$3, result=$4 WHERE id=$1`, [id, by, note, JSON.stringify(res)]);
  await audit(db, { actorId: by, action: 'EXP_LOGINS_APPROVED', entity: 'exp_login_batch', entityKey: String(id), newValue: res });
  return { status: 'APPROVED', ...res };
}

/** v48k (review S1): what one sign-in batch holds, shown to the approving Admin before Approve / Reject – per employee code, name, unit,
 *  grade and policy level, e-mail, and what approval does (new login with a set-password link, Employee role added to the existing
 *  login, or skipped with the reason). */
export async function batchDetail(db: Q, id: number): Promise<any> {
  const b = (await db.query(`SELECT b.*, u.full_name AS requested_by_name, d.full_name AS decided_by_name FROM exp_login_batch b
                               LEFT JOIN app_user u ON u.id=b.requested_by LEFT JOIN app_user d ON d.id=b.decided_by WHERE b.id=$1`, [id])).rows[0];
  if (!b) return null;
  const codes = (b.codes ?? []) as string[];
  const { ready, blocked } = b.status === 'PENDING' ? await loginCandidates(db) : { ready: [], blocked: [] };
  const r1 = new Map(ready.map(r => [r.code, r])); const b1 = new Map(blocked.map(r => [r.code, r]));
  const emps = new Map((await db.query(`SELECT code, name, unit, grade_code, email FROM employee WHERE code = ANY($1)`, [codes])).rows.map(r => [r.code, r]));
  const rows = codes.map(code => {
    const e = emps.get(code); const r = r1.get(code); const x = b1.get(code);
    const action = b.status !== 'PENDING' ? (b.result?.skipped ?? []).includes(code) ? 'Skipped' : 'Done'
      : r ? (r.userId ? 'Employee role added to the existing login' : 'New login – set-password link to the e-mail') : `Skipped – ${x?.why ?? 'no longer ready (left, L0 or already has the role)'}`;
    return { code, name: e?.name ?? r?.name ?? null, unit: e?.unit ?? null, grade: e?.grade_code ?? null, level: r?.level ?? x?.level ?? null, email: e?.email ?? null, action };
  });
  return { id: Number(b.id), status: b.status, requestedBy: Number(b.requested_by), requestedByName: b.requested_by_name, requestedAt: b.requested_at,
    decidedByName: b.decided_by_name, decidedAt: b.decided_at, note: b.decision_note, result: b.result, rows,
    counts: { total: rows.length, newLogins: rows.filter(r => r.action.startsWith('New login')).length, roleAdded: rows.filter(r => r.action.startsWith('Employee role')).length,
      skipped: rows.filter(r => r.action.startsWith('Skipped')).length } };
}
