import { ROLE_WORDS, settingRole } from '../lib/owners.js';
import type { FastifyInstance } from 'fastify';
import { ouName, ouNames } from '../lib/ou.js';
import { z, type ZodTypeAny } from 'zod';
import type pg from 'pg';
import { pool, tx, type Q } from '../db.js';
import { audit } from '../lib/audit.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { inLov, lovList } from '../lib/lov.js';
import { zeroSegmentErrors, zeroSegmentFields } from '../lib/gl.js';

const seg = (n: number) => z.string().trim().regex(new RegExp(`^\\d{1,${n}}$`), `up to ${n} digits`);
const opt = (s: ZodTypeAny) => s.optional().nullable();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date as YYYY-MM-DD');

type Master = {
  table: string; key: string; keyIsNumber?: boolean; label: string;
  listFrom?: string;   // list query source when the page shows more than the table (e.g. names)
  editRoles: string[];                  // who may request a change
  approveRoles?: string[];              // v48e (4.32): who approves (default AP Finance); never the requester
  schema: z.ZodObject<z.ZodRawShape>;   // fields a change may set
  search: string[];                     // columns searched by ?q=
  order: string;
  end: (c: pg.PoolClient, key: string) => Promise<void>;
  validate?: (c: pg.PoolClient, v: Record<string, unknown>) => Promise<string | null>;
  /** fields the portal fills from the picked values (names, e-mails, descriptions) – never typed (Mitesh 23-Nov) */
  fill?: (c: pg.PoolClient, v: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** field → list of values it must come from (checked for every field the request sets) */
  lov?: Record<string, string | ((v: Record<string, unknown>) => { set: string; parent?: string; value?: unknown })>;
};

/** Who may request / approve a change of this entry of the master (v48e 4.32: lib/owners.ts). */
export function rolesOf(m: { table: string; editRoles: string[]; approveRoles?: string[] }, key?: string | null): { edit: string[]; approve: string[] } {
  // v48f (tracker row 9, one-time vendor design §3): the one-time vendor limit changes only with AVP / VP Finance approval
  if (m.table === 'setting' && key === 'one_time_vendor') return { edit: ['AP_ADMIN'], approve: ['AVP_FINANCE'] };
  if (m.table === 'setting' && key) { const r = settingRole(key); return { edit: [r], approve: [r] }; }
  return { edit: m.editRoles, approve: m.approveRoles ?? ['AP_FINANCE'] };
}

const UNIT_COMPANY: Record<string, string> = { 'Taloja / Mumbai': '11', Taloja: '11', Dadra: '12', Dahej: '13', Lote: '14', Mundra: '21' };

export const MASTERS: Record<string, Master> = {
  employee: {
    table: 'employee', key: 'code', label: 'Employee master', editRoles: ['AP_FINANCE'], order: 'name',
    search: ['code', 'name', 'department', 'location', 'unit'],
    schema: z.object({
      code: z.string().trim().min(2).max(20), name: z.string().trim().min(2).max(120),
      unit: opt(z.string().max(60)), location: opt(z.string().max(60)), department: opt(z.string().max(80)),
      business_line: opt(z.string().max(80)), seg_company: opt(seg(2)), seg_product: opt(seg(4)), seg_client: opt(seg(4)),
      seg_cost_centre: opt(seg(3)), seg_location: opt(seg(3)), seg_intercompany: opt(seg(2)), seg_future1: opt(seg(4)),
      seg_future2: opt(seg(3)), reporting_manager: opt(z.string().max(120)),
      reporting_manager_code: opt(z.string().trim().max(20)), email: opt(z.string().trim().email().max(120)),
      // v48h (design 5d): grade (policy level through Masters › Expense grade map) and mobile, changed by maker-checker like the other fields
      grade_code: opt(z.string().trim().toUpperCase().max(10)), mobile: opt(z.string().trim().regex(/^[6-9]\d{9}$/, '10-digit mobile')),
    }),
    lov: { unit: 'unit', location: 'emp_location', department: 'department', business_line: 'emp_business_line',
           seg_company: 'gl_company', seg_product: 'gl_product', seg_client: 'gl_client', seg_cost_centre: 'gl_cost_centre',
           seg_location: 'gl_location', seg_intercompany: 'gl_intercompany', seg_future1: 'gl_future1', seg_future2: 'gl_future2',
           reporting_manager: 'employee_name', reporting_manager_code: 'employee_code', grade_code: 'exp_grade' },
    validate: async (c, v) => {
      if (v.reporting_manager_code && v.reporting_manager_code === v.code) return 'An employee cannot be their own reporting manager';
      // v48a point 12 (Decision Log 4.05 / 4.06): the cost centre must belong to the department (Department ↔ cost centre master,
      // kept by AP Finance); a department with no rows in that master is not checked yet
      if (v.department && v.seg_cost_centre) {
        const ok = (await c.query(`SELECT cost_centre FROM department_cost_centre WHERE status='ACTIVE' AND department=$1 ORDER BY cost_centre`, [v.department])).rows.map(r => String(r.cost_centre));
        if (ok.length && !ok.includes(String(v.seg_cost_centre)))
          return `Cost centre ${v.seg_cost_centre} is not a cost centre of ${v.department} (allowed: ${ok.join(', ')} – Masters › Department ↔ cost centre)`;
      }
      const want = UNIT_COMPANY[String(v.unit ?? '')];
      if (want && v.seg_company && v.seg_company !== want) return `Company ${v.seg_company} does not match unit ${v.unit} (expected ${want})`;
      if (v.reporting_manager && v.reporting_manager === v.name) return 'An employee cannot be their own reporting manager';
      return zeroSegmentFields(v, { seg_product: 'Product', seg_client: 'Client', seg_cost_centre: 'Cost centre', seg_location: 'Location' });
    },
    end: async (c, k) => { await c.query(`UPDATE employee SET status='ENDED', end_date=CURRENT_DATE, updated_at=now() WHERE code=$1`, [k]); },
  },
  // v44 (Mitesh 26-Nov): who owns which work, by location and bill kind; 1st owner, then 2nd owner when the 1st is away
  work_owner: {
    table: 'work_owner', key: 'id', keyIsNumber: true, label: 'Work owners (My work)', editRoles: ['AP_ADMIN'], approveRoles: ['AP_ADMIN'], order: 'work_type, location, bill_kind',
    search: ['work_type', 'location', 'owner1_name', 'owner2_name', 'owner1_login', 'owner2_login', 'note'],
    schema: z.object({
      work_type: z.enum(['AP_REVIEW', 'INDEXING', 'DIRECT_TAX', 'MSME_UPDATE', 'BANK_CHANGE']), location: opt(z.string().max(60)),
      bill_kind: z.enum(['ALL', 'PO', 'NONPO']).default('ALL'),
      owner1_login: opt(z.string().trim().max(120)), owner2_login: opt(z.string().trim().max(120)), note: opt(z.string().max(200)),
    }),
    lov: { location: 'work_location', owner1_login: 'staff_user', owner2_login: 'staff_user' },
    fill: async (c, v) => {
      const nm = async (l: unknown) => l ? (await c.query('SELECT full_name FROM app_user WHERE lower(login_id)=lower($1)', [l])).rows[0]?.full_name ?? null : null;
      // seeded rows carry names until the person is a portal user (Mitesh's table); a picked login replaces the name
      return { owner1_name: v.owner1_login ? await nm(v.owner1_login) : v.owner1_name ?? null, owner2_name: v.owner2_login ? await nm(v.owner2_login) : v.owner2_name ?? null };
    },
    // v46j (3.44 point 1): one row per work type, location and bill kind, and no "All" row next to a PO / NONPO row for the same
    // work and location - checked when the change is requested, in plain words (02-Dec: approval failed on a duplicate key)
    validate: async (c, v) => {
      if (v.owner1_login && v.owner1_login === v.owner2_login) return 'The 2nd owner must be a different person';
      const WT: Record<string, string> = { AP_REVIEW: 'AP review', INDEXING: 'Indexing', DIRECT_TAX: 'Direct Tax', MSME_UPDATE: 'MSME update', BANK_CHANGE: 'Bank change' };
      const BK: Record<string, string> = { ALL: 'All', PO: 'PO', NONPO: 'NONPO' };
      const kind = String(v.bill_kind ?? 'ALL');
      const clash = (await c.query(
        `SELECT bill_kind, COALESCE(owner1_name, owner1_login, '-') AS o1, COALESCE(owner2_name, owner2_login, '-') AS o2 FROM work_owner
          WHERE status='ACTIVE' AND work_type=$1 AND location IS NOT DISTINCT FROM $2 AND ($3::int IS NULL OR id<>$3)
            AND (bill_kind=$4 OR $4='ALL' OR bill_kind='ALL') ORDER BY bill_kind`,
        [v.work_type, v.location ?? null, v.id == null ? null : Number(v.id), kind])).rows;
      if (!clash.length) return null;
      const where = `${WT[String(v.work_type)] ?? v.work_type} · ${v.location ?? 'any location'}`;
      const x = clash[0];
      return x.bill_kind === kind
        ? `${where} · ${BK[kind]} already exists (owners ${x.o1} / ${x.o2}). Change that row instead, or end it first.`
        : `${where} already has a ${BK[x.bill_kind]} row (owners ${x.o1} / ${x.o2}). A location has either one "All" row or separate PO and NONPO rows - change or end the ${BK[x.bill_kind]} row first.`;
    },
    end: async (c, k) => { await c.query(`UPDATE work_owner SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  // v47 (3.49 / 3.50): who in Stores fixes GRNs, per OU and location - 1st owner, 2nd when the 1st is away (portal logins)
  stores_contact: {
    table: 'stores_contact', key: 'id', keyIsNumber: true, label: 'Stores and QC contacts', editRoles: ['AP_ADMIN'], approveRoles: ['AP_ADMIN'], order: 'org_id, location, team',
    search: ['location', 'team', 'owner1_name', 'owner2_name', 'owner1_login', 'owner2_login', 'note'],
    // v48e (4.29 point 3): team STORES (GRN / receipt fixes, delivery) or QC (quality approval pending), one row per unit, location and team
    schema: z.object({ org_id: z.coerce.number().int(), location: z.string().trim().min(2).max(60), team: z.enum(['STORES', 'QC']).default('STORES'),
      owner1_login: z.string().trim().min(3).max(120), owner2_login: opt(z.string().trim().max(120)), note: opt(z.string().max(200)) }),
    lov: { org_id: 'ou', location: 'work_location', owner1_login: 'staff_user', owner2_login: 'staff_user' },
    fill: async (c, v) => {
      const nm = async (l: unknown) => l ? (await c.query('SELECT full_name FROM app_user WHERE lower(login_id)=lower($1)', [l])).rows[0]?.full_name ?? null : null;
      return { owner1_name: await nm(v.owner1_login), owner2_name: await nm(v.owner2_login) };
    },
    validate: async (c, v) => {
      if (v.owner2_login && v.owner1_login === v.owner2_login) return 'The 2nd owner must be a different person';
      return (await c.query(`SELECT 1 FROM stores_contact WHERE status='ACTIVE' AND org_id=$1 AND lower(location)=lower($2) AND COALESCE(team,'STORES')=$4 AND ($3::int IS NULL OR id<>$3)`,
        [v.org_id, v.location, v.id != null ? Number(v.id) : null, v.team ?? 'STORES'])).rowCount ? `This unit and location already have ${v.team === 'QC' ? 'QC' : 'Stores'} contacts: change that row instead` : null;
    },
    end: async (c, k) => { await c.query(`UPDATE stores_contact SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  department_hod: {
    table: 'department_hod', key: 'department', label: 'Department HOD (escalations)', editRoles: ['AP_ADMIN'], approveRoles: ['AP_ADMIN'], order: 'department',
    search: ['department', 'hod_login', 'hod_name', 'note'],
    schema: z.object({ department: z.string().trim().min(2).max(80), hod_login: z.string().trim().max(120), note: opt(z.string().max(200)) }),
    lov: { department: 'department', hod_login: 'staff_user' },
    fill: async (c, v) => ({ hod_name: (await c.query('SELECT full_name FROM app_user WHERE lower(login_id)=lower($1)', [v.hod_login])).rows[0]?.full_name ?? null }),
    end: async (c, k) => { await c.query(`UPDATE department_hod SET status='ENDED', updated_at=now() WHERE department=$1`, [k]); },   // v45: never deleted
  },
  // v46d (Mitesh 30-Nov point 5): HOD per OU + cost centre; empty OU = all OUs
  cost_centre_hod: {
    table: 'cost_centre_hod', key: 'id', keyIsNumber: true, label: 'Department HOD (OU + cost centre)', editRoles: ['AP_ADMIN'], approveRoles: ['AP_ADMIN'], order: 'cost_centre, org_id NULLS FIRST',
    search: ['cost_centre', 'hod_login', 'hod_name', 'note'],
    schema: z.object({ org_id: z.coerce.number().int().nullable().optional(), cost_centre: z.string().trim().min(2).max(10), hod_login: z.string().trim().max(120), note: opt(z.string().max(200)) }),
    lov: { org_id: 'ou', cost_centre: 'gl_cost_centre', hod_login: 'staff_user' },
    fill: async (c, v) => ({ org_id: v.org_id || null, hod_name: (await c.query('SELECT full_name FROM app_user WHERE lower(login_id)=lower($1)', [v.hod_login])).rows[0]?.full_name ?? null }),
    // one active row per OU (or all OUs) + cost centre (also the unique index cost_centre_hod_uk); on a change the row itself (merged id) is left out
    validate: async (c, v) => {
      if ((await c.query(`SELECT 1 FROM cost_centre_hod WHERE status='ACTIVE' AND COALESCE(org_id,0)=COALESCE($1::int,0) AND cost_centre=$2 AND ($3::int IS NULL OR id<>$3)`,
        [v.org_id || null, v.cost_centre, v.id != null ? Number(v.id) : null])).rowCount) return 'This OU and cost centre already have an HOD: change that row instead';
      // v48a point 13 (Decision Log 4.05): an OU row with the same HOD as the All-OUs row adds nothing
      if (v.org_id && (await c.query(`SELECT 1 FROM cost_centre_hod WHERE status='ACTIVE' AND org_id IS NULL AND cost_centre=$1 AND lower(hod_login)=lower($2) AND ($3::int IS NULL OR id<>$3)`,
        [v.cost_centre, v.hod_login, v.id != null ? Number(v.id) : null])).rowCount)
        return `Already covered: the All OUs row of cost centre ${v.cost_centre} has the same HOD – an OU row is only needed when that unit has a different HOD`;
      return null;
    },
    end: async (c, k) => { await c.query(`UPDATE cost_centre_hod SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  // v48a point 12 (Decision Log 4.05 / 4.06): which cost centres belong to which department; kept by AP Finance (maker-checker)
  department_cost_centre: {
    table: 'department_cost_centre', key: 'id', keyIsNumber: true, label: 'Department ↔ cost centre', editRoles: ['AP_FINANCE'], order: 'department, cost_centre',
    search: ['department', 'cost_centre', 'cost_centre_name', 'note'],
    // v48d (4.18 point 1): several cost centres in one request (cost_centres); a change of one row still uses cost_centre
    schema: z.object({ department: z.string().trim().min(2).max(80), cost_centre: opt(z.string().trim().min(2).max(10)),
      cost_centres: z.array(z.string().trim().min(2).max(10)).max(200).optional(), note: opt(z.string().max(200)) }),
    lov: { department: 'department', cost_centre: 'gl_cost_centre' },
    fill: async (c, v) => {
      const list = ccList(v);
      const names = Object.fromEntries((await c.query(`SELECT code, meaning FROM lov_value WHERE set_code='gl_cost_centre' AND code = ANY($1)`, [list])).rows.map(r => [r.code, r.meaning]));
      return Array.isArray(v.cost_centres) ? { cost_centre_names: list.map(x => names[x] ?? null) } : { cost_centre_name: names[String(v.cost_centre)] ?? null };
    },
    validate: async (c, v) => {
      const list = ccList(v);
      if (!list.length) return 'Pick at least one cost centre';
      if (new Set(list).size !== list.length) return 'A cost centre is picked twice';
      const known = new Set((await c.query(`SELECT code FROM lov_value WHERE set_code='gl_cost_centre' AND enabled AND code = ANY($1)`, [list])).rows.map(r => String(r.code)));
      const bad = list.filter(x => !known.has(x)); if (bad.length) return `Not in the list of values: ${bad.join(', ')}`;
      // v48d (4.18 point 1, Mitesh 12-Dec 17:42 "any cost centre which is linked should not appear"): one department per cost centre
      const taken = (await c.query(`SELECT cost_centre, department FROM department_cost_centre WHERE status='ACTIVE' AND cost_centre = ANY($1) AND ($2::int IS NULL OR id<>$2)`,
        [list, v.id != null ? Number(v.id) : null])).rows;
      if (taken.length) return `Already linked: ${taken.map(r => `${r.cost_centre} (${r.department})`).join(', ')}`;
      const waiting = (await pendingCostCentres(c, v._crId != null ? Number(v._crId) : undefined)).filter(x => list.includes(x));
      if (waiting.length) return `Waiting for approval in another request: ${waiting.join(', ')}`;
      return null;
    },
    end: async (c, k) => { await c.query(`UPDATE department_cost_centre SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  // v46e (Mitesh 30-Nov point 4.3): MSME suppliers whose bills may still be returned for a wrong requester
  supplier_return_flag: {
    table: 'supplier_return_flag', key: 'id', keyIsNumber: true, label: 'MSME suppliers returned like non-MSME', editRoles: ['AP_FINANCE', 'AP_MANAGER'], order: 'supplier_name',
    search: ['supplier_number', 'supplier_name', 'note'],
    schema: z.object({ supplier_number: z.string().trim().min(1).max(30), note: z.string().trim().min(3).max(300) }),
    lov: { supplier_number: 'supplier' },
    fill: async (c, v) => ({ supplier_name: (await c.query(`SELECT legal_name FROM supplier_case WHERE supplier_number=$1 ORDER BY id DESC LIMIT 1`, [v.supplier_number])).rows[0]?.legal_name
      ?? (await c.query(`SELECT meaning FROM lov_value WHERE set_code='oracle_supplier' AND code=$1 LIMIT 1`, [v.supplier_number])).rows[0]?.meaning ?? null }),
    validate: async (c, v) => (await c.query(`SELECT 1 FROM supplier_return_flag WHERE status='ACTIVE' AND supplier_number=$1 AND ($2::int IS NULL OR id<>$2)`,
      [v.supplier_number, v.id != null ? Number(v.id) : null])).rowCount ? 'This supplier is already flagged' : null,
    end: async (c, k) => { await c.query(`UPDATE supplier_return_flag SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  business_line_map: {
    table: 'business_line_map', key: 'business_line', label: 'Business line map', editRoles: ['AP_FINANCE'], order: 'business_line',
    search: ['business_line', 'product_code', 'note'],
    schema: z.object({ business_line: z.string().trim().min(2).max(80), product_code: opt(seg(4)), note: opt(z.string().max(200)) }),
    validate: async (_c, v) => zeroSegmentFields(v, { product_code: 'Product' }),
    lov: { product_code: 'gl_product' },
    end: async (c, k) => { await c.query('DELETE FROM business_line_map WHERE business_line=$1', [k]); },
  },
  ineligible_hsn: {
    table: 'ineligible_hsn', key: 'code', label: 'Ineligible HSN / SAC (Sec 17(5))', editRoles: ['AP_FINANCE'], order: 'code',
    listFrom: `(SELECT i.*, COALESCE(l.meaning, 'Not in the government HSN / SAC list') AS description
                  FROM ineligible_hsn i LEFT JOIN lov_value l ON l.set_code = lower(i.kind) AND l.code = i.code) x`,
    search: ['code', 'kind', 'note', 'description'],
    schema: z.object({ code: z.string().trim().regex(/^\d{4,8}$/, '4 to 8 digits'), kind: z.enum(['HSN', 'SAC']), note: opt(z.string().max(200)) }),
    lov: { code: v => ({ set: v.kind === 'SAC' ? 'sac' : 'hsn' }) },
    end: async (c, k) => { await c.query('DELETE FROM ineligible_hsn WHERE code=$1', [k]); },
  },
  ou_location: {
    table: 'ou_location', key: 'id', keyIsNumber: true, label: 'OU and location master', editRoles: ['AP_ADMIN'], approveRoles: ['AP_ADMIN'], order: 'org_id, location_code',
    search: ['ou_name', 'location_code', 'dashboard_location', 'dk_gstin'],
    schema: z.object({
      org_id: z.number().int(), ou_name: z.string().min(3).max(80), company_segment: seg(2), inv_org_id: z.number().int(),
      location_id: z.number().int(), location_code: z.string().min(2).max(80), dashboard_location: z.string().min(3).max(40),
      dk_gstin: z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/, 'valid GSTIN'), state_code: z.string().regex(/^\d{2}$/),
      location_segment: seg(3), sez: z.boolean(), isd: z.boolean(), note: opt(z.string().max(400)),
    }),
    lov: {
      org_id: 'ou',
      inv_org_id: v => ({ set: 'inv_org', parent: String(v.org_id) }),
      location_id: v => ({ set: 'location', parent: String(v.inv_org_id), value: `${v.inv_org_id}:${v.location_id}` }),
      dk_gstin: v => ({ set: 'dk_gstin', parent: String(v.inv_org_id), value: `${v.inv_org_id}:${v.dk_gstin}` }),
      dashboard_location: 'dashboard_location', location_segment: 'gl_location', company_segment: 'gl_company',
    },
    validate: async (c, v) => {
      const ou = (await c.query(`SELECT attrs->>'company' AS company FROM lov_value WHERE set_code='ou' AND code=$1`, [String(v.org_id)])).rows[0];
      if (ou && v.company_segment !== ou.company) return `Company segment for ${ouName(v.org_id)} is ${ou.company}`;
      if (typeof v.dk_gstin === 'string' && v.state_code !== v.dk_gstin.slice(0, 2)) return 'State code must be the first two digits of the GSTIN';
      return null;
    },
    end: async (c, k) => { await c.query('UPDATE ou_location SET active=false WHERE id=$1', [Number(k)]); },
  },
  advance_requester: {
    table: 'advance_requester', key: 'id', keyIsNumber: true, label: 'Advance requesters (D32)', editRoles: ['AP_FINANCE'], order: 'employee_code',
    listFrom: `(SELECT a.*, re.name AS requester_name, ap.name AS approver_name FROM advance_requester a
                 LEFT JOIN employee re ON re.code = a.employee_code LEFT JOIN employee ap ON ap.code = a.approver_code) x`,
    search: ['employee_code', 'approver_code', 'purpose', 'location', 'requester_name', 'approver_name'],
    schema: z.object({
      employee_code: z.string().trim().min(2).max(20), org_id: z.number().int(), location: opt(z.string().max(60)),
      purpose: opt(z.string().trim().max(120)), approver_code: z.string().trim().min(2).max(20),
      value_limit_inr: opt(z.number().positive()), valid_from: date, valid_to: opt(date),
    }),
    lov: { employee_code: 'user_requester', approver_code: 'user_approver', org_id: 'ou', location: (v: any) => ({ set: 'ou_dashboard_location', parent: v.org_id != null ? String(v.org_id) : undefined }), purpose: 'advance_purpose' },
    validate: async (c, v) => {
      if (v.employee_code === v.approver_code) return 'A requester cannot be their own approver';
      const u = (await c.query(`SELECT ou_access FROM app_user WHERE employee_code=$1 AND status='ACTIVE'`, [v.employee_code])).rows[0];
      if (u && u.ou_access.length && !u.ou_access.includes(Number(v.org_id))) return `The requester has no access to ${ouName(v.org_id)} (see Users)`;
      if (v.valid_to && String(v.valid_to) < String(v.valid_from)) return 'Valid to is before valid from';
      return null;
    },
    end: async (c, k) => { await c.query('UPDATE advance_requester SET valid_to = CURRENT_DATE WHERE id=$1', [Number(k)]); },
  },
  approval_matrix: {
    table: 'approval_matrix', key: 'id', keyIsNumber: true, label: 'Approval & GL matrix (D33)', editRoles: ['AP_FINANCE'],
    order: 'org_id, supplier_number, expense_type, value_to NULLS LAST',
    search: ['supplier_number', 'supplier_name', 'expense_type', 'natural_account', 'approver1_name', 'approver1_email', 'approver2_name', 'approver2_email'],
    // v40 (Mitesh 23-Nov): every value is picked from a list – supplier from Oracle, GL values from the ledger, approvers are
    // portal users with the Approver role (their name and e-mail come from the user); type of expense = the account's name.
    schema: z.object({
      org_id: z.number().int(), supplier_number: z.string().trim().regex(/^\d{3,10}$/, 'Oracle supplier number'),
      natural_account: seg(6), product: opt(z.string().regex(/^(\d{4}|BY_PRODUCT)$/, '4 digits or BY_PRODUCT')),
      client: seg(4), cost_centre: opt(seg(3)), location: opt(seg(3)),
      approver1_email: z.string().trim().email(), approver2_email: opt(z.string().trim().email()), approver3_email: opt(z.string().trim().email()),
      approver4_email: opt(z.string().trim().email()), approver5_email: opt(z.string().trim().email()),
      value_from: opt(z.number().nonnegative()), value_to: opt(z.number().positive()), default_tds: opt(z.string().max(40)),
    }),
    lov: { org_id: 'ou', supplier_number: 'supplier', natural_account: 'gl_account', client: 'gl_client', cost_centre: 'gl_cost_centre', location: 'gl_location',
           approver1_email: 'user_approver_email', approver2_email: 'user_approver_email', approver3_email: 'user_approver_email',
           approver4_email: 'user_approver_email', approver5_email: 'user_approver_email', default_tds: 'tds_section' },
    validate: async (c, v) => {
      if (v.product && !(await inLov(c, 'gl_product_by', v.product))) return `Product ${v.product} is not in the list of values`;
      const z0 = zeroSegmentFields(v, { product: 'Product', client: 'Client', cost_centre: 'Cost centre', location: 'Location' });
      if (z0) return z0;
      if (v.value_from != null && v.value_to != null && Number(v.value_to) <= Number(v.value_from)) return 'Value to must be above value from';
      const em = [1, 2, 3, 4, 5].map(k => String(v[`approver${k}_email`] ?? '').toLowerCase()).filter(Boolean);
      if (new Set(em).size !== em.length) return 'The same approver appears twice';
      for (let k = 2; k <= 5; k++) if (v[`approver${k}_email`] && !v[`approver${k - 1}_email`]) return `Fill approver ${k - 1} before approver ${k}`;
      for (const e of em) {
        const u = (await c.query(`SELECT ou_access FROM app_user WHERE lower(login_id)=$1`, [e])).rows[0];
        if (u && u.ou_access?.length && !u.ou_access.includes(Number(v.org_id))) return `Approver ${e} has no access to ${ouName(v.org_id)} (see Users)`;
      }
      return null;
    },
    fill: async (c, v) => {
      const out: Record<string, unknown> = { source: 'Portal (picked from lists)' };
      out.supplier_name = (await c.query(`SELECT meaning FROM lov_value WHERE set_code='oracle_supplier' AND code=$1
                                          UNION ALL SELECT legal_name FROM supplier_case WHERE supplier_number=$1 LIMIT 1`, [v.supplier_number])).rows[0]?.meaning ?? null;
      out.expense_type = (await c.query(`SELECT meaning FROM lov_value WHERE set_code='gl_account' AND code=$1`, [v.natural_account])).rows[0]?.meaning ?? String(v.natural_account);
      for (let k = 1; k <= 5; k++) {
        const e = v[`approver${k}_email`];
        out[`approver${k}_name`] = e ? (await c.query(`SELECT full_name FROM app_user WHERE lower(login_id)=lower($1)`, [e])).rows[0]?.full_name ?? null : null;
      }
      return out;
    },
    end: async (c, k) => { await c.query(`UPDATE approval_matrix SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  expense_group: {
    table: 'expense_group', key: 'id', keyIsNumber: true, label: 'Expense groups (D35)', editRoles: ['AP_FINANCE'], order: 'name',
    search: ['name', 'accounts', 'note'],
    // a group = its GL natural accounts; a bill's account picks the group, the group's documents are required (Mitesh 23-Nov)
    schema: z.object({ name: z.string().trim().min(3).max(120),
      accounts: z.string().trim().regex(/^\d{6}(-\d{6})?(\s*,\s*\d{6}(-\d{6})?)*$/, 'GL accounts, e.g. 612208, 624208 or 612201-612206'),
      note: opt(z.string().max(300)) }),
    validate: async (c, v) => {
      for (const t of String(v.accounts).split(/\s*,\s*/)) {
        const [a, b] = t.split('-');
        if (b && b < a) return `Range ${t}: the second account is lower than the first`;
        for (const x of [a, b].filter(Boolean)) if (!(await inLov(c, 'gl_account', x))) return `GL account ${x} is not in the list of values`;
      }
      return null;
    },
    end: async (c, k) => { await c.query('UPDATE expense_group SET active=false, updated_at=now() WHERE id=$1', [Number(k)]); },
  },
  doc_checklist: {
    table: 'doc_checklist', key: 'id', keyIsNumber: true, label: 'Supporting-document checklist (D35)', editRoles: ['AP_FINANCE'], order: 'expense_group, document',
    search: ['expense_group', 'document'],
    schema: z.object({ expense_group_id: z.number().int(), document: z.string().trim().min(2).max(160), level: z.enum(['M', 'W']) }),
    lov: { expense_group_id: 'expense_group' },
    fill: async (c, v) => ({ expense_group: (await c.query('SELECT name FROM expense_group WHERE id=$1', [v.expense_group_id])).rows[0]?.name ?? null }),
    end: async (c, k) => { await c.query('UPDATE doc_checklist SET active=false, updated_at=now() WHERE id=$1', [Number(k)]); },
  },
  agreement: {
    table: 'agreement', key: 'id', keyIsNumber: true, label: 'Agreements & rate contracts (D31)', editRoles: ['AP_FINANCE'], order: 'supplier_number, agreement_no',
    // prototype columns: booked to date and invoices = portal bills of the supplier in the OU dated inside the agreement
    listFrom: `(SELECT a.*, COALESCE(s.meaning, c.legal_name) AS supplier_name,
                       COALESCE(b.booked, 0) AS booked, COALESCE(b.n, 0) AS invoices
                  FROM agreement a
                  LEFT JOIN lov_value s ON s.set_code = 'oracle_supplier' AND s.code = a.supplier_number
                  LEFT JOIN LATERAL (SELECT legal_name FROM supplier_case k WHERE k.supplier_number = a.supplier_number ORDER BY k.id DESC LIMIT 1) c ON true
                  LEFT JOIN LATERAL (SELECT sum(i.taxable_total * CASE WHEN i.doc_type = 'Credit Note' THEN -1 ELSE 1 END) AS booked, count(*) AS n
                                       FROM invoice i JOIN supplier_case k ON k.id = i.case_id
                                      WHERE k.supplier_number = a.supplier_number AND i.org_id = a.org_id AND i.kind IN ('NONPO','RECURRING')
                                        AND i.invoice_date >= a.valid_from AND (a.valid_to IS NULL OR i.invoice_date <= a.valid_to) AND i.status NOT IN ('REJECTED','CANCELLED')) b ON true) x`,
    search: ['supplier_number', 'supplier_name', 'agreement_no', 'title', 'contract_type'],
    schema: z.object({ supplier_number: z.string().trim().regex(/^\d{3,10}$/, 'Oracle supplier number'), org_id: z.number().int(), agreement_no: z.string().trim().min(1).max(40),
      title: z.string().trim().min(3).max(200), contract_type: z.string().trim().min(3).max(60), billing_basis: opt(z.string().max(300)),
      valid_from: date, valid_to: date, value_cap: opt(z.number().positive()), monthly_amount: opt(z.number().positive()),
      escalation_pct: opt(z.number().min(0).max(100)), note: opt(z.string().max(300)) }),
    lov: { org_id: 'ou', supplier_number: 'supplier', contract_type: 'contract_type' },
    validate: async (_c, v) => String(v.valid_to) < String(v.valid_from) ? 'Valid to is before valid from' : null,
    end: async (c, k) => { await c.query(`UPDATE agreement SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  agreement_rate: {
    table: 'agreement_rate', key: 'id', keyIsNumber: true, label: 'Agreement rates (D31)', editRoles: ['AP_FINANCE'], order: 'agreement_no, item',
    listFrom: `(SELECT r.*, a.agreement_no, a.supplier_number FROM agreement_rate r JOIN agreement a ON a.id=r.agreement_id) x`,
    search: ['agreement_no', 'supplier_number', 'item', 'hsn_sac'],
    schema: z.object({ agreement_id: z.number().int(), item: z.string().trim().min(2).max(200), hsn_sac: opt(z.string().regex(/^\d{4,8}$/, '4 to 8 digits')), uom: opt(z.string().max(20)), rate: z.number().positive() }),
    validate: async (c, v) => (await c.query(`SELECT 1 FROM agreement WHERE id=$1 AND status='ACTIVE'`, [v.agreement_id])).rowCount ? null : 'Agreement not found or ended',
    end: async (c, k) => { await c.query(`UPDATE agreement_rate SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  recurring_schedule: {
    table: 'recurring_schedule', key: 'id', keyIsNumber: true, label: 'Recurring bills', editRoles: ['AP_FINANCE'], order: 'supplier_number, description',
    // v40 (Mitesh 23-Nov): a recurring bill is set up only from an agreement; supplier and OU come from it
    listFrom: `(SELECT r.*, a.agreement_no, a.title AS agreement_title, COALESCE(s.meaning, a.supplier_number) AS supplier_name,
                       ol.dashboard_location, ol.location_code, st.meaning AS site, st.attrs->>'tds' AS tds_section
                  FROM recurring_schedule r LEFT JOIN agreement a ON a.id = r.agreement_id
                  LEFT JOIN lov_value s ON s.set_code = 'oracle_supplier' AND s.code = r.supplier_number
                  LEFT JOIN ou_location ol ON ol.id = r.ou_location_id
                  LEFT JOIN lov_value st ON st.set_code = 'oracle_site' AND st.code = r.vendor_site_id::text) x`,
    search: ['supplier_number', 'supplier_name', 'description', 'gl_account', 'agreement_no'],
    schema: z.object({ agreement_id: z.number().int(), ou_location_id: z.number().int(), vendor_site_id: z.number().int(),
      description: z.string().trim().min(3).max(200), hsn_sac: opt(z.string().regex(/^\d{4,8}$/)), amount: z.number().positive(), gst_type: z.enum(['IGST', 'CGST+SGST', 'NONE']),
      gst_rate: z.number().min(0).max(28), reverse_charge: z.boolean(), gl_account: z.string().trim().regex(/^\d{2}\.\d{6}\.\d{4}\.\d{4}\.\d{3}\.\d{3}\.\d{2}\.\d{4}\.\d{3}$/, 'full 9-segment account'),
      day_of_month: z.number().int().min(1).max(28), valid_from: date, valid_to: date }),
    lov: { agreement_id: 'agreement', hsn_sac: 'sac' },
    fill: async (c, v) => {
      const a = (await c.query('SELECT supplier_number, org_id FROM agreement WHERE id=$1', [v.agreement_id])).rows[0];
      return { supplier_number: a?.supplier_number, org_id: a?.org_id };
    },
    validate: async (c, v) => {
      const a = (await c.query(`SELECT supplier_number, org_id, valid_from::text AS vf, valid_to::text AS vt FROM agreement WHERE id=$1 AND status='ACTIVE'`, [v.agreement_id])).rows[0];
      if (!a) return 'Agreement not found or ended';
      if (String(v.valid_to) < String(v.valid_from)) return 'Valid to is before valid from';
      if (String(v.valid_from) < a.vf || (a.vt && String(v.valid_to) > a.vt)) return `The schedule must stay inside the agreement (${a.vf} to ${a.vt ?? 'open-ended'})`;
      if (v.reverse_charge && v.gst_type !== 'NONE') return 'Reverse charge: the supplier charges no GST (set GST type NONE, rate = RCM rate)';
      if (!(await inLov(c, 'supplier_site', String(v.vendor_site_id), a.supplier_number))) return 'That Oracle site is not a site of the agreement\'s supplier';
      const site = (await lovList(c, 'supplier_site', a.supplier_number))?.find(i => i.code === String(v.vendor_site_id));
      if (site && Number(site.attrs.orgId) !== Number(a.org_id)) return 'That Oracle site is in another OU than the agreement';
      if (!(await c.query('SELECT 1 FROM ou_location WHERE id=$1 AND org_id=$2', [v.ou_location_id, a.org_id])).rowCount) return 'The location is not in the agreement\'s OU';
      const segs = String(v.gl_account).split('.');
      const sets = ['gl_company', 'gl_account', 'gl_product', 'gl_client', 'gl_cost_centre', 'gl_location', 'gl_intercompany', 'gl_future1', 'gl_future2'];
      for (let i = 0; i < 9; i++) if (!(await inLov(c, sets[i], segs[i]))) return `GL account segment ${i + 1} (${segs[i]}) is not in the list of values`;
      const zs = zeroSegmentErrors(String(v.gl_account)); if (zs.length) return zs[0];
      return null;
    },
    end: async (c, k) => { await c.query(`UPDATE recurring_schedule SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  tds_section_map: {
    table: 'tds_section_map', key: 'id', keyIsNumber: true, label: 'TDS Sec 393 code mapping (D23)', editRoles: ['AP_FINANCE'], order: 'oracle_section, payee_type',
    search: ['oracle_section', 'sec393_code', 'description'],
    lov: { oracle_section: 'tds_section' },
    schema: z.object({ oracle_section: z.string().trim().min(4).max(40), payee_type: z.enum(['ANY', 'INDIVIDUAL/HUF', 'OTHERS']), sec393_code: opt(z.string().regex(/^\d{3,5}$/, 'the new code')),
      description: opt(z.string().max(160)), note: opt(z.string().max(300)), effective_from: opt(date) }),
    end: async (c, k) => { await c.query(`UPDATE tds_section_map SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  // ================================================================ v48g AR receipt automation masters (G12, maker-checker: AR approver / AR Head)
  ar_receipt_method: {
    table: 'ar_receipt_method', key: 'id', keyIsNumber: true, label: 'AR receipt methods (bank account + unit)', editRoles: ['AR_HEAD', 'AR_APPROVER'], approveRoles: ['AR_HEAD', 'AR_APPROVER'], order: 'account_num, org_id',
    search: ['account_num', 'method_name', 'note'],
    schema: z.object({ account_num: z.string().trim().min(4).max(40), org_id: z.coerce.number().int(), receipt_method_id: z.coerce.number().int().positive(), note: opt(z.string().max(200)) }),
    // v48k (review L2): rows come from Oracle (views v1.46 V80, nightly); a change only picks another Oracle method of the same account and unit
    lov: { account_num: 'brs_account_num', org_id: 'ou', receipt_method_id: (v: any) => ({ set: 'ora_receipt_method_id', parent: `${v.org_id}:${v.account_num}` }) },
    validate: async (c, v) => (await c.query(`SELECT 1 FROM brs_account WHERE account_num=$1`, [v.account_num])).rowCount ? null : 'The account is not in Masters › Bank accounts (BRS)',
    fill: async (c, v) => {
      const m = (await c.query(`SELECT attrs FROM lov_value l JOIN brs_account b ON b.bank_account_id = (l.attrs->>'bankAccountId')::bigint
                                 WHERE l.set_code='ora_receipt_method' AND b.account_num=$1 AND (l.attrs->>'orgId')::int=$2 AND (l.attrs->>'methodId')::bigint=$3 LIMIT 1`,
        [v.account_num, Number(v.org_id), Number(v.receipt_method_id)])).rows[0]?.attrs;
      return { method_name: m?.name ?? null, bank_account_id: m?.bankAccountId ?? null, currency: m?.currency ?? null, source: 'PORTAL' };
    },
    end: async (c, k) => { await c.query(`UPDATE ar_receipt_method SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  ar_deduction_code: {
    table: 'ar_deduction_code', key: 'code', label: 'AR deduction reason codes', editRoles: ['AR_HEAD', 'AR_APPROVER'], approveRoles: ['AR_HEAD', 'AR_APPROVER'], order: 'sort, code',
    search: ['code', 'label', 'note'],
    schema: z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z_]{2,20}$/), label: z.string().trim().min(2).max(80), owner: z.enum(['AR', 'KPI', 'LD']).default('AR'), account_rule: z.enum(['ACTIVITY', 'SLA_CC']).default('ACTIVITY'),
      cost_centre: opt(z.string().regex(/^\d{3}$/)), by_year: z.boolean().default(false), sort: z.coerce.number().int().default(100), note: opt(z.string().max(300)) }),
    validate: async (_c, v) => v.account_rule === 'SLA_CC' && !v.cost_centre ? 'Built account (product / client from the invoice) needs the cost centre' : null,
    end: async (c, k) => { await c.query(`UPDATE ar_deduction_code SET status='ENDED', updated_at=now() WHERE code=$1`, [k]); },
  },
  ar_activity_map: {
    table: 'ar_activity_map', key: 'id', keyIsNumber: true, label: 'AR deduction activities (per unit)', editRoles: ['AR_HEAD', 'AR_APPROVER'], approveRoles: ['AR_HEAD', 'AR_APPROVER'], order: 'code, org_id, fy',
    search: ['code', 'activity_name', 'fy', 'note'],
    schema: z.object({ code: z.string().trim().toUpperCase().max(20), org_id: z.coerce.number().int(), fy: opt(z.string().regex(/^\d{4}-\d{2}$/)), receivables_trx_id: z.coerce.number().int().positive(), note: opt(z.string().max(200)) }),
    // v48k (review L3): the activity is picked from Oracle's Receivables activities of the unit (views v1.46 V83); its name is filled
    lov: { code: 'ar_reason_code', org_id: 'ou', receivables_trx_id: (v: any) => ({ set: 'ora_ar_activity', parent: v.org_id != null ? String(v.org_id) : undefined }) },
    // v48l (row 64): the activity's GL account is kept next to it (view only)
    fill: async (c, v) => { const a = (await c.query(`SELECT attrs FROM lov_value WHERE set_code='ora_ar_activity' AND code=$1`, [String(v.receivables_trx_id)])).rows[0]?.attrs ?? {};
      return { activity_name: a.name ?? null, account: a.account ?? null }; },
    validate: async (c, v) => {
      const code = (await c.query(`SELECT by_year FROM ar_deduction_code WHERE code=$1 AND status='ACTIVE'`, [v.code])).rows[0];
      if (!code) return 'Unknown reason code';
      if (code.by_year && !v.fy) return 'This reason code has one activity per financial year: give the year (2026-27)';
      return (await c.query(`SELECT 1 FROM ar_activity_map WHERE status='ACTIVE' AND code=$1 AND org_id=$2 AND COALESCE(fy,'-')=COALESCE($3,'-') AND ($4::bigint IS NULL OR id<>$4)`, [v.code, v.org_id, v.fy ?? null, v.id != null ? Number(v.id) : null])).rowCount
        ? 'This reason code already has an activity for this unit (and year): change that row' : null;
    },
    end: async (c, k) => { await c.query(`UPDATE ar_activity_map SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  // ---------------------------------------------------------------- v48h employee expenses (Finance masters, maker-checker, valid-from dates)
  exp_grade_map: {
    table: 'exp_grade_map', key: 'id', keyIsNumber: true, label: 'Expense grade map (grade → policy level)', editRoles: ['EXP_ADMIN', 'AP_FINANCE'], approveRoles: ['EXP_ADMIN', 'AP_FINANCE'], order: 'grade, valid_from',
    search: ['grade', 'level', 'note'],
    schema: z.object({ grade: z.string().trim().toUpperCase().regex(/^[A-Z0-9]+\*?$/, 'a grade code, or a prefix ending in *').max(20), level: z.string().max(20), valid_from: date.default('2026-06-01'), note: opt(z.string().max(200)) }),
    validate: async (c, v) => (await c.query(`SELECT 1 FROM exp_level WHERE level=$1 AND status='ACTIVE'`, [v.level])).rowCount ? null : `Level ${v.level} is not an active policy level`,
    end: async (c, k) => { await c.query(`UPDATE exp_grade_map SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  exp_limit: {
    table: 'exp_limit', key: 'id', keyIsNumber: true, label: 'Expense limits (level × city class)', editRoles: ['EXP_ADMIN', 'AP_FINANCE'], approveRoles: ['EXP_ADMIN', 'AP_FINANCE'], order: 'level, kind, city_class, valid_from',
    search: ['level', 'kind', 'city_class', 'note'],
    schema: z.object({ level: z.string().max(20), kind: z.enum(['LODGING', 'FOOD_DAY', 'TRIP_ALLOWANCE', 'LAUNDRY_8_10', 'LAUNDRY_11_15', 'LAUNDRY_16']), city_class: z.enum(['A', 'B', 'ANY']).default('ANY'),
      amount: opt(z.coerce.number().min(0)), valid_from: date, note: opt(z.string().max(200)) }),
    end: async (c, k) => { await c.query(`UPDATE exp_limit SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  exp_city: {
    table: 'exp_city', key: 'id', keyIsNumber: true, label: 'Expense class A cities', editRoles: ['EXP_ADMIN', 'AP_FINANCE'], approveRoles: ['EXP_ADMIN', 'AP_FINANCE'], order: 'city',
    search: ['city', 'group_name', 'note'],
    schema: z.object({ city: z.string().trim().min(2).max(80), class: z.enum(['A', 'B']).default('A'), group_name: opt(z.string().max(80)), note: opt(z.string().max(200)) }),
    lov: { city: 'city_name' },   // v48k (review L10): Oracle's India city list (V25)
    end: async (c, k) => { await c.query(`UPDATE exp_city SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  exp_mileage: {
    table: 'exp_mileage', key: 'id', keyIsNumber: true, label: 'Expense mileage rates (per km)', editRoles: ['EXP_ADMIN', 'AP_FINANCE'], approveRoles: ['EXP_ADMIN', 'AP_FINANCE'], order: 'vehicle, valid_from',
    search: ['vehicle', 'note'],
    schema: z.object({ vehicle: z.enum(['CAR_PETROL', 'CAR_DIESEL', 'CAR_EV_CNG', 'BIKE_PETROL', 'BIKE_EV_CNG']), rate: z.coerce.number().positive(), valid_from: date, note: opt(z.string().max(200)) }),
    end: async (c, k) => { await c.query(`UPDATE exp_mileage SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  exp_type: {
    table: 'exp_type', key: 'code', label: 'Expense types (→ GL account)', editRoles: ['EXP_ADMIN', 'AP_FINANCE'], approveRoles: ['EXP_ADMIN', 'AP_FINANCE'], order: 'sort, name',
    search: ['code', 'name', 'grp', 'account', 'note'],
    lov: { account: 'gl_account' },   // v48k (review L9): natural account from the ledger's list
    schema: z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,30}$/), name: z.string().trim().min(2).max(120), grp: z.string().max(40), account: z.string().regex(/^\d{6}$/, 'natural account, 6 digits'),
      limit_kind: z.enum(['NONE', 'LODGING', 'FOOD', 'TRIP_ALLOWANCE', 'LAUNDRY', 'MILEAGE']).default('NONE'), special: opt(z.enum(['MOBILE', 'GOODS_SHIFTING'])),
      bill_rule: z.enum(['BILL', 'DECLARATION', 'SELF_DECLARED']).default('BILL'), rule: z.enum(['OK', 'HOD', 'STOP']).default('OK'), attendees: z.boolean().default(false), gst_possible: z.boolean().default(false),
      sort: z.coerce.number().int().default(100), note: opt(z.string().max(200)) }),
    end: async (c, k) => { await c.query(`UPDATE exp_type SET status='ENDED', updated_at=now() WHERE code=$1`, [k]); },
  },
  exp_special_approver: {
    table: 'exp_special_approver', key: 'id', keyIsNumber: true, label: 'Expense special approvers (mobile, goods shifting)', editRoles: ['EXP_ADMIN', 'AP_FINANCE'], approveRoles: ['EXP_ADMIN', 'AP_FINANCE'], order: 'special, step',
    search: ['special', 'login_id', 'full_name', 'note'],
    schema: z.object({ special: z.enum(['MOBILE', 'GOODS_SHIFTING']), step: z.coerce.number().int().min(1).max(2), login_id: z.string().trim().min(3).max(120), note: opt(z.string().max(200)) }),
    lov: { login_id: 'staff_user' },
    fill: async (c, v) => ({ full_name: (await c.query('SELECT full_name FROM app_user WHERE lower(login_id)=lower($1)', [v.login_id])).rows[0]?.full_name ?? null }),
    end: async (c, k) => { await c.query(`UPDATE exp_special_approver SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  exp_gst_account: {
    table: 'exp_gst_account', key: 'id', keyIsNumber: true, label: 'Expense GST input accounts (journal)', editRoles: ['AP_FINANCE'], approveRoles: ['GST_TAX', 'AP_FINANCE'], order: 'org_id, tax',
    search: ['tax', 'account', 'note'],
    schema: z.object({ org_id: z.coerce.number().int(), tax: z.enum(['CGST', 'SGST', 'IGST']), account: z.string().regex(/^\d{2}\.\d{6}\.\d{4}\.\d{4}\.\d{3}\.\d{3}\.\d{2}\.\d{4}\.\d{3}$/, 'full account 11.123456.1234.1234.123.123.12.1234.123'), note: opt(z.string().max(200)) }),
    end: async (c, k) => { await c.query(`UPDATE exp_gst_account SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  ar_approval_limit: {
    table: 'ar_approval_limit', key: 'id', keyIsNumber: true, label: 'AR approval limits', editRoles: ['AR_HEAD'], approveRoles: ['AR_HEAD', 'AR_APPROVER'], order: 'login_id, currency',
    search: ['login_id', 'full_name', 'currency'],
    schema: z.object({ login_id: z.string().trim().min(3).max(120), currency: z.string().trim().toUpperCase().length(3).default('INR'), max_amount: z.coerce.number().min(0), note: opt(z.string().max(200)) }),
    lov: { login_id: 'staff_user' },
    fill: async (c, v) => ({ full_name: (await c.query('SELECT full_name FROM app_user WHERE lower(login_id)=lower($1)', [v.login_id])).rows[0]?.full_name ?? null }),
    end: async (c, k) => { await c.query(`UPDATE ar_approval_limit SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  ar_misc_rule: {
    table: 'ar_misc_rule', key: 'id', keyIsNumber: true, label: 'AR miscellaneous receipt rules (Water Division …)', editRoles: ['AR_HEAD', 'AR_APPROVER'], approveRoles: ['AR_HEAD', 'AR_APPROVER'], order: 'kind, name',
    search: ['name', 'words', 'invoice_prefix', 'account', 'note'],
    schema: z.object({ name: z.string().trim().min(3).max(120), kind: z.enum(['WATER', 'OTHER']).default('OTHER'), words: opt(z.string().max(200)), invoice_prefix: opt(z.string().max(20)), org_id: z.coerce.number().int(),
      activity_id: z.coerce.number().int().positive(), note: opt(z.string().max(300)) }),
    // v48k (review L4): the activity is picked from Oracle (views v1.46 V83, miscellaneous cash); its GL account and CCID are filled, never typed
    lov: { org_id: 'ou', activity_id: (v: any) => ({ set: 'ora_ar_activity', parent: v.org_id != null ? String(v.org_id) : undefined }) },
    fill: async (c, v) => {
      const a = (await c.query(`SELECT attrs FROM lov_value WHERE set_code='ora_ar_activity' AND code=$1`, [String(v.activity_id)])).rows[0]?.attrs;
      return { account: a?.account ?? null, ccid: a?.ccid ?? null, activity_name: a?.name ?? null };
    },
    end: async (c, k) => { await c.query(`UPDATE ar_misc_rule SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  ar_utr_rule: {
    table: 'ar_utr_rule', key: 'id', keyIsNumber: true, label: 'AR UTR rules per bank', editRoles: ['AR_HEAD', 'AR_APPROVER'], approveRoles: ['AR_HEAD', 'AR_APPROVER'], order: 'bank_code, priority',
    search: ['bank_code', 'name', 'pattern', 'note'],
    lov: { bank_code: 'brs_bank_code_any' },   // v48k (review L11): banks of Masters › Bank accounts (BRS), or ANY
    schema: z.object({ bank_code: z.string().trim().toUpperCase().max(20), name: z.string().trim().min(3).max(120), source: z.enum(['TEXT', 'UTR', 'BANK_REF', 'BANK_NUMBER', 'CUSTOMER_REF']).default('TEXT'),
      pattern: z.string().min(3).max(300), strip_zeros: z.boolean().default(false), priority: z.coerce.number().int().default(100), note: opt(z.string().max(300)) }),
    validate: async (_c, v) => { try { new RegExp(String(v.pattern), 'i'); return null; } catch { return 'The pattern is not a valid regular expression'; } },
    end: async (c, k) => { await c.query(`UPDATE ar_utr_rule SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  ar_sales_person: {
    table: 'ar_sales_person', key: 'id', keyIsNumber: true, label: 'AR sales persons (outstanding statements)', editRoles: ['AR_HEAD', 'AR_APPROVER', 'AR_TEAM'], approveRoles: ['AR_HEAD', 'AR_APPROVER'], order: 'salesrep',
    search: ['salesrep', 'employee_code', 'email', 'region', 'note'],
    // v48l (tracker row 64, Mitesh 31-Dec 20:23 "Remove sales person from oracle"; 20:53 name match): a person of the employee master
    // (e-mail from the master), or a Dorf Ketal e-mail of someone not in the India employee master; the master's e-mail can be replaced
    // by a @dorfketal.com address (the request's reason says why)
    schema: z.object({ employee_code: opt(z.string().trim().max(20)), salesrep: opt(z.string().trim().max(120)), email_given: opt(z.string().trim().toLowerCase().max(120)),
      region: opt(z.string().trim().max(60)), note: opt(z.string().max(200)) }),
    lov: { employee_code: 'employee_code' },
    fill: async (c, v) => {
      const e = v.employee_code ? (await c.query(`SELECT code, name, email FROM employee WHERE code=$1`, [String(v.employee_code)])).rows[0] : null;
      return { salesrep: (v.salesrep ? String(v.salesrep) : null) ?? e?.name ?? null, email: (v.email_given ? String(v.email_given) : null) ?? e?.email ?? null, org_id: null };
    },
    validate: async (c, v) => {
      const given = v.email_given ? String(v.email_given) : null;
      if (given && !/^[^@\s]+@dorfketal\.com$/i.test(given)) return 'The e-mail must be a Dorf Ketal address (…@dorfketal.com)';
      if (!v.employee_code) {
        if (!given) return 'Pick the employee, or – for someone not in the India employee master – give the name and the Dorf Ketal e-mail';
        if (!v.salesrep) return 'Give the sales person\'s name';
      } else {
        const e = (await c.query(`SELECT email FROM employee WHERE code=$1 AND status='ACTIVE'`, [String(v.employee_code)])).rows[0];
        if (!e) return `Employee ${v.employee_code} is not active in the employee master`;
        if (!given && !/@dorfketal\.com$/i.test(String(e.email ?? ''))) return `The employee master has no Dorf Ketal e-mail for ${v.employee_code} (${e.email || 'empty'}): give the Dorf Ketal e-mail`;
      }
      const dup = (await c.query(`SELECT 1 FROM ar_sales_person WHERE status='ACTIVE' AND ($1::text IS NOT NULL AND employee_code=$1 OR $2::text IS NOT NULL AND lower(email_given)=lower($2))
                                   AND ($3::bigint IS NULL OR id<>$3)`, [v.employee_code ?? null, given, v.id != null ? Number(v.id) : null])).rowCount;
      return dup ? 'This sales person is already in the list: change that row' : null;
    },
    end: async (c, k) => { await c.query(`UPDATE ar_sales_person SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  // v48l (tracker row 64): the AR sales person rules - which sales person(s) and region an outstanding invoice belongs to (Excel load on
  // the same page; one rule changed here, maker-checker)
  ar_sales_rule: {
    table: 'ar_sales_rule', key: 'id', keyIsNumber: true, label: 'AR sales person rules',
    listFrom: `(SELECT r.*, ARRAY(SELECT p.salesrep FROM ar_sales_person p WHERE p.id = ANY(r.sales_person_ids) ORDER BY p.salesrep) AS sales_person_names FROM ar_sales_rule r) x`, editRoles: ['AR_HEAD', 'AR_APPROVER', 'AR_TEAM'], approveRoles: ['AR_HEAD', 'AR_APPROVER'], order: 'priority, customer_number, id',
    search: ['customer_number', 'customer_name', 'location_contains', 'product_contains', 'product_excludes', 'doc_type', 'warehouse_code', 'region', 'note'],
    schema: z.object({ customer_number: opt(z.string().trim().max(30)), customer_name: opt(z.string().trim().max(120)), org_id: opt(z.coerce.number().int()),
      location_contains: opt(z.string().trim().max(300)), product_contains: opt(z.string().trim().max(500)), product_excludes: opt(z.string().trim().max(300)),
      doc_type: opt(z.string().trim().max(60)), warehouse_code: opt(z.string().trim().max(60)), no_statement: z.boolean().default(false),
      sales_person_ids: z.array(z.coerce.number().int()).max(2).default([]), region: opt(z.string().trim().max(60)), priority: z.coerce.number().int().min(1).max(999).default(100),
      note: opt(z.string().max(300)) }),
    lov: { org_id: 'ou' },
    validate: async (c, v) => {
      if (!['customer_number', 'org_id', 'location_contains', 'product_contains', 'product_excludes', 'doc_type', 'warehouse_code'].some(k => v[k] != null && v[k] !== ''))
        return 'A rule needs at least one condition (customer, unit, location, product, document type or warehouse)';
      const ids = ((v.sales_person_ids ?? []) as unknown[]).map(Number);
      if (!v.no_statement && !ids.length) return 'Pick one or two sales persons, or tick No statement';
      if (ids.length && (await c.query(`SELECT count(*)::int AS n FROM ar_sales_person WHERE status='ACTIVE' AND id = ANY($1::bigint[])`, [ids])).rows[0].n !== ids.length)
        return 'A sales person picked is not active in Masters › AR Sales Persons';
      return null;
    },
    end: async (c, k) => { await c.query(`UPDATE ar_sales_rule SET status='ENDED', updated_at=now() WHERE id=$1`, [Number(k)]); },
  },
  setting: {
    table: 'setting', key: 'key', label: 'Settings', editRoles: ['AP_ADMIN', 'ADMIN'], approveRoles: ['AP_ADMIN', 'ADMIN'], order: 'key',   // per key: settingRole()
    search: ['key', 'description'],
    schema: z.object({ key: z.string(), value: z.union([z.number(), z.string(), z.boolean(), z.array(z.any()), z.record(z.string(), z.any())]) }),
    // a setting keeps its type: a list setting (JSON object) cannot be replaced by plain text and vice versa
    validate: async (c, row) => {
      const cur = (await c.query('SELECT value FROM setting WHERE key=$1', [row.key])).rows[0]?.value;
      const kind = (v: unknown) => v !== null && typeof v === 'object' ? 'object' : typeof v;
      if (cur !== undefined && kind(cur) !== kind(row.value) && !(kind(cur) === 'number' && !isNaN(Number(row.value))))
        return `This setting holds ${kind(cur) === 'object' ? 'a list of values' : `a ${kind(cur)}`}; enter the same kind of value`;
      // v48k (review L7): activity ids, receipt methods and payment terms must be Oracle's (checked once the Oracle lists are loaded)
      const has = async (set: string) => (await c.query(`SELECT 1 FROM lov_value WHERE set_code=$1 LIMIT 1`, [set])).rowCount;
      if (row.key === 'brs_activities' && row.value && typeof row.value === 'object') {
        const acts = await has('ora_ar_activity'); const meths = await has('ora_receipt_method');
        for (const [org, u] of Object.entries(row.value as Record<string, any>)) {
          for (const [k, id] of Object.entries(u ?? {})) {
            if (k === 'methods') {
              if (meths) for (const [acct, m] of Object.entries(id as Record<string, unknown>))
                if (!(await c.query(`SELECT 1 FROM lov_value WHERE set_code='ora_receipt_method' AND code=$1`, [`${org}:${acct}:${m}`])).rowCount)
                  return `Unit ${org}: receipt method ${m} is not an Oracle method of bank account ${acct} in that unit`;
            } else if (acts && !(await c.query(`SELECT 1 FROM lov_value WHERE set_code='ora_ar_activity' AND code=$1 AND parent=$2`, [String(id), org])).rowCount)
              return `Unit ${org}: ${k} activity ${id} is not an active Oracle Receivables activity of that unit`;
          }
        }
      }
      if (row.key === 'advance_terms_pct' && row.value && typeof row.value === 'object' && await has('ora_ap_terms')) {
        for (const [t, p] of Object.entries(row.value as Record<string, unknown>)) {
          if (!(await c.query(`SELECT 1 FROM lov_value WHERE set_code='ora_ap_terms' AND meaning=$1`, [t])).rowCount) return `"${t}" is not an Oracle payment terms name`;
          if (!(Number(p) >= 0 && Number(p) <= 100)) return `${t}: the advance % is 0 – 100`;
        }
      }
      return null;
    },
    end: async () => { throw new Error('Settings cannot be removed'); },
  },
};

const requestBody = z.object({
  action: z.enum(['CREATE', 'UPDATE', 'END']),
  key: z.union([z.string(), z.number()]).optional(),
  values: z.record(z.string(), z.unknown()).default({}),
  reason: z.string().trim().min(3).max(400),
});

async function currentRow(db: { query: typeof pool.query }, m: Master, key: string) {
  return (await db.query(`SELECT * FROM ${m.table} WHERE ${m.key} = $1`, [m.keyIsNumber ? Number(key) : key])).rows[0];
}

/** Applies an approved change inside the approving transaction. */
/** v48d (4.18 point 1): the cost centre(s) of a Department ↔ cost centre request */
const ccList = (v: Record<string, unknown>): string[] => Array.isArray(v.cost_centres) ? (v.cost_centres as string[]).map(String) : v.cost_centre ? [String(v.cost_centre)] : [];
/** Cost centres in Department ↔ cost centre requests that wait for approval */
export async function pendingCostCentres(c: Q, exceptId?: number): Promise<string[]> {
  return (await c.query(`SELECT payload FROM change_request WHERE entity='department_cost_centre' AND status='PENDING' AND action<>'END' AND ($1::bigint IS NULL OR id<>$1)`, [exceptId ?? null])).rows.flatMap(r => ccList(r.payload ?? {}));
}

async function apply(c: pg.PoolClient, m: Master, cr: { action: string; entity_key: string; payload: Record<string, unknown> }, actorId: number) {
  if (cr.action === 'END') return m.end(c, cr.entity_key);
  if (m.table === 'setting') {
    await c.query(`UPDATE setting SET value=$2, updated_by=$3, updated_at=now() WHERE key=$1`, [cr.entity_key, JSON.stringify(cr.payload.value), actorId]);
    return;
  }
  // v48d (4.18 point 1): one request, several cost centres -> one row each
  if (m.table === 'department_cost_centre' && cr.action === 'CREATE' && Array.isArray(cr.payload.cost_centres)) {
    const p = cr.payload as { department: string; cost_centres: string[]; cost_centre_names?: (string | null)[]; note?: string | null };
    for (const [i, cc] of p.cost_centres.entries())
      await c.query(`INSERT INTO department_cost_centre(department, cost_centre, cost_centre_name, note) VALUES ($1,$2,$3,$4)`, [p.department, cc, p.cost_centre_names?.[i] ?? null, p.note ?? null]);
    return;
  }
  const cols = Object.keys(cr.payload).filter(k => k !== m.key || !m.keyIsNumber);
  const vals = cols.map(k => cr.payload[k]);
  const hasUpdatedAt = ['employee', 'business_line_map', 'ineligible_hsn', 'approval_matrix', 'doc_checklist', 'expense_group', 'agreement', 'agreement_rate', 'recurring_schedule', 'tds_section_map'].includes(m.table);
  if (cr.action === 'CREATE') {
    await c.query(`INSERT INTO ${m.table}(${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`, vals);
  } else {
    const sets = cols.filter(k => k !== m.key).map((k, i) => `${k} = $${i + 2}`);
    if (hasUpdatedAt) sets.push('updated_at = now()');
    const v2 = cols.filter(k => k !== m.key).map(k => cr.payload[k]);
    await c.query(`UPDATE ${m.table} SET ${sets.join(', ')} WHERE ${m.key} = $1`, [m.keyIsNumber ? Number(cr.entity_key) : cr.entity_key, ...v2]);
  }
}

export default async function masterRoutes(app: FastifyInstance) {
  // v48a point 12: employees whose cost centre is not one of their department's cost centres (and departments not mapped yet)
  app.get('/api/masters-check/department-cost-centre', { preHandler: requireUser('AP_FINANCE', 'ADMIN') }, async () => {
    const wrong = (await pool.query(
      `SELECT e.code, e.name, e.unit, e.department, e.seg_cost_centre,
              (SELECT string_agg(m.cost_centre, ', ' ORDER BY m.cost_centre) FROM department_cost_centre m WHERE m.status='ACTIVE' AND m.department=e.department) AS allowed
         FROM employee e
        WHERE e.status='ACTIVE' AND e.department IS NOT NULL AND e.seg_cost_centre IS NOT NULL
          AND EXISTS (SELECT 1 FROM department_cost_centre m WHERE m.status='ACTIVE' AND m.department=e.department)
          AND NOT EXISTS (SELECT 1 FROM department_cost_centre m WHERE m.status='ACTIVE' AND m.department=e.department AND m.cost_centre=e.seg_cost_centre)
        ORDER BY e.department, e.name`)).rows;
    const unmapped = (await pool.query(
      `SELECT e.department, count(*)::int AS employees, string_agg(DISTINCT e.seg_cost_centre, ', ') AS cost_centres_used
         FROM employee e WHERE e.status='ACTIVE' AND e.department IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM department_cost_centre m WHERE m.status='ACTIVE' AND m.department=e.department)
        GROUP BY e.department ORDER BY e.department`)).rows;
    return { wrong, unmapped };
  });

  // v48e (4.32): what the Settings forms need - who owns each setting, the My work activities in words
  app.get('/api/settings/meta', { preHandler: requireUser() }, async () => {
    const { WORK_LABEL } = await import('../lib/work.js');
    const keys = (await pool.query(`SELECT key FROM setting ORDER BY key`)).rows.map(r => String(r.key));
    return { owners: Object.fromEntries(keys.map(k => [k, settingRole(k)])), workTypes: Object.entries(WORK_LABEL).map(([code, label]) => ({ code, label })) };
  });

  app.get('/api/masters', { preHandler: requireUser() }, async () =>
    Object.entries(MASTERS).map(([k, m]) => ({ entity: k, label: m.label, editRoles: m.editRoles, approveRoles: m.approveRoles ?? ['AP_FINANCE'] })));

  app.get('/api/masters/:entity', { preHandler: requireUser('AP_FINANCE', 'ADMIN', 'MASTER_DATA', 'AP_ADMIN', 'AP_MANAGER', 'AR_TEAM', 'AR_APPROVER', 'AR_HEAD', 'EXP_ADMIN', 'TRAVEL_DESK', 'GST_TAX') }, async (req, reply) => {
    const m = MASTERS[(req.params as { entity: string }).entity];
    if (!m) return reply.code(404).send({ error: 'Unknown master' });
    const { q = '', limit = '200', offset = '0' } = req.query as Record<string, string>;
    const where = q ? `WHERE ${m.search.map(s => `${s}::text ILIKE '%' || $1 || '%'`).join(' OR ')}` : 'WHERE $1 = $1';
    const lim = Math.min(Number(limit) || 200, 1000), off = Number(offset) || 0;
    const src = m.listFrom ?? m.table;
    const rows = (await pool.query(`SELECT * FROM ${src} ${where} ORDER BY ${m.order} LIMIT ${lim} OFFSET ${off}`, [q])).rows;
    const total = (await pool.query(`SELECT count(*)::int n FROM ${src} ${where}`, [q])).rows[0].n;
    const pending = (await pool.query(`SELECT entity_key FROM change_request WHERE entity=$1 AND status='PENDING'`, [m.table])).rows.map(r => r.entity_key);
    return { rows, total, pending };
  });

  app.post('/api/masters/:entity/requests', { preHandler: requireUser() }, async (req, reply) => {
    const entity = (req.params as { entity: string }).entity;
    const m = MASTERS[entity];
    if (!m) return reply.code(404).send({ error: 'Unknown master' });
    const b = requestBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Action and reason are required' });
    const who = rolesOf(m, b.data.key !== undefined ? String(b.data.key) : null);
    if (!hasRole(req.user, ...who.edit)) return reply.code(403).send({ error: `Your role does not allow this: ${who.edit.map(r => ROLE_WORDS[r] ?? r).join(' / ')} changes it` });
    const { action, reason } = b.data;
    let key = b.data.key !== undefined ? String(b.data.key) : undefined;
    let values: Record<string, unknown> = {};
    let before: unknown = null;

    if (action !== 'END') {
      const shape = action === 'UPDATE' ? m.schema.partial() : m.schema;
      const v = shape.safeParse(b.data.values);
      if (!v.success) return reply.code(400).send({ error: v.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
      values = v.data;
      // v46j (3.44 point 1, root cause): a change keeps only the fields it really sends - a schema default (work_owner bill_kind
      // 'ALL') must not overwrite the row's value when the field was not in the request (02-Dec: adding owner logins turned
      // Mundra NONPO into All)
      if (action === 'UPDATE') { const sent = (b.data.values ?? {}) as Record<string, unknown>; values = Object.fromEntries(Object.entries(values).filter(([k]) => k in sent)); }
      if (action === 'CREATE' && !m.keyIsNumber) key = String(values[m.key]);
      if (action === 'CREATE' && m.keyIsNumber) key = 'new';
    }
    if (m.table === 'setting' && action !== 'UPDATE') return reply.code(400).send({ error: 'Settings can only be changed' });
    if (!key) return reply.code(400).send({ error: 'Key is required' });
    if (action !== 'CREATE') {
      before = await currentRow(pool, m, key);
      if (!before) return reply.code(404).send({ error: 'Row not found' });
    } else if (!m.keyIsNumber && await currentRow(pool, m, key)) {
      return reply.code(409).send({ error: 'This entry already exists; request a change instead' });
    }
    if (m.table === 'setting') values = { value: values.value };
    const dup = await pool.query(`SELECT 1 FROM change_request WHERE entity=$1 AND entity_key=$2 AND status='PENDING' AND $2 <> 'new'`, [m.table, key]);
    if (dup.rowCount) return reply.code(409).send({ error: 'A change for this entry is already waiting for approval' });

    const id = await tx(async c => {
      if (action !== 'END' && m.lov) {
        const merged = { ...(before as object ?? {}), ...values };
        for (const [field, rule] of Object.entries(m.lov)) {
          if (!(field in values)) continue;                     // only fields this request sets
          const r = typeof rule === 'string' ? { set: rule } : rule(merged);
          const val = r.value ?? merged[field];
          if (!(await inLov(c, r.set, val, r.parent))) {
            // v48k: say when an Oracle list is not loaded yet (views v1.46 + Administration › Oracle connection › Lists of values)
            const loaded = r.set.startsWith('ora_') ? (await c.query(`SELECT 1 FROM lov_value WHERE set_code LIKE $1 LIMIT 1`, [r.set.replace(/_(id|of)$/, '') + '%'])).rowCount : 1;
            throw Object.assign(new Error(loaded ? `${field}: ${merged[field]} is not in the list of values` : `${field}: the Oracle list is not loaded yet (views v1.46, then Administration › Oracle connection › Lists of values)`), { statusCode: 400 });
          }
        }
      }
      if (m.validate && action !== 'END') {
        const merged = { ...(before as object ?? {}), ...values };
        const err = await m.validate(c, merged);
        if (err) throw Object.assign(new Error(err), { statusCode: 400 });
      }
      if (m.fill && action !== 'END') Object.assign(values, await m.fill(c, { ...(before as object ?? {}), ...values }));
      const r = await c.query(
        `INSERT INTO change_request(entity, entity_key, action, payload, before_value, reason, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [m.table, key, action, JSON.stringify(values), before ? JSON.stringify(before) : null, reason, req.user!.id]);
      await audit(c, { actorId: req.user!.id, action: 'CHANGE_REQUESTED', entity: m.table, entityKey: key,
                       oldValue: before ?? undefined, newValue: { action, values, reason }, ip: req.ip });
      return r.rows[0].id;
    });
    return { id, status: 'PENDING' };
  });

  app.get('/api/change-requests', { preHandler: requireUser('AP_FINANCE', 'ADMIN', 'AP_ADMIN', 'AP_MANAGER', 'AR_APPROVER', 'AR_HEAD') }, async (req) => {
    const { status = 'PENDING', entity = '' } = req.query as Record<string, string>;
    // v48e (4.32): each request says whether this user may decide it, and which role decides
    return (await pool.query(
      `SELECT cr.*, u.login_id AS requested_by_login, d.login_id AS decided_by_login
         FROM change_request cr JOIN app_user u ON u.id = cr.requested_by LEFT JOIN app_user d ON d.id = cr.decided_by
        WHERE cr.status = $1 AND ($2 = '' OR cr.entity = $2) ORDER BY cr.requested_at DESC LIMIT 500`, [status, entity])).rows.map(cr => {
        const m = Object.values(MASTERS).find(x => x.table === cr.entity);
        const r = m ? rolesOf(m, cr.entity_key) : { approve: ['AP_FINANCE'] };
        return { ...cr, approver_role: r.approve.map(x => ROLE_WORDS[x] ?? x).join(' / '),
          can_decide: cr.status === 'PENDING' && Number(cr.requested_by) !== req.user!.id && hasRole(req.user, ...r.approve) };
      });
  });

  const noteBody = z.object({ note: z.string().trim().max(300).optional() });
  for (const verdict of ['approve', 'reject'] as const) {
    app.post(`/api/change-requests/:id/${verdict}`, { preHandler: requireUser('AP_FINANCE', 'AP_ADMIN', 'ADMIN', 'AR_APPROVER', 'AR_HEAD', 'EXP_ADMIN') }, async (req, reply) => {
      const id = Number((req.params as { id: string }).id);
      const note = noteBody.safeParse(req.body ?? {}).data?.note ?? null;
      return tx(async c => {
        const cr = (await c.query(`SELECT * FROM change_request WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!cr || cr.status !== 'PENDING') return reply.code(400).send({ error: 'Nothing pending with this id' });
        if (Number(cr.requested_by) === req.user!.id) return reply.code(403).send({ error: 'A second user must approve your own request' });
        const m = Object.values(MASTERS).find(x => x.table === cr.entity)!;
        const who = rolesOf(m, cr.entity_key);
        if (!hasRole(req.user, ...who.approve)) return reply.code(403).send({ error: `A second ${who.approve.map(r => ROLE_WORDS[r] ?? r).join(' / ')} decides this change` });
        if (verdict === 'approve') {
          // v46j (3.44 point 1): the master's own check again at approval (the data may have changed since the request);
          // a database refusal is shown in plain words instead of "Something went wrong"
          if (m.validate && cr.action !== 'END') {
            const err = await m.validate(c, { ...(cr.before_value ?? {}), ...cr.payload, ...(m.keyIsNumber && cr.action !== 'CREATE' ? { [m.key]: cr.entity_key } : {}), _crId: Number(cr.id) });   // v48d: the request itself is not "another request"
            if (err) return reply.code(400).send({ error: `${err} Reject this request and raise a new one.` });
          }
          try { await c.query('SAVEPOINT apply_change'); await apply(c, m, cr, req.user!.id); await c.query('RELEASE SAVEPOINT apply_change'); }
          catch (e: any) {
            if (e?.code !== '23505' && e?.code !== '23514') throw e;
            await c.query('ROLLBACK TO SAVEPOINT apply_change');
            return reply.code(400).send({ error: `This change cannot be applied: ${e.code === '23505' ? 'the same entry already exists' : 'a value is not allowed'}${e.detail ? ` (${String(e.detail).replace(/^Key /, '')})` : ''}. Reject this request and raise a new one.` });
          }
          const after = cr.action === 'CREATE' && m.keyIsNumber ? cr.payload : await currentRow(c, m, cr.entity_key);
          await audit(c, { actorId: req.user!.id, action: 'CHANGE_APPROVED', entity: cr.entity, entityKey: cr.entity_key,
                           oldValue: cr.before_value ?? undefined, newValue: after, ip: req.ip });
        } else {
          await audit(c, { actorId: req.user!.id, action: 'CHANGE_REJECTED', entity: cr.entity, entityKey: cr.entity_key, newValue: { note }, ip: req.ip });
        }
        await c.query(`UPDATE change_request SET status=$2, decided_by=$3, decided_at=now(), decision_note=$4 WHERE id=$1`,
          [id, verdict === 'approve' ? 'APPROVED' : 'REJECTED', req.user!.id, note]);
        return { ok: true };
      });
    });
  }

  app.post('/api/change-requests/:id/withdraw', { preHandler: requireUser() }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const r = await pool.query(`UPDATE change_request SET status='WITHDRAWN', decided_by=$2, decided_at=now()
                                 WHERE id=$1 AND status='PENDING' AND requested_by=$2 RETURNING entity, entity_key`, [id, req.user!.id]);
    if (!r.rowCount) return reply.code(400).send({ error: 'Only your own pending request can be withdrawn' });
    await audit(pool, { actorId: req.user!.id, action: 'CHANGE_WITHDRAWN', entity: r.rows[0].entity, entityKey: r.rows[0].entity_key, ip: req.ip });
    return { ok: true };
  });

  // Audit trail (Admin): newest first, 20 a page; every filter matches part of the text, any case;
  // date from / to (Mitesh 20-Nov)
  // v45 ITGC A1: seal what is waiting, then walk the whole hash chain; the result itself goes into the trail
  app.post('/api/audit/verify', { preHandler: requireUser('ADMIN', 'CFO') }, async (req) => {
    await pool.query('SELECT seal_audit(1000000)');
    const breaks = (await pool.query('SELECT * FROM verify_audit() ORDER BY seal_no LIMIT 50')).rows;
    const s = (await pool.query(`SELECT count(*)::int AS sealed, max(seal_no) AS last, (SELECT count(*)::int FROM audit_event WHERE seal_no IS NULL) AS waiting,
                                        (SELECT min(at) FROM audit_event WHERE action='AUDIT_CHAIN_START') AS chain_start FROM audit_event WHERE seal_no IS NOT NULL`)).rows[0];
    const out = { ok: breaks.length === 0, sealed: s.sealed, lastSeal: Number(s.last ?? 0), waiting: s.waiting, chainStart: s.chain_start,
                  breaks: breaks.map(b => ({ sealNo: Number(b.seal_no), auditId: Number(b.audit_id), problem: b.problem })) };
    await audit(pool, { actorId: req.user!.id, action: 'AUDIT_CHAIN_VERIFIED', entity: 'audit_event', newValue: { ok: out.ok, sealed: out.sealed, breaks: out.breaks.length }, ip: req.ip });
    return out;
  });
  app.get('/api/audit', { preHandler: requireUser('ADMIN') }, async (req) => {
    const { q = '', entity = '', key = '', action = '', who = '', from = '', to = '', limit = '20', offset = '0' } = req.query as Record<string, string>;
    const where = `WHERE ($1 = '' OR a.action ILIKE '%'||$1||'%' OR a.entity ILIKE '%'||$1||'%' OR a.entity_key ILIKE '%'||$1||'%'
                          OR u.login_id ILIKE '%'||$1||'%' OR a.new_value::text ILIKE '%'||$1||'%' OR a.old_value::text ILIKE '%'||$1||'%')
                     AND ($2 = '' OR a.entity ILIKE '%'||$2||'%') AND ($3 = '' OR a.entity_key ILIKE '%'||$3||'%')
                     AND ($4 = '' OR a.action ILIKE '%'||$4||'%') AND ($5 = '' OR COALESCE(u.login_id,'system') ILIKE '%'||$5||'%')
                     AND ($6 = '' OR a.at >= $6::date) AND ($7 = '' OR a.at < $7::date + 1)`;
    const args = [q.trim(), entity.trim(), key.trim(), action.trim(), who.trim(), /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : '', /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : ''];
    const lim = Math.min(Number(limit) || 20, 200), off = Math.max(Number(offset) || 0, 0);
    const rows = (await pool.query(
      `SELECT a.id, a.at, a.action, a.entity, a.entity_key, a.old_value, a.new_value, a.ip, u.login_id AS actor
         FROM audit_event a LEFT JOIN app_user u ON u.id = a.actor_id ${where}
        ORDER BY a.id DESC LIMIT ${lim} OFFSET ${off}`, args)).rows;
    const total = (await pool.query(`SELECT count(*)::int n FROM audit_event a LEFT JOIN app_user u ON u.id = a.actor_id ${where}`, args)).rows[0].n;
    return { rows, total };
  });

  // History of one record (the "History" button on every master row and every user): requests,
  // approvals and the values before / after. Masters: whoever can see the master; users: Admin.
  app.get('/api/history/:entity/:key', { preHandler: requireUser() }, async (req, reply) => {
    const { entity, key } = req.params as { entity: string; key: string };
    const isUser = entity === 'app_user';
    const m = Object.values(MASTERS).find(x => x.table === entity);
    if (!isUser && !m && entity !== 'supplier_case') return reply.code(404).send({ error: 'Unknown record type' });
    if (isUser ? !hasRole(req.user, 'ADMIN') : entity === 'supplier_case' ? !hasRole(req.user, 'AP_FINANCE', 'MASTER_DATA') : !hasRole(req.user, 'AP_FINANCE', 'ADMIN', 'MASTER_DATA'))
      return reply.code(403).send({ error: 'Your role does not allow this' });
    return (await pool.query(
      `SELECT a.id, a.at, a.action, a.entity, a.entity_key, a.old_value, a.new_value, u.login_id AS actor, u.full_name AS actor_name
         FROM audit_event a LEFT JOIN app_user u ON u.id = a.actor_id
        WHERE (a.entity = $1 AND a.entity_key = $2)
           OR ($1 = 'app_user' AND a.entity = 'role_grant' AND (a.new_value->>'user' = $2 OR a.old_value->>'user' = $2
               OR a.entity_key IN (SELECT g.id::text FROM role_grant g JOIN app_user x ON x.id = g.app_user_id WHERE x.login_id = $2)))
        ORDER BY a.id DESC LIMIT 300`, [entity, key])).rows;
  });
}
