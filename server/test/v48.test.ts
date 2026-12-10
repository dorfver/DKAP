// v48 (Decision Log 3.83 - 3.90, Mitesh 08-Dec 23:47 "finalized"):
//   1. PO page Revisions tab - every approved revision of a PO and what changed (views v1.38, V57 - V59), suppliers approved only.
//   2. Supplier creation - one Sites and one Contacts import for all OUs (package v3.9, DKCIPL Payables Approver), per-OU fallback.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { setOracleSource, type Row } from '../src/lib/oracle.js';
import { buildRevisions, type ArchiveRows } from '../src/lib/poRevisions.js';
import { advance, allOuKey, submitImport } from '../src/lib/supplierCreate.js';
import { oracleVersions } from '../src/lib/oracleVersion.js';
import { freshApp, makeUser, resetDb, signIn } from './helpers.js';

// ---------------------------------------------------------------- archive of one PO (as Oracle keeps it: only changed rows)
const recent = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
const ARCH: ArchiveRows = {
  hdr: [
    { org_id: 722, po_header_id: 500, revision_num: 0, approved_date: '2025-10-25', revised_date: null, terms_name: '30 days', freight_terms: 'Paid', fob: 'Destination', ship_to_location: 'TALOJA PLANT', currency_code: 'INR' },
    { org_id: 722, po_header_id: 500, revision_num: 1, approved_date: '2025-10-26', revised_date: '2025-10-26', terms_name: '30 days', freight_terms: 'Paid', fob: 'Destination', ship_to_location: 'TALOJA PLANT', currency_code: 'INR', po_note_to_vendor: 'Deliver at gate 2' },
    { org_id: 722, po_header_id: 500, revision_num: 2, approved_date: '2025-10-28', revised_date: '2025-10-28', terms_name: '45 days', freight_terms: 'Paid', fob: 'Destination', ship_to_location: 'TALOJA PLANT', currency_code: 'INR', po_note_to_vendor: 'Deliver at gate 2' },
    { org_id: 722, po_header_id: 500, revision_num: 3, approved_date: '2025-10-30', revised_date: '2025-10-30', terms_name: '45 days', freight_terms: 'Paid', fob: 'Destination', ship_to_location: 'TALOJA PLANT', currency_code: 'INR', po_note_to_vendor: 'Deliver at gate 2' },
  ],
  lines: [
    { po_line_id: 1, revision_num: 0, line_num: 1, item_description: 'Solvent A', unit_meas_lookup_code: 'KG', unit_price: 100, quantity: 1000, cancel_flag: 'N' },
    { po_line_id: 2, revision_num: 0, line_num: 2, item_description: 'Solvent B', unit_meas_lookup_code: 'KG', unit_price: 200, quantity: 500, cancel_flag: 'N' },
    { po_line_id: 3, revision_num: 2, line_num: 3, item_description: 'Drum', unit_meas_lookup_code: 'EA', unit_price: 410, quantity: 200, cancel_flag: 'N' },   // line added in rev 2
    { po_line_id: 2, revision_num: 3, line_num: 2, item_description: 'Solvent B', unit_meas_lookup_code: 'KG', unit_price: 200, quantity: 500, cancel_flag: 'Y' },  // cancelled in rev 3
    { po_line_id: 1, revision_num: 3, line_num: 1, item_description: 'Solvent A', unit_meas_lookup_code: 'KG', unit_price: 95, quantity: 1000, cancel_flag: 'N' },  // rate in rev 3
  ],
  ships: [
    { line_location_id: 11, po_line_id: 1, revision_num: 0, shipment_num: 1, quantity: 1000, quantity_cancelled: 0, price_override: 100, need_by_date: '2025-11-15', cancel_flag: 'N' },
    { line_location_id: 21, po_line_id: 2, revision_num: 0, shipment_num: 1, quantity: 500, quantity_cancelled: 0, price_override: 200, need_by_date: '2025-11-20', cancel_flag: 'N' },
    { line_location_id: 11, po_line_id: 1, revision_num: 2, shipment_num: 1, quantity: 1500, quantity_cancelled: 0, price_override: 100, need_by_date: '2025-11-30', cancel_flag: 'N' },
    { line_location_id: 31, po_line_id: 3, revision_num: 2, shipment_num: 1, quantity: 200, quantity_cancelled: 0, price_override: 410, need_by_date: '2025-12-10', cancel_flag: 'N' },
    { line_location_id: 21, po_line_id: 2, revision_num: 3, shipment_num: 1, quantity: 500, quantity_cancelled: 500, price_override: 200, need_by_date: '2025-11-20', cancel_flag: 'Y' },
    { line_location_id: 11, po_line_id: 1, revision_num: 3, shipment_num: 1, quantity: 1500, quantity_cancelled: 0, price_override: 95, need_by_date: '2025-11-30', cancel_flag: 'N' },
  ],
};

