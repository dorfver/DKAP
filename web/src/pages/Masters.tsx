import { DataTable } from '../components/DataTable';
import { DraftList, useDrafts } from '../components/Drafts';
import { useEffect, useRef, useState } from 'react';
import { History } from '../components/History';
import { api, has, type Me, ouName, showIds } from '../api';
import { Modal } from './Users';
import { Lov, type LovItem } from '../components/Lov';
import { ConfirmAction, FileButton, ReasonAction, Select, fileToUpload } from '../components/Ui';
import { AcctPick } from '../components/AcctPick';

type V = Record<string, any>;
type F = {
  k: string; label: string; type?: 'text' | 'number' | 'bool' | 'date' | 'select' | 'lov' | 'acct' | 'multi'; opts?: string[]; req?: boolean; hint?: string | ((v: any, row: any) => string | null | undefined);
  lov?: string | ((v: V) => string | null);          // list of values the field must be picked from
  parent?: (v: V) => string | null;                   // e.g. inventory orgs of the chosen ORG_ID
  lovValue?: (v: V) => string | null;                 // list code for the stored value (when they differ)
  fromItem?: (i: LovItem) => any;                     // stored value from the picked entry (default: its code)
  fill?: (i: LovItem | null, v: V) => V;              // other fields filled from the picked entry
  first?: (v: V) => string | null; firstNote?: string; // v46d: list entry shown first
  filter?: (i: LovItem) => boolean; num?: boolean; showCode?: boolean; def?: any; ro?: boolean;
  show?: boolean;                                     // shown (read-only, filled by the portal) but never sent
  only?: 'CREATE' | 'UPDATE';                         // v48d: field shown only when adding / only when changing a row
};
export type M = { entity: string; table: string; title: string; intro: string; key: string; cols: string[]; fields: F[]; canEnd: boolean; colLabels?: Record<string, string>;
  head?: (row: any) => string; render?: Record<string, (row: any) => React.ReactNode> };   // what the Change / End page shows as its title

const INDIA_CO = ['11', '12', '13', '14', '21'];
const UNIT_CO: Record<string, string> = { 'Taloja / Mumbai': '11', Taloja: '11', Dadra: '12', Dahej: '13', Lote: '14', Mundra: '21' };
const SEG: F[] = [
  { k: 'seg_company', label: 'Company', type: 'lov', lov: 'gl_company', filter: i => INDIA_CO.includes(i.code), req: true, hint: 'Filled from the unit' },
  { k: 'seg_product', label: 'Product', type: 'lov', lov: 'gl_product', req: true },
  { k: 'seg_client', label: 'Client', type: 'lov', lov: 'gl_client', req: true },
  { k: 'seg_cost_centre', label: 'Cost centre', type: 'lov', lov: 'gl_cost_centre', req: true },
  { k: 'seg_location', label: 'Location (GL)', type: 'lov', lov: 'gl_location', req: true },
  { k: 'seg_intercompany', label: 'Inter company', type: 'lov', lov: 'gl_intercompany', def: '00' },
  { k: 'seg_future1', label: 'Future 1', type: 'lov', lov: 'gl_future1', def: '0000' },
  { k: 'seg_future2', label: 'Future 2', type: 'lov', lov: 'gl_future2', def: '000' }];

