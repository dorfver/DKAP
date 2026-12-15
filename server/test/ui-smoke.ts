// v47h (Decision Log 3.75 point 3): browser check run before each release. The server tests do not draw the screens, so a screen
// that breaks in the browser (v47g: blank invoice screen) was not caught. This opens every menu page as a Dorf Ketal user with every
// staff role, plus an Indexer queue item (the invoice screen), in headless Chrome, and fails on any page error or an empty page.
// Run (test database, built web):  cd web && npm run build && cd ../server &&
//   DATABASE_URL=... WEB_DIR=../web/dist CHROME=/usr/bin/google-chrome npx tsx test/ui-smoke.ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { pool } from '../src/db.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { freshApp, makeUser, signIn } from './helpers.js';
import { readFile as readCustoms, setCustomsReader, storeFile } from '../src/lib/customs.js';

// v48: one PO with three approved revisions, so the PO page and its Revisions tab are drawn too
const recent = new Date(Date.now() - 20 * 86400_000).toISOString().slice(0, 10);
const PO = { po_header_id: 777, org_id: 722, po_number: '11599999', revision_num: 2, po_date: recent, approved_date: recent, authorization_status: 'APPROVED', closed_code: 'OPEN',
  vendor_id: 5119000, vendor_name: 'SMOKE TEST PVT LTD', line_num: 1, shipment_num: 1, line_location_id: 1, quantity: 10, unit_price: 5, item_description: 'Smoke item', currency_code: 'INR' };
setOracleSource({
  async select(sql: string) {
    if (/po_hdr_v/.test(sql)) return [PO];
    if (/xxdk_ap_portal_po_v\b/.test(sql)) return [PO];
    if (/po_rev_hdr_v/.test(sql)) return [0, 1, 2].map(n => ({ org_id: 722, po_header_id: 777, revision_num: n, approved_date: recent, revised_date: n ? recent : null, terms_name: n > 1 ? '45 days' : '30 days' }));
    if (/po_rev_line_v/.test(sql)) return [{ po_line_id: 1, revision_num: 0, line_num: 1, item_description: 'Smoke item', unit_meas_lookup_code: 'KG', unit_price: 5, quantity: 10, cancel_flag: 'N' }];
    if (/po_rev_ship_v/.test(sql)) return [{ line_location_id: 1, po_line_id: 1, revision_num: 0, shipment_num: 1, quantity: 10, cancel_flag: 'N' },
      { line_location_id: 1, po_line_id: 1, revision_num: 1, shipment_num: 1, quantity: 12, cancel_flag: 'N' }];
    return [];
  },
  async call() { throw new Error('no Oracle in the smoke run'); },
});
const ROLES = ['REQUESTER', 'APPROVER', 'AP_FINANCE', 'MASTER_DATA', 'INDEXER', 'CFO', 'DIRECT_TAX', 'AP_MANAGER', 'AVP_FINANCE', 'GST_TAX', 'ADMIN', 'AP_ADMIN'];
const PORT = Number(process.env.SMOKE_PORT ?? 8099);

