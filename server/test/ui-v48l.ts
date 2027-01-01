// v48l (tracker rows 63 - 65): the v48k browser check, plus the grouped menus, group pages, BRS Activities page, Invoice Sales
// Persons, AR sales person rules, master View = form, receipt method Change. Kept from v48k:
// v48k (review P5 and Mitesh 30-Dec 17:57 "focus on each and every page - pops, lov, linkage, oracle linkage"): browser check before
// delivery. Opens EVERY menu page (all staff roles, all masters) in headless Chrome and fails on: a page error, an empty page, a browser
// box (prompt / confirm / alert), an overlay form, a plain drop-down on the pages changed in v48k, or an /api call refused (403) or failing
// (500) - a refused call is a page reading data its own users may not read (e.g. BRS owners read /api/dk-people as AP Admin). Then it
// opens the forms changed in v48k and screenshots every page and form for the visual check against the portal standard.
// Run (test database, built web):  cd web && npm run build && cd ../server &&
//   DATABASE_URL=... WEB_DIR=../web/dist CHROME=/usr/bin/google-chrome SHOT=/tmp/shots npx tsx test/ui-v48l.ts
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { refreshLov } from '../src/lib/oracleSync.js';
import { freshApp, makeUser, signIn } from './helpers.js';

const ROLES = ['REQUESTER', 'APPROVER', 'AP_FINANCE', 'MASTER_DATA', 'INDEXER', 'CFO', 'DIRECT_TAX', 'AP_MANAGER', 'AVP_FINANCE', 'GST_TAX', 'ADMIN', 'AP_ADMIN',
  'EXIM_TEAM', 'BRS_PREPARER', 'BRS_REVIEWER', 'AR_TEAM', 'AR_APPROVER', 'AR_HEAD', 'SALES_HOD', 'SUPPLY_CHAIN', 'EXP_ADMIN', 'TRAVEL_DESK', 'EMPLOYEE'];
const PORT = Number(process.env.SMOKE_PORT ?? 8098);
const SHOT = process.env.SHOT ?? '';
const V146: Record<string, Record<string, unknown>[]> = {
  bank_acct_v: [{ bank_account_id: 63011, bank_account_name: 'Kotak CC', bank_account_num: '8411794945', currency_code: 'INR', bank_id: 1, bank_branch_id: 965919,
    bank_name: 'KOTAK MAHINDRA BANK', bank_branch_name: 'MUMBAI-ANDHERI EAST', bank_acct_use_id: 1, org_id: 722, ap_use_flag: 'Y', ar_use_flag: 'Y' },
    { bank_account_id: 99001, bank_account_name: 'HDFC USD', bank_account_num: '50200099001234', currency_code: 'USD', bank_id: 2, bank_branch_id: 88,
      bank_name: 'HDFC BANK', bank_branch_name: 'FORT', bank_acct_use_id: 3, org_id: 1193, ap_use_flag: 'N', ar_use_flag: 'Y' }],
  ar_rcpt_method_v: [{ org_id: 722, bank_account_id: 63011, bank_account_num: '8411794945', currency_code: 'INR', receipt_method_id: 3001, method_name: 'KOTAK RECEIPT', primary_flag: 'Y', receipts_12m: 40 },
    { org_id: 722, bank_account_id: 63011, bank_account_num: '8411794945', currency_code: 'INR', receipt_method_id: 3002, method_name: 'KOTAK NEFT', primary_flag: 'N', receipts_12m: 5 }],
  salesrep_v: [{ salesrep_id: 1, org_id: 722, salesrep_name: 'R SHARMA', salesrep_number: '100', status: 'A', end_date_active: null, salesrep_email: null, employee_number: 'E5501', employee_name: 'Rohit Sharma', employee_email: null }],
  ar_limit_v: [{ user_name: 'ANITAP', user_email: 'smoke@dorfketal.com', employee_number: 'E0001', employee_name: 'Smoke User', document_type: 'ADJ', currency_code: 'INR', amount_from: -50000, amount_to: 50000 }],
  ar_trx_v: [{ receivables_trx_id: 13005, org_id: 722, name: 'Bank Charges - Taloja', type: 'MISCCASH', account: '11.632106.9951.1201.205.101.00.0000.000', code_combination_id: 1001 },
    { receivables_trx_id: 74045, org_id: 722, name: 'KPI deduction', type: 'ADJUST', account: '11.624320.9951.1201.101.101.00.0000.000', code_combination_id: 1002 }],
  ap_terms: [],
  // v48l views v1.47 V84 and the outstanding view (synthetic)
  ar_inv_attr_v: [{ customer_trx_id: 7001, org_id: 722, trx_number: 'TAL/7001', customer_number: '7996', trx_type: 'DOM INVOICE', bill_to_site: 'PANIPAT REFINERY', bill_to_city: 'Panipat',
    ship_to_site: null, ship_to_city: null, item_descriptions: 'ANTIFOAM 200', warehouse_codes: '722' }],
  ar_outstanding_v: [{ org_id: 722, party_name: 'TEST REFINERY LTD', location: 'Panipat', item_description: 'ANTIFOAM 200', trx_number: 'TAL/7001', trx_date: '2026-12-01', due_date: '2026-12-31',
    customer_po: null, commercial_invoice: null, invoice_currency_code: 'INR', amount_due_original: 1000, amount_due_remaining: 1000, salesrep_name: null, customer_trx_id: 7001 }],
};
setOracleSource({
  async select(sql: string) { for (const [k, v] of Object.entries(V146)) if (sql.includes(k)) return v; return []; },
  async call() { throw new Error('no Oracle writes in the browser check'); },
});

