import { DraftList, useDrafts } from '../components/Drafts';
import { useEffect, useRef, useState } from 'react';
import { History } from '../components/History';
import { api, has, type Me } from '../api';
import { Modal } from './Users';
import { Lov, type LovItem } from '../components/Lov';
import { Select } from '../components/Ui';
import { AcctPick } from '../components/AcctPick';

type V = Record<string, any>;
type F = {
  k: string; label: string; type?: 'text' | 'number' | 'bool' | 'date' | 'select' | 'lov' | 'acct'; opts?: string[]; req?: boolean; hint?: string;
  lov?: string | ((v: V) => string | null);          // list of values the field must be picked from
  parent?: (v: V) => string | null;                   // e.g. inventory orgs of the chosen ORG_ID
  lovValue?: (v: V) => string | null;                 // list code for the stored value (when they differ)
  fromItem?: (i: LovItem) => any;                     // stored value from the picked entry (default: its code)
  fill?: (i: LovItem | null, v: V) => V;              // other fields filled from the picked entry
  filter?: (i: LovItem) => boolean; num?: boolean; showCode?: boolean; def?: any; ro?: boolean;
  show?: boolean;                                     // shown (read-only, filled by the portal) but never sent
};
export type M = { entity: string; table: string; title: string; intro: string; key: string; cols: string[]; fields: F[]; canEnd: boolean; colLabels?: Record<string, string>;
  head?: (row: any) => string; render?: Record<string, (row: any) => React.ReactNode> };   // what the Change / End page shows as its title