describe('v48 revision history: revision N from the newest archived row at or before N', () => {
  it('lists the approved revisions newest first with their changes against the revision before', () => {
    const r = buildRevisions(ARCH);
    expect(r.map(x => x.revision)).toEqual([3, 2, 1, 0]);
    expect(r[3]).toMatchObject({ revision: 0, revisedOn: null, changes: [], summary: 'Original PO – 2 lines' });
    expect(r[2].changes).toEqual([{ where: 'Header', what: 'Note to supplier', before: null, after: 'Deliver at gate 2' }]);   // header-only revision
    const r2 = r[1].changes;
    expect(r2).toContainEqual({ where: 'Header', what: 'Payment terms', before: '30 days', after: '45 days' });
    expect(r2).toContainEqual(expect.objectContaining({ where: 'Line 3', what: 'Line added', before: null }));
    expect(r2.find(c => c.what === 'Line added')!.after).toMatch(/Drum · 200 EA · ₹ 410\.00/);
    expect(r2).toContainEqual({ where: 'Line 1 · ship 1', what: 'Quantity', before: '1,000', after: '1,500' });
    expect(r2).toContainEqual({ where: 'Line 1 · ship 1', what: 'Need-by date', before: '15-11-2025', after: '30-11-2025' });
    expect(r2.some(c => c.where.startsWith('Line 3 · ship'))).toBe(false);          // the new line's shipment is part of "Line added"
    expect(r[1].summary).toBe('4 changes – payment terms, line added, quantity, date');
    const r3 = r[0].changes;
    expect(r3).toContainEqual({ where: 'Line 2', what: 'Line cancelled', before: 'open', after: 'cancelled' });
    expect(r3).toContainEqual({ where: 'Line 1', what: 'Rate', before: '100.00', after: '95.00' });
    expect(r3.some(c => c.what === 'Shipment price')).toBe(false);                 // follows the line rate: not listed twice
    expect(r3.some(c => c.where === 'Line 2 · ship 1')).toBe(false);               // cancelled with its line
    expect(r[0].lines).toBe(2);
  });

  it('stops at the approved revision given (supplier view while a revision is in progress)', () => {
    expect(buildRevisions(ARCH, 1).map(x => x.revision)).toEqual([1, 0]);
  });
});