export const MASTERS: M[] = [
  { entity: 'employee', table: 'employee', title: 'Employee Master', key: 'code', canEnd: true,
    intro: 'Cost centre, product and location for each employee (decided 12-Nov). Leavers are ended, never deleted. GL values come from the DKCI Ledger value sets in Oracle.',
    cols: ['code', 'name', 'unit', 'location', 'department', 'business_line', 'seg_company', 'seg_product', 'seg_client', 'seg_cost_centre', 'seg_location', 'reporting_manager', 'reporting_manager_code', 'email', 'grade_code', 'mobile', 'hr_status', 'status'],
    colLabels: { seg_location: 'GL location' },
    fields: [{ k: 'code', label: 'Employee code', req: true }, { k: 'name', label: 'Name', req: true },
      { k: 'unit', label: 'Unit', type: 'lov', lov: 'unit', req: true, fill: (i, v) => ({ ...v, seg_company: i ? UNIT_CO[i.code] ?? v.seg_company : v.seg_company }) },
      { k: 'location', label: 'Location', type: 'lov', lov: 'emp_location' },
      { k: 'department', label: 'Department', type: 'lov', lov: 'department' },
      { k: 'business_line', label: 'Business line', type: 'lov', lov: 'emp_business_line' },
      // company always follows the unit and cannot be picked by hand (Mitesh 20-Nov); the server checks it too
      ...SEG.map(f => f.k === 'seg_company' ? { ...f, ro: true, hint: 'Set by the unit; change the unit to change it' }
        // v48a point 12: only the cost centres of the department (Masters › Department ↔ cost centre); all while the department is not mapped
        : f.k === 'seg_cost_centre' ? { ...f, lov: 'dept_cost_centre', parent: (v: V) => v.department ? String(v.department) : null, hint: 'Cost centres of the department (Masters › Department ↔ cost centre)' } : f),
      { k: 'reporting_manager', label: 'Reporting manager', type: 'lov', lov: 'employee_name', showCode: false },
      { k: 'reporting_manager_code', label: 'Reporting manager (employee code)', type: 'lov', lov: 'employee_code', hint: 'Escalations go to this person' },
      { k: 'email', label: 'E-mail', hint: 'Escalation e-mails go here, even if the person is not a portal user; also the Expenses sign-in (company or personal, E3)' },
      // v48h (design 5d): grade -> policy level (Masters › Expense grade map) and mobile
      { k: 'grade_code', label: 'Grade', type: 'lov', lov: 'exp_grade', showCode: false, hint: 'Grades of the HR file with their policy level (Masters › Expense grade map)' }, { k: 'mobile', label: 'Mobile (10 digits)' }] },
  { entity: 'business_line_map', table: 'business_line_map', title: 'Business Line Map', key: 'business_line', canEnd: true,
    intro: 'Business line of the item sold → GL product, used for freight outward, export and detention (decided 12-Nov). Blank product = not mapped. GL products come from the DKCI Ledger value set.',
    cols: ['business_line', 'product_code', 'note'],
    fields: [{ k: 'business_line', label: 'Business line', req: true },
      { k: 'product_code', label: 'GL product', type: 'lov', lov: 'gl_product', hint: 'Leave empty if the business line is not sold' }, { k: 'note', label: 'Note' }] },
  { entity: 'ineligible_hsn', table: 'ineligible_hsn', title: 'Ineligible HSN / SAC', key: 'code', canEnd: true,
    intro: 'GST input credit is not available for these codes (Sec 17(5), confirmed 17-Nov). The portal flags bills that carry them. Codes come from the government HSN / SAC list.',
    cols: ['code', 'kind', 'description', 'note'], colLabels: { code: 'HSN / SAC code', description: 'Description (government list)' },
    fields: [{ k: 'kind', label: 'HSN or SAC', type: 'select', opts: ['HSN', 'SAC'], req: true, hint: 'HSN = goods, SAC = services' },
      { k: 'code', label: 'Code', type: 'lov', lov: v => v.kind === 'SAC' ? 'sac' : v.kind === 'HSN' ? 'hsn' : null, req: true, hint: 'Pick HSN or SAC first; type the code or words from the description' },
      { k: 'note', label: 'Note' }] },
  { entity: 'ou_location', table: 'ou_location', title: 'OU and Location', key: 'id', canEnd: true,
    intro: 'Operating units, inventory orgs, locations and Dorf Ketal GSTINs used on GST lines and the dashboard. Values come from the Oracle organisation and GST registration setup.',
    cols: ['org_id', 'ou_name', 'inv_org_id', 'location_id', 'location_code', 'dashboard_location', 'dk_gstin', 'location_segment', 'sez', 'isd', 'active', 'note'],
    fields: [
      { k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true,
        fill: (i, v) => ({ ...v, ou_name: i?.meaning ?? '', company_segment: i?.attrs.company ?? '', inv_org_id: '', location_id: '', location_code: '', dk_gstin: '', state_code: '' }) },
      { k: 'ou_name', label: 'OU name', ro: true, req: true }, { k: 'company_segment', label: 'Company segment', ro: true, req: true },
      { k: 'inv_org_id', label: 'Inventory org', type: 'lov', lov: 'inv_org', parent: v => v.org_id ? String(v.org_id) : null, num: true, req: true,
        fill: (_i, v) => ({ ...v, location_id: '', location_code: '', dk_gstin: '', state_code: '' }) },
      { k: 'location_id', label: 'Location', type: 'lov', lov: 'location', parent: v => v.inv_org_id ? String(v.inv_org_id) : null, num: true, req: true,
        lovValue: v => v.inv_org_id && v.location_id ? `${v.inv_org_id}:${v.location_id}` : null, fromItem: i => i.attrs.location_id,
        fill: (i, v) => ({ ...v, location_code: i?.meaning ?? '' }) },
      { k: 'location_code', label: 'Location code', ro: true, req: true },
      { k: 'dk_gstin', label: 'Dorf Ketal GSTIN', type: 'lov', lov: 'dk_gstin', parent: v => v.inv_org_id ? String(v.inv_org_id) : null, req: true,
        lovValue: v => v.inv_org_id && v.dk_gstin ? `${v.inv_org_id}:${v.dk_gstin}` : null, fromItem: i => i.attrs.gstin,
        fill: (i, v) => ({ ...v, state_code: i ? String(i.attrs.gstin).slice(0, 2) : '' }) },
      { k: 'state_code', label: 'State code', ro: true, req: true },
      { k: 'dashboard_location', label: 'Dashboard location', type: 'lov', lov: 'dashboard_location', req: true },
      { k: 'location_segment', label: 'GL location segment', type: 'lov', lov: 'gl_location', req: true },
      { k: 'sez', label: 'SEZ', type: 'bool' }, { k: 'isd', label: 'ISD', type: 'bool' }, { k: 'note', label: 'Note' }] },
  { entity: 'work_owner', table: 'work_owner', title: 'Work Owners (My Work)', key: 'id', canEnd: true,
    intro: 'Who owns which work, by location and bill kind (Mitesh 26-Nov). New work goes to the 1st owner; when the 1st owner is away (Out of office) or not a user, to the 2nd owner; when both are away, to the 1st owner\'s reporting manager and then the AP Manager. Rows without owners (Direct Tax until the names are set) go to the least-loaded user of the role. The seeded rows carry names until the person is picked as a portal user.',
    cols: ['work_type', 'location', 'bill_kind', 'owner1_name', 'owner1_login', 'owner2_name', 'owner2_login', 'note', 'status'],
    colLabels: { work_type: 'Work', bill_kind: 'Bills', owner1_name: '1st owner', owner1_login: '1st owner login', owner2_name: '2nd owner', owner2_login: '2nd owner login' },
    head: r => `${r.work_type} · ${r.location ?? 'All locations'} · ${r.bill_kind}`,
    fields: [{ k: 'work_type', label: 'Work', type: 'select', opts: ['AP_REVIEW', 'INDEXING', 'DIRECT_TAX', 'MSME_UPDATE', 'BANK_CHANGE'], req: true },
      { k: 'location', label: 'Location', type: 'lov', lov: 'work_location', showCode: false, hint: 'Empty = every location (multi-location suppliers for bank changes)' },
      { k: 'bill_kind', label: 'Bills', type: 'select', opts: ['ALL', 'PO', 'NONPO'], req: true, def: 'ALL' },
      // v46d (Mitesh 30-Nov point 16): the name from the 26-Nov list shows until that person has a portal login
      { k: 'owner1_login', label: '1st owner (portal user)', type: 'lov', lov: 'staff_user', showCode: false,
        hint: (v, row) => !v.owner1_login && row?.owner1_name ? `From your list: ${row.owner1_name} – no portal login yet (Admin › Users › Add user, then pick here)` : null },
      { k: 'owner2_login', label: '2nd owner (portal user)', type: 'lov', lov: 'staff_user', showCode: false,
        hint: (v, row) => !v.owner2_login && row?.owner2_name ? `From your list: ${row.owner2_name} – no portal login yet (Admin › Users › Add user, then pick here)` : null },
      { k: 'note', label: 'Note' }] },
  // v46d (Mitesh 30-Nov point 5): HOD per OU + cost centre (employee master), "All OUs" when one HOD covers the cost centre everywhere
  { entity: 'cost_centre_hod', table: 'cost_centre_hod', title: 'Department HOD', key: 'id', canEnd: true,
    intro: 'Level-2 escalations go to the HOD of the owner\'s department: the OU (company segment) and cost centre of the employee master. Leave the OU empty when the same HOD covers that cost centre in all OUs; a row for one OU wins over the all-OUs row. "IT head" is the HOD of the IT cost centre.',
    cols: ['org_id', 'cost_centre', 'hod_name', 'hod_login', 'note', 'status', 'updated_at'], colLabels: { org_id: 'OU (empty = all OUs)', cost_centre: 'Cost centre', hod_name: 'HOD', hod_login: 'HOD login' },
    head: r => `${r.org_id ? ouName(r.org_id) : 'All OUs'} · cost centre ${r.cost_centre}`, render: { org_id: r => r.org_id ? ouName(r.org_id) : 'All OUs' },
    fields: [{ k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, hint: 'Empty = all OUs' },
      { k: 'cost_centre', label: 'Cost centre', type: 'lov', lov: 'gl_cost_centre', req: true },
      { k: 'hod_login', label: 'HOD (portal user)', type: 'lov', lov: 'staff_user', showCode: false, req: true }, { k: 'note', label: 'Note' }] },
  // v47 (Decision Log 3.49 / 3.50): who in Stores corrects GRNs, per unit and location (portal logins; 2nd when the 1st is away)
  { entity: 'stores_contact', table: 'stores_contact', title: 'Stores and QC Contacts', key: 'id', canEnd: true,
    intro: 'Team Stores: when AP finds a receipt (GRN) to correct in Oracle – quantity, receipt details, receipt tax, delivery to stores – the request and its reminders go to the 1st owner of the bill\'s unit and location; to the 2nd owner when the 1st is away (Out of office). Team QC: the daily "quality approval pending" e-mail. With no row, the request goes to the AP review owner of the unit to redirect. Changed and approved by AP Admin.',
    cols: ['org_id', 'location', 'team', 'owner1_name', 'owner1_login', 'owner2_name', 'owner2_login', 'note', 'status', 'updated_at'],
    colLabels: { org_id: 'Unit', owner1_name: '1st owner', owner1_login: '1st owner login', owner2_name: '2nd owner', owner2_login: '2nd owner login' },
    head: r => `${ouName(r.org_id)} · ${r.location}`, render: { org_id: r => ouName(r.org_id) },
    fields: [{ k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true },
      { k: 'location', label: 'Location', type: 'lov', lov: 'work_location', showCode: false, req: true },
      { k: 'team', label: 'Team', type: 'select', opts: ['STORES', 'QC'], req: true, def: 'STORES', hint: 'STORES = GRN / receipt fixes; QC = quality approval pending' },
      { k: 'owner1_login', label: '1st owner (portal user)', type: 'lov', lov: 'staff_user', showCode: false, req: true },
      { k: 'owner2_login', label: '2nd owner (portal user)', type: 'lov', lov: 'staff_user', showCode: false }, { k: 'note', label: 'Note' }] },
  // v48a point 12 (Decision Log 4.05 / 4.06): which cost centres belong to which department; the employee master offers only these
  { entity: 'department_cost_centre', table: 'department_cost_centre', title: 'Department ↔ Cost Centre', key: 'id', canEnd: true,
    intro: 'The cost centres of each department. In the employee master the Cost centre list then shows only the cost centres of the employee\'s department, and a cost centre of another department is refused. A department with no rows here is not checked yet. Kept by AP Finance.',
    cols: ['department', 'cost_centre', 'cost_centre_name', 'note', 'status', 'updated_at'], colLabels: { cost_centre_name: 'Cost centre name' },
    head: r => `${r.department} · ${r.cost_centre}`,
    // v48d (4.18 point 1): several cost centres in one request; cost centres already linked to any department (or waiting) are not offered
    fields: [{ k: 'department', label: 'Department', type: 'lov', lov: 'department', showCode: false, req: true },
      { k: 'cost_centres', label: 'Cost centres', type: 'multi', lov: 'free_cost_centre', req: true, only: 'CREATE',
        hint: 'Pick one or more. Cost centres already linked to a department, or waiting for approval, are not in the list.' },
      { k: 'cost_centre', label: 'Cost centre', type: 'lov', lov: 'gl_cost_centre', req: true, only: 'UPDATE' }, { k: 'note', label: 'Note' }] },
  // v46e (Mitesh 30-Nov point 4.3): MSME bills are never returned for a wrong requester, except for these suppliers
  { entity: 'supplier_return_flag', table: 'supplier_return_flag', title: 'MSME Suppliers Returned like Non-MSME', key: 'id', canEnd: true,
    intro: 'When a supplier keeps naming the wrong Dorf Ketal person, AP may return the bill from the 3rd time in 90 days (Settings › wrong_requester). MSME suppliers are never returned – except the suppliers listed here, which are treated like non-MSME. Returning an MSME bill does not stop its 45-day clock (Sec 43B(h)).',
    cols: ['supplier_number', 'supplier_name', 'note', 'status', 'updated_at'], colLabels: { supplier_number: 'Supplier no.', supplier_name: 'Supplier', note: 'Why' },
    head: r => `${r.supplier_name ?? r.supplier_number}`,
    fields: [{ k: 'supplier_number', label: 'Supplier', type: 'lov', lov: 'supplier', req: true }, { k: 'note', label: 'Why (e.g. many bills a year)', req: true }] },
  { entity: 'department_hod', table: 'department_hod', title: 'Department HOD (by name, old)', key: 'department', canEnd: true,
    intro: 'Level-2 escalations of several kinds go to the HOD of the owner\'s department (employee master). "IT head" is the HOD of the IT department.',
    cols: ['department', 'hod_name', 'hod_login', 'note', 'updated_at'], colLabels: { hod_name: 'HOD', hod_login: 'HOD login' },
    fields: [{ k: 'department', label: 'Department', type: 'lov', lov: 'department', showCode: false, req: true },
      { k: 'hod_login', label: 'HOD (portal user)', type: 'lov', lov: 'staff_user', showCode: false, req: true }, { k: 'note', label: 'Note' }] },
  { entity: 'advance_requester', table: 'advance_requester', title: 'Advance Requesters', key: 'id', canEnd: true,
    intro: 'Who may request a supplier advance in which OU, up to what value, and who approves it (D32). Requester and approver are portal users: the requester needs the Requester role and the approver the Approver role (ask the Admin to create them first). They must differ.',
    cols: ['employee_code', 'requester_name', 'org_id', 'location', 'approver_code', 'approver_name', 'value_limit_inr', 'valid_from', 'valid_to'],
    colLabels: { employee_code: 'Requester code', requester_name: 'Requester', approver_code: 'Approver code', approver_name: 'Approver', org_id: 'OU' }, render: { org_id: r => ouName(r.org_id) },
    fields: [{ k: 'employee_code', label: 'Requester (portal user)', type: 'lov', lov: 'user_requester', showCode: false, req: true },
      { k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true },
      { k: 'location', label: 'Location', type: 'lov', lov: 'ou_dashboard_location', parent: v => v.org_id ? String(v.org_id) : null, showCode: false },
      { k: 'approver_code', label: 'Approver (portal user)', type: 'lov', lov: 'user_approver', showCode: false, req: true },
      { k: 'value_limit_inr', label: 'Value limit (₹)', type: 'number', hint: 'Optional' }, { k: 'valid_from', label: 'Valid from', type: 'date', req: true },
      { k: 'valid_to', label: 'Valid to', type: 'date' }] },
  { entity: 'approval_matrix', table: 'approval_matrix', title: 'Approval & GL Matrix', key: 'id', canEnd: true,
    intro: 'Key: supplier + type of expense per OU (D33). It decides who approves a non-PO invoice (level 1 to 5) and the GL coding AP starts from; a supplier is coded only to the accounts in its rows (Decision 12). Bands on the taxable value pick the row. Every value is picked from a list: the supplier from Oracle, GL values from the ledger, approvers from portal users with the Approver role (name and e-mail come from the user). Type of expense = the name of the GL account.',
    cols: ['org_id', 'supplier_number', 'supplier_name', 'expense_type', 'natural_account', 'product', 'client', 'cost_centre', 'location', 'approver1_name', 'approver2_name', 'approver3_name', 'value_from', 'value_to', 'status'],
    colLabels: { org_id: 'OU', supplier_number: 'Supplier #', natural_account: 'Account', cost_centre: 'Cost centre', approver1_name: '1st approver', approver2_name: '2nd approver', approver3_name: '3rd approver', value_from: 'Above ₹', value_to: 'Up to ₹' },
    head: r => `${r.supplier_name ?? ''} (${r.supplier_number}) · ${ouName(r.org_id)} · ${r.expense_type ?? r.natural_account}`, render: { org_id: r => ouName(r.org_id) },
    fields: [{ k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true },
      { k: 'supplier_number', label: 'Supplier (Oracle)', type: 'lov', lov: 'supplier', req: true, fill: (i, v) => ({ ...v, supplier_name: i?.meaning ?? '' }), hint: 'Type the name or number' },
      { k: 'supplier_name', label: 'Supplier name', ro: true, show: true },
      { k: 'natural_account', label: 'GL account', type: 'lov', lov: 'gl_account', req: true, fill: (i, v) => ({ ...v, expense_type: i?.meaning ?? '' }) },
      { k: 'expense_type', label: 'Type of expense', ro: true, show: true, hint: 'The name of the GL account' },
      { k: 'product', label: 'Product', type: 'lov', lov: 'gl_product_by', hint: 'BY_PRODUCT = freight / detention coded by the product sold' },
      { k: 'client', label: 'Client', type: 'lov', lov: 'gl_client', req: true, def: '1201' },
      // v46d (Mitesh 30-Nov point A): picking the 1st approver fills the cost centre from the employee master (still editable; shown first in the list)
      { k: 'cost_centre', label: 'Cost centre', type: 'lov', lov: 'gl_cost_centre', first: v => v._approverCc || null, firstNote: '1st approver\'s',
        hint: v => v._approverCc ? (v.cost_centre === v._approverCc ? 'Filled from the 1st approver\'s cost centre (employee master); change it if this expense belongs elsewhere' : `The 1st approver's cost centre is ${v._approverCc}`) : 'Blank = the approver\'s cost centre' },
      { k: 'location', label: 'GL location', type: 'lov', lov: 'gl_location', hint: 'Blank = the location of the Dorf Ketal GSTIN' },
      ...[1, 2, 3, 4, 5].map(n => ({ k: `approver${n}_email`, label: `Approver ${n}`, type: 'lov' as const, lov: 'user_approver_email', showCode: false, req: n === 1,
        fill: n === 1 ? (i: LovItem | null, v: V) => { const cc = i?.attrs?.costCentre ?? ''; return { ...v, _approverCc: cc, cost_centre: !v.cost_centre || v.cost_centre === v._approverCc ? cc || v.cost_centre : v.cost_centre }; } : undefined,
        hint: n === 1 ? 'Portal users with the Approver role (Users)' : 'Optional' })),
      { k: 'value_from', label: 'Band: above ₹', type: 'number', hint: 'Optional, on the taxable value' }, { k: 'value_to', label: 'Band: up to ₹', type: 'number', hint: 'Optional' },
      { k: 'default_tds', label: 'Default TDS section', type: 'lov', lov: 'tds_section', showCode: false, hint: 'Information only; TDS comes from the Oracle site' }] },
  { entity: 'expense_group', table: 'expense_group', title: 'Expense Groups', key: 'id', canEnd: true,
    intro: 'An expense group is defined by its GL natural accounts (single accounts or ranges). The account AP codes on a non-PO bill picks its group, and the group decides the supporting documents the bill needs (Document checklist, D35).',
    cols: ['name', 'accounts', 'note', 'active'], colLabels: { name: 'Expense group', accounts: 'GL accounts' },
    head: r => r.name,
    fields: [{ k: 'name', label: 'Expense group', req: true }, { k: 'accounts', label: 'GL accounts', req: true, hint: 'Accounts from the ledger list, comma-separated; a range as 612201-612206' },
      { k: 'note', label: 'Note' }] },
  { entity: 'doc_checklist', table: 'doc_checklist', title: 'Document Checklist', key: 'id', canEnd: true,
    intro: 'D35: per expense group (by GL natural account). M blocks submit; W warns. Finance maintains it with maker-checker; AP reviews it group by group in UAT.',
    cols: ['expense_group', 'document', 'level', 'active'], colLabels: { level: 'M / W' },
    head: r => `${r.expense_group} – ${r.document}`,
    fields: [{ k: 'expense_group_id', label: 'Expense group', type: 'lov', lov: 'expense_group', num: true, showCode: false, req: true, hint: 'Groups and their GL accounts: Masters › Expense groups' },
      { k: 'document', label: 'Document', req: true }, { k: 'level', label: 'Mandatory or warning', type: 'select', opts: ['M', 'W'], req: true, hint: 'M = the bill cannot go on without it; W = warning only' }] },
  { entity: 'agreement', table: 'agreement', title: 'Agreements & rate contracts', key: 'id', canEnd: true,
    intro: 'Contract master per supplier (D31). Every invoice from that supplier is checked against it and linked to it, so you can see what has been billed. A bill after the end date fails; a line above the agreed rate is flagged. A monthly amount makes the month-end provision add the months not billed. Recurring bills are set up from an agreement.',
    cols: ['agreement_no', 'supplier_name', 'contract_type', 'org_id', 'valid_from', 'valid_to', 'booked', 'value_cap', 'invoices', 'status'],
    colLabels: { agreement_no: 'Contract', supplier_name: 'Supplier', contract_type: 'Type / billing basis', org_id: 'OU', booked: 'Booked to date', value_cap: 'Value cap' },
    head: r => `${r.agreement_no} · ${r.supplier_name ?? r.supplier_number}`,
    render: {
      agreement_no: r => <span className="mono">{r.agreement_no}</span>,
      supplier_name: r => <>{r.supplier_name ?? '—'}<div className="small mono">{r.supplier_number}</div></>,
      contract_type: r => <>{r.contract_type ?? '—'}{r.title && <div className="small">{r.title}</div>}{r.billing_basis && <div className="small">{r.billing_basis}</div>}</>,
      org_id: r => OUN[String(r.org_id)] ?? r.org_id,
      valid_to: r => <>{fmtDay(r.valid_to)}{String(r.valid_to).slice(0, 10) < new Date().toISOString().slice(0, 10) && <> <span className="pill bad">Expired</span></>}</>,
      valid_from: r => fmtDay(r.valid_from),
      booked: r => <span className="num">{inrN(r.booked)}</span>,
      value_cap: r => r.value_cap ? <>{inrN(r.value_cap)} <span className="pill ok">{Math.round(100 * Number(r.booked ?? 0) / Number(r.value_cap))}%</span></> : '—',
    },
    fields: [{ k: 'supplier_number', label: 'Supplier (Oracle)', type: 'lov', lov: 'supplier', req: true, hint: 'Type the name or number' },
      { k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true },
      { k: 'agreement_no', label: 'Contract number', req: true }, { k: 'title', label: 'Title', req: true },
      { k: 'contract_type', label: 'Type', type: 'lov', lov: 'contract_type', showCode: false, req: true },
      { k: 'billing_basis', label: 'Billing basis', hint: 'e.g. Rate card per item; ₹280 per KL per month' },
      { k: 'valid_from', label: 'Valid from', type: 'date', req: true }, { k: 'valid_to', label: 'Valid to', type: 'date', req: true },
      { k: 'value_cap', label: 'Value cap (₹)', type: 'number', hint: 'Optional; the page shows how much is used' },
      { k: 'monthly_amount', label: 'Monthly amount (₹, taxable)', type: 'number', hint: 'Only for fixed monthly agreements (provision, recurring bills)' },
      { k: 'escalation_pct', label: 'Escalation %', type: 'number' }, { k: 'note', label: 'Note' }] },
  { entity: 'agreement_rate', table: 'agreement_rate', title: 'Agreement rates', key: 'id', canEnd: true,
    intro: 'Rate card per agreement (D31). Bill lines are compared with these rates.',
    cols: ['agreement_no', 'supplier_number', 'item', 'hsn_sac', 'uom', 'rate', 'status'], colLabels: { hsn_sac: 'HSN / SAC' },
    fields: [{ k: 'agreement_id', label: 'Agreement id', type: 'number', req: true, hint: 'The id shown on Agreements' }, { k: 'item', label: 'Item / service', req: true },
      { k: 'hsn_sac', label: 'HSN / SAC' }, { k: 'uom', label: 'Unit' }, { k: 'rate', label: 'Rate (₹)', type: 'number', req: true }] },
  { entity: 'recurring_schedule', table: 'recurring_schedule', title: 'Recurring Bill Schedules', key: 'id', canEnd: true,
    intro: 'Fixed monthly charges where the party sends no invoice (rent, leases), set up from an agreement. On the set day the portal prepares the bill and tells AP; after AP approves it goes to Oracle like any non-PO bill. Reverse charge (landlord not GST registered): GST type NONE, rate = RCM rate.',
    cols: ['ref', 'agreement_no', 'supplier_name', 'description', 'dashboard_location', 'amount', 'gl_account', 'tds_section', 'gst_type', 'gst_rate', 'reverse_charge', 'day_of_month', 'last_period', 'status'],
    colLabels: { ref: 'Reference', agreement_no: 'Agreement', supplier_name: 'Party', dashboard_location: 'Location', amount: 'Monthly ₹', gl_account: 'GL', tds_section: 'TDS (site)', day_of_month: 'Day', last_period: 'Last bill', reverse_charge: 'RCM' },
    head: r => `${r.agreement_no ?? ''} · ${r.description}`,
    fields: [{ k: 'agreement_id', label: 'Agreement', type: 'lov', lov: 'agreement', num: true, showCode: false, req: true,
        fill: (i, v) => ({ ...v, supplier_number: i?.attrs.supplierNumber ?? '', org_id: i?.attrs.orgId ?? '', vendor_site_id: '', ou_location_id: '',
          valid_from: v.valid_from || (i?.attrs.validFrom ?? ''), valid_to: v.valid_to || (i?.attrs.validTo ?? ''), amount: v.amount || (i?.attrs.monthly ?? '') }),
        hint: 'Supplier and OU come from the agreement' },
      { k: 'supplier_number', label: 'Supplier', ro: true, show: true }, { k: 'org_id', label: 'OU', ro: true, show: true },
      { k: 'vendor_site_id', label: 'Oracle supplier site', type: 'lov', lov: 'supplier_site', parent: v => v.supplier_number ? String(v.supplier_number) : null, num: true, showCode: false, req: true,
        filter: undefined },
      { k: 'ou_location_id', label: 'Dorf Ketal location (GSTIN)', type: 'lov', lov: 'ou_location', parent: v => v.org_id ? String(v.org_id) : null, num: true, showCode: false, req: true },
      { k: 'description', label: 'Charge', req: true, hint: 'e.g. Office premises rent – Malad HO' }, { k: 'hsn_sac', label: 'SAC', type: 'lov', lov: 'sac' },
      { k: 'amount', label: 'Monthly taxable value (₹)', type: 'number', req: true },
      { k: 'gst_type', label: 'GST type', type: 'select', opts: ['IGST', 'CGST+SGST', 'NONE'], req: true, def: 'NONE' }, { k: 'gst_rate', label: 'GST rate %', type: 'number', req: true, def: 18 },
      { k: 'reverse_charge', label: 'Reverse charge', type: 'bool' }, { k: 'gl_account', label: 'GL account', type: 'acct', req: true },
      { k: 'day_of_month', label: 'Day of month (1-28)', type: 'number', req: true, def: 1 },
      { k: 'valid_from', label: 'Valid from', type: 'date', req: true, hint: 'Inside the agreement' }, { k: 'valid_to', label: 'Valid to', type: 'date', req: true }] },
  { entity: 'tds_section_map', table: 'tds_section_map', title: 'TDS Sec 393 Codes', key: 'id', canEnd: true,
    intro: 'Oracle TDS section (exactly as on the supplier site) → Income-tax Act 2025 Sec 393 code (D23, signed off in the P2 Tax pack item 9, 01-Nov). Shown to AP on the Accounting & tax tab; Oracle keeps its 194x sections. 194(C) by the PAN 4th character (P / H = individual / HUF). Invoices dated before the effective date keep the old section. Blank code = outside the portal (194(A), 194LC, 195).',
    cols: ['oracle_section', 'payee_type', 'sec393_code', 'effective_from', 'description', 'note', 'status'], colLabels: { sec393_code: 'Sec 393 code', effective_from: 'From invoice date' },
    head: r => `${r.oracle_section} · ${r.payee_type}${r.sec393_code ? ' → ' + r.sec393_code : ''}`,
    fields: [{ k: 'oracle_section', label: 'Oracle section', type: 'lov', lov: 'tds_section', showCode: false, req: true, hint: 'TDS sections set up in Oracle' }, { k: 'payee_type', label: 'Payee type', type: 'select', opts: ['ANY', 'INDIVIDUAL/HUF', 'OTHERS'], req: true, def: 'ANY' },
      { k: 'sec393_code', label: 'Sec 393 code' }, { k: 'effective_from', label: 'From invoice date', type: 'date', def: '2026-04-01' }, { k: 'description', label: 'Description' }, { k: 'note', label: 'Note' }] },
  // v48g AR receipt automation masters (G12): requested and approved by the AR approver / AR Head (a second person)
  { entity: 'ar_receipt_method', table: 'ar_receipt_method', title: 'AR Receipt Methods', key: 'id', canEnd: true,
    intro: 'The Oracle receipt method of each bank account (Masters › Bank accounts (BRS)) in each unit, filled from Oracle every night (views v1.46): the primary method, else the one with most receipts in 12 months. Change only to pick another Oracle method of the same account and unit. A receipt of a unit on an account without a row here is refused before Oracle (5.85).',
    cols: ['account_num', 'org_id', 'method_name', 'receipt_method_id', 'currency', 'source', 'oracle_checked_at', 'note', 'status'], colLabels: { org_id: 'Unit', receipt_method_id: 'Oracle id', method_name: 'Receipt method', source: 'Set by', oracle_checked_at: 'Checked in Oracle' },
    render: { org_id: r => ouName(r.org_id), source: r => r.source === 'ORACLE' ? 'Oracle (nightly)' : 'AR Head (picked)' },
    head: r => `${r.account_num} · ${ouName(r.org_id)}`,
    fields: [{ k: 'account_num', label: 'Bank account', type: 'lov', lov: 'brs_account_num', showCode: false, req: true, only: 'CREATE', fill: (_i, v) => ({ ...v, receipt_method_id: '' }) },
      { k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true, only: 'CREATE', fill: (_i, v) => ({ ...v, receipt_method_id: '' }) },
      { k: 'receipt_method_id', label: 'Oracle receipt method', type: 'lov', lov: 'ora_receipt_method_id', parent: v => v.org_id && v.account_num ? `${v.org_id}:${v.account_num}` : null, num: true, showCode: false, req: true,
        hint: 'Methods Oracle has for this account in this unit (with their receipts in the last 12 months)' },
      { k: 'note', label: 'Note' }] },
  { entity: 'ar_deduction_code', table: 'ar_deduction_code', title: 'AR Deduction Reason Codes', key: 'code', canEnd: true,
    intro: 'Reason codes the AR team uses for what customers deduct. Owner KPI = Sales HOD approves first, LD = Supply Chain approves first. Built account: product and client from the invoice (Subledger Accounting) with this cost centre (KPI 101, LD 214).',
    cols: ['code', 'label', 'owner', 'account_rule', 'cost_centre', 'by_year', 'sort', 'note', 'status'], head: r => `${r.code} · ${r.label}`,
    fields: [{ k: 'code', label: 'Code', req: true, only: 'CREATE' }, { k: 'label', label: 'Label', req: true }, { k: 'owner', label: 'Approved first by', type: 'select', opts: ['AR', 'KPI', 'LD'], def: 'AR' },
      { k: 'account_rule', label: 'Account', type: 'select', opts: ['ACTIVITY', 'SLA_CC'], def: 'ACTIVITY', hint: 'ACTIVITY = the activity\'s GL account; SLA_CC = built from the invoice' }, { k: 'cost_centre', label: 'Cost centre (built account)' },
      { k: 'by_year', label: 'One activity per financial year', type: 'bool' }, { k: 'sort', label: 'Order', type: 'number', def: 100 }, { k: 'note', label: 'Note' }] },
  { entity: 'ar_activity_map', table: 'ar_activity_map', title: 'AR Deduction Activities', key: 'id', canEnd: true,
    intro: 'Receivables activity of each reason code in each unit (TDS: per financial year). Filled with the PROD ids at cutover (item 71). Each activity needs its document sequence in Oracle.',
    cols: ['code', 'org_id', 'fy', 'activity_name', 'account', 'receivables_trx_id', 'note', 'status', 'updated_at'], colLabels: { org_id: 'Unit', receivables_trx_id: 'Activity id', activity_name: 'Oracle activity', account: 'GL account' }, render: { org_id: r => ouName(r.org_id) },
    head: r => `${r.code} · ${ouName(r.org_id)}${r.fy ? ' · ' + r.fy : ''}`,
    fields: [{ k: 'code', label: 'Reason code', type: 'lov', lov: 'ar_reason_code', showCode: false, req: true }, { k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true, fill: (_i, v) => ({ ...v, receivables_trx_id: '' }) },
      { k: 'fy', label: 'Financial year (TDS)', type: 'select', opts: ['', '2025-26', '2026-27', '2027-28', '2028-29'], hint: 'Only for a reason code with one activity per year (TDS)' },
      { k: 'receivables_trx_id', label: 'Oracle activity (adjustment)', type: 'lov', lov: 'ora_ar_activity_of', parent: v => v.org_id ? `${v.org_id}:ADJUST` : null, num: true, showCode: false, req: true,
        fill: (i, v) => ({ ...v, account: i?.attrs.account ?? '' }), hint: 'Receivables activities of type Adjustment in this unit, from Oracle (views v1.46); name and GL account come with it' },
      // v48l (tracker row 64, Mitesh 31-Dec): the activity's GL account shown, view only
      { k: 'account', label: 'GL account (of the activity)', ro: true, show: true },
      { k: 'note', label: 'Note' }] },
  { entity: 'ar_approval_limit', table: 'ar_approval_limit', title: 'AR Approval Limits', key: 'id', canEnd: true,
    intro: 'From Oracle (Q1, 30-Dec): each AR approver may approve deductions within their Receivables approval limit in Oracle (adjustments); above it, or with no Oracle limit, the AR Head approves (no upper limit). Read-only here; limits are changed in Oracle.',
    cols: ['login_id', 'full_name', 'currency', 'max_amount', 'note', 'status', 'updated_at'], head: r => `${r.full_name ?? r.login_id} · ${r.currency}`,
    fields: [{ k: 'login_id', label: 'AR approver (portal user)', type: 'lov', lov: 'staff_user', showCode: false, req: true }, { k: 'currency', label: 'Currency', def: 'INR', req: true },
      { k: 'max_amount', label: 'Limit', type: 'number', req: true }, { k: 'note', label: 'Note' }] },
  // ---------------------------------------------------------------- v48h employee expenses
  { entity: 'exp_grade_map', table: 'exp_grade_map', title: 'Expense Grade Map', key: 'id', canEnd: true,
    intro: 'Grade of the employee master → policy level of Travel Policy v2.0 (design 5d): L1A / L1B / L1B1 VP and above, L1C / L1C1 GM – AVP, L2* … L5*, T at actuals, L0 no claims. An exact grade wins over a prefix ending in *; the newest valid-from applies.',
    cols: ['grade', 'level', 'valid_from', 'note', 'status'], head: r => `${r.grade} → ${r.level}`,
    fields: [{ k: 'grade', label: 'Grade or prefix (L2*)', req: true }, { k: 'level', label: 'Policy level', type: 'select', opts: ['L1VP', 'L1GM', 'L2', 'L3', 'L4', 'L5', 'ACTUALS', 'NO_CLAIMS'], req: true },
      { k: 'valid_from', label: 'Valid from', type: 'date', def: '2026-06-01', req: true }, { k: 'note', label: 'Note' }] },
  { entity: 'exp_limit', table: 'exp_limit', title: 'Expense Limits', key: 'id', canEnd: true,
    intro: 'Money limits by level and city class (Travel Policy v2.0): lodging per night (room rate without tax), food per day, trip allowance per day, laundry per trip. Empty amount = at actuals. A change is a new row with its valid-from date.',
    cols: ['level', 'kind', 'city_class', 'amount', 'valid_from', 'note', 'status'], head: r => `${r.level} · ${r.kind} · ${r.city_class}`,
    fields: [{ k: 'level', label: 'Level', type: 'select', opts: ['L1VP', 'L1GM', 'L2', 'L3', 'L4', 'L5'], req: true }, { k: 'kind', label: 'Limit', type: 'select', opts: ['LODGING', 'FOOD_DAY', 'TRIP_ALLOWANCE', 'LAUNDRY_8_10', 'LAUNDRY_11_15', 'LAUNDRY_16'], req: true },
      { k: 'city_class', label: 'City class', type: 'select', opts: ['A', 'B', 'ANY'], def: 'ANY' }, { k: 'amount', label: 'Amount ₹ (empty = actuals)', type: 'number' }, { k: 'valid_from', label: 'Valid from', type: 'date', req: true }, { k: 'note', label: 'Note' }] },
  { entity: 'exp_city', table: 'exp_city', title: 'Expense Class A Cities', key: 'id', canEnd: true,
    intro: 'Class A cities of the travel policy (all others are class B). Delhi and NCR = Delhi, Noida, Gurugram (4.47).',
    cols: ['city', 'class', 'group_name', 'note', 'status'], head: r => r.city,
    fields: [{ k: 'city', label: 'City', type: 'lov', lov: 'city_name', showCode: false, req: true, hint: 'Oracle\'s India city list' }, { k: 'class', label: 'Class', type: 'select', opts: ['A', 'B'], def: 'A' }, { k: 'group_name', label: 'Group (e.g. Delhi and NCR)' }, { k: 'note', label: 'Note' }] },
  { entity: 'exp_mileage', table: 'exp_mileage', title: 'Expense Mileage Rates', key: 'id', canEnd: true,
    intro: 'Own vehicle per km (policy): car petrol 12, diesel 10, EV / CNG 7; two-wheeler petrol 4, EV / CNG 2. Within city limits; no fuel bills.',
    cols: ['vehicle', 'rate', 'valid_from', 'note', 'status'], head: r => r.vehicle,
    fields: [{ k: 'vehicle', label: 'Vehicle', type: 'select', opts: ['CAR_PETROL', 'CAR_DIESEL', 'CAR_EV_CNG', 'BIKE_PETROL', 'BIKE_EV_CNG'], req: true }, { k: 'rate', label: 'Rate ₹ per km', type: 'number', req: true },
      { k: 'valid_from', label: 'Valid from', type: 'date', req: true }, { k: 'note', label: 'Note' }] },
  { entity: 'exp_type', table: 'exp_type', title: 'Expense Types', key: 'code', canEnd: true,
    intro: 'Expense types and their GL natural account (Concur set-up 3b, P11). The other account segments come from the employee. Bill rule: BILL (bill needed), DECLARATION (small items without a bill), SELF_DECLARED (toll, mileage). Rule: HOD = always an exception, STOP = not reimbursed.',
    cols: ['code', 'name', 'grp', 'account', 'limit_kind', 'special', 'bill_rule', 'rule', 'attendees', 'gst_possible', 'status'], head: r => `${r.code} · ${r.name}`,
    fields: [{ k: 'code', label: 'Code', req: true, only: 'CREATE' }, { k: 'name', label: 'Name', req: true }, { k: 'grp', label: 'Group', req: true }, { k: 'account', label: 'Natural account', type: 'lov', lov: 'gl_account', req: true, hint: 'From the DKCI ledger account list; the other segments come from the employee' },
      { k: 'limit_kind', label: 'Limit check', type: 'select', opts: ['NONE', 'LODGING', 'FOOD', 'TRIP_ALLOWANCE', 'LAUNDRY', 'MILEAGE'], def: 'NONE' }, { k: 'special', label: 'Own claim', type: 'select', opts: ['', 'MOBILE', 'GOODS_SHIFTING'] },
      { k: 'bill_rule', label: 'Bill rule', type: 'select', opts: ['BILL', 'DECLARATION', 'SELF_DECLARED'], def: 'BILL' }, { k: 'rule', label: 'Rule', type: 'select', opts: ['OK', 'HOD', 'STOP'], def: 'OK' },
      { k: 'attendees', label: 'Attendee names needed', type: 'bool' }, { k: 'gst_possible', label: 'GST credit possible', type: 'bool' }, { k: 'sort', label: 'Order', type: 'number', def: 100 }, { k: 'note', label: 'Note' }] },
  { entity: 'exp_special_approver', table: 'exp_special_approver', title: 'Expense Special Approvers', key: 'id', canEnd: true,
    intro: 'Mobile handset and household goods shifting claims go to these two approvers, then AP Finance (Concur step 4, P13): approver 1 Krishna Deshpande; approver 2 Regit Gopi (mobile) / Prashant Kale (goods shifting). Pick their portal logins.',
    cols: ['special', 'step', 'login_id', 'full_name', 'note', 'status'], head: r => `${r.special} · approver ${r.step}`,
    fields: [{ k: 'special', label: 'Claim', type: 'select', opts: ['MOBILE', 'GOODS_SHIFTING'], req: true }, { k: 'step', label: 'Approver', type: 'select', opts: ['1', '2'], num: true, req: true },
      { k: 'login_id', label: 'Portal user', type: 'lov', lov: 'staff_user', showCode: false, req: true }, { k: 'note', label: 'Note' }] },
  { entity: 'exp_gst_account', table: 'exp_gst_account', title: 'Expense GST Input Accounts', key: 'id', canEnd: true,
    intro: 'Input CGST / SGST / IGST account per unit for the monthly journal of GST credit on employee claims (debit side; the credit side is the expense account of the bill). Tax team review of the method is open.',
    cols: ['org_id', 'tax', 'account', 'note', 'status'], colLabels: { org_id: 'Unit' }, render: { org_id: r => ouName(r.org_id) }, head: r => `${ouName(r.org_id)} · ${r.tax}`,
    fields: [{ k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true }, { k: 'tax', label: 'Tax', type: 'select', opts: ['CGST', 'SGST', 'IGST'], req: true },
      { k: 'account', label: 'Input GST account', type: 'acct', req: true, hint: 'Pick each segment from the ledger lists' }, { k: 'note', label: 'Note' }] },
  { entity: 'ar_misc_rule', table: 'ar_misc_rule', title: 'AR Miscellaneous Receipt Rules', key: 'id', canEnd: true,
    intro: 'Credits that are not customer receipts: Water Division (SAP unit, invoice numbers 2627…) as misc receipts in Taloja, and other rules naming the activity and account (5.82).',
    cols: ['name', 'kind', 'words', 'invoice_prefix', 'org_id', 'activity_name', 'activity_id', 'account', 'note', 'status'],  colLabels: { org_id: 'Unit' }, render: { org_id: r => ouName(r.org_id) }, head: r => r.name,
    fields: [{ k: 'name', label: 'Name', req: true }, { k: 'kind', label: 'Kind', type: 'select', opts: ['WATER', 'OTHER'], def: 'OTHER' }, { k: 'words', label: 'Words in the bank text (A + B)' },
      { k: 'invoice_prefix', label: 'Advice invoice prefix' }, { k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true, fill: (_i, v) => ({ ...v, activity_id: '', account: '' }) },
      { k: 'activity_id', label: 'Oracle activity (miscellaneous receipt)', type: 'lov', lov: 'ora_ar_activity_of', parent: v => v.org_id ? `${v.org_id}:MISCCASH` : null, num: true, showCode: false, req: true,
        fill: (i, v) => ({ ...v, account: i?.attrs.account ?? '' }), hint: 'Receivables activities of type Miscellaneous cash in this unit, from Oracle (views v1.46)' },
      { k: 'account', label: 'GL account (of the activity)', ro: true, show: true }, { k: 'note', label: 'Note' }] },
  { entity: 'ar_utr_rule', table: 'ar_utr_rule', title: 'AR UTR Rules per Bank', key: 'id', canEnd: true,
    intro: 'How the receipt number (UTR / bank reference) is read from a customer credit, per bank (G1). The first rule that finds a reference wins (bank rules before ANY, then by order).',
    cols: ['bank_code', 'name', 'source', 'pattern', 'strip_zeros', 'priority', 'note', 'status'], head: r => `${r.bank_code} · ${r.name}`,
    fields: [{ k: 'bank_code', label: 'Bank', type: 'lov', lov: 'brs_bank_code_any', showCode: false, req: true, hint: 'Banks of Masters › Bank accounts (BRS), or ANY' }, { k: 'name', label: 'Name', req: true }, { k: 'source', label: 'Read from', type: 'select', opts: ['TEXT', 'UTR', 'BANK_REF', 'BANK_NUMBER', 'CUSTOMER_REF'], def: 'TEXT' },
      { k: 'pattern', label: 'Pattern (first group = reference)', req: true }, { k: 'strip_zeros', label: 'Drop leading zeros', type: 'bool' }, { k: 'priority', label: 'Order', type: 'number', def: 100 }, { k: 'note', label: 'Note' }] },
  { entity: 'ar_sales_person', table: 'ar_sales_person', title: 'AR Sales Persons', key: 'id', canEnd: true,
    intro: 'People who receive the outstanding statement of the invoices the AR sales person rules give them (v48l, Mitesh 31-Dec: no Oracle salesperson). Pick the employee – the e-mail comes from the employee master – or, for someone not in the India employee master, give the name and the Dorf Ketal e-mail. A Dorf Ketal e-mail given here replaces the master\'s (say why in the reason).',
    cols: ['salesrep', 'employee_code', 'email', 'region', 'note', 'status', 'updated_at'], colLabels: { salesrep: 'Name', employee_code: 'Employee code', email: 'E-mail used' }, head: r => r.salesrep,
    fields: [{ k: 'employee_code', label: 'Employee (employee master)', type: 'lov', lov: 'employee', showCode: true,
        fill: (i, v) => ({ ...v, salesrep: i?.meaning ?? v.salesrep ?? '', email: v.email_given || String(i?.attrs.email ?? '') }), hint: 'Every active employee of the employee master' },
      { k: 'salesrep', label: 'Name', hint: 'Filled from the employee; type it only for someone not in the India employee master' },
      { k: 'email_given', label: 'Dorf Ketal e-mail (if different)', hint: 'Only for someone not in the India employee master, or to replace the master\'s e-mail (…@dorfketal.com)' },
      { k: 'email', label: 'E-mail used', ro: true, show: true },
      { k: 'region', label: 'Region' }, { k: 'note', label: 'Note' }] },
  { entity: 'ar_sales_rule', table: 'ar_sales_rule', title: 'AR Sales Person Rules', key: 'id', canEnd: true,
    intro: 'Which sales person(s) and region each outstanding invoice belongs to. A rule applies when all its filled conditions fit the invoice; the lowest order wins; two rules with the same lowest order and different persons go to the AR preparer to confirm (AR receipts › Invoice Sales Persons). Several words in one field, comma separated = any of them. Load the whole set from Excel below, or change one rule here.',
    cols: ['priority', 'customer_number', 'customer_name', 'org_id', 'location_contains', 'product_contains', 'product_excludes', 'doc_type', 'warehouse_code', 'sales_person_ids', 'no_statement', 'region', 'note', 'status'],
    colLabels: { priority: 'Order', customer_number: 'Customer no.', org_id: 'Unit', location_contains: 'Location contains', product_contains: 'Product contains', product_excludes: 'Product excludes', doc_type: 'Document type', warehouse_code: 'Warehouse', sales_person_ids: 'Sales persons', no_statement: 'No statement' },
    render: { org_id: r => r.org_id ? ouName(r.org_id) : 'Any', sales_person_ids: r => (r.sales_person_names ?? r.sales_person_ids ?? []).join(' / '), no_statement: r => r.no_statement ? 'Yes' : '' },
    head: r => `${r.customer_number ?? 'Any customer'}${r.customer_name ? ' ' + r.customer_name : ''} · order ${r.priority}`,
    fields: [{ k: 'customer_number', label: 'Customer no. (Oracle)', hint: 'Empty = any customer' }, { k: 'customer_name', label: 'Customer name', hint: 'For people only' },
      { k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, hint: 'Empty = any unit' },
      { k: 'location_contains', label: 'Location contains', hint: 'Bill-to / ship-to city or site name, e.g. Panipat, Mathura' },
      { k: 'product_contains', label: 'Product contains', hint: 'An invoice line description, e.g. XtraFlo, SR-1259' },
      { k: 'product_excludes', label: 'Product excludes', hint: 'No line may contain these' },
      { k: 'doc_type', label: 'Document type contains', hint: 'Oracle transaction type, e.g. SCRAP' }, { k: 'warehouse_code', label: 'Warehouse code', hint: 'Line warehouse code or a site name, e.g. 441' },
      { k: 'sales_person_ids', label: 'Sales persons (one or two)', type: 'multi', lov: 'ar_sales_person_id', hint: 'Both get the statement' },
      { k: 'no_statement', label: 'No statement', type: 'bool', hint: 'FPS, Intercompany, Scrap: no statement e-mail' },
      { k: 'region', label: 'Region' }, { k: 'priority', label: 'Order', type: 'number', def: 100, hint: 'Lowest first; intercompany 1, then the most specific rules' }, { k: 'note', label: 'Note' }] },
  { entity: 'setting', table: 'setting', title: 'Settings', key: 'key', canEnd: false,
    intro: 'Rules the portal runs by. A change applies once a second AP Admin (IT settings: IT Admin) approves it.',
    cols: ['key', 'value', 'description'], colLabels: { key: 'Setting', value: 'Value' }, fields: [{ k: 'value', label: 'New value', req: true }] },
];
/** v48e (4.32): masters changed and approved by AP Admin (server: lib/owners.ts) */
/** v48h: expense masters (Finance, maker-checker) */
export const EXP_MASTERS = ['exp_grade_map', 'exp_limit', 'exp_city', 'exp_mileage', 'exp_type', 'exp_special_approver', 'exp_gst_account'];
export const AP_ADMIN_MASTERS = ['work_owner', 'stores_contact', 'department_hod', 'cost_centre_hod', 'ou_location'];
/** v48g: AR masters, requested and approved by AR approver / AR Head (sales persons also requested by the AR team) */
export const AR_MASTERS = ['ar_receipt_method', 'ar_deduction_code', 'ar_activity_map', 'ar_approval_limit', 'ar_misc_rule', 'ar_utr_rule', 'ar_sales_person', 'ar_sales_rule'];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const LABELS: Record<string, string> = Object.fromEntries(MASTERS.map(m => [m.table, m.title]));

