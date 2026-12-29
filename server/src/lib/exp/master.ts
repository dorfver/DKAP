// v48h employee expenses, stage 1 (build plan claude/DK_AP_Expense_Build_Plan.md; design §3, §5a, §5c, §5d): settings and the Finance
// masters the policy checks read - grade map, levels, limits by level and city class, class A cities, mileage rates, expense types.
import type { Q } from '../../db.js';

export type ExpCfg = { enabled: boolean; dueDay: number; mobileMax: number; mobileYears: number; intlDays: number; mileageDays: number; gstWaitMonths: number;
  maxFileMb: number; aiReading: boolean; dupDays: number; gstPrepareRole: string; gstApproveRole: string; advanceAccount: string; go_live: string | null;
  gstJournalCategory: string; gstDays?: number };
export async function expCfg(db: Q): Promise<ExpCfg> {
  const v = (await db.query(`SELECT value FROM setting WHERE key='expenses'`)).rows[0]?.value ?? {};
  return { enabled: false, dueDay: 10, mobileMax: 10000, mobileYears: 4, intlDays: 15, mileageDays: 30, gstWaitMonths: 3, maxFileMb: 20, aiReading: true, dupDays: 120,
    gstPrepareRole: 'AP_FINANCE', gstApproveRole: 'GST_TAX', advanceAccount: '436201', go_live: null, gstJournalCategory: 'DK EXPENSE PROVISION', ...v };
}

/** company segment -> ORG_ID (5 India units) */
export const COMPANY_ORG: Record<string, number> = { '11': 722, '12': 102, '13': 1193, '14': 1499, '21': 1801 };
export const ORG_COMPANY: Record<number, string> = { 722: '11', 102: '12', 1193: '13', 1499: '14', 1801: '21' };
export const UNIT_ORG: Record<string, number> = { 'TALOJA / MUMBAI': 722, TALOJA: 722, MUMBAI: 722, DADRA: 102, DAHEJ: 1193, LOTE: 1499, FILTRA: 1499, MUNDRA: 1801 };
export const orgOfEmployee = (e: { seg_company?: string | null; unit?: string | null }) =>
  COMPANY_ORG[String(e.seg_company ?? '')] ?? UNIT_ORG[String(e.unit ?? '').trim().toUpperCase()] ?? null;

const ds = (d: any) => d == null ? null : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
export const today = (now = new Date()) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/** Policy level of a grade on a date: an exact grade row wins over a prefix row (L2* ...), the newest valid-from on or before the date. */
export async function levelOfGrade(db: Q, grade: string | null | undefined, on?: string | null): Promise<string | null> {
  const g = String(grade ?? '').trim().toUpperCase();
  if (!g) return null;
  const rows = (await db.query(`SELECT upper(grade) AS grade, level, valid_from FROM exp_grade_map WHERE status='ACTIVE' AND valid_from <= COALESCE($1::date, CURRENT_DATE) ORDER BY valid_from DESC`, [on ?? null])).rows;
  const exact = rows.find(r => r.grade === g);
  if (exact) return exact.level;
  const pre = rows.filter(r => r.grade.endsWith('*') && g.startsWith(r.grade.slice(0, -1))).sort((a, b) => b.grade.length - a.grade.length || (ds(b.valid_from)! > ds(a.valid_from)! ? 1 : -1))[0];
  return pre?.level ?? null;
}

export async function levelRow(db: Q, level: string | null) {
  return level ? (await db.query(`SELECT * FROM exp_level WHERE level=$1 AND status='ACTIVE'`, [level])).rows[0] ?? null : null;
}

/** Class of a city: A when listed (Delhi and NCR = Delhi, Noida, Gurugram), else B. Empty -> null (the employee names the city). */
export async function cityClass(db: Q, city: string | null | undefined): Promise<'A' | 'B' | null> {
  const c = String(city ?? '').trim();
  if (!c) return null;
  const r = (await db.query(`SELECT class FROM exp_city WHERE status='ACTIVE' AND (upper(city)=upper($1) OR upper(group_name)=upper($1)) LIMIT 1`, [c])).rows[0];
  return (r?.class as 'A' | 'B') ?? 'B';
}

/** The limit valid on a date for a level, kind and class (ANY rows apply to both classes); undefined = no row, null = at actuals. */
export async function limitOf(db: Q, level: string, kind: string, cls: 'A' | 'B' | null, on: string): Promise<number | null | undefined> {
  const r = (await db.query(`SELECT amount FROM exp_limit WHERE status='ACTIVE' AND level=$1 AND kind=$2 AND (city_class=$3 OR city_class='ANY') AND valid_from <= $4::date
                               ORDER BY (city_class='ANY'), valid_from DESC LIMIT 1`, [level, kind, cls ?? 'B', on])).rows[0];
  if (!r) return undefined;
  return r.amount == null ? null : Number(r.amount);
}
export async function mileageRate(db: Q, vehicle: string, on: string): Promise<number | null> {
  const r = (await db.query(`SELECT rate FROM exp_mileage WHERE status='ACTIVE' AND vehicle=$1 AND valid_from <= $2::date ORDER BY valid_from DESC LIMIT 1`, [vehicle, on])).rows[0];
  return r ? Number(r.rate) : null;
}
export async function expType(db: Q, code: string) {
  return (await db.query(`SELECT * FROM exp_type WHERE code=$1`, [code])).rows[0] ?? null;
}

/** The employee record and the policy level behind a portal user (Employee role). */
export async function employeeOfUser(db: Q, userId: number) {
  const e = (await db.query(`SELECT e.* FROM app_user u JOIN employee e ON e.code=u.employee_code WHERE u.id=$1`, [userId])).rows[0];
  if (!e) return null;
  const level = await levelOfGrade(db, e.grade_code);
  return { ...e, level, org_id: orgOfEmployee(e) };
}

/** Full account: natural account of the type + the employee's other segments (design §4 point 8). */
export function accountFor(e: any, natural: string, split?: { product?: string; client?: string; costCentre?: string; location?: string } | null) {
  return [e.seg_company, natural, split?.product ?? e.seg_product, split?.client ?? e.seg_client, split?.costCentre ?? e.seg_cost_centre, split?.location ?? e.seg_location,
    e.seg_intercompany ?? '00', e.seg_future1 ?? '0000', e.seg_future2 ?? '000'].join('.');
}