// ---------------------------------------------------------------- the route and the fake Oracle
let reads: string[] = [];
let po: Row = { po_header_id: 500, org_id: 722, vendor_id: 9001, authorization_status: 'APPROVED', revision_num: 3, po_date: recent, approved_date: recent, line_num: 1, shipment_num: 1 };
let pkg = '3.9 (08-Dec-2026)';
const calls: { proc: string; binds: Record<string, unknown> }[] = [];
let allOuMissing = false;
let sites: any[] = [];
const fake: Parameters<typeof setOracleSource>[0] = {
  async select(sql) {
    reads.push(sql);
    if (/pkg_version/.test(sql)) return [{ v: pkg }];
    if (/all_tab_comments/.test(sql)) return [{ table_name: 'XXDK_AP_PORTAL_PO_REV_HDR_V', comments: 'DK AP Portal V57 | views v1.38 (08-Dec-2026, portal v48)' }];
    if (/po_rev_hdr_v/.test(sql)) return ARCH.hdr;
    if (/po_rev_line_v/.test(sql)) return ARCH.lines;
    if (/po_rev_ship_v/.test(sql)) return ARCH.ships;
    if (/xxdk_ap_portal_po_v\b/.test(sql)) return [po];
    if (/po_appr_v/.test(sql)) return [{ po_header_id: 500, approved_revision: 2, approved_date: '2025-10-28' }];
    return [];
  },
  async call(plsql, binds) {
    const proc = plsql.match(/xxdk_ap_portal_pkg\.(\w+)/)![1];
    calls.push({ proc, binds });
    if (proc === 'request_status') return { phase: 'C', status: 'C', completion_text: 'Normal' };
    if (proc === 'load_result') return { res_clob: JSON.stringify({ vendorId: 9001, supplierNumber: '40001', supplierStatus: 'PROCESSED', sites, contacts: [] }) };
    if (proc === 'submit_import_all') {
      if (allOuMissing) return { status: 'E', message: 'ALL_OU_RESP_MISSING: DKCIPL_PAYABLES_MANAGER is not an active Payables responsibility of DK_AP_PORTAL' };
      sites.forEach((x, i) => { x.status = 'PROCESSED'; x.vendorSiteId = 8000 + i; });
      return { request_id: 201, status: 'S', message: 'SITES import request 201 (all OUs)' };
    }
    if (proc === 'submit_import') { sites.filter(x => x.orgId === binds.org_id).forEach((x, i) => { x.status = 'PROCESSED'; x.vendorSiteId = 9000 + i; }); return { request_id: 202, status: 'S', message: 'SITES import request 202' }; }
    throw new Error('unexpected ' + proc);
  },
};
setOracleSource(fake);

let app: FastifyInstance;
let fin: string, sup: string, other: string;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); setOracleSource(null); });
beforeEach(async () => {
  setOracleSource(fake); await resetDb(); reads = []; calls.length = 0; allOuMissing = false; pkg = '3.9 (08-Dec-2026)';
  po = { ...po, authorization_status: 'APPROVED', revision_num: 3 };
  await makeUser('fin1@dorfketal.com', ['AP_FINANCE']);
  const finId = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='fin1@dorfketal.com'`)).rows[0].id);
  for (const [login, vendor] of [['sup@example.com', 9001], ['other@example.com', 9002]] as [string, number][]) {
    const u = await makeUser(login, ['SUPPLIER'], 'SUPPLIER');
    await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, vendor_id, app_user_id)
      VALUES ('NEW','ACTIVE',$1,$1,'{722}','x','x','x',$2,$3,$4)`, [login, finId, vendor, u]);
  }
  [fin, sup, other] = await Promise.all(['fin1@dorfketal.com', 'sup@example.com', 'other@example.com'].map(u => signIn(app, u)));
});
const get = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie } });

