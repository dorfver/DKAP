import { IconBuildingBank, IconChevronRight, IconPlaneDeparture, IconReceiptRupee, IconHelp, IconReportAnalytics, IconBuildingStore, IconCash, IconCircleCheck, IconDatabase, IconDatabaseImport, IconFileInvoice, IconHome, IconInbox, IconListCheck, IconSettings, IconUserCircle } from '@tabler/icons-react';
import { DirectTax } from './pages/DirectTax';
import { DocExpiry } from './pages/DocExpiry';
import { MyWork } from './pages/MyWork';
import { ErsUnclaimed, PurchaseOrders, SupplierPos } from './pages/Po';
import { installDirtyTracking, isDirty, setDirty, LeaveDialog } from './components/Dirty';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, has, OU_NAMES, type Me, setCurrentMe, clearSessionState } from './api';
import { ChangePassword, Login, SetPassword } from './pages/Auth';
import { DevMail } from './pages/DevMail';
import { Users } from './pages/Users';
import { Approvals, Audit } from './pages/Approvals';
import { AP_ADMIN_MASTERS, AR_MASTERS, EXP_MASTERS, MASTERS, Masters } from './pages/Masters';
import { DocChecklist } from './pages/DocChecklist';
import { Recurring } from './pages/Recurring';
import { roleName } from './pages/Users';
import { SettingsPage } from './pages/Settings';
import { ArSalesInvoices, MenuGroupPage } from './pages/V48l';
import { OracleSync } from './pages/Oracle';
import { VendorInvite } from './pages/VendorInvite';
import { VendorOnboarding } from './pages/VendorOnboarding';
import { BankChanges, OnboardingFields, Sanctions } from './pages/VendorAdmin';
import { MasterData } from './pages/MasterData';
import { SupplierHome, SupplierRegistration } from './pages/SupplierPortal';
import { AccountingPending, BillById, Bills, MyInvoices, UploadInvoices } from './pages/Invoices';
import { AiService, IndexerQueue } from './pages/Indexer';
import { TestMailbox } from './pages/TestMailbox';
import { AboutModal, EnvLabel, UpdateNote, VersionLine, useAbout } from './components/About';
import { AdvanceAgeing, Colours, Gstr2b, Recon } from './pages/V47';
import { ApprovalSetup, SupplierPreload } from './pages/V47g';
import { CustomsMaster } from './pages/Customs';
import { ArAdvances, ArAlerts, ArControl, ArDeductions, ArReceipts, ArRealisation, ArRegister, ArStatements, BankGuarantees } from './pages/V48g';
import { ExpAdvances, ExpAll, ExpApprovals, ExpEmployees, ExpGst, ExpTravel, MyExpenses } from './pages/V48h';
import { AgeingReport, BrsAccounts, BrsMonthly, BrsOwners, BrsQueue, BrsRules, BrsScrolls, BrsStatements, Help } from './pages/V48f';
import { OracleCopyBanner } from './components/OracleCopyBanner';
import { AgreementChase, Agreements } from './pages/Agreements';
import { AdvanceLedger, AdvanceRequests, CompanyDocuments, LdMemos, MyAdvances, NewAdvance, OutOfOffice, Provision, QuestionsToMe, SupplierAdvances, SupplierPayments } from './pages/NonPO';

type Page = { id: string; label: string; group: string; roles: string[] };
// v46d (Mitesh 30-Nov, option A): line icons (Tabler, MIT licence) with a short label under each in the narrow menu bar
const I = { size: 20, stroke: 1.75 };
const ICON: Record<string, React.ReactNode> = { Vendor: <IconBuildingStore {...I} />, 'Master data': <IconDatabaseImport {...I} />, Supplier: <IconBuildingStore {...I} />,
  Invoices: <IconFileInvoice {...I} />, Approvals: <IconCircleCheck {...I} />, Advances: <IconCash {...I} />, Intake: <IconInbox {...I} />,
  Administration: <IconSettings {...I} />, Masters: <IconDatabase {...I} />, 'My account': <IconUserCircle {...I} />,
  'Bank reconciliation': <IconBuildingBank {...I} />, Reports: <IconReportAnalytics {...I} />, Help: <IconHelp {...I} />,
  // v48k (review U2): the v48g / v48h groups had no icon (a dot was shown)
  'AR receipts': <IconReceiptRupee {...I} />, Expenses: <IconPlaneDeparture {...I} /> };
