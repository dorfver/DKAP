// v48e (Decision Log 4.32, Mitesh 15-Dec 13:14): who owns which master / setting change.
// AP Admin changes and approves the business rules (settings, My work SLAs, Work owners, Stores contacts with QC, Department HOD,
// cost centre HOD, OU and location master); IT Admin (role ADMIN) keeps the IT settings. AP Finance keeps its day-to-day masters.

/** IT settings: Oracle connection and jobs, AI reading service, mail intake, sign-in and password rules. */
export const IT_SETTINGS = /^(oracle_(?!open_prepay_minutes$)|ai_|mail_intake$|mail_allow_to$|mail_test_mailbox$|password_|login_max_attempts$|lock_minutes$|idle_minutes$|otp_|setpw_link_hours$|inactive_disable_days$|kyc_provider$|portal_display$|sanction_download_hour$)/;
export const settingRole = (key: string) => IT_SETTINGS.test(key) ? 'ADMIN' : 'AP_ADMIN';
/** Masters changed and approved by AP Admin. */
export const AP_ADMIN_MASTERS = ['work_owner', 'stores_contact', 'department_hod', 'cost_centre_hod', 'ou_location'];
/** Role that approves a change request of this table / key. */
export function approverRole(table: string, key?: string | null): string {
  if (table === 'setting') return key === 'one_time_vendor' ? 'AVP_FINANCE' : key ? settingRole(key) : 'AP_ADMIN';
  if (table.startsWith('ar_')) return 'AR_HEAD';   // v48g AR masters: AR Head / AR approver
  return AP_ADMIN_MASTERS.includes(table) ? 'AP_ADMIN' : 'AP_FINANCE';
}
export const ROLE_WORDS: Record<string, string> = { AP_FINANCE: 'AP Finance user', AP_ADMIN: 'AP Admin', ADMIN: 'Admin', AR_HEAD: 'AR Head', AR_APPROVER: 'AR approver', AR_TEAM: 'AR team', EXP_ADMIN: 'Expense masters (Finance)', GST_TAX: 'Tax team' };
