import { pool, type Q } from '../db.js';

export type LovItem = { code: string; meaning: string; parent: string | null; attrs: Record<string, unknown> };

/** Lists that the portal builds from its own masters (the rest are rows of lov_value). */
const DYNAMIC: Record<string, (db: Q, parent?: string) => Promise<LovItem[]>> = {
  employee: async db => (await db.query(
    `SELECT code, name AS meaning, unit AS parent,
            json_build_object('unit', unit, 'location', location, 'department', department, 'email', lower(email), 'mobile', mobile, 'grade', grade_code) AS attrs
       FROM employee WHERE status = 'ACTIVE' ORDER BY name`)).rows,
  unit: async db => distinct(db, 'unit'),
  emp_location: async db => distinct(db, 'location'),
  department: async db => distinct(db, 'department'),
  // v48a point 12: cost centres of one department (Department ↔ cost centre master); all cost centres while the department is not mapped
  dept_cost_centre: async (db, parent) => {
    const mapped = parent ? (await db.query(`SELECT cost_centre FROM department_cost_centre WHERE status='ACTIVE' AND department=$1`, [parent])).rows.map(r => String(r.cost_centre)) : [];
    return (await db.query(`SELECT code, meaning, parent, attrs FROM lov_value WHERE set_code='gl_cost_centre' AND enabled AND (cardinality($1::text[]) = 0 OR code = ANY($1)) ORDER BY code`, [mapped])).rows;
  },
  // v48d (4.18 point 1, Mitesh 12-Dec 17:42 "any cost centre which is linked should not appear"): cost centres not yet linked to
  // any department and not in a request waiting for approval (Masters › Department ↔ cost centre, Add)
  free_cost_centre: async db => (await db.query(
    `SELECT code, meaning, parent, attrs FROM lov_value v WHERE set_code='gl_cost_centre' AND enabled
        AND NOT EXISTS (SELECT 1 FROM department_cost_centre m WHERE m.status='ACTIVE' AND m.cost_centre=v.code)
        AND NOT EXISTS (SELECT 1 FROM change_request r WHERE r.entity='department_cost_centre' AND r.status='PENDING' AND r.action<>'END'
                         AND (r.payload->>'cost_centre' = v.code OR COALESCE(r.payload->'cost_centres', '[]'::jsonb) ? v.code))
      ORDER BY code`)).rows,
  emp_business_line: async db => distinct(db, 'business_line'),
  employee_name: async db => (await db.query(
    `SELECT DISTINCT ON (name) name AS code, name || ' (' || code || ')' AS meaning, NULL AS parent, '{}'::jsonb AS attrs
       FROM employee WHERE status = 'ACTIVE' ORDER BY name, code`)).rows,
  business_line: async db => (await db.query(
    `SELECT business_line AS code, business_line || COALESCE(' → ' || product_code, ' (not mapped)') AS meaning, NULL AS parent, '{}'::jsonb AS attrs
       FROM business_line_map ORDER BY business_line`)).rows,
  // portal users who hold an active role; code = employee code (advance requesters, D32)
  user_requester: async db => usersWithRole(db, 'REQUESTER'),
  user_approver: async db => usersWithRole(db, 'APPROVER'),
  // approvers by portal login (matrix levels 1-5; Mitesh 23-Nov: approvers are portal users, never typed)
  user_approver_email: async db => (await db.query(
    `SELECT DISTINCT u.login_id AS code, u.full_name || ' (' || u.employee_code || ')' AS meaning, NULL AS parent,
            jsonb_build_object('name', u.full_name, 'employeeCode', u.employee_code, 'ouAccess', u.ou_access, 'costCentre', e.seg_cost_centre) AS attrs
       FROM app_user u JOIN role_grant g ON g.app_user_id = u.id AND g.status = 'ACTIVE' AND g.role_code = 'APPROVER'
       LEFT JOIN employee e ON e.code = u.employee_code   -- v46d point A: the approver's cost centre pre-fills the matrix row
      WHERE u.status IN ('ACTIVE','INVITED') AND u.employee_code IS NOT NULL ORDER BY 2`)).rows,
  // v44: staff portal users by login (work owners, Department HOD); never typed
  // v48k (review E3): shown with employee code and unit from the employee master
  staff_user: async db => (await db.query(
    `SELECT u.login_id AS code, u.full_name || COALESCE(' (' || u.employee_code || COALESCE(' · ' || e.unit, '') || ')', '') AS meaning, NULL AS parent,
            jsonb_build_object('name', u.full_name, 'employeeCode', u.employee_code, 'unit', e.unit, 'userId', u.id) AS attrs
       FROM app_user u LEFT JOIN employee e ON e.code = u.employee_code WHERE u.status IN ('ACTIVE','INVITED') AND u.user_type <> 'SUPPLIER' ORDER BY u.full_name`)).rows,
  // v48l (row 64): active AR sales persons, for the sales person rules and the invoice confirmation
  ar_sales_person_id: async db => (await db.query(
    `SELECT id::text AS code, salesrep || COALESCE(' (' || employee_code || ')', '') AS meaning, NULL AS parent, json_build_object('email', email, 'region', region) AS attrs
       FROM ar_sales_person WHERE status = 'ACTIVE' ORDER BY salesrep`)).rows,
  employee_code: async db => (await db.query(
    `SELECT code, name || ' (' || code || ')' AS meaning, NULL AS parent, '{}'::jsonb AS attrs FROM employee WHERE status = 'ACTIVE' ORDER BY name`)).rows,
  work_location: async db => (await db.query(
    `SELECT DISTINCT dashboard_location AS code, dashboard_location AS meaning, NULL AS parent, '{}'::jsonb AS attrs FROM ou_location WHERE dashboard_location IS NOT NULL ORDER BY 1`)).rows,
  // Oracle suppliers (nightly V11 list) plus suppliers linked on the portal (so a supplier just linked is there at once)
  supplier: async db => (await db.query(
    `SELECT code, max(meaning) AS meaning, NULL AS parent, '{}'::jsonb AS attrs FROM (
       SELECT code, meaning FROM lov_value WHERE set_code = 'oracle_supplier' AND enabled
       UNION ALL SELECT supplier_number, legal_name FROM supplier_case WHERE supplier_number IS NOT NULL AND status = 'ACTIVE') x
      GROUP BY code ORDER BY 2`)).rows,
  // sites of one supplier (parent = supplier number): nightly V11 list plus the portal's own linked sites
  supplier_site: async (db, parent) => (await db.query(
    `SELECT code, max(meaning) AS meaning, max(parent) AS parent, (array_agg(attrs))[1] AS attrs FROM (
       SELECT code, meaning, parent, attrs FROM lov_value WHERE set_code = 'oracle_site' AND enabled AND ($1::text IS NULL OR parent = $1)
       UNION ALL
       SELECT o.vendor_site_id::text, o.site_code || ' · OU ' || o.org_id, c.supplier_number,
              jsonb_build_object('orgId', o.org_id, 'siteCode', o.site_code, 'supplierNumber', c.supplier_number)
         FROM supplier_oracle_site o JOIN supplier_case c ON c.id = o.case_id
        WHERE o.vendor_site_id IS NOT NULL AND c.supplier_number IS NOT NULL AND ($1::text IS NULL OR c.supplier_number = $1)) x
      GROUP BY code ORDER BY 2`, [parent ?? null])).rows,
  // agreements (recurring bills are set up from one; Mitesh 23-Nov)
  agreement: async db => (await db.query(
    `SELECT id::text AS code, agreement_no || ' · ' || title AS meaning, supplier_number AS parent,
            jsonb_build_object('supplierNumber', supplier_number, 'orgId', org_id, 'validFrom', valid_from::text, 'validTo', valid_to::text,
                               'monthly', monthly_amount) AS attrs
       FROM agreement WHERE status = 'ACTIVE' ORDER BY agreement_no`)).rows,
  // Oracle TDS sections (nightly TDS tax list) plus those already mapped (so the list is never empty off-line)
  tds_section: async db => (await db.query(
    `SELECT DISTINCT code, code AS meaning, NULL AS parent, '{}'::jsonb AS attrs FROM (
       SELECT attrs->>'section' AS code FROM lov_value WHERE set_code = 'ora_tds' AND attrs->>'section' IS NOT NULL
       UNION ALL SELECT oracle_section FROM tds_section_map WHERE status = 'ACTIVE') x WHERE code IS NOT NULL ORDER BY 1`)).rows,
  // GL product, plus BY_PRODUCT = coded by the product sold (freight outward / detention, business line map)
  gl_product_by: async db => [{ code: 'BY_PRODUCT', meaning: 'By the product sold (business line map)', parent: null, attrs: {} },
    ...(await db.query(`SELECT code, meaning, parent, attrs FROM lov_value WHERE set_code='gl_product' AND enabled ORDER BY code`)).rows],
  // expense groups of the supporting-document checklist (D35)
  expense_group: async db => (await db.query(
    `SELECT id::text AS code, name AS meaning, NULL AS parent, jsonb_build_object('accounts', accounts) AS attrs
       FROM expense_group WHERE active ORDER BY name`)).rows,
  // Dorf Ketal locations of an OU (OU and location master), parent = ORG_ID
  ou_location: async (db, parent) => (await db.query(
    `SELECT id::text AS code, dashboard_location || ' · ' || location_code || ' · ' || dk_gstin AS meaning, org_id::text AS parent,
            jsonb_build_object('company', company_segment, 'location', location_segment, 'gstin', dk_gstin) AS attrs
       FROM ou_location WHERE active AND ($1::text IS NULL OR org_id::text = $1) ORDER BY org_id, id`, [parent ?? null])).rows,
  // the dashboard locations of one OU (parent = ORG_ID), e.g. Taloja OU → Jamnagar, Malad HO, Taloja (Mitesh 24-Nov)
  // (the whole location list while the OU and location master has no row for the OU yet)
  ou_dashboard_location: async (db, parent) => {
    const r = (await db.query(`SELECT DISTINCT dashboard_location AS code, dashboard_location AS meaning, org_id::text AS parent, '{}'::jsonb AS attrs
                                 FROM ou_location WHERE active AND ($1::text IS NULL OR org_id::text = $1) ORDER BY 1`, [parent ?? null])).rows;
    return r.length ? r : (await db.query(`SELECT code, meaning, $1::text AS parent, attrs FROM lov_value WHERE set_code='dashboard_location' AND enabled ORDER BY meaning`, [parent ?? null])).rows;
  },
  // ---------------------------------------------------------------- v48k (review L1 - L11, E3): lists instead of typed values
  // grades: the employee master's grades and the exact grades of the grade map, each with its policy level
  exp_grade: async db => (await db.query(
    `WITH g AS (SELECT DISTINCT upper(grade_code) AS g FROM employee WHERE grade_code IS NOT NULL AND grade_code <> ''
                UNION SELECT upper(grade) FROM exp_grade_map WHERE status='ACTIVE' AND grade NOT LIKE '%*')
     SELECT g.g AS code, g.g || COALESCE(' → ' || (SELECT m.level FROM exp_grade_map m WHERE m.status='ACTIVE' AND m.valid_from <= current_date
                                                     AND (upper(m.grade) = g.g OR (m.grade LIKE '%*' AND g.g LIKE replace(upper(m.grade), '*', '%')))
                                                   ORDER BY (m.grade LIKE '%*'), m.valid_from DESC LIMIT 1), ' (not in the grade map)') AS meaning,
            NULL AS parent, '{}'::jsonb AS attrs FROM g ORDER BY 1`)).rows,
  // bank accounts of Masters › Bank accounts (BRS) (code = account number as in the statement)
  brs_account_num: async db => (await db.query(
    `SELECT account_num AS code, bank_name || ' · ' || regexp_replace(account_num, '.(?=.{4})', 'X', 'g') || ' · ' || currency AS meaning, org_id::text AS parent,
            jsonb_build_object('bankAccountId', bank_account_id, 'currency', currency) AS attrs FROM brs_account WHERE active ORDER BY bank_name, account_num`)).rows,
  // Oracle receipt methods of one BRS account in one unit (parent = ORG_ID:account number); code = RECEIPT_METHOD_ID
  ora_receipt_method_id: async (db, parent) => {
    const [org, acct] = String(parent ?? ':').split(':');
    return (await db.query(
      `SELECT l.attrs->>'methodId' AS code, l.meaning, l.parent, l.attrs FROM lov_value l JOIN brs_account b ON b.bank_account_id = (l.attrs->>'bankAccountId')::bigint
        WHERE l.set_code='ora_receipt_method' AND l.enabled AND ($1 = '' OR (l.attrs->>'orgId') = $1) AND ($2 = '' OR b.account_num = $2)
        ORDER BY (l.attrs->>'primary')::boolean DESC, (l.attrs->>'receipts12m')::int DESC`, [org ?? '', acct ?? ''])).rows;
  },
  // Oracle receipt methods of one Oracle bank account in one unit (parent = ORG_ID:BANK_ACCOUNT_ID) - Settings › BRS activities
  ora_receipt_method_of: async (db, parent) => (await db.query(
    `SELECT attrs->>'methodId' AS code, meaning, parent, attrs FROM lov_value WHERE set_code='ora_receipt_method' AND enabled AND ($1::text IS NULL OR parent = $1)
      ORDER BY (attrs->>'primary')::boolean DESC, (attrs->>'receipts12m')::int DESC`, [parent ?? null])).rows,
  // Oracle activities of one unit by type (parent = ORG_ID or ORG_ID:TYPE): MISCCASH for BRS charges and misc receipts, ADJUST for deductions
  ora_ar_activity_of: async (db, parent) => {
    const [org, type] = String(parent ?? '').split(':');
    return (await db.query(`SELECT code, meaning, parent, attrs FROM lov_value WHERE set_code='ora_ar_activity' AND enabled AND ($1 = '' OR parent = $1) AND ($2 = '' OR attrs->>'type' = $2) ORDER BY meaning`,
      [org ?? '', type ?? ''])).rows;
  },
  // Dorf Ketal GSTINs (OU and location master): expense bills "our GSTIN"
  dk_gstin_all: async db => (await db.query(
    `SELECT DISTINCT ON (dk_gstin) dk_gstin AS code, dashboard_location || ' · ' || ou_name AS meaning, org_id::text AS parent,
            jsonb_build_object('orgId', org_id, 'state', state_code) AS attrs FROM ou_location WHERE active AND dk_gstin IS NOT NULL ORDER BY dk_gstin, id`)).rows,
  // Dorf Ketal people by their company e-mail (copies of mails, never typed)
  employee_dk_email: async db => (await db.query(
    `SELECT DISTINCT ON (lower(email)) lower(email) AS code, name || ' (' || code || ') · ' || lower(email) AS meaning, NULL AS parent, jsonb_build_object('employeeCode', code) AS attrs
       FROM employee WHERE status='ACTIVE' AND lower(email) LIKE '%@dorfketal.com' ORDER BY lower(email), code`)).rows,
  ar_reason_code: async db => (await db.query(`SELECT code, code || ' · ' || label AS meaning, NULL AS parent, jsonb_build_object('byYear', by_year) AS attrs FROM ar_deduction_code WHERE status='ACTIVE' ORDER BY sort, code`)).rows,
  // India city names from Oracle (V25), code = the city name as stored (expense cities, class A list)
  city_name: async db => (await db.query(
    `SELECT DISTINCT ON (upper(meaning)) initcap(meaning) AS code, initcap(meaning) || ' · ' || COALESCE(attrs->>'state', '') AS meaning, NULL AS parent,
            jsonb_build_object('state', attrs->>'state', 'stateCode', parent) AS attrs
       FROM lov_value WHERE set_code='city' AND enabled ORDER BY upper(meaning), meaning`)).rows,
  brs_bank_code: async db => (await db.query(`SELECT DISTINCT bank_code AS code, bank_code AS meaning, NULL AS parent, '{}'::jsonb AS attrs FROM brs_account ORDER BY 1`)).rows,
  brs_bank_code_any: async db => [{ code: 'ANY', meaning: 'ANY (every bank)', parent: null, attrs: {} },
    ...(await db.query(`SELECT DISTINCT bank_code AS code, bank_code AS meaning, NULL AS parent, '{}'::jsonb AS attrs FROM brs_account ORDER BY 1`)).rows],
  // Oracle AP payment terms by name (Settings › advance_terms_pct keys are terms names)
  ora_ap_terms_name: async db => (await db.query(`SELECT DISTINCT meaning AS code, meaning, NULL AS parent, '{}'::jsonb AS attrs FROM lov_value WHERE set_code='ora_ap_terms' AND enabled ORDER BY 1`)).rows,
  // portal roles (Help › manual per role)
  portal_role: async db => [{ code: 'ALL', meaning: 'ALL (every user)', parent: null, attrs: {} },
    ...(await db.query(`SELECT code, COALESCE(name, code) AS meaning, NULL AS parent, '{}'::jsonb AS attrs FROM role ORDER BY 2`)).rows],
  // agreement types (prototype Agreements page)
  contract_type: async () => ['Period contract', 'Rate contract', 'Service agreement', 'Rate card', 'Rate letter', 'Lane rate contract', 'Lease / rent agreement']
    .map(t => ({ code: t, meaning: t, parent: null, attrs: {} })),
};