const OUN: Record<string, string> = { '722': 'Taloja / Mumbai', '102': 'Dadra', '1193': 'Dahej', '1499': 'Lote', '1801': 'Mundra' };
const fmtDay = (d?: string | null) => d ? new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/ /g, '-') : '—';
const inrN = (n: unknown) => Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const words = (k: string) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
/** Settings that hold a list of values are shown as readable lines, not raw JSON (Mitesh 20-Nov). */
/** v48a point 12: employees whose cost centre is not one of their department's cost centres, and departments not mapped yet */
/** v48l (tracker row 64): the whole set of AR sales person rules from Excel (template DK_AP_AR_Sales_Person_Rules_First_Load_v1.0.xlsx);
 *  applied only after a second AR approver / AR Head approves - it then replaces every active rule and adds the sales persons it needs */
function SalesRuleLoad({ me, onDone }: { me: Me; onDone: () => void }) {
  const [loads, setLoads] = useState<any[]>([]); const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const load = () => api<any[]>('/api/ar/sales-rules/loads').then(setLoads).catch(e => setMsg({ t: 'err', s: e.message }));
  useEffect(() => { load(); }, []);
  const pend = loads.find(l => l.status === 'PENDING');
  const upload = async (f: File) => { setMsg(null); try { const u = await fileToUpload(f); const r = await api<any>('/api/ar/sales-rules/upload', { fileName: u.fileName, base64: u.base64 });
    setMsg({ t: 'ok', s: `${r.rules} rules read – waiting for a second AR approver / AR Head${r.report.length ? ` · ${r.report.length} point(s) to check below` : ''}` }); load(); } catch (e: any) { setMsg({ t: 'err', s: e.message }); } };
  const decide = async (what: 'approve' | 'reject', note = '') => { const r = await api<any>(`/api/ar/sales-rules/loads/${pend.id}/${what}`, { note });
    setMsg({ t: 'ok', s: what === 'approve' ? `Approved: ${r.rules} rules active, ${r.people} sales person(s) added` : 'Rejected' }); load(); onDone(); };
  const canUp = !me.readOnly && has(me, 'AR_TEAM', 'AR_APPROVER', 'AR_HEAD');
  const canApprove = !me.readOnly && has(me, 'AR_APPROVER', 'AR_HEAD') && pend && Number(pend.uploaded_by) !== me.id;
  return <div className="card" style={{ marginBottom: 12 }}>
    <div className="prow between" style={{ flexWrap: 'wrap', gap: 8 }}><h3 style={{ margin: 0 }}>Load the rules from Excel</h3>
      {canUp && !pend && <FileButton label="Upload rules (Excel)" accept=".xlsx" onFile={upload} />}</div>
    <p className="small hint">Sheet "Rules" of the template (Claude outputs\DK_AP_AR_Sales_Person_Rules_First_Load_v1.0.xlsx). After a second AR approver / AR Head approves, the file replaces all active rules and adds the sales persons it names.</p>
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    {pend && <div className="msg info" style={{ marginTop: 8 }}><b>Waiting for approval:</b> {pend.file_name} · {pend.rules} rules · uploaded by {pend.uploaded_by_name}
      {(pend.report ?? []).length > 0 && <ul className="small" style={{ margin: '6px 0 0 18px' }}>{pend.report.slice(0, 20).map((x: string, i: number) => <li key={i}>{x}</li>)}{pend.report.length > 20 && <li>… {pend.report.length - 20} more</li>}</ul>}
      {canApprove && <div className="prow" style={{ gap: 8, marginTop: 8 }}><ConfirmAction className="btn primary" label="Approve the load" question="Replace all active rules with this file?" onConfirm={() => decide('approve')} />
        <ReasonAction label="Reject" ask="Why is the load rejected?" min={3} onConfirm={n => decide('reject', n)} /></div>}
      {pend && Number(pend.uploaded_by) === me.id && <div className="small" style={{ marginTop: 6 }}>You uploaded it: a second AR approver / AR Head approves.</div>}</div>}
    {loads.filter(l => l.status !== 'PENDING').length > 0 && <div className="small hint" style={{ marginTop: 8 }}>Last load: {(() => { const l = loads.find(x => x.status !== 'PENDING');
      return `${l.file_name} · ${l.rules} rules · ${l.status === 'APPROVED' ? 'approved' : 'rejected'} by ${l.decided_by_name ?? '—'}`; })()}</div>}
  </div>;
}