async function main() {
  const app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json)`, [ou]);
  const uid = await makeUser('smoke@dorfketal.com', ROLES);
  // one supplier and one e-mailed invoice in the Indexer queue, linked to it (opens the invoice screen)
  const caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE','SMOKE TEST PVT LTD','smoke@example.com','{722}','PURCHASE & PAYMENT','x','x',$1,5119000,'49900','ZZZSM4747K') RETURNING id`, [uid])).rows[0].id);
  await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered','27ZZZSM4747K1Z5','27','THANE')`, [caseId]);
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
  const rd = Number((await pool.query(`INSERT INTO doc_reading(purpose, owner_id, file_name, mime, size_bytes, sha256, content, status, result)
     VALUES ('INVOICE',$1,'smoke.pdf','application/pdf',$2,'smoke',$3,'DONE',$4) RETURNING id`,
    [uid, pdf.length, pdf, JSON.stringify({ seller_gstin: '27ZZZSM4747K1Z5', invoice_number: 'SMOKE/1', invoice_date: '2026-11-10', taxable_total: 1000, invoice_total: 1180 })])).rows[0].id);
  await pool.query(`INSERT INTO index_item(ref, reading_id, source, mail_from, status, created_by, case_id) VALUES ('EMSMOKE01',$1,'EMAIL','bills@example.com','TO_INDEX',$2,$3)`, [rd, uid, caseId]);
  // v48b: two customs copies (real reader output) and a clearing bill quoting a container of the BOE, in AP review
  setCustomsReader(async (b: Buffer) => ({ ok: true, doc: JSON.parse(b.toString('utf8').slice(9)), reader: 'smoke reader' }));
  for (const n of ['303769310082026INAJM6BE1110920261324', '904553827112026INNSA1SB22281120261057']) {
    const doc = readFileSync(join(process.cwd(), 'test/fixtures/customs', `${n}.json`), 'utf8');
    const f = await storeFile(pool, { name: `${n}.pdf`, bytes: Buffer.from('%PDF-1.4 ' + doc), source: 'UPLOAD' }); await readCustoms(pool, f.id);
  }
  const tal = Number((await pool.query(`SELECT id FROM ou_location WHERE org_id=722 AND inv_org_id=726`)).rows[0].id);
  const gsite = Number((await pool.query(`SELECT id FROM supplier_site WHERE case_id=$1`, [caseId])).rows[0].id);
  const cha = Number((await pool.query(`INSERT INTO invoice(case_id, submitted_by, kind, doc_type, invoice_num, invoice_date, sup_gst_site_id, ou_location_id, org_id, taxable_total, gst_total, invoice_total, status, portal_ref)
     VALUES ($1,$2,'NONPO','Tax Invoice','CHA/SMOKE/1','2026-09-20',$3,$4,722,1000,0,1000,'AP_REVIEW','DKAP/26-27/999001') RETURNING id`, [caseId, uid, gsite, tal])).rows[0].id);
  await pool.query(`INSERT INTO invoice_line(invoice_id, line_no, description, hsn_sac, qty, rate, taxable, gst_type, gst_rate, gst_amount, container_no) VALUES ($1,1,'Clearing charges','996713',1,1000,1000,'NONE',0,0,'EGSU2147682')`, [cha]);
  const cookie = await signIn(app, 'smoke@dorfketal.com');
  await app.listen({ port: PORT, host: '127.0.0.1' });

  const ids = [...readFileSync(join(process.cwd(), '../web/src/App.tsx'), 'utf8').matchAll(/\{ id: '([a-z0-9:_]+)', label:/g)].map(m => m[1]);
  const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  await ctx.addCookies([{ name: 'dkap_sid', value: cookie.split('=')[1], domain: '127.0.0.1', path: '/' }]);
  const page = await ctx.newPage();
  const errors: string[] = []; let where = '';
  page.on('pageerror', e => errors.push(`${where}: ${e.message}`));
  const bad: string[] = [];
  const check = async (label: string) => {
    await page.waitForTimeout(1200);
    const text = (await page.locator('#main').innerText().catch(() => '')).trim();
    if (!text) bad.push(`${label}: empty page`);
  };
  if (process.env.SHOT) { await page.goto(`http://127.0.0.1:${PORT}/#home`); await page.waitForTimeout(1500);
    for (const b of await page.locator('[aria-label="About the portal"] button').all()) await b.click().catch(() => {});
    await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.SHOT}/home.png` }); }
  for (const id of ids.filter(i => !['vupload', 'vpos', 'vinv', 'vpay', 'vadv', 'vdocs', 'registration'].includes(i))) {   // supplier-only pages
    where = id; await page.goto(`http://127.0.0.1:${PORT}/#${id}`); await check(id);
  }
  // the invoice screen through the Indexer queue (the v47g blank screen)
  where = 'indexer item'; await page.goto(`http://127.0.0.1:${PORT}/#indexq`); await page.waitForTimeout(1200);
  for (const b of await page.locator('[aria-label="About the portal"] button').all()) await b.click().catch(() => {});   // the "what is new" note
  await page.keyboard.press('Escape');
  await page.getByText('EMSMOKE01').first().click({ force: true }); await page.waitForTimeout(2500);
  const inv = await page.locator('#main').innerText().catch(() => '');
  if (!/Invoice|Supplier/.test(inv)) bad.push('indexer item: invoice screen not shown');
  // v48: Purchase orders → the PO page → Revisions tab (3 approved revisions, the newest opened)
  where = 'PO revisions'; await page.goto(`http://127.0.0.1:${PORT}/#polook`); await page.waitForTimeout(1500);
  await page.getByText('11599999').first().click({ force: true }); await page.waitForTimeout(1500);
  await page.getByRole('tab', { name: /Revisions/ }).click(); await page.waitForTimeout(1500);
  const rev = await page.locator('#main').innerText().catch(() => '');
  if (!/Approved revisions/.test(rev) || !/Original PO/.test(rev) || !/45 days/.test(rev)) bad.push('PO page: Revisions tab not shown as expected');
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/po-revisions.png`, fullPage: true });
  // v48a: Users and roles › View (read-only Access form); Supplier pre-load › Pre-loaded suppliers tab
  where = 'Users View'; await page.goto(`http://127.0.0.1:${PORT}/#users`); await page.waitForTimeout(1500);
  await page.getByRole('button', { name: 'View', exact: true }).first().click(); await page.waitForTimeout(800);
  const view = await page.locator('body').innerText().catch(() => '');
  if (!/View access/.test(view) || !/View only/.test(view) || !/Roles by OU/.test(view)) bad.push('Users and roles: View did not open the read-only Access form');
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/users-view.png`, fullPage: true });
  where = 'Pre-loaded suppliers'; await page.goto(`http://127.0.0.1:${PORT}/#preload`); await page.waitForTimeout(1200);
  await page.getByText('Pre-loaded suppliers', { exact: true }).first().click(); await page.waitForTimeout(1200);
  if (!/added by pre-loads/.test(await page.locator('#main').innerText().catch(() => ''))) bad.push('Supplier pre-load: Pre-loaded suppliers tab not shown');
  // v48b: Customs master list -> a BOE page (copy, containers, bills linked); the bill shows the Customs card with checks A-E
  where = 'Customs master'; await page.goto(`http://127.0.0.1:${PORT}/#customs`); await page.waitForTimeout(1500);
  await page.getByText('3037693').first().click({ force: true }); await page.waitForTimeout(1500);
  const cm = await page.locator('#main').innerText().catch(() => '');
  if (!/Bill of entry 3037693/.test(cm) || !/EGLV091600396112/.test(cm) || !/Containers \(15\)/.test(cm)) bad.push('Customs master: BOE page not shown as expected');
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/customs-boe.png`, fullPage: true });
  await page.getByRole('button', { name: '← Customs master' }).click(); await page.waitForTimeout(1200);
  await page.getByText('Shipping bills', { exact: true }).first().click(); await page.waitForTimeout(1200);
  if (!/9045538/.test(await page.locator('#main').innerText().catch(() => ''))) bad.push('Customs master: shipping bill list empty');
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/customs-sb.png`, fullPage: true });
  where = 'bill customs card'; await page.goto(`http://127.0.0.1:${PORT}/#apq`); await page.waitForTimeout(1500);
  await page.getByText('CHA/SMOKE/1').first().click({ force: true }); await page.waitForTimeout(2000);
  const bc = await page.locator('#main').innerText().catch(() => '');
  if (!/Customs master/.test(bc) || !/A · BOE \/ shipping bill found/.test(bc)) bad.push('Bill: Customs card not shown');
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/bill-customs.png`, fullPage: true });
  await browser.close(); await app.close(); await pool.end();
  const fails = [...errors, ...bad];
  console.log(`UI smoke: ${ids.length} menu pages + Indexer invoice screen + PO Revisions tab + Users View + Pre-loaded suppliers + Customs master and bill card; ${fails.length ? `${fails.length} problem(s)` : 'no problems'}`);
  for (const f of fails) console.log('  FAIL ' + f);
  process.exit(fails.length ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(2); });