const PICON: Record<string, React.ReactNode> = { home: <IconHome {...I} />, mywork: <IconListCheck {...I} /> };
const SHORT: Record<string, string> = { Administration: 'Admin', 'My account': 'Account', 'Master data': 'Master data', 'Bank reconciliation': 'BRS', 'AR receipts': 'AR' };
const PAGES: Page[] = [
  { id: 'home', label: 'Home', group: '', roles: [] },
  { id: 'mywork', label: 'My work', group: '', roles: ['REQUESTER', 'APPROVER', 'AP_FINANCE', 'MASTER_DATA', 'ADMIN', 'INDEXER', 'DIRECT_TAX', 'CFO', 'AP_MANAGER', 'AVP_FINANCE', 'GST_TAX', 'AP_ADMIN'] },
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
  { id: 'vpos', label: 'My POs & GRNs', group: 'Invoices', roles: ['SUPPLIER'] },
  { id: 'vupload', label: 'Submit invoice', group: 'Invoices', roles: ['SUPPLIER'] },
  { id: 'vinv', label: 'My invoices', group: 'Invoices', roles: ['SUPPLIER'] },
  { id: 'vpay', label: 'Payments', group: 'Invoices', roles: ['SUPPLIER'] },
  { id: 'vadv', label: 'My advances', group: 'Invoices', roles: ['SUPPLIER'] },
  { id: 'vdocs', label: 'Company documents', group: 'Supplier', roles: ['SUPPLIER'] },
  { id: 'inbox', label: 'My approvals', group: 'Approvals', roles: ['APPROVER', 'REQUESTER', 'AP_MANAGER', 'AVP_FINANCE'] },   // v47: repeat advances (3.51)
  { id: 'done', label: 'Approved by me', group: 'Approvals', roles: ['APPROVER', 'REQUESTER', 'AP_MANAGER', 'AVP_FINANCE'] },
  { id: 'askme', label: 'Questions to me', group: 'Approvals', roles: ['APPROVER', 'REQUESTER', 'AP_FINANCE', 'CFO'] },
  { id: 'ooo', label: 'Out of office', group: 'Approvals', roles: ['APPROVER', 'REQUESTER', 'AP_FINANCE'] },
  { id: 'advnew', label: 'New advance request', group: 'Advances', roles: ['REQUESTER'] },
  { id: 'advmine', label: 'My advance requests', group: 'Advances', roles: ['REQUESTER'] },
  { id: 'advreq', label: 'Advance requests', group: 'Advances', roles: ['AP_FINANCE'] },
  { id: 'advled', label: 'Advance ledger', group: 'Advances', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'advage', label: 'Advance ageing & closing', group: 'Advances', roles: ['AP_FINANCE', 'AP_MANAGER', 'CFO'] },   // v47 (3.53)
  { id: 'indexq', label: 'Indexer queue', group: 'Intake', roles: ['INDEXER', 'AP_FINANCE'] },
  { id: 'apq', label: 'AP review queue', group: 'Invoices', roles: ['AP_FINANCE'] },
  { id: 'acctq', label: 'Accounting pending', group: 'Invoices', roles: ['AP_FINANCE'] },
  { id: 'allinv', label: 'Bills', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  // v46a (prototype Purchases): Purchase orders for Finance and the DK Requester; ERS invoices no portal bill claimed
  { id: 'polook', label: 'Purchase orders', group: 'Invoices', roles: ['AP_FINANCE', 'AP_MANAGER', 'CFO', 'REQUESTER'] },
  { id: 'ersun', label: 'ERS not claimed', group: 'Invoices', roles: ['AP_FINANCE', 'AP_MANAGER', 'CFO'] },
  { id: 'agr', label: 'Agreements & rate contracts', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'agrchase', label: 'Bills not received', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'dtax', label: 'Direct Tax review', group: 'Invoices', roles: ['DIRECT_TAX', 'AP_FINANCE'] },
  { id: 'recur', label: 'Recurring bills', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'ld', label: 'Debit notes on suppliers', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'msme', label: 'MSME 45-day tracking', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'gstr2b', label: 'GSTR-2B match', group: 'Invoices', roles: ['GST_TAX', 'AP_FINANCE', 'AP_MANAGER', 'CFO'] },   // v47 (D19)
  { id: 'prov', label: 'Month-end provision', group: 'Invoices', roles: ['AP_FINANCE', 'CFO'] },
  { id: 'customs', label: 'Customs master', group: 'Invoices', roles: ['AP_FINANCE', 'AP_MANAGER', 'GST_TAX', 'ADMIN', 'AUDITOR'] },   // v48b (Decision Log 4.12)
  // v48f (tracker row 27): bank reconciliation - existing roles plus EXIM Team (5.29)
  { id: 'brsst', label: 'Daily statements', group: 'Bank reconciliation', roles: ['BRS_PREPARER', 'BRS_REVIEWER', 'EXIM_TEAM', 'AP_FINANCE', 'AP_MANAGER', 'CFO', 'AVP_FINANCE'] },
  { id: 'brsq', label: 'Work queue', group: 'Bank reconciliation', roles: ['BRS_PREPARER', 'BRS_REVIEWER', 'EXIM_TEAM', 'AP_FINANCE', 'AP_MANAGER', 'CFO', 'AVP_FINANCE'] },
  { id: 'brsrules', label: 'Charge rules', group: 'Bank reconciliation', roles: ['BRS_PREPARER', 'BRS_REVIEWER', 'EXIM_TEAM', 'AP_FINANCE', 'AP_MANAGER', 'CFO'] },
  { id: 'brsmonth', label: 'Monthly BRS', group: 'Bank reconciliation', roles: ['BRS_PREPARER', 'BRS_REVIEWER', 'EXIM_TEAM', 'AP_FINANCE', 'AP_MANAGER', 'CFO', 'AVP_FINANCE'] },
  { id: 'brsscroll', label: 'Drawback scrolls', group: 'Bank reconciliation', roles: ['EXIM_TEAM', 'BRS_PREPARER', 'BRS_REVIEWER', 'AP_FINANCE'] },
  // v48g: AR receipt automation (tracker rows 40 - 54) and bank guarantees (rows 14 / 15)
  { id: 'arrc', label: 'Customer receipts', group: 'AR receipts', roles: ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD', 'CFO', 'AVP_FINANCE', 'AP_MANAGER'] },
  { id: 'aralert', label: 'Bank credit alerts', group: 'AR receipts', roles: ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD', 'CFO'] },
  // v48h employee expenses (5.99zzzk / 5.99zzzm)
  { id: 'expmy', label: 'My expenses', group: 'Expenses', roles: ['EMPLOYEE'] },
  { id: 'expappr', label: 'Claims to approve', group: 'Expenses', roles: ['EMPLOYEE', 'APPROVER', 'AP_MANAGER', 'AP_FINANCE'] },
  { id: 'exptravel', label: 'Travel requests', group: 'Expenses', roles: ['EMPLOYEE', 'TRAVEL_DESK', 'AP_FINANCE'] },
  { id: 'expadv', label: 'Advances', group: 'Expenses', roles: ['EMPLOYEE', 'AP_FINANCE', 'AP_MANAGER'] },
  { id: 'expall', label: 'All claims', group: 'Expenses', roles: ['AP_FINANCE', 'AP_MANAGER', 'CFO', 'AVP_FINANCE', 'GST_TAX'] },
  { id: 'expgst', label: 'GST credit (employee claims)', group: 'Expenses', roles: ['AP_FINANCE', 'GST_TAX', 'CFO'] },
  { id: 'expemp', label: 'Employee file and sign-ins', group: 'Expenses', roles: ['EXP_ADMIN', 'ADMIN', 'MASTER_DATA'] },
  { id: 'arded', label: 'Deductions to approve', group: 'AR receipts', roles: ['SALES_HOD', 'SUPPLY_CHAIN', 'AR_APPROVER', 'AR_HEAD'] },
  { id: 'arreg', label: 'Deduction register', group: 'AR receipts', roles: ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD', 'CFO', 'AVP_FINANCE', 'AP_MANAGER'] },
  { id: 'aradv', label: 'Advances on account', group: 'AR receipts', roles: ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD', 'CFO'] },
  { id: 'arctl', label: 'Daily control', group: 'AR receipts', roles: ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD', 'CFO', 'AVP_FINANCE', 'AP_MANAGER'] },
  { id: 'arreal', label: 'Export realisation', group: 'AR receipts', roles: ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD', 'EXIM_TEAM', 'CFO'] },
  { id: 'arstmt', label: 'Outstanding statements', group: 'AR receipts', roles: ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD'] },
  // v48l (row 64): sales person of each outstanding invoice by the rules; the AR team confirms the open ones
  { id: 'arsalesinv', label: 'Invoice Sales Persons', group: 'AR receipts', roles: ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD'] },
  { id: 'bg', label: 'Bank guarantees', group: 'Invoices', roles: ['AP_FINANCE', 'AP_MANAGER', 'CFO', 'AVP_FINANCE', 'AP_ADMIN'] },
  { id: 'ageing', label: 'Current ageing', group: 'Reports', roles: ['AP_FINANCE', 'AP_MANAGER', 'CFO', 'AVP_FINANCE', 'GST_TAX', 'DIRECT_TAX', 'EXIM_TEAM'] },   // v48f row 39
  { id: 'approvals', label: 'Waiting for Approval', group: 'Administration', roles: ['AP_FINANCE', 'ADMIN', 'AP_ADMIN', 'AR_APPROVER', 'AR_HEAD'] },
  { id: 'users', label: 'Users and Roles', group: 'Administration', roles: ['ADMIN'] },
  // v48e (4.32): AP Admin changes Settings, My work SLAs, Work owners, Stores and QC contacts, cost centre HOD, OU and location master; others view them
  ...MASTERS.filter(m => !['agreement', 'agreement_rate', 'department_hod'].includes(m.entity)).map(m => ({ id: 'm:' + m.entity, label: m.title, group: 'Masters', roles: AR_MASTERS.includes(m.entity) ? ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD'] : EXP_MASTERS.includes(m.entity) ? ['EXP_ADMIN', 'AP_FINANCE', 'GST_TAX'] : m.entity === 'setting' ? ['AP_FINANCE', 'ADMIN', 'AP_ADMIN'] : AP_ADMIN_MASTERS.includes(m.entity) ? ['AP_FINANCE', 'ADMIN', 'AP_MANAGER', 'AP_ADMIN'] : ['work_owner', 'cost_centre_hod', 'supplier_return_flag', 'stores_contact', 'department_cost_centre'].includes(m.entity) ? ['AP_FINANCE', 'ADMIN', 'AP_MANAGER'] : ['AP_FINANCE', 'ADMIN', 'MASTER_DATA'] })),
  { id: 'slas', label: 'My Work SLAs', group: 'Masters', roles: ['AP_FINANCE', 'ADMIN', 'AP_ADMIN', 'AP_MANAGER'] },
  { id: 'brsacct', label: 'Bank Accounts (BRS)', group: 'Masters', roles: ['AP_ADMIN', 'BRS_PREPARER', 'BRS_REVIEWER', 'EXIM_TEAM', 'AP_FINANCE', 'AP_MANAGER'] },
  { id: 'brsown', label: 'BRS Owners', group: 'Masters', roles: ['AP_ADMIN', 'BRS_PREPARER', 'BRS_REVIEWER', 'EXIM_TEAM', 'AP_FINANCE', 'AP_MANAGER'] },
  // v48l (row 64): BRS activities on their own page, out of Settings
  { id: 'brsact', label: 'BRS Activities', group: 'Masters', roles: ['AP_ADMIN', 'BRS_PREPARER', 'BRS_REVIEWER', 'EXIM_TEAM', 'AP_FINANCE', 'AP_MANAGER', 'ADMIN'] },
  { id: 'audit', label: 'Audit Trail', group: 'Administration', roles: ['ADMIN'] },
  { id: 'oracle', label: 'Oracle Connection', group: 'Administration', roles: ['ADMIN', 'AP_FINANCE'] },
  { id: 'recon', label: 'Portal ↔ Oracle Reconciliation', group: 'Administration', roles: ['AP_FINANCE', 'AP_MANAGER', 'CFO', 'ADMIN'] },   // v47 ITGC A5
  { id: 'apsetup', label: 'Approval Set-up Check', group: 'Administration', roles: ['ADMIN', 'AP_MANAGER', 'AP_FINANCE', 'CFO'] },   // v47g point 7
  { id: 'preload', label: 'Supplier Pre-load', group: 'Administration', roles: ['ADMIN'] },   // v47g point 6
  { id: 'aisvc', label: 'AI Reading Service', group: 'Administration', roles: ['ADMIN'] },   // v46d: Admin only (Mitesh 30-Nov)
  { id: 'testmail', label: 'Test Mailbox (UAT)', group: 'Administration', roles: ['ADMIN'] },   // v48j (5.99zzzv): only while mail_test_mailbox is on, never PROD
  { id: 'help', label: 'User manuals', group: 'Help', roles: [] },   // v48f row 26: every signed-in user, staff and suppliers
  { id: 'myroles', label: 'My roles', group: 'My account', roles: [] },   // v48k (review U1): roles here, not in the top bar
  { id: 'account', label: 'Change password', group: 'My account', roles: [] },
  { id: 'colours', label: 'Portal colours', group: 'My account', roles: [] },   // v47 (3.47): moved from the top bar
  { id: 'about', label: 'About the portal', group: 'My account', roles: [] },   // v46f; v47: opens as a pop-up (3.47)
];
/** v48l (tracker row 65, Mitesh 31-Dec 20:59 "group it based on function", 21:02 Title Case, 21:06 "ok." on the mock-up): the Masters
 *  and Administration menus show function groups; each opens a page of its pages as tiles. Menu search still finds every page. */
type MenuGroup = { id: string; title: string; desc: string; pages: string[] };
const MENU_GROUPS: Record<string, MenuGroup[]> = {
  Masters: [
    { id: 'org', title: 'Organisation & People', desc: 'Who works where: people, units, departments and the contacts the portal writes to.',
      pages: ['m:employee', 'm:ou_location', 'm:cost_centre_hod', 'm:department_cost_centre', 'm:stores_contact', 'm:business_line_map'] },
    { id: 'ap', title: 'AP Bills & Approvals', desc: 'How bills are checked, coded, approved and followed up.',
      pages: ['m:approval_matrix', 'm:expense_group', 'm:doc_checklist', 'm:recurring_schedule', 'm:advance_requester', 'm:work_owner', 'slas'] },
    { id: 'tax', title: 'Tax & Compliance', desc: 'Tax and statutory lists the checks use (values confirmed by the tax team).',
      pages: ['m:ineligible_hsn', 'm:tds_section_map', 'm:supplier_return_flag'] },
    { id: 'ar', title: 'AR Receipts', desc: 'Everything the AR receipt automation reads from: bank account methods, Oracle activities, rules and people.',
      pages: ['m:ar_receipt_method', 'm:ar_deduction_code', 'm:ar_activity_map', 'm:ar_approval_limit', 'm:ar_misc_rule', 'm:ar_utr_rule', 'm:ar_sales_person', 'm:ar_sales_rule'] },
    { id: 'brs', title: 'Bank Reconciliation', desc: 'Bank accounts the portal reads statements for, who works each item type and the Oracle activities of bank charges.',
      pages: ['brsacct', 'brsown', 'brsact'] },
    { id: 'exp', title: 'Employee Expenses', desc: 'Travel policy rules and accounts for employee claims.',
      pages: ['m:exp_grade_map', 'm:exp_limit', 'm:exp_city', 'm:exp_mileage', 'm:exp_type', 'm:exp_special_approver', 'm:exp_gst_account'] },
    { id: 'set', title: 'Settings', desc: 'Rules the portal runs by. A change applies after a second AP Admin (IT settings: IT Admin) approves it.', pages: ['m:setting'] },
  ],
  Administration: [
    { id: 'users', title: 'Users & Access', desc: 'Logins, roles, changes waiting for a second person and the record of who did what.', pages: ['users', 'approvals', 'audit'] },
    { id: 'oracle', title: 'Oracle', desc: 'The connection to Oracle EBS and the checks against it.', pages: ['oracle', 'recon', 'apsetup'] },
    { id: 'tools', title: 'Services & Tools', desc: 'Helper services and one-time tools.', pages: ['preload', 'aisvc', 'testmail'] },
  ],
};
const TILE_DESC: Record<string, string> = {
  'm:employee': 'HR employee file: codes, units, e-mails, managers', 'm:ou_location': 'Operating units, locations and GSTINs', 'm:cost_centre_hod': 'Head of each department / cost centre',
  'm:department_cost_centre': 'Cost centres each department may use', 'm:stores_contact': 'Who receives GRN and QC requests', 'm:business_line_map': 'Business line of each product / client',
  'm:approval_matrix': 'Approvers and GL accounts per bill type', 'm:expense_group': 'Groups of expense lines on non-PO bills', 'm:doc_checklist': 'Supporting documents each bill needs',
  'm:recurring_schedule': 'Rent, AMC and other regular bills', 'm:advance_requester': 'Who may raise advances', 'm:work_owner': 'Who owns each kind of task', slas: 'Days allowed per task before escalation',
  'm:ineligible_hsn': 'Codes with no GST input credit', 'm:tds_section_map': 'TDS section codes used on bills', 'm:supplier_return_flag': 'MSME suppliers to treat as non-MSME',
  'm:ar_receipt_method': 'Oracle receipt method per bank account and unit', 'm:ar_deduction_code': 'Reasons customers deduct (KPI, LD, TDS…)', 'm:ar_activity_map': 'Oracle activity and GL account per reason and unit',
  'm:ar_approval_limit': 'From Oracle, read-only', 'm:ar_misc_rule': 'Credits that are not customer receipts', 'm:ar_utr_rule': 'How the reference is read from bank text',
  'm:ar_sales_person': 'Who gets the outstanding statements', 'm:ar_sales_rule': 'Sales person and region of each invoice', brsacct: 'Accounts, file format and channel',
  brsown: 'Owner per item type T1 – T22', brsact: 'Oracle activity per unit and charge type', 'm:exp_grade_map': 'HR grades to policy levels', 'm:exp_limit': 'Limits per level and expense type',
  'm:exp_city': 'Cities with the higher limits', 'm:exp_mileage': 'Rate per km by vehicle', 'm:exp_type': 'Claim types and their accounts', 'm:exp_special_approver': 'Approvers for special claim types',
  'm:exp_gst_account': 'Input GST accounts per unit', 'm:setting': 'All portal settings, grouped by area', users: 'Create users, change access', approvals: 'Changes waiting for a second person',
  audit: 'Every change, with Verify', oracle: 'Connection, objects and the copy of Oracle data', recon: 'Bills and payments compared with Oracle', apsetup: 'Approvers and limits checked against Oracle',
  preload: 'Load existing suppliers before go-live', aisvc: 'Invoice reading service status', testmail: 'Mails held on UAT instead of sent',
};
const subOf = (id: string): { group: string; g: MenuGroup } | null => {
  for (const [group, gs] of Object.entries(MENU_GROUPS)) for (const g of gs) if (g.pages.includes(id) || id === `mg:${group}:${g.id}`) return { group, g };
  return null;
};


export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [aboutReads, setAboutReads] = useState(0);
  useEffect(() => { if (aboutOpen) setAboutReads(n => n + 1); }, [aboutOpen]);   // v48e (4.23): fresh Oracle versions each time About opens
  const [about, setAbout] = useAbout(!!me, aboutReads);   // v46f: version line, About page, update note   // v47 (3.47): About is a pop-up, the page underneath stays as it is
  const [page, setPage] = useState(() => location.hash.slice(1) || 'home');
  const pageRef = useRef(page); pageRef.current = page;
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  useEffect(() => { installDirtyTracking(); }, []);
  useEffect(() => { if (page === 'about') { setAboutOpen(true); history.replaceState(null, '', '#home'); setPage('home'); } }, [page]);
  useEffect(() => { setDirty(false); }, [page]);
  const [bill, setBill] = useState<number | null>(null);
  const billScroll = useRef(0);
  const openBill = (id: number | null) => { if (id) billScroll.current = window.scrollY; setBill(id); if (id) window.scrollTo(0, 0); };
  const closeBill = () => { setBill(null); requestAnimationFrame(() => window.scrollTo(0, billScroll.current)); };
  useEffect(() => { setBill(null); }, [page]);
  const [pending, setPending] = useState(0);
  const [vend, setVend] = useState<Record<string, number>>({});
  const [menu, setMenu] = useState<{ all: boolean; last: string | null }>({ all: false, last: null });
  const [find, setFind] = useState('');
  // v44a menu: ☰ keeps it open (remembered in this browser); otherwise it opens over the page while the mouse is on it
  const [pinned, setPinned] = useState(() => { try { return localStorage.getItem('dkap.menu.pinned') === '1'; } catch { return false; } });
  const setPin = (v: boolean) => { setPinned(v); setOpenMenu(false); try { localStorage.setItem('dkap.menu.pinned', v ? '1' : '0'); } catch { /* private window */ } };
  const [openMenu, setOpenMenu] = useState(false);
  const closeT = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // v48a (3.97 - 3.99, points 6 / 7): the open menu group is remembered only during the session; every sign-in starts with Home
  const menuKey = () => `dkap-menu-${me?.id ?? 0}`;
  const saveMenu = (m: { all: boolean; last: string | null }) => { setMenu(m); try { sessionStorage.setItem(menuKey(), JSON.stringify(m)); } catch { /* memory only */ } };
  /** v48a points 6 - 8: sign-in, sign-out and session time-out start clean - Home, Home highlighted, menu groups closed,
   *  empty menu search, list filters dropped (Columns and saved views stay per user) */
  const freshStart = () => {
    clearSessionState();
    try { for (const k of Object.keys(localStorage)) if (k.startsWith('dkap.table.') || k.startsWith('dkap-menu-')) localStorage.removeItem(k); } catch { /* private window */ }
    setFind(''); setMenu({ all: false, last: null }); setBill(null);
    history.replaceState(null, '', location.pathname + '#home'); setPage('home');
  };
  const refresh = useCallback(() => api<Me>('/api/auth/me').then(setMe).catch(() => setMe(null)), []);
  useEffect(() => { setCurrentMe(me ?? null); }, [me]);   // v46i: ids only for Admin / Master Data
  // v44a: the user's colours (default green; the sign-in page is always green)
  useEffect(() => { document.documentElement.dataset.theme = (me?.theme ?? 'GREEN').toLowerCase(); }, [me]);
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
  useEffect(() => { if (me) try { const m = JSON.parse(sessionStorage.getItem(menuKey()) ?? 'null'); setMenu(m ?? { all: false, last: null }); } catch { /* ignore */ } }, [me?.id]);
  useEffect(() => {
    const out = () => { freshStart(); setMe(null); }, pw = () => setMe(m => m ? { ...m, mustChangePassword: true } : m);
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
  if (!me) return <><Login onDone={() => { freshStart(); refresh(); }} /><VersionLine a={about} /></>;
  if (me.mustChangePassword) return <ChangePassword forced onDone={refresh} />;

  const sup = has(me, 'SUPPLIER');
  const mine0 = PAGES.filter(p => p.id !== 'testmail' || about?.testMailbox).filter(p => !p.roles.length || has(me, ...p.roles)).map(p => p.id === 'home' && sup ? { ...p, group: 'Supplier' } : p);
  // v48l (row 65): a group page for each function group the user has a page in, placed where its first page was
  const mine: Page[] = []; const done = new Set<string>();
  for (const p of mine0) {
    const sg = subOf(p.id);
    if (sg && !done.has(sg.group)) {   // all groups of this menu, in their fixed order, where its first page was
      done.add(sg.group);
      for (const g of MENU_GROUPS[sg.group]) if (g.pages.some(id => mine0.some(x => x.id === id))) mine.push({ id: `mg:${sg.group}:${g.id}`, label: g.title, group: sg.group, roles: [] });
    }
    mine.push(p);
  }
  const cur = mine.find(p => p.id === page) ?? mine[0];
  const q = find.trim().toLowerCase();
  const inGroup = (id: string) => !id.startsWith('mg:') && !!subOf(id);
  const listed = q ? mine.filter(p => !p.id.startsWith('mg:') && (p.label.toLowerCase().includes(q) || p.group.toLowerCase().includes(q) || (subOf(p.id)?.g.title.toLowerCase().includes(q) ?? false)))
    : mine.filter(p => !inGroup(p.id));
  const curSub = subOf(cur.id);
  const curGroupPage = curSub ? `mg:${curSub.group}:${curSub.g.id}` : null;
  const groups = [...new Set(listed.map(p => p.group))];
  const go = (id: string) => { if (id === 'about') { setAboutOpen(true); return; } if (id !== page && isDirty()) { setLeaveTo(id); return; } location.hash = id; };
  // v46d (Mitesh 30-Nov): signing out clears the screen; the next person starts on Home (an e-mail link still opens its page)
  const signOut = async () => { await api('/api/auth/logout', {}).catch(() => {}); freshStart(); setMe(null); };
  const logout = async () => { if (isDirty()) { setLeaveTo('__logout'); return; } await signOut(); };
  const leave = async () => {
    const to = leaveTo; setLeaveTo(null); setDirty(false);
    if (to === '__logout') await signOut(); else if (to) location.hash = to;
  };

  const counts: Record<string, number> = { approvals: pending, ...vend };
  for (const [group, gs] of Object.entries(MENU_GROUPS)) for (const g of gs) counts[`mg:${group}:${g.id}`] = g.pages.reduce((n, id) => n + (counts[id] ?? 0), 0);
  const groupCount = (g: string) => mine.filter(p => p.group === g && !p.id.startsWith('mg:')).reduce((n, p) => n + (counts[p.id] ?? 0), 0);
  const folding = mine.length > 9;                     // roles with up to 9 pages keep every section open (v2.7e)
  // v46g point 5 (Mitesh 01-Dec, Mockup_Menu_Animation.gif): one group open at a time. menu.last: the group the user opened,
  // '' = the user closed them all, null = follow the page's group. Clicking the open group closes it.
  const openGroup = menu.last ?? cur.group;
  const isOpen = (g: string) => !g || !folding || !!q || g === openGroup;
  const toggle = (g: string) => saveMenu({ all: false, last: g === openGroup ? '' : g });


  const railItems = [...listed.filter(p => !p.group).map(p => ({ key: p.id, icon: PICON[p.id] ?? '•', label: p.label, on: p.id === cur.id, n: counts[p.id] ?? 0, go: () => go(p.id) })),
    ...groups.filter(Boolean).map(g => ({ key: `g:${g}`, icon: ICON[g] ?? '•', label: g, on: g === cur.group, n: groupCount(g), go: () => setOpenMenu(true) }))];
  // v47 (3.47 point 3): the colours are chosen in My account › Portal colours
  const setTheme = async (next: 'GREEN' | 'BLUE') => {
    document.documentElement.dataset.theme = next.toLowerCase(); setMe({ ...me, theme: next });
    await api('/api/auth/me/theme', { theme: next }, 'PUT').catch(() => {});
  };
  const shownRoles = me.readOnly ? me.grantedRoles ?? [] : me.roles;

  return <div className={`shell ${pinned ? 'pinned' : ''}`}>
    {leaveTo && <LeaveDialog onStay={() => setLeaveTo(null)} onLeave={leave} />}
    <header className="top"><div className="brand">
        <button className={`pin ${pinned ? 'on' : ''}`} aria-pressed={pinned} title={pinned ? 'Shrink the menu' : 'Keep the menu open'} onClick={() => setPin(!pinned)}>☰</button>
        <span className="plate"><img src="/brand/dorf-ketal.png" alt="Dorf Ketal" /></span>
        <span className="ptitle">{sup ? 'Supplier Portal' : 'AP Portal'}</span><EnvLabel a={about} /></div>
      <div className="who"><span title={[...new Set(shownRoles.map(r => roleName(r.role)))].join(', ') || 'No role yet'}><b>{me.fullName}</b></span>
        <button className="btn sm" onClick={logout}>Sign out</button></div></header>
    <nav className={`side ${openMenu && !pinned ? 'open' : ''}`} onMouseEnter={() => { clearTimeout(closeT.current); if (!pinned) setOpenMenu(true); }}
      onMouseLeave={() => { closeT.current = setTimeout(() => setOpenMenu(false), 200); }}>
      {!openMenu && <div className="mrail">{railItems.map(r => <button key={r.key} className={`ri ${r.on ? 'on' : ''}`} title={r.label} aria-label={r.label} onClick={r.go}>
        {r.icon}<span className="rl">{SHORT[r.label] ?? r.label}</span>{r.n > 0 && <span className="rc">{r.n}</span>}</button>)}</div>}
      <div className="menu">
      {mine.length > 9 && <div className="nsearch"><input aria-label="Search the menu" placeholder="🔎 Search the menu" value={find} onChange={e => setFind(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && listed[0]) { go(listed[0].id); setFind(''); } if (e.key === 'Escape') setFind(''); }} /></div>}
      {groups.map(g => { const open = isOpen(g); const n = groupCount(g);
        return <div key={g}>
          {g && (folding
            ? <button className={`grp fold ${g === cur.group ? 'cur' : ''} ${open ? 'open' : ''}`} aria-expanded={open} onClick={() => toggle(g)}>
                <span className="gico">{ICON[g] ?? '•'}</span>{g}{!open && n > 0 && <span className="tag PENDING" style={{ marginLeft: 'auto' }}>{n}</span>}<span className="chev" aria-hidden><IconChevronRight size={16} stroke={2} /></span></button>
            : <div className="grp"><span className="gico">{ICON[g] ?? '•'}</span>{g}</div>)}
          {(() => { const items = listed.filter(p => p.group === g).map(p => <button key={p.id} tabIndex={open ? 0 : -1} className={`nav ${p.id === cur.id || p.id === curGroupPage ? 'on' : ''} ${g ? '' : 'top-item'}`} onClick={() => { go(p.id); if (!pinned) setOpenMenu(false); }}>
              <span>{!g && <span className="gico">{PICON[p.id] ?? ''}</span>}{p.label}</span>{(counts[p.id] ?? 0) > 0 && <span className="tag PENDING">{counts[p.id]}</span>}</button>);
            // folding groups: the items slide open as tiles under the heading (v46g point 5)
            return g && folding ? <div className={`subs ${open ? 'open' : ''}`} aria-hidden={!open}><div className="subs-in">{items}</div></div> : items; })()}
        </div>; })}
      </div>
    </nav>
    <main id="main">
      {me.readOnly && <div className="ro-banner" role="note">Auditor access – view and download only. Buttons that change data are refused.</div>}
      <UpdateNote a={about} onClose={() => setAbout(x => x ? { ...x, showNote: false } : x)} />
      <OracleCopyBanner staff={me.userType === 'STAFF'} />
      {/* v48l (row 65): a page of a function group shows the way back to its group page */}
      {curSub && !cur.id.startsWith('mg:') && curGroupPage && mine.some(x => x.id === curGroupPage) && <div className="crumb"><button className="btn ghost sm" onClick={() => go(curGroupPage)}>← {curSub.group} › {curSub.g.title}</button></div>}
      {aboutOpen && <AboutModal a={about} onClose={() => setAboutOpen(false)} />}
      {cur.id === 'colours' && <Colours me={me} onChange={setTheme} />}
      {cur.id === 'arrc' && <ArReceipts me={me} />}
      {cur.id === 'arded' && <ArDeductions me={me} />}
      {cur.id === 'aralert' && <ArAlerts me={me} />}
      {cur.id === 'expmy' && <MyExpenses me={me} />}
      {cur.id === 'expappr' && <ExpApprovals me={me} />}
      {cur.id === 'exptravel' && <ExpTravel me={me} />}
      {cur.id === 'expadv' && <ExpAdvances me={me} />}
      {cur.id === 'expall' && <ExpAll me={me} />}
      {cur.id === 'expgst' && <ExpGst me={me} />}
      {cur.id === 'expemp' && <ExpEmployees me={me} />}
      {cur.id === 'arreg' && <ArRegister />}
      {cur.id === 'aradv' && <ArAdvances me={me} />}
      {cur.id === 'arctl' && <ArControl me={me} />}
      {cur.id === 'arreal' && <ArRealisation />}
      {cur.id === 'arstmt' && <ArStatements me={me} />}
      {cur.id === 'bg' && <BankGuarantees me={me} />}
      {cur.id === 'brsst' && <BrsStatements me={me} />}
      {cur.id === 'brsq' && <BrsQueue me={me} />}
      {cur.id === 'brsrules' && <BrsRules me={me} />}
      {cur.id === 'brsmonth' && <BrsMonthly me={me} />}
      {cur.id === 'brsscroll' && <BrsScrolls />}
      {cur.id === 'brsacct' && <BrsAccounts me={me} />}
      {cur.id === 'brsown' && <BrsOwners me={me} />}
      {cur.id === 'ageing' && <AgeingReport />}
      {cur.id === 'help' && <Help me={me} />}
      {cur.id === 'apsetup' && <ApprovalSetup />}
      {cur.id === 'preload' && <SupplierPreload meId={me.id} />}
      {cur.id === 'customs' && <CustomsMaster me={me} />}
      {cur.id === 'recon' && <Recon canExplain={!me.readOnly && me.roles.some(r => r.role === 'AP_MANAGER' || r.role === 'ADMIN')} />}
      {cur.id === 'advage' && <AdvanceAgeing me={me} />}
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
      {cur.id === 'vpos' && <SupplierPos />}
      {cur.id === 'vinv' && <MyInvoices go={go} />}
      {cur.id === 'inbox' && <Bills key="inbox" me={me} scope="approvals" />}
      {cur.id === 'done' && <Bills key="done" me={me} scope="approved" />}
      {cur.id === 'apq' && <Bills key="apq" me={me} scope="ap" />}
      {cur.id === 'aisvc' && <AiService />}
      {cur.id === 'testmail' && <TestMailbox />}
      {cur.id === 'allinv' && <Bills key="all" me={me} scope="all" />}
      {cur.id === 'account' && <ChangePassword onDone={() => {}} />}
      {cur.id === 'myroles' && <><h1>My roles</h1><p className="sub">{me.fullName} · {me.loginId}</p>
        {shownRoles.length ? <table className="tbl"><thead><tr><th>Role</th><th>Operating unit</th></tr></thead><tbody>
          {shownRoles.map((r: any, i: number) => <tr key={i}><td>{roleName(r.role)}</td><td>{r.orgId ? OU_NAMES[String(r.orgId)] ?? r.orgId : 'All units'}</td></tr>)}</tbody></table>
          : <div className="msg info">No role yet. Ask AP Finance to request one for you.</div>}</>}
      {cur.id === 'vpay' && <SupplierPayments />}
      {cur.id === 'vadv' && <SupplierAdvances />}
      {cur.id === 'vdocs' && <CompanyDocuments />}
      {/* v47h (3.75 point 1): the page a bill was opened from stays behind it (hidden) - Back returns to the same tab, filters and scroll */}
      {bill && <BillById id={bill} me={me} from={cur.label} back={closeBill} />}
      <div hidden={!!bill}>
        {/* v48d1 (Decision Log 4.26, Mitesh 14-Dec 21:23): the Indexer queue stays behind an opened bill like every other list (v48d opened the bill below it) */}
        {cur.id === 'indexq' && <IndexerQueue openBill={has(me, 'AP_FINANCE', 'CFO', 'AP_MANAGER') ? openBill : undefined} />}
        {cur.id === 'gstr2b' && <Gstr2b me={me} openBill={openBill} />}
        {cur.id === 'mywork' && <MyWork me={me} go={go} openBill={openBill} />}
        {cur.id === 'askme' && <QuestionsToMe open={openBill} />}
        {cur.id === 'acctq' && <AccountingPending open={openBill} />}
        {cur.id === 'agr' && <Agreements me={me} openBill={openBill} />}
        {cur.id === 'agrchase' && <AgreementChase me={me} openBill={openBill} />}
        {cur.id === 'dtax' && <DirectTax me={me} open={openBill} />}
        {cur.id === 'docexp' && <DocExpiry me={me} />}
        {cur.id === 'ld' && <LdMemos me={me} open={openBill} />}
        {cur.id === 'advmine' && <MyAdvances go={go} open={openBill} />}
        {cur.id === 'advled' && <AdvanceLedger open={openBill} />}
        {cur.id === 'advreq' && <AdvanceRequests open={openBill} />}</div>
      {cur.id === 'ooo' && <OutOfOffice me={me} />}
      {cur.id === 'advnew' && <NewAdvance done={() => go('advmine')} />}
      {cur.id === 'recur' && <Recurring key="recur" me={me} />}
      {cur.id === 'msme' && <Bills key="msme" me={me} scope="all" kind="NONPO" msme title={['MSME 45-day tracking', 'Micro and small enterprise bills: pay within 45 days of the invoice date (Sec 43B(h), D22; Tax team to confirm the basis). Filter "MSME not yet paid" for the open ones, earliest due first.']} />}
      {cur.id === 'prov' && <Provision me={me} />}
      {cur.id === 'polook' && <PurchaseOrders me={me} />}
      {cur.id === 'ersun' && <ErsUnclaimed />}
      {cur.id === 'm:doc_checklist' && <DocChecklist key={cur.id} me={me} />}
      {cur.id === 'm:setting' && <SettingsPage key="settings" me={me} />}
      {cur.id === 'slas' && <SettingsPage key="slas" me={me} only="work_sla" />}
      {cur.id === 'brsact' && <SettingsPage key="brsact" me={me} only="brs_activities" />}
      {cur.id === 'arsalesinv' && <ArSalesInvoices me={me} />}
      {cur.id.startsWith('mg:') && curSub && <MenuGroupPage key={cur.id} crumb={curSub.group} title={curSub.g.title} desc={curSub.g.desc} go={go}
        tiles={curSub.g.pages.map(id => mine.find(x => x.id === id)).filter((x): x is Page => !!x).map(x => ({ id: x.id, label: x.label, desc: TILE_DESC[x.id] }))} />}
      {cur.id.startsWith('m:') && cur.id !== 'm:doc_checklist' && cur.id !== 'm:setting' && <Masters key={cur.id} me={me} entity={cur.id.slice(2)} />}
    </main>
    {/* v48d (4.18 point 2, Mitesh 12-Dec 21:03 "it should have about under My Account"): no version line in the menu; version and build time are in My account › About the portal */}
  </div>;
}

function Home({ me, pending, go }: { me: Me; pending: number; go: (id: string) => void }) {
  const admin = has(me, 'AP_FINANCE', 'ADMIN');
  // v47i (3.78 point 7): Sending to Oracle card for AP
  const [snd, setSnd] = useState<any>(null);
  useEffect(() => { if (has(me, 'AP_FINANCE', 'AP_MANAGER', 'ADMIN')) api('/api/home/oracle-sending').then(setSnd).catch(() => setSnd(null)); }, [me]);
  const bills = (status: string) => { try { sessionStorage.setItem('dkap.bills.status', status); } catch { /* private mode */ } go('allinv'); };
  const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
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
      {snd && <div className="tile sendcard" onClick={() => bills('POSTING')} title="Bills being sent to Oracle">
        <span className="small">Sending to Oracle</span><b>{snd.queued + snd.running}</b>
        <div className="small">{snd.queued} queued{snd.queued && snd.nextBatchAt ? ` · next batch ${hhmm(snd.nextBatchAt)}` : ''} · {snd.running} importing</div>
        <div className="small"><a onClick={e => { e.stopPropagation(); bills('ORACLE_ERROR'); }} className={snd.errors ? 'bad' : ''}>{snd.errors} Oracle error{snd.errors === 1 ? '' : 's'}</a>
          {' · '}<a onClick={e => { e.stopPropagation(); bills('IN_ORACLE'); }}>{snd.today} in Oracle today</a></div>
        {snd.units.length > 1 && <div className="small hint">{snd.units.map((u: any) => `${u.ou} ${u.queued + u.running}`).join(' · ')}</div>}</div>}
      <div className="tile" onClick={() => go('m:employee')}><span className="small">Employee master</span><b>→</b></div>
      {has(me, 'ADMIN') && <div className="tile" onClick={() => go('audit')}><span className="small">Audit trail</span><b>→</b></div>}
    </div> : has(me, 'SUPPLIER') ? <div className="tiles"><div className="tile" onClick={() => go('registration')}><span className="small">My registration</span><b>→</b></div></div>
      : has(me, 'APPROVER', 'REQUESTER') ? <div className="tiles"><div className="tile" onClick={() => go('inbox')}><span className="small">My approvals</span><b>→</b></div></div>
      : <div className="msg info">{me.roles.length ? 'Your pages will appear here as the next releases go live.' : 'Your account has no role yet. Ask AP Finance to request one for you.'}</div>}
  </>;
}