const INDIA_CO = ['11', '12', '13', '14', '21'];
const UNIT_CO: Record<string, string> = { Taloja: '11', Dadra: '12', Dahej: '13', Lote: '14', Mundra: '21' };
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
  { entity: 'employee', table: 'employee', title: 'Employee master', key: 'code', canEnd: true,
    intro: 'Cost centre, product and location for each employee (decided 12-Nov). Leavers are ended, never deleted. GL values come from the DKCI Ledger value sets in Oracle.',
    cols: ['code', 'name', 'unit', 'location', 'department', 'business_line', 'seg_company', 'seg_product', 'seg_client', 'seg_cost_centre', 'seg_location', 'reporting_manager', 'status'],
    colLabels: { seg_location: 'GL location' },
    fields: [{ k: 'code', label: 'Employee code', req: true }, { k: 'name', label: 'Name', req: true },
      { k: 'unit', label: 'Unit', type: 'lov', lov: 'unit', req: true, fill: (i, v) => ({ ...v, seg_company: i ? UNIT_CO[i.code] ?? v.seg_company : v.seg_company }) },
      { k: 'location', label: 'Location', type: 'lov', lov: 'emp_location' },
      { k: 'department', label: 'Department', type: 'lov', lov: 'department' },
      { k: 'business_line', label: 'Business line', type: 'lov', lov: 'emp_business_line' },
      // company always follows the unit and cannot be picked by hand (Mitesh 20-Nov); the server checks it too
      ...SEG.map(f => f.k === 'seg_company' ? { ...f, ro: true, hint: 'Set by the unit; change the unit to change it' } : f),
      { k: 'reporting_manager', label: 'Reporting manager', type: 'lov', lov: 'employee_name', showCode: false }] },
  { entity: 'business_line_map', table: 'business_line_map', title: 'Business line map', key: 'business_line', canEnd: true,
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
  { entity: 'ou_location', table: 'ou_location', title: 'OU and location', key: 'id', canEnd: true,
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
  { entity: 'advance_requester', table: 'advance_requester', title: 'Advance requesters', key: 'id', canEnd: true,
    intro: 'Who may request a supplier advance in which OU, up to what value, and who approves it (D32). Requester and approver are portal users: the requester needs the Requester role and the approver the Approver role (ask the Admin to create them first). They must differ.',
    cols: ['employee_code', 'requester_name', 'org_id', 'location', 'approver_code', 'approver_name', 'value_limit_inr', 'valid_from', 'valid_to'],
    colLabels: { employee_code: 'Requester code', requester_name: 'Requester', approver_code: 'Approver code', approver_name: 'Approver', org_id: 'ORG_ID' },
    fields: [{ k: 'employee_code', label: 'Requester (portal user)', type: 'lov', lov: 'user_requester', showCode: false, req: true },
      { k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true },
      { k: 'location', label: 'Location', type: 'lov', lov: 'ou_dashboard_location', parent: v => v.org_id ? String(v.org_id) : null, showCode: false },
      { k: 'approver_code', label: 'Approver (portal user)', type: 'lov', lov: 'user_approver', showCode: false, req: true },
      { k: 'value_limit_inr', label: 'Value limit (₹)', type: 'number', hint: 'Optional' }, { k: 'valid_from', label: 'Valid from', type: 'date', req: true },
      { k: 'valid_to', label: 'Valid to', type: 'date' }] },
  { entity: 'approval_matrix', table: 'approval_matrix', title: 'Approval & GL matrix', key: 'id', canEnd: true,
    intro: 'Key: supplier + type of expense per OU (D33). It decides who approves a non-PO invoice (level 1 to 5) and the GL coding AP starts from; a supplier is coded only to the accounts in its rows (Decision 12). Bands on the taxable value pick the row. Every value is picked from a list: the supplier from Oracle, GL values from the ledger, approvers from portal users with the Approver role (name and e-mail come from the user). Type of expense = the name of the GL account.',
    cols: ['org_id', 'supplier_number', 'supplier_name', 'expense_type', 'natural_account', 'product', 'client', 'cost_centre', 'location', 'approver1_name', 'approver2_name', 'approver3_name', 'value_from', 'value_to', 'status'],
    colLabels: { org_id: 'OU', supplier_number: 'Supplier #', natural_account: 'Account', cost_centre: 'Cost centre', approver1_name: '1st approver', approver2_name: '2nd approver', approver3_name: '3rd approver', value_from: 'Above ₹', value_to: 'Up to ₹' },
    head: r => `${r.supplier_name ?? ''} (${r.supplier_number}) · OU ${r.org_id} · ${r.expense_type ?? r.natural_account}`,
    fields: [{ k: 'org_id', label: 'Operating unit', type: 'lov', lov: 'ou', num: true, req: true },
      { k: 'supplier_number', label: 'Supplier (Oracle)', type: 'lov', lov: 'supplier', req: true, fill: (i, v) => ({ ...v, supplier_name: i?.meaning ?? '' }), hint: 'Type the name or number' },
      { k: 'supplier_name', label: 'Supplier name', ro: true, show: true },
      { k: 'natural_account', label: 'GL account', type: 'lov', lov: 'gl_account', req: true, fill: (i, v) => ({ ...v, expense_type: i?.meaning ?? '' }) },
      { k: 'expense_type', label: 'Type of expense', ro: true, show: true, hint: 'The name of the GL account' },
      { k: 'product', label: 'Product', type: 'lov', lov: 'gl_product_by', hint: 'BY_PRODUCT = freight / detention coded by the product sold' },
      { k: 'client', label: 'Client', type: 'lov', lov: 'gl_client', req: true, def: '1201' },
      { k: 'cost_centre', label: 'Cost centre', type: 'lov', lov: 'gl_cost_centre', hint: 'Blank = the approver\'s cost centre' },
      { k: 'location', label: 'GL location', type: 'lov', lov: 'gl_location', hint: 'Blank = the location of the Dorf Ketal GSTIN' },
      ...[1, 2, 3, 4, 5].map(n => ({ k: `approver${n}_email`, label: `Approver ${n}`, type: 'lov' as const, lov: 'user_approver_email', showCode: false, req: n === 1,
        hint: n === 1 ? 'Portal users with the Approver role (Users)' : 'Optional' })),
      { k: 'value_from', label: 'Band: above ₹', type: 'number', hint: 'Optional, on the taxable value' }, { k: 'value_to', label: 'Band: up to ₹', type: 'number', hint: 'Optional' },
      { k: 'default_tds', label: 'Default TDS section', type: 'lov', lov: 'tds_section', showCode: false, hint: 'Information only; TDS comes from the Oracle site' }] },
  { entity: 'expense_group', table: 'expense_group', title: 'Expense groups', key: 'id', canEnd: true,
    intro: 'An expense group is defined by its GL natural accounts (single accounts or ranges). The account AP codes on a non-PO bill picks its group, and the group decides the supporting documents the bill needs (Document checklist, D35).',
    cols: ['name', 'accounts', 'note', 'active'], colLabels: { name: 'Expense group', accounts: 'GL accounts' },
    head: r => r.name,
    fields: [{ k: 'name', label: 'Expense group', req: true }, { k: 'accounts', label: 'GL accounts', req: true, hint: 'Accounts from the ledger list, comma-separated; a range as 612201-612206' },
      { k: 'note', label: 'Note' }] },
  { entity: 'doc_checklist', table: 'doc_checklist', title: 'Document checklist', key: 'id', canEnd: true,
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
  { entity: 'recurring_schedule', table: 'recurring_schedule', title: 'Recurring bill schedules', key: 'id', canEnd: true,
    intro: 'Fixed monthly charges where the party sends no invoice (rent, leases), set up from an agreement. On the set day the portal prepares the bill and tells AP; after AP approves it goes to Oracle like any non-PO bill. Reverse charge (landlord not GST registered): GST type NONE, rate = RCM rate.',
    cols: ['agreement_no', 'supplier_name', 'description', 'dashboard_location', 'amount', 'gl_account', 'tds_section', 'gst_type', 'gst_rate', 'reverse_charge', 'day_of_month', 'last_period', 'status'],
    colLabels: { agreement_no: 'Agreement', supplier_name: 'Party', dashboard_location: 'Location', amount: 'Monthly ₹', gl_account: 'GL', tds_section: 'TDS (site)', day_of_month: 'Day', last_period: 'Last bill', reverse_charge: 'RCM' },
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
  { entity: 'tds_section_map', table: 'tds_section_map', title: 'TDS Sec 393 codes', key: 'id', canEnd: true,
    intro: 'Oracle TDS section (exactly as on the supplier site) → Income-tax Act 2025 Sec 393 code (D23, signed off in the P2 Tax pack item 9, 01-Nov). Shown to AP on the Accounting & tax tab; Oracle keeps its 194x sections. 194(C) by the PAN 4th character (P / H = individual / HUF). Invoices dated before the effective date keep the old section. Blank code = outside the portal (194(A), 194LC, 195).',
    cols: ['oracle_section', 'payee_type', 'sec393_code', 'effective_from', 'description', 'note', 'status'], colLabels: { sec393_code: 'Sec 393 code', effective_from: 'From invoice date' },
    head: r => `${r.oracle_section} · ${r.payee_type}${r.sec393_code ? ' → ' + r.sec393_code : ''}`,
    fields: [{ k: 'oracle_section', label: 'Oracle section', type: 'lov', lov: 'tds_section', showCode: false, req: true, hint: 'TDS sections set up in Oracle' }, { k: 'payee_type', label: 'Payee type', type: 'select', opts: ['ANY', 'INDIVIDUAL/HUF', 'OTHERS'], req: true, def: 'ANY' },
      { k: 'sec393_code', label: 'Sec 393 code' }, { k: 'effective_from', label: 'From invoice date', type: 'date', def: '2026-04-01' }, { k: 'description', label: 'Description' }, { k: 'note', label: 'Note' }] },
  { entity: 'setting', table: 'setting', title: 'Settings', key: 'key', canEnd: false,
    intro: 'Rules the portal runs by. A change applies once a second AP Finance user approves it.',
    cols: ['key', 'value', 'description'], colLabels: { key: 'Setting', value: 'Value' }, fields: [{ k: 'value', label: 'New value', req: true }] },
];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const LABELS: Record<string, string> = Object.fromEntries(MASTERS.map(m => [m.table, m.title]));

const OUN: Record<string, string> = { '722': 'Taloja 722', '102': 'Dadra 102', '1193': 'Dahej 1193', '1499': 'Lote 1499', '1801': 'Mundra 1801' };
const fmtDay = (d?: string | null) => d ? new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/ /g, '-') : '—';
const inrN = (n: unknown) => Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const words = (k: string) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
/** Settings that hold a list of values are shown as readable lines, not raw JSON (Mitesh 20-Nov). */
function objCell(v: Record<string, unknown>): React.ReactNode {
  return <div className="small" style={{ color: 'var(--ink)' }}>{Object.entries(v).map(([k, x]) => <div key={k}>
    <b>{OUN[k] ?? (k === '*' ? 'Any other' : words(k))}</b>: {x && typeof x === 'object' ? Object.entries(x as object).map(([a, y]) => `${words(a)} ${y}`).join(' · ') : ({ H: 'Hidden', O: 'Optional', R: 'Required' } as Record<string, string>)[String(x)] ?? String(x)}</div>)}</div>;
}
const cell = (v: unknown): React.ReactNode => v === null || v === undefined ? '' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : typeof v === 'object' ? objCell(v as Record<string, unknown>) : String(v).slice(0, 10) === String(v).slice(0, 10) && /^\d{4}-\d{2}-\d{2}T/.test(String(v)) ? String(v).slice(0, 10) : String(v);

export function Masters({ me, entity }: { me: Me; entity: string }) {
  const m = MASTERS.find(x => x.entity === entity)!;
  const [data, setData] = useState<{ rows: any[]; total: number; pending: string[] }>({ rows: [], total: 0, pending: [] });
  const [q, setQ] = useState(''); const [page, setPage] = useState(0);
  const [edit, setEdit] = useState<null | { action: 'CREATE' | 'UPDATE' | 'END'; row?: any; preset?: V; reason0?: string }>(null);
  const dr = useDrafts<{ v: V; reason: string }>(`master:${m.entity}`);
  const [msg, setMsg] = useState<{ t: 'ok' | 'err'; s: string } | null>(null);
  const canEdit = m.entity === 'setting' ? has(me, 'AP_FINANCE', 'ADMIN') : has(me, 'AP_FINANCE');
  const showAct = true;   // action column first, so it never scrolls out of view; History is there for every viewer
  const [hist, setHist] = useState<string | null>(null);

  const seq = useRef(0);   // only the newest request may fill the table (an older, slower answer is dropped)
  const load = () => {
    const my = ++seq.current;
    return api(`/api/masters/${m.entity}?q=${encodeURIComponent(q)}&limit=50&offset=${page * 50}`)
      .then(d => { if (my === seq.current) setData(d); })
      .catch(e => { if (my === seq.current) setMsg({ t: 'err', s: e.message }); });
  };
  useEffect(() => { setPage(0); setMsg(null); setQ(''); }, [entity]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [q, page, entity]);

  return <>
    <h1>{m.title}</h1><p className="sub">{m.intro} Every change is a request that a second AP Finance user approves.</p>
    <div className="filters"><div className="fld wide"><label>Search</label><input placeholder="any part of any column" value={q} onChange={e => { setQ(e.target.value); setPage(0); }} /></div>
      <span className="small cnt">{data.total} rows{data.pending.length ? ` · ${data.pending.length} waiting for approval` : ''}</span>
      {canEdit && m.entity !== 'setting' && <button className="btn" onClick={() => { dr.setId(null); setEdit({ action: 'CREATE' }); }}>Add</button>}</div>
    {canEdit && <DraftList d={dr} what="entry" onOpen={x => setEdit({ action: 'CREATE', preset: x.v, reason0: x.reason })} />}
    {!canEdit && <div className="msg info">View only. Changes to this master are requested by AP Finance users and approved by a second AP Finance user{has(me, 'ADMIN') ? ' (an Admin cannot change masters – segregation of duties, FSD s.3)' : ''}.</div>}
    {msg && <div className={`msg ${msg.t}`}>{msg.s}</div>}
    <div className="wrap"><table className="tbl"><thead><tr>{showAct && <th></th>}{m.cols.map(c => <th key={c}>{m.colLabels?.[c] ?? m.fields.find(f => f.k === c)?.label ?? cap(c.replace(/^seg_/, '').replace(/_/g, ' '))}</th>)}</tr></thead>
      <tbody>{data.rows.map(r => { const k = String(r[m.key]); const pend = data.pending.includes(k);
        return <tr key={k}>{showAct && <td style={{ whiteSpace: 'nowrap' }}><button className="btn ghost sm" onClick={() => setHist(k)}>History</button>{' '}{pend ? <span className="tag PENDING">change waiting</span> : canEdit && <>
            <button className="btn ghost sm" onClick={() => setEdit({ action: 'UPDATE', row: r })}>Change</button>{' '}
            {m.canEnd && r.status !== 'ENDED' && r.active !== false && <button className="btn ghost sm" onClick={() => setEdit({ action: 'END', row: r })}>{m.entity === 'employee' ? 'End' : 'Remove'}</button>}</>}</td>}{m.cols.map(c => <td key={c} className={c.startsWith('seg_') || c === 'code' || c === 'dk_gstin' ? 'mono' : ''}>{m.render?.[c] ? m.render[c](r) : cell(r[c])}</td>)}
          </tr>; })}</tbody></table></div>
    {data.total > 50 && <div className="bar" style={{ marginTop: 10 }}>
      <button className="btn ghost sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
      <span className="small">Page {page + 1} of {Math.ceil(data.total / 50)}</span>
      <button className="btn ghost sm" disabled={(page + 1) * 50 >= data.total} onClick={() => setPage(page + 1)}>Next</button></div>}
    {hist && <History entity={m.table} keyValue={hist} title={`${m.title} ${hist}`} onClose={() => setHist(null)} />}
    {edit && <Edit m={m} {...edit} drafts={edit.action === 'CREATE' ? dr : undefined} onClose={() => setEdit(null)} onSaved={async s => { if (edit.action === 'CREATE') await dr.done(); setEdit(null); setMsg({ t: 'ok', s }); load(); }} />}
  </>;
}

export function Edit({ m, action, row, onClose, onSaved, preset, reason0, drafts }: { m: M; action: 'CREATE' | 'UPDATE' | 'END'; row?: any; onClose: () => void; onSaved: (s: string) => void; preset?: V;
  reason0?: string; drafts?: ReturnType<typeof useDrafts<{ v: V; reason: string }>> }) {
  const init: V = {};
  for (const f of m.fields) init[f.k] = row ? (f.type === 'date' && row[f.k] ? String(row[f.k]).slice(0, 10) : row[f.k] ?? (f.type === 'bool' ? false : ''))
                                            : f.type === 'bool' ? false : f.def ?? '';
  if (preset) Object.assign(init, preset);
  if (m.entity === 'employee' && UNIT_CO[String(init.unit)]) init.seg_company = UNIT_CO[String(init.unit)];
  if (m.entity === 'setting' && row) init.value = typeof row.value === 'object' ? JSON.stringify(row.value, null, 1) : String(row.value);
  const [v, setV] = useState<V>(init); const [reason, setReason] = useState(reason0 ?? ''); const [err, setErr] = useState('');
  const keyField = m.key;
  const ACCT = /^\d{2}\.\d{6}\.\d{4}\.\d{4}\.\d{3}\.\d{3}\.\d{2}\.\d{4}\.\d{3}$/;
  const missing = action !== 'END' && m.fields.filter(f => !f.show && f.req && (v[f.k] === '' || v[f.k] === null || v[f.k] === undefined || (f.type === 'acct' && !ACCT.test(String(v[f.k]))))).map(f => f.label);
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
      const r = await api(`/api/masters/${m.entity}/requests`, { action, key: row ? row[keyField] : undefined, values: action === 'END' ? {} : values, reason });
      onSaved(`Request #${r.id} sent; a second AP Finance user must approve it`);
    } catch (e) { setErr((e as Error).message); }
  };
  const what = row ? (m.head ? m.head(row) : m.entity === 'setting' ? row.key : String(row[keyField])) : '';
  const title = action === 'CREATE' ? `Add to ${m.title}` : action === 'END' ? `${m.title} – end: ${what}` : `${m.title} – change: ${what}`;
  return <Modal title={title} onClose={onClose}>
    {action === 'END' ? <p>{m.entity === 'employee' ? 'The employee is marked ended with today\'s date and is no longer offered for new bills.' : 'This entry will be removed once approved.'}</p>
      : <>{m.entity === 'setting' && <p className="small">{row.description}</p>}<div className="grid2">{m.fields.map(f => {
        const locked = (action === 'UPDATE' && f.k === keyField) || f.ro;
        const set = typeof f.lov === 'function' ? f.lov(v) : f.lov ?? null;
        const parent = f.parent ? f.parent(v) : undefined;
        const big = m.entity === 'setting' && /^[\[{]/.test(String(v[f.k] ?? '').trim());
        return <div key={f.k} style={f.type === 'acct' || big ? { gridColumn: '1 / -1' } : undefined}><label>{f.label}{f.req ? ' *' : ''}</label>
          {big ? <textarea rows={6} className="mono" style={{ width: '100%' }} value={v[f.k] ?? ''} onChange={e => setV({ ...v, [f.k]: e.target.value })} />
          : f.type === 'lov'
            ? <Lov set={set} parent={parent} value={f.lovValue ? f.lovValue(v) : v[f.k] === '' || v[f.k] == null ? null : String(v[f.k])}
                disabled={locked || !set || (!!f.parent && !parent)} showCode={f.showCode ?? true} filter={f.filter}
                placeholder={!set || (f.parent && !parent) ? 'Pick the field above first' : undefined}
                onPick={(code, item) => { const val = item ? (f.fromItem ? f.fromItem(item) : code) : ''; const nv = { ...v, [f.k]: val }; setV(f.fill ? f.fill(item, nv) : nv); }} />
            : f.type === 'acct' ? <AcctPick value={String(v[f.k] ?? '')} disabled={locked} onChange={x => setV({ ...v, [f.k]: x })} />
            : f.type === 'bool' ? <Select placeholder={null} value={v[f.k] ? 'Y' : 'N'} onChange={x => setV({ ...v, [f.k]: x === 'Y' })} options={[{ value: 'N', label: 'No' }, { value: 'Y', label: 'Yes' }]} />
            : f.type === 'select' ? <Select value={v[f.k]} disabled={locked} onChange={x => setV({ ...v, [f.k]: x, ...(m.entity === 'ineligible_hsn' ? { code: '' } : {}) })} options={f.opts!} />
            : <input className={f.ro ? 'ro' : ''} type={f.type === 'date' ? 'date' : f.type === 'number' ? 'number' : 'text'} value={v[f.k] ?? ''} disabled={locked} onChange={e => setV({ ...v, [f.k]: e.target.value })} />}
          {f.hint && <div className="small">{f.hint}</div>}</div>; })}</div></>}
    <label>Reason for the change *</label><input value={reason} onChange={e => setReason(e.target.value)} />
    {err && <div className="msg err">{err}</div>}
    {missing && missing.length > 0 && <div className="small" style={{ marginTop: 8 }}>Still needed: {missing.join(', ')}</div>}
    {drafts?.note && <div className="small" style={{ marginTop: 8 }}>{drafts.note}</div>}
    <div className="row"><button className="btn ghost" onClick={onClose}>Cancel</button>
      {drafts && <button className="btn ghost" onClick={() => drafts.save(m.fields.filter(f => v[f.k] && !f.ro).slice(0, 3).map(f => String(v[f.k])).join(' · ') || m.title, { v, reason })}>Save</button>}
      <button className={`btn ${action === 'END' ? 'danger' : ''}`} disabled={reason.trim().length < 3 || (!!missing && missing.length > 0)} onClick={save}>Send for approval</button></div>
  </Modal>;
}