async function main() {
  const app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json)`, [ou]);
  const uid = await makeUser('smoke@dorfketal.com', ROLES);
  await pool.query(`INSERT INTO employee(code, name, unit, location, department, status, email, mobile, grade_code) VALUES
    ('E0001','Smoke User','Taloja','Taloja','Finance','ACTIVE','smoke@dorfketal.com','9820000001','L2A'),
    ('E5501','Rohit Sharma','Taloja','Taloja','Sales','ACTIVE','rohit.sharma@dorfketal.com','9820011111','L3A'),
    ('E7101','Neha Joshi','Dadra','Dadra','Finance','ACTIVE','neha.joshi@dorfketal.com','9820022222','L4B')`);
  await pool.query(`UPDATE app_user SET full_name='Smoke User', employee_code='E0001' WHERE id=$1`, [uid]);
  const other = await makeUser('second.admin@dorfketal.com', ['ADMIN']);
  await pool.query(`INSERT INTO exp_login_batch(codes, requested_by) VALUES ('["E5501","E7101"]', $1)`, [other]);
  await refreshLov();
  const cookie = await signIn(app, 'smoke@dorfketal.com');
  await app.listen({ port: PORT, host: '127.0.0.1' });
  if (SHOT) mkdirSync(SHOT, { recursive: true });

  const appSrc = readFileSync(join(process.cwd(), '../web/src/App.tsx'), 'utf8');
  const mSrc = readFileSync(join(process.cwd(), '../web/src/pages/Masters.tsx'), 'utf8');
  const ids = [...appSrc.matchAll(/\{ id: '([a-z0-9:_]+)', label:/g)].map(m => m[1])
    .filter(i => !['vupload', 'vpos', 'vinv', 'vpay', 'vadv', 'vdocs', 'registration'].includes(i));   // supplier-only pages
  const masters = [...mSrc.matchAll(/\{ entity: '([a-z0-9_]+)'/g)].map(m => 'm:' + m[1]).filter(i => !['m:agreement', 'm:agreement_rate', 'm:department_hod'].includes(i));
  const groups = [...appSrc.matchAll(/\{ id: '([a-z]+)', title: '[^']+', desc:/g)].map(m => m[1]);
  const masterGroups = ['org', 'ap', 'tax', 'ar', 'brs', 'exp', 'set'].map(g => `mg:Masters:${g}`); const adminGroups = ['users', 'oracle', 'tools'].map(g => `mg:Administration:${g}`);
  if (groups.length !== 10) console.log(`note: ${groups.length} menu groups found in App.tsx`);
  const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  await ctx.addCookies([{ name: 'dkap_sid', value: cookie.split('=')[1], domain: '127.0.0.1', path: '/' }]);
  // record browser boxes instead of showing them
  await ctx.addInitScript(() => { const w = window as any; w.__boxes = []; for (const k of ['prompt', 'confirm', 'alert']) w[k] = (m: string) => { w.__boxes.push(`${k}: ${m}`); return null; }; });
  const page = await ctx.newPage();
  const bad: string[] = []; let where = '';
  page.on('pageerror', e => bad.push(`${where}: page error ${e.message}`));
  page.on('response', r => { const u = r.url(); if (u.includes('/api/') && [403, 500].includes(r.status())) bad.push(`${where}: ${r.status()} ${new URL(u).pathname}`); });
  const shot = async (name: string) => { if (SHOT) await page.screenshot({ path: `${SHOT}/${name.replace(/[^a-z0-9_-]+/gi, '_')}.png`, fullPage: true }); };
  const check = async (label: string, opts: { selects?: boolean } = {}) => {
    await page.waitForTimeout(1100);
    const text = (await page.locator('#main').innerText().catch(() => '')).trim();
    if (!text) bad.push(`${label}: empty page`);
    const boxes = await page.evaluate(() => (window as any).__boxes.splice(0));
    for (const b of boxes) bad.push(`${label}: browser box ${b}`);
    // About the portal stays a window over the page by decision (3.47); any other overlay is a fault
    if (await page.locator('.modal-back, .modal-bg:not([aria-label="About the portal"])').count()) bad.push(`${label}: overlay form on the page`);
    if (opts.selects && await page.locator('#main select').count()) bad.push(`${label}: plain drop-down`);
  };
  const closeAbout = async () => { for (const c of await page.locator('[aria-label="About the portal"] button[aria-label="Close"]').all()) await c.click().catch(() => {}); };
  // a form with typed values asks before leaving (Dirty guard, allowed): leave without saving, then go on
  const leave = async () => { const l = page.locator('.overlay[aria-labelledby="leave-t"] button').filter({ hasText: /leave/ }); if (await l.count()) { await l.first().click(); await page.waitForTimeout(300); } };
  const go = async (id: string) => { await closeAbout(); where = id; await page.goto(`http://127.0.0.1:${PORT}/#${id}`); await page.waitForTimeout(300); await leave(); await closeAbout(); };
  // the "what is new" note
  await go('home'); await page.waitForTimeout(1500); for (const b of await page.locator('[aria-label="About the portal"] button').all()) await b.click().catch(() => {});
  const V48K_PAGES = /^(brs|ar|bg|exp|help|ageing|m:|mg:|users|mywork|settings)/;
  for (const id of [...ids, ...masters, ...masterGroups, ...adminGroups]) { await go(id); await check(id, { selects: V48K_PAGES.test(id) }); await shot(id); await closeAbout(); }

  // ---------------------------------------------------------------- forms changed in v48k
  const click = async (name: string | RegExp, label: string) => {
    const b = page.getByRole('button', { name, exact: typeof name === 'string' }).first();
    if (!(await b.count())) { bad.push(`${label}: button "${name}" not found`); return false; }
    await b.click(); await page.waitForTimeout(900); return true;
  };
  const inPage = async (label: string) => { if (!(await page.locator('#main .inpage').count())) bad.push(`${label}: form did not open in the page (← Back)`); };
  // masters: Add form of every master (in the page, lists not typed ids)
  for (const m of masters.filter(x => !['m:setting', 'm:ar_approval_limit', 'm:doc_checklist'].includes(x))) {
    await go(m); await page.waitForTimeout(900);
    if (await click('Add', `${m} Add`)) { await inPage(`${m} Add`); await check(`${m} Add`, { selects: true }); await shot(`${m}__add`); }
  }
  // Masters › View of a row (in the page)
  await go('m:employee'); await page.waitForTimeout(1000);
  if (await click('View', 'employee View')) { await inPage('employee View'); await shot('m_employee__view'); }
  // BRS forms
  for (const [id, btn] of [['brsacct', 'Add account'], ['brsrules', 'New rule'], ['brsown', 'Set owners']] as const) {
    await go(id); await page.waitForTimeout(1000);
    if (await click(btn, `${id} ${btn}`)) { await inPage(`${id} ${btn}`); await check(`${id} ${btn}`, { selects: true }); await shot(`${id}__form`); }
  }
  // the Oracle bank account list fills bank / branch / number
  await go('brsacct'); await page.waitForTimeout(900);
  if (await click('Add account', 'brs account Oracle pick')) {
    const box = page.locator('.inpage .lov input').first(); await box.click(); await box.fill('HDFC'); await page.waitForTimeout(500); await page.keyboard.press('Enter'); await page.waitForTimeout(500);
    const vals = await page.locator('.inpage input.ro').evaluateAll(es => es.map(e => (e as HTMLInputElement).value));
    if (!vals.includes('HDFC BANK') || !vals.includes('50200099001234')) bad.push(`brs account: Oracle pick did not fill bank / number (${vals.join(' | ')})`);
    await shot('brsaccounts__oracle_pick');
  }
  // Settings: BRS activities and advance terms (Oracle lists, not typed)
  for (const [key, title] of [['advance_terms_pct', 'Advance % of PO payment terms']]) {
    await go('home'); await go('m:setting'); await page.waitForTimeout(1200);   // (same hash would keep the open form)
    const row = page.locator('tr').filter({ has: page.getByText(title, { exact: true }) }).last();
    if (!(await row.count())) { bad.push(`settings ${key}: row not found`); continue; }
    const ch = row.getByRole('button', { name: 'Change' });
    if (!(await ch.count())) { bad.push(`settings ${key}: Change not found in row: ${(await row.innerText()).slice(0, 300).replace(/\s+/g, ' ')}`); continue; }
    await ch.first().click(); await page.waitForTimeout(1000); await inPage(`settings ${key}`); await check(`settings ${key}`); await shot(`settings__${key}`);
  }
  // Users › Add user (user ID and mobile from the employee master)
  await go('users'); await page.waitForTimeout(1200);
  if (await click('Add user', 'users Add user')) {
    const box = page.locator('.inpage .lov input').first(); await box.click(); await box.fill('Neha'); await page.waitForTimeout(500); await page.keyboard.press('Enter'); await page.waitForTimeout(500);
    const vals = await page.locator('.inpage input.ro').evaluateAll(es => es.map(e => (e as HTMLInputElement).value));
    if (!vals.includes('neha.joshi@dorfketal.com') || !vals.includes('9820022222')) bad.push(`users Add user: e-mail / mobile not filled from the employee master (${vals.join(' | ')})`);
    await shot('users__add');
  }
  // Expenses › sign-in batch opens as a list
  await go('expemp'); await page.waitForTimeout(1500);
  const b = page.getByText('Open to check and approve').first();
  if (await b.count()) { await b.click(); await page.waitForTimeout(1200);
    const t = await page.locator('#main').innerText();
    if (!/Batch #/.test(t) || !/Rohit Sharma/.test(t) || !/On approval/.test(t)) bad.push('sign-in batch: list not shown');
    await shot('expemp__batch');
    await click('Reject', 'batch reject'); if (!(await page.locator('.reasonbox').count())) bad.push('sign-in batch: Reject did not open the reason box on the page');
    await shot('expemp__batch_reject');
  } else bad.push('sign-in batch: pending batch not listed');

  // ---------------------------------------------------------------- v48l
  // menus: Masters and Administration show their function groups, not every page
  await go('home'); await page.waitForTimeout(800);
  await page.hover('.side').catch(() => {}); await page.waitForTimeout(300);
  const grpBtn = page.locator('.side .grp.fold').filter({ hasText: 'Masters' }).first();
  if (await grpBtn.count()) { await grpBtn.click(); await page.waitForTimeout(500);
    const items = await page.locator('.side .subs.open .nav').evaluateAll(es => es.map(e => (e.textContent ?? '').trim()));
    const want = ['Organisation & People', 'AP Bills & Approvals', 'Tax & Compliance', 'AR Receipts', 'Bank Reconciliation', 'Employee Expenses', 'Settings'];
    if (items.join('|') !== want.join('|')) bad.push(`menu Masters shows: ${items.join(', ')}`);
    await shot('v48l_menu_masters');
  } else bad.push('menu: Masters group not found');
  // a group page shows its pages as tiles; a tile opens the page with the way back to the group
  await page.mouse.move(1300, 700); await page.waitForTimeout(600);
  await go('mg:Masters:ar'); await page.waitForTimeout(900);
  const tiles = await page.locator('#main .tile .tile-t').evaluateAll(es => es.map(e => e.textContent));
  if (tiles.length !== 8 || !tiles.includes('AR Sales Person Rules')) bad.push(`group AR Receipts tiles: ${tiles.join(', ')}`);
  await page.locator('#main .tile').filter({ hasText: 'AR Receipt Methods' }).first().click(); await page.waitForTimeout(900);
  if (!(await page.getByRole('button', { name: '← Masters › AR Receipts' }).count())) bad.push('AR Receipt Methods: no way back to the group page');
  await shot('v48l_ar_receipt_methods');
  // menu search still finds a master by name
  await page.hover('.side').catch(() => {}); await page.locator('.side .nsearch input').fill('mileage'); await page.waitForTimeout(300);
  if (!(await page.locator('.side .nav').filter({ hasText: 'Expense Mileage Rates' }).count())) bad.push('menu search: "mileage" does not find Expense Mileage Rates');
  await page.locator('.side .nsearch input').fill(''); await page.mouse.move(1300, 700); await page.waitForTimeout(600);
  // master View = the same form, read-only; receipt method Change shows account / unit and the method list
  await go('m:ar_receipt_method'); await page.waitForTimeout(1000);
  if (await click('View', 'receipt method View')) {
    await inPage('receipt method View');
    const labels = await page.locator('.inpage label').evaluateAll(es => es.map(e => (e.textContent ?? '').trim()));
    if (!labels.some(l => l.startsWith('Bank account')) || !labels.some(l => l.startsWith('Oracle receipt method'))) bad.push(`receipt method View fields: ${labels.join(' | ')}`);
    await shot('v48l_receipt_method_view');
    if (await click('Change', 'receipt method Change')) {
      const dis = await page.locator('.inpage .lov input').evaluateAll(es => es.map(e => (e as HTMLInputElement).disabled));
      if (dis.length < 3 || dis[2] !== false) bad.push(`receipt method Change: method list disabled (${dis.join(',')})`);
      await shot('v48l_receipt_method_change');
    }
  } else bad.push('receipt method: no row to view (Oracle sync)');
  // BRS Activities: own page, no receipt method section
  await go('brsact'); await page.waitForTimeout(1200);
  const bt = await page.locator('#main').innerText();
  if (!/BRS Activities/.test(bt)) bad.push('brsact: title missing');
  const chA = page.getByRole('button', { name: 'Change' }).first();
  if (await chA.count()) { await chA.click(); await page.waitForTimeout(900); if (/Receipt method per bank account/.test(await page.locator('#main').innerText())) bad.push('brsact: receipt method section still shown'); await shot('v48l_brsact_change'); }
  else bad.push('brsact: Change not found');
  // bank account form: no Phase
  await go('brsacct'); await page.waitForTimeout(900);
  if (await click('Add account', 'brs account v48l')) { if (await page.locator('.inpage label').filter({ hasText: /^Phase$/ }).count()) bad.push('bank account form: Phase still there'); await shot('v48l_brsacct_form'); }
  // AR sales person rules: Excel load card; Invoice Sales Persons: list and confirm form in the page
  await go('m:ar_sales_rule'); await page.waitForTimeout(1000);
  if (!/Load the rules from Excel/.test(await page.locator('#main').innerText())) bad.push('AR Sales Person Rules: Excel load card missing');
  await shot('v48l_sales_rules');
  await go('arsalesinv'); await page.waitForTimeout(1500);
  const rowSel = page.locator('#main table tbody tr').filter({ hasText: 'TAL/7001' }).first();
  if (await rowSel.count()) { await rowSel.click(); await page.waitForTimeout(900); await inPage('Invoice Sales Persons confirm'); await check('arsalesinv confirm', { selects: true }); await shot('v48l_salesinv_confirm'); }
  else bad.push(`Invoice Sales Persons: invoice not listed (${(await page.locator('#main').innerText()).slice(0, 200)})`);
  // header: name only; menu icons for every group
  await go('home'); await page.waitForTimeout(800);
  const who = (await page.locator('.top .who span').first().innerText()).trim();
  if (who !== 'Smoke User') bad.push(`header shows "${who}" (name only expected)`);
  const dots = await page.locator('.side .gico').evaluateAll(es => es.filter(e => (e.textContent ?? '').trim() === '•').length);
  if (dots) bad.push(`menu: ${dots} group(s) without an icon`);
  await leave(); await page.hover('.side').catch(() => {}); await page.waitForTimeout(400); await shot('menu');

  await browser.close(); await app.close(); await pool.end();
  console.log(`UI v48l: ${ids.length} menu pages + ${masters.length} masters + forms; ${bad.length ? `${bad.length} problem(s)` : 'no problems'}`);
  for (const f of bad) console.log('  FAIL ' + f);
  process.exit(bad.length ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(2); });