function CostCentreCheck() {
  const [d, setD] = useState<{ wrong: any[]; unmapped: any[] } | null>(null);
  useEffect(() => { api<{ wrong: any[]; unmapped: any[] }>('/api/masters-check/department-cost-centre').then(setD).catch(() => setD(null)); }, []);
  if (!d) return null;
  return <div className="card" style={{ marginTop: 14 }}><h3>Employee master check</h3>
    <p className="small">{d.wrong.length ? `${d.wrong.length} active employee(s) have a cost centre that is not one of their department's – correct them in the employee master.` : 'Every employee of a mapped department has one of its cost centres.'}
      {d.unmapped.length ? ` ${d.unmapped.length} department(s) have no cost centres here yet and are not checked.` : ''}</p>
    {d.wrong.length > 0 && <DataTable id="ccheck.wrong" title="Employees – cost centre not of the department" rows={d.wrong} rowKey={r => r.code}
      cols={[{ key: 'code', label: 'Employee code' }, { key: 'name', label: 'Name' }, { key: 'unit', label: 'Unit' }, { key: 'department', label: 'Department' },
        { key: 'seg_cost_centre', label: 'Cost centre now' }, { key: 'allowed', label: 'Cost centres of the department' }]} />}
    {d.unmapped.length > 0 && <details style={{ marginTop: 8 }}><summary className="small">Departments not mapped yet ({d.unmapped.length})</summary>
      <DataTable id="ccheck.unmapped" title="Departments not mapped" rows={d.unmapped} rowKey={r => r.department}
        cols={[{ key: 'department', label: 'Department' }, { key: 'employees', label: 'Employees', num: true }, { key: 'cost_centres_used', label: 'Cost centres used today' }]} /></details>}
  </div>;
}