describe('v48 Revisions tab (route)', () => {
  it('AP: every approved revision; read from Oracle once, then from the portal until the PO is approved again', async () => {
    const r = await get('/api/po/500/revisions?orgId=722', fin);
    expect(r.statusCode).toBe(200);
    expect(r.json().approvedRevision).toBe(3);
    expect(r.json().revisions.map((x: any) => x.revision)).toEqual([3, 2, 1, 0]);
    expect(reads.filter(s => /po_rev_/.test(s))).toHaveLength(3);
    reads = [];
    await get('/api/po/500/revisions?orgId=722', fin);
    expect(reads.filter(s => /po_rev_/.test(s))).toHaveLength(0);                       // from po_rev_cache
    po = { ...po, revision_num: 4 };                                                    // approved again: read Oracle again
    await get('/api/po/500/revisions?orgId=722', fin);
    expect(reads.filter(s => /po_rev_/.test(s))).toHaveLength(3);
  });

  it('PO copy printed by the portal is linked to its revision', async () => {
    await pool.query(`INSERT INTO po_copy(org_id, po_header_id, po_number, revision_num, vendor_id, reason, status) VALUES (722,500,'11531694',2,9001,'ON_DEMAND','DONE')`);
    const r = (await get('/api/po/500/revisions?orgId=722', fin)).json();
    expect(r.revisions.find((x: any) => x.revision === 2).copyId).toBeTruthy();
    expect(r.revisions.find((x: any) => x.revision === 3).copyId).toBeNull();
  });

  it('supplier: own PO only; while a revision is in progress only up to the last approved one', async () => {
    expect((await get('/api/po/500/revisions?orgId=722', other)).statusCode).toBe(404);
    po = { ...po, authorization_status: 'REQUIRES REAPPROVAL', revision_num: 3 };
    const r = (await get('/api/po/500/revisions?orgId=722', sup)).json();
    expect(r.approvedRevision).toBe(2);
    expect(r.revisions.map((x: any) => x.revision)).toEqual([2, 1, 0]);
  });

  it('views v1.38 not run yet: a clear message', async () => {
    setOracleSource({ async select(sql) { if (/po_rev_/.test(sql)) throw new Error('ORA-00942: table or view does not exist'); return /po_v\b/.test(sql) ? [po] : []; } });
    const r = await get('/api/po/500/revisions?orgId=722', fin);
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toMatch(/views v1\.38/);
  });
});

describe('v48 one Sites / Contacts import for all OUs (package v3.9)', () => {
  it('uses the all-OU responsibility only with package 3.9 and the setting on', async () => {
    pkg = '3.9 (08-Dec-2026)'; await oracleVersions(true);
    expect(await allOuKey()).toBe('DKCIPL_PAYABLES_MANAGER');
    pkg = '3.8 (07-Dec-2026)'; await oracleVersions(true);
    expect(await allOuKey()).toBeNull();
    pkg = '3.9 (08-Dec-2026)'; await oracleVersions(true);
    await pool.query(`UPDATE setting SET value='{"enabled":false,"respKey":"DKCIPL_PAYABLES_MANAGER"}' WHERE key='oracle_all_ou_resp'`);
    expect(await allOuKey()).toBeNull();
  });

  it('falls back to the per-OU request when Oracle says the responsibility cannot be used', async () => {
    const ora = (await import('../src/lib/oracle.js')).oracle;
    allOuMissing = true; sites = [{ siteCode: 'TALOJA', orgId: 722, status: 'NEW' }];
    const r = await submitImport(await ora(), 'SP00000001', 'SITES', 722, 'DKCIPL_PAYABLES_MANAGER');
    expect(r.allOu).toBe(false);
    expect(calls.map(c => c.proc)).toEqual(['submit_import_all', 'submit_import']);
  });

  it('a supplier with sites in 3 OUs: ONE Sites request for all of them', async () => {
    pkg = '3.9 (08-Dec-2026)'; await oracleVersions(true);
    const finId = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='fin1@dorfketal.com'`)).rows[0].id);
    const caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, oracle_step, oracle_req)
      VALUES ('NEW','CREATING','ALLOU TEST LTD','a@example.com','{722,102,1801}','x','x','x',$1,'WAIT_SUPPLIER',101) RETURNING id`, [finId])).rows[0].id);
    sites = [722, 102, 1801].map(o => ({ siteCode: 'MUMBAI', orgId: o, status: 'NEW' }));
    calls.length = 0;
    await advance(caseId);
    const imports = calls.filter(c => /^submit_import/.test(c.proc));
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({ proc: 'submit_import_all', binds: { what: 'SITES', resp_key: 'DKCIPL_PAYABLES_MANAGER' } });
    expect((await pool.query(`SELECT oracle_step, oracle_req FROM supplier_case WHERE id=$1`, [caseId])).rows[0]).toMatchObject({ oracle_step: 'WAIT_SITES', oracle_req: '201' });
  });
});