async function distinct(db: Q, col: string): Promise<LovItem[]> {
  return (await db.query(
    `SELECT DISTINCT ${col} AS code, ${col} AS meaning, NULL AS parent, '{}'::jsonb AS attrs
       FROM employee WHERE ${col} IS NOT NULL AND ${col} <> '' ORDER BY 1`)).rows;
}

async function usersWithRole(db: Q, role: string): Promise<LovItem[]> {
  return (await db.query(
    `SELECT DISTINCT u.employee_code AS code, u.full_name || ' (' || u.employee_code || ')' AS meaning, NULL AS parent,
            jsonb_build_object('login_id', u.login_id, 'ou_access', u.ou_access, 'userId', u.id) AS attrs
       FROM app_user u JOIN role_grant g ON g.app_user_id = u.id AND g.status = 'ACTIVE' AND g.role_code = $1
      WHERE u.status IN ('ACTIVE','INVITED') AND u.employee_code IS NOT NULL ORDER BY 2`, [role])).rows;
}

export async function lovList(db: Q, set: string, parent?: string): Promise<LovItem[] | null> {
  if (DYNAMIC[set]) return DYNAMIC[set](db, parent);
  const r = await db.query(
    `SELECT code, meaning, parent, attrs FROM lov_value
      WHERE set_code = $1 AND enabled AND ($2::text IS NULL OR parent = $2) ORDER BY code`, [set, parent ?? null]);
  return r.rowCount ? r.rows : (await db.query('SELECT 1 FROM lov_value WHERE set_code=$1 LIMIT 1', [set])).rowCount ? [] : null;
}

/** True when the value is in the list (a blank value is checked by the field's own required rule). */
export async function inLov(db: Q, set: string, value: unknown, parent?: string): Promise<boolean> {
  if (value === null || value === undefined || value === '') return true;
  const list = await lovList(db, set, parent);
  return !!list && list.some(i => i.code === String(value));
}

export const lovSets = async () =>
  (await pool.query(`SELECT set_code, count(*)::int AS values, max(source) AS source, max(loaded_at) AS loaded_at
                       FROM lov_value GROUP BY set_code ORDER BY set_code`)).rows;