function objCell(v: Record<string, unknown>): React.ReactNode {
  return <div className="small" style={{ color: 'var(--ink)' }}>{Object.entries(v).map(([k, x]) => <div key={k}>
    <b>{OUN[k] ?? (k === '*' ? 'Any other' : words(k))}</b>: {x && typeof x === 'object' ? Object.entries(x as object).map(([a, y]) => `${words(a)} ${y}`).join(' · ') : ({ H: 'Hidden', O: 'Optional', R: 'Required' } as Record<string, string>)[String(x)] ?? String(x)}</div>)}</div>;
}
const cell = (v: unknown): React.ReactNode => v === null || v === undefined ? '' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : typeof v === 'object' ? objCell(v as Record<string, unknown>) : String(v).slice(0, 10) === String(v).slice(0, 10) && /^\d{4}-\d{2}-\d{2}T/.test(String(v)) ? String(v).slice(0, 10) : String(v);

/** v48k (Q1, Mitesh 30-Dec 17:53): AR approval limits as Oracle has them (Receivables approval limits, views v1.46 V82), read-only.
 *  The portal matches each Oracle user to the AR approver's portal login by employee number (employee master), else by e-mail. */
function ArLimits() {
  const [d, setD] = useState<any>(null); const [err, setErr] = useState('');
  useEffect(() => { api('/api/ar/limits').then(setD).catch(e => setErr(e.message)); }, []);
  const amt = (n: number | null, c: string) => n == null ? 'no limit' : `${c} ${Number(n).toLocaleString('en-IN')}`;
  return <>
    <h1>AR approval limits</h1>
    <p className="sub">Read-only, from Oracle (Q1, 30-Dec): an AR approver approves a receipt when Oracle's Receivables approval limit (adjustments) covers every deduction on it, per currency; above it, or without an Oracle limit, the AR Head approves – no upper limit. Limits are changed in Oracle (Receivables › Approval limits) and come in with the nightly Lists of values run.</p>
    {err && <div className="msg err">{err}</div>}
    {d && d.source === 'PORTAL' && <div className="msg warn">Oracle limits are not loaded yet (views v1.46, then Administration › Oracle connection › Lists of values). Until then the portal's old limit table is used.</div>}
    {d && <>
      <DataTable id="ar.limits" title="AR approval limits" rows={d.matched} rowKey={(r: any) => `${r.login}|${r.currency}`} empty="No AR approver has an Oracle limit yet."
        cols={[{ key: 'name', label: 'AR approver' }, { key: 'login', label: 'Portal login' }, { key: 'oracleUser', label: 'Oracle user' }, { key: 'currency', label: 'Currency' },
          { key: 'from', label: 'Deductions up to', num: true, render: (r: any) => r.from == null ? 'no limit' : amt(-r.from, r.currency) }, { key: 'source', label: 'From' }]} />
      <h3>AR Head (final approval, no upper limit)</h3>
      <p>{d.heads.length ? d.heads.map((h: any) => `${h.full_name} (${h.employee_code ?? h.login_id})`).join(', ') : 'No portal user has the AR Head role yet.'}</p>
      {d.unmatched.length > 0 && <><h3>Oracle users with a limit but no AR approver login on the portal</h3>
        <DataTable id="ar.limits.unmatched" title="Oracle limits not matched" rows={d.unmatched} rowKey={(r: any) => `${r.userName}|${r.currency}`}
          cols={[{ key: 'name', label: 'Employee' }, { key: 'userName', label: 'Oracle user' }, { key: 'employeeNumber', label: 'Employee no.' }, { key: 'email', label: 'E-mail' },
            { key: 'currency', label: 'Currency' }, { key: 'from', label: 'Amount from', num: true }, { key: 'to', label: 'Amount to', num: true }]} /></>}
    </>}
  </>;
}

export function Masters({ me, entity }: { me: Me; entity: string }) {
  if (entity === 'ar_approval_limit') return <ArLimits />;
  return <MasterPage me={me} entity={entity} />;
}
function MasterPage({ me, entity }: { me: Me; entity: string }) {
  const m = MASTERS.find(x => x.entity === entity)!;
  const [data, setData] = useState<{ rows: any[]; total: number; pending: string[] }>({ rows: [], total: 0, pending: [] });
  const [q, setQ] = useState(''); const [page, setPage] = useState(0);
  const [edit, setEdit] = useState<null | { action: 'CREATE' | 'UPDATE' | 'END'; row?: any; preset?: V; reason0?: string }>(null);
  const [view, setView] = useState<any>(null);   // v48f (tracker row 23): read-only form, like Users › View
  const dr = useDrafts<{ v: V; reason: string }>(`master:${m.entity}`);
  const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const apAdmin = AP_ADMIN_MASTERS.includes(m.entity);
  const arM = AR_MASTERS.includes(m.entity);
  const canEdit = !me.readOnly && (arM ? (m.entity === 'ar_approval_limit' ? has(me, 'AR_HEAD') : ['ar_sales_person', 'ar_sales_rule'].includes(m.entity) ? has(me, 'AR_TEAM', 'AR_APPROVER', 'AR_HEAD') : has(me, 'AR_APPROVER', 'AR_HEAD')) : apAdmin ? has(me, 'AP_ADMIN') : has(me, 'AP_FINANCE'));
  const who = arM ? 'AR approver / AR Head' : apAdmin ? 'AP Admin' : 'AP Finance user';
  const showAct = true;   // action column first, so it never scrolls out of view; History is there for every viewer
  const [hist, setHist] = useState<string | null>(null);

  const seq = useRef(0);   // only the newest request may fill the table (an older, slower answer is dropped)
  const load = () => {
    const my = ++seq.current;
    return api(`/api/masters/${m.entity}?q=${encodeURIComponent(q)}&limit=1000&offset=${page * 1000}`)
      .then(d => { if (my === seq.current) setData(d); })
      .catch(e => { if (my === seq.current) setMsg({ t: 'err', s: e.message }); });
  };
  useEffect(() => { setPage(0); setMsg(null); setQ(''); }, [entity]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [q, page, entity]);

  return <>
    <h1>{m.title}</h1><p className="sub">{m.intro} Every change is a request that a second {who} approves.</p>
    {m.entity === 'ar_sales_rule' && <SalesRuleLoad me={me} onDone={load} />}
    <div className="filters"><div className="fld wide"><label>Search</label><input placeholder="any part of any column" value={q} onChange={e => { setQ(e.target.value); setPage(0); }} /></div>
      <span className="small cnt">{data.total} rows{data.pending.length ? ` · ${data.pending.length} waiting for approval` : ''}</span>
      {canEdit && m.entity !== 'setting' && <button className="btn" onClick={() => { dr.setId(null); setEdit({ action: 'CREATE' }); }}>Add</button>}</div>
    {canEdit && <DraftList d={dr} what="entry" onOpen={x => setEdit({ action: 'CREATE', preset: x.v, reason0: x.reason })} />}
    {!canEdit && <div className="msg info">View only. Changes to this master are requested by {who}s and approved by a second {who}{has(me, 'ADMIN') && !apAdmin ? ' (an Admin cannot change masters – segregation of duties, FSD s.3)' : ''}.</div>}
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <DataTable id={`m.${m.entity}`} title={m.title} rows={data.rows} sticky={2} rowKey={r => String(r[m.key])} empty="No rows."
      rowClass={r => data.pending.includes(String(r[m.key])) ? 'chg' : undefined}
      cols={[{ key: '__act', label: 'Actions', noFilter: true, value: () => '', render: (r: any) => { const k = String(r[m.key]); const pend = data.pending.includes(k);
          return <span className="nw"><button className="btn ghost sm" onClick={() => setView(r)}>View</button>{' '}<button className="btn ghost sm" onClick={() => setHist(k)}>History</button>{' '}{pend ? <span className="tag PENDING">change waiting</span> : canEdit && <>
            <button className="btn ghost sm" onClick={() => setEdit({ action: 'UPDATE', row: r })}>Change</button>{' '}
            {m.canEnd && r.status !== 'ENDED' && r.active !== false && <button className="btn ghost sm" onClick={() => setEdit({ action: 'END', row: r })}>{m.entity === 'employee' ? 'End' : 'Remove'}</button>}</>}</span>; } },
        ...m.cols.filter(c => showIds() || !['inv_org_id', 'location_id', 'vendor_id', 'vendor_site_id'].includes(c)).map(c => ({ key: c, label: m.colLabels?.[c] ?? m.fields.find(f => f.k === c)?.label ?? cap(c.replace(/^seg_/, '').replace(/_/g, ' ')),
          value: (r: any) => typeof r[c] === 'object' && r[c] !== null ? JSON.stringify(r[c]) : r[c],
          date: /(^|_)(date|from|to|at)$|valid_|_at$/.test(c) && !/^(value_from|value_to|from_place|to_place)$/.test(c),
          num: /^(value_from|value_to|value_limit_inr|amount|rate|monthly_amount|gst_rate)$/.test(c),
          render: (r: any) => <span className={c.startsWith('seg_') || c === 'code' || c === 'dk_gstin' ? 'mono' : ''}>{m.render?.[c] ? m.render[c](r) : c === 'org_id' && !showIds() ? ouName(r[c]) : cell(r[c])}</span> }))]} />
    {data.total > 1000 && <div className="bar" style={{ marginTop: 10 }}>
      <button className="btn ghost sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous 1000</button>
      <span className="small">Rows {page * 1000 + 1}–{Math.min((page + 1) * 1000, data.total)} of {data.total}</span>
      <button className="btn ghost sm" disabled={(page + 1) * 1000 >= data.total} onClick={() => setPage(page + 1)}>Next 1000</button></div>}
    {m.entity === 'department_cost_centre' && <CostCentreCheck />}
    {/* v48l (tracker row 64, Mitesh 31-Dec "view have different screen and field, new have different screen"): View is the same form as
        Add / Change, read-only, with the record's own columns (status, source, dates) under it */}
    {view && <Edit m={m} who={who} action="VIEW" row={view} onClose={() => setView(null)} onSaved={() => setView(null)}
      onChange={canEdit && !data.pending.includes(String(view[m.key])) ? () => { setEdit({ action: 'UPDATE', row: view }); setView(null); } : undefined} />}
    {hist && <History entity={m.table} keyValue={hist} title={`${m.title} ${hist}`} onClose={() => setHist(null)} />}
    {edit && <Edit m={m} who={who} {...edit} drafts={edit.action === 'CREATE' ? dr : undefined} onClose={() => setEdit(null)} onSaved={async s => { if (edit.action === 'CREATE') await dr.done(); setEdit(null); setMsg({ t: 'ok', s }); load(); }} />}
  </>;
}

export function Edit({ m: m0, action, row, onClose, onSaved, onChange, preset, reason0, drafts, who = 'AP Finance user' }: { m: M; action: 'CREATE' | 'UPDATE' | 'END' | 'VIEW'; row?: any; onClose: () => void; onSaved: (s: string) => void; onChange?: () => void; preset?: V; who?: string;
  reason0?: string; drafts?: ReturnType<typeof useDrafts<{ v: V; reason: string }>> }) {
  // v48d: add-only / change-only fields. v48l (row 64): a master without change-only fields shows its add-only fields on Change and
  // View too, read-only (the receipt method's Change showed no account / unit, so the method list stayed grey)
  const twin = m0.fields.some(f => f.only === 'UPDATE');
  const mode = action === 'VIEW' ? (twin ? 'UPDATE' : 'CREATE') : action;
  const keepLocked = (f: F) => (action === 'UPDATE' || action === 'VIEW') && !twin && f.only === 'CREATE';
  const m: M = { ...m0, fields: m0.fields.filter(f => !f.only || f.only === mode || keepLocked(f)) };
  const init: V = {};
  for (const f of m.fields) init[f.k] = row ? (f.type === 'date' && row[f.k] ? String(row[f.k]).slice(0, 10) : row[f.k] ?? (f.type === 'bool' ? false : ''))
                                            : f.type === 'bool' ? false : f.type === 'multi' ? [] : f.def ?? '';
  if (preset) Object.assign(init, preset);
  if (m.entity === 'employee' && UNIT_CO[String(init.unit)]) init.seg_company = UNIT_CO[String(init.unit)];
  if (m.entity === 'setting' && row) init.value = typeof row.value === 'object' ? JSON.stringify(row.value, null, 1) : String(row.value);
  const [v, setV] = useState<V>(init); const [reason, setReason] = useState(reason0 ?? ''); const [err, setErr] = useState('');
  const keyField = m.key;
  const ACCT = /^\d{2}\.\d{6}\.\d{4}\.\d{4}\.\d{3}\.\d{3}\.\d{2}\.\d{4}\.\d{3}$/;
  const missing = action !== 'END' && m.fields.filter(f => !f.show && f.req && (v[f.k] === '' || v[f.k] === null || v[f.k] === undefined || (Array.isArray(v[f.k]) && v[f.k].length === 0) || (f.type === 'acct' && !ACCT.test(String(v[f.k]))))).map(f => f.label);
  const save = async () => {
    setErr('');
    const values: Record<string, unknown> = {};
    for (const f of m.fields) {
      if (f.show) continue;                    // filled by the portal from the picked value
      let x = v[f.k];
      if (f.type === 'number' || f.num) x = x === '' || x === null ? null : Number(x);
      else if (f.type === 'bool') x = !!x;
      else if (typeof x === 'string') x = x.trim() === '' ? null : x.trim();
      if (action === 'UPDATE' && row && String(row[f.k] ?? '') === String(x ?? '') && m.entity !== 'setting') continue;
      if (x === null && action === 'CREATE' && !f.req) continue;
      values[f.k] = x;
    }
    if (m.entity === 'setting') {
      const s = String(v.value).trim();
      // a list setting (JSON) goes back as JSON, not as text (Mitesh 24-Nov: ai_reading "enabled": true was refused)
      let j: unknown = undefined; if (/^[\[{]/.test(s)) { try { j = JSON.parse(s); } catch { setErr('The value is not valid JSON: check the quotes, commas and braces'); return; } }
      values.value = j !== undefined ? j : s !== '' && !isNaN(Number(s)) ? Number(s) : s === 'true' ? true : s === 'false' ? false : s;
    }
    if (action === 'UPDATE' && Object.keys(values).length === 0) return setErr('Nothing changed');
    try {
      const r = await api(`/api/masters/${m.entity}/requests`, { action, key: row ? row[keyField] : undefined, values: action === 'END' ? {} : Object.fromEntries(Object.entries(values).filter(([k]) => !k.startsWith('_'))), reason });
      onSaved(`Request #${r.id} sent; a second ${who} must approve it`);
    } catch (e) { setErr((e as Error).message); }
  };
  const what = row ? (m.head ? m.head(row) : m.entity === 'setting' ? row.key : String(row[keyField])) : '';
  const title = action === 'CREATE' ? `Add to ${m.title}` : action === 'END' ? `${m.title} – end: ${what}` : action === 'VIEW' ? `${m.title} › ${what}` : `${m.title} – change: ${what}`;
  return <Modal title={title} onClose={onClose}>
    {action === 'END' ? <p>{m.entity === 'employee' ? 'The employee is marked ended with today\'s date and is no longer offered for new bills.' : 'This entry will be removed once approved.'}</p>
      : <>{m.entity === 'setting' && <p className="small">{row.description}</p>}<div className="grid2">{m.fields.map(f => {
        const locked = action === 'VIEW' || (action === 'UPDATE' && f.k === keyField) || f.ro || keepLocked(f);
        const set = typeof f.lov === 'function' ? f.lov(v) : f.lov ?? null;
        const parent = f.parent ? f.parent(v) : undefined;
        // S6 (v44): a field that depends on another stays grey until that one is filled, and says which one
        const lov = typeof f.lov === 'function' && !set;
        const dep = (f.parent && !parent) || lov ? m.fields.find(g => g.k !== f.k && !v[g.k] && (f.parent ? !!f.parent({ ...v, [g.k]: '1' }) : !!(f.lov as any)({ ...v, [g.k]: '1' }))) : null;
        const big = m.entity === 'setting' && /^[\[{]/.test(String(v[f.k] ?? '').trim());
        return <div key={f.k} className={dep ? 'locked' : undefined} style={f.type === 'acct' || big ? { gridColumn: '1 / -1' } : undefined}><label>{f.label}{f.req ? ' *' : ''}</label>
          {big ? <textarea rows={6} className="mono" style={{ width: '100%' }} readOnly={locked} value={v[f.k] ?? ''} onChange={e => setV({ ...v, [f.k]: e.target.value })} />
          : f.type === 'multi'
            ? <MultiLov set={set} value={(v[f.k] ?? []) as string[]} disabled={locked} onChange={x => setV({ ...v, [f.k]: x })} />
          : f.type === 'lov'
            ? <Lov set={set} parent={parent} value={f.lovValue ? f.lovValue(v) : v[f.k] === '' || v[f.k] == null ? null : String(v[f.k])}
                disabled={locked || !set || (!!f.parent && !parent)} showCode={f.showCode ?? true} filter={f.filter} first={f.first ? f.first(v) : undefined} firstNote={f.firstNote}
                placeholder={!set || (f.parent && !parent) ? (dep ? `Pick ${dep.label} first` : 'Pick the field above first') : undefined}
                onPick={(code, item) => { const val = item ? (f.fromItem ? f.fromItem(item) : code) : ''; const nv = { ...v, [f.k]: val }; setV(f.fill ? f.fill(item, nv) : nv); }} />
            : f.type === 'acct' ? <AcctPick value={String(v[f.k] ?? '')} disabled={locked} onChange={x => setV({ ...v, [f.k]: x })} />
            : f.type === 'bool' ? <Select placeholder={null} disabled={locked} value={v[f.k] ? 'Y' : 'N'} onChange={x => setV({ ...v, [f.k]: x === 'Y' })} options={[{ value: 'N', label: 'No' }, { value: 'Y', label: 'Yes' }]} />
            : f.type === 'select' ? <Select value={v[f.k]} disabled={locked} onChange={x => setV({ ...v, [f.k]: x, ...(m.entity === 'ineligible_hsn' ? { code: '' } : {}) })} options={f.opts!} />
            : <input className={f.ro ? 'ro' : ''} type={f.type === 'date' ? 'date' : f.type === 'number' ? 'number' : 'text'} value={v[f.k] ?? ''} disabled={locked} onChange={e => setV({ ...v, [f.k]: e.target.value })} />}
          {(() => { const h = typeof f.hint === 'function' ? f.hint(v, row) : f.hint; return h ? <div className="small">{h}</div> : null; })()}</div>; })}</div></>}
    {action === 'VIEW' ? <>
      {(() => { const extra = m.cols.filter(k => !m.fields.some(f => f.k === k)); return extra.length > 0 && <dl className="kv kv2" style={{ marginTop: 12 }}>{extra.map(k =>
        <div key={k}><dt>{m.colLabels?.[k] ?? cap(k.replace(/^seg_/, '').replace(/_/g, ' '))}</dt><dd>{m.render?.[k] ? m.render[k](row) : k === 'org_id' && !showIds() ? ouName(row[k]) : cell(row[k])}</dd></div>)}</dl>; })()}
      <div className="row">{onChange && <button className="btn" onClick={onChange}>Change</button>}<button className="btn ghost" onClick={onClose}>← Back</button></div></> : <>
    <label>Reason for the change *</label><input value={reason} onChange={e => setReason(e.target.value)} />
    {err && <div className="msg err">{err}</div>}
    {missing && missing.length > 0 && <div className="small" style={{ marginTop: 8 }}>Still needed: {missing.join(', ')}</div>}
    {drafts?.note && <div className="small" style={{ marginTop: 8 }}>{drafts.note}</div>}
    <div className="row"><button className="btn ghost" onClick={onClose}>Cancel</button>
      {drafts && <button className="btn ghost" onClick={() => drafts.save(m.fields.filter(f => v[f.k] && !f.ro).slice(0, 3).map(f => String(v[f.k])).join(' · ') || m.title, { v, reason })}>Save</button>}
      <button className={`btn ${action === 'END' ? 'danger' : ''}`} disabled={reason.trim().length < 3 || (!!missing && missing.length > 0)} onClick={save}>Send for approval</button></div>
    </>}
  </Modal>;
}

/** v48d (4.18 point 1): pick several values of one list; each picked value shows as a chip that can be removed. */
function MultiLov({ set, value, onChange, disabled }: { set: string | null; value: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  const [k, setK] = useState(0);   // remount the picker after each pick so it is empty again
  return <div>
    <Lov key={k} set={set} value={null} disabled={disabled} filter={i => !value.includes(i.code)} placeholder={value.length ? 'Add another…' : undefined}
      onPick={code => { if (code && !value.includes(code)) onChange([...value, code]); setK(k + 1); }} />
    {value.length > 0 && <div className="chips" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
      {value.map(c => <span key={c} className="tag mono">{c}{!disabled && <button type="button" className="btn ghost sm" aria-label={`Remove ${c}`} style={{ marginLeft: 4, padding: '0 4px' }}
        onClick={() => onChange(value.filter(x => x !== c))}>×</button>}</span>)}</div>}
    {value.length > 0 && <div className="small">{value.length} picked</div>}
  </div>;
}
