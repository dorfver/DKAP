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

setOracleSource({ async select() { return []; }, async call() { throw new Error('no Oracle in the smoke run'); } });
const ROLES = ['REQUESTER', 'APPROVER', 'AP_FINANCE', 'MASTER_DATA', 'INDEXER', 'CFO', 'DIRECT_TAX', 'AP_MANAGER', 'AVP_FINANCE', 'GST_TAX', 'ADMIN'];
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
  await browser.close(); await app.close(); await pool.end();
  const fails = [...errors, ...bad];
  console.log(`UI smoke: ${ids.length} menu pages + Indexer invoice screen; ${fails.length ? `${fails.length} problem(s)` : 'no problems'}`);
  for (const f of fails) console.log('  FAIL ' + f);
  process.exit(fails.length ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(2); });
