// v46g (Mitesh 01-Dec "finalized"; Decision Log 3.36): portal copy of Oracle data, PO revisions, foreign addresses, saved invoices, 30 MB agreements.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { freshApp, lastMail, makeUser, signIn } from './helpers.js';
import type { OracleSource, Row } from '../src/lib/oracle.js';
import { copyTick, fullLoad, copyCfg, incremental, mirrored, resetCopyState, toPg } from '../src/lib/mirror.js';
import { asApproved, revisionChanges, supplierView } from '../src/lib/po.js';
import { foreignAddressErrors, oracleProvince } from '../src/lib/foreignAddress.js';
import { draftHousekeeping } from '../src/lib/drafts.js';

let app: FastifyInstance;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); });

describe('point 7: Oracle SQL of the screens on the copy', () => {
  it('translates the Oracle forms the portal uses', () => {
    const a = toPg(`SELECT * FROM (SELECT po_header_id FROM apps.xxdk_ap_portal_po_hdr_v WHERE org_id = :o AND po_date >= TO_DATE(:f, 'YYYY-MM-DD') ORDER BY po_date DESC) WHERE ROWNUM <= 300`, { o: 722, f: '2026-01-01' })!;
    expect(a.text).toMatch(/FROM mx\.po_hdr_v WHERE org_id = \$1 AND po_date >= CAST\(\$2 AS date\) ORDER BY po_date DESC LIMIT 300$/);
    expect(a.values).toEqual([722, '2026-01-01']);
    const b = toPg(`SELECT account_masked FROM apps.xxdk_ap_portal_sup_bank_v WHERE vendor_id = :v AND (end_date IS NULL OR end_date > SYSDATE) AND ROWNUM = 1`, { v: 5 })!;
    expect(b.text).toBe(`SELECT account_masked FROM mx.sup_bank_v WHERE vendor_id = $1 AND (end_date IS NULL OR end_date > localtimestamp) LIMIT 1`);
    const c = toPg(`SELECT x FROM apps.xxdk_ap_portal_po_people_v WHERE person_id = :p AND (po_date >= ADD_MONTHS(TRUNC(SYSDATE), -24) OR NVL(closed_code, 'OPEN') <> 'CLOSED')`, { p: 1 })!;
    expect(c.text).toContain(`(current_date + interval '-24 months')`); expect(c.text).toContain('COALESCE(closed_code');
    const d = toPg(`SELECT 1 FROM apps.xxdk_ap_portal_ers_v WHERE org_id = :o AND invoice_date <= TRUNC(SYSDATE) - :d AND vendor_name LIKE '%' || :n || '%' AND org_id = :o`, { o: 1, d: 30, n: 'A:B' })!;
    expect(d.text).toContain('(current_date - CAST($2 AS int))'); expect(d.text).toContain(`'%' || $3 || '%' AND org_id = $1`);
    expect(toPg(`SELECT TO_CHAR(gl_date,'YYYY') FROM apps.xxdk_ap_portal_inv_v`, {})).toBeNull();           // not a copied view
    expect(toPg(`SELECT DECODE(a,1,2) FROM apps.xxdk_ap_portal_po_v`, {})).toBeNull();                         // Oracle-only function
    expect(toPg(`SELECT 1 FROM apps.xxdk_ap_portal_po_v WHERE org_id = :missing`, {})).toBeNull();             // bind not given
  });

  it('reads the copy once that part is loaded (v48c1: whatever its age); DK documents not found there are asked in Oracle', async () => {
    const live: string[] = [];
    const ora: OracleSource = { async select(sql) { live.push(sql); return [{ po_header_id: 99, from: 'oracle' }]; } };
    await pool.query(`DROP SCHEMA IF EXISTS mx CASCADE`); await pool.query(`CREATE SCHEMA mx`); await pool.query(`DELETE FROM mx_state`);
    await pool.query(`CREATE TABLE IF NOT EXISTS mx.po_hdr_v (org_id float8, po_header_id float8, po_number text)`);
    await pool.query(`INSERT INTO mx.po_hdr_v VALUES (722, 1, 'P1')`);
    await pool.query(`CREATE TABLE IF NOT EXISTS mx.sales_doc_v (org_id float8, doc_type text, doc_number text, doc_date timestamp)`);
    const m = mirrored(ora);
    resetCopyState();
    expect((await m.select(`SELECT po_header_id FROM apps.xxdk_ap_portal_po_hdr_v WHERE org_id = :o`, { o: 722 }))[0].from).toBe('oracle');   // not loaded: live
    for (const o of [722, 102, 1193, 1499, 1801]) for (const g of ['PO', 'DOC'])
      await pool.query(`INSERT INTO mx_state(grp, org_id, full_at, ok_at, hw) VALUES ($1,$2,now(),now(),now()) ON CONFLICT (grp, org_id) DO UPDATE SET ok_at=now(), full_at=now()`, [g, o]);
    resetCopyState(); live.length = 0;
    expect(await m.select(`SELECT po_header_id FROM apps.xxdk_ap_portal_po_hdr_v WHERE org_id = :o`, { o: 722 })).toEqual([{ po_header_id: 1 }]);
    expect(live).toHaveLength(0);
    expect((await m.select(`SELECT doc_type FROM apps.xxdk_ap_portal_sales_doc_v WHERE UPPER(doc_number) IN ('X1') AND org_id IN (722)`))[0].from).toBe('oracle');  // empty → Oracle once
    await pool.query(`UPDATE mx_state SET ok_at = now() - interval '2 hours' WHERE grp='PO' AND org_id=102`);
    resetCopyState(); live.length = 0;
    // v48c1 (Decision Log 4.20): a copy that is behind is still read - no switch to live Oracle (that switch froze the portal)
    expect(await m.select(`SELECT po_header_id FROM apps.xxdk_ap_portal_po_hdr_v WHERE org_id = :o`, { o: 722 })).toEqual([{ po_header_id: 1 }]);
    expect(live).toHaveLength(0);
  });

  it('full load per OU, then only the POs Oracle changed; a run is skipped while one is going; times are recorded', async () => {
    await pool.query(`DELETE FROM mx_state`); await pool.query(`DROP SCHEMA mx CASCADE`); await pool.query(`CREATE SCHEMA mx`);
    const cols = (v: string) => {
      const base: Record<string, string[]> = { po_v: ['org_id', 'po_header_id', 'po_line_id', 'unit_price', 'need_by_date', 'item_description'], grn_v: ['org_id', 'po_header_id', 'shipment_header_id', 'receipt_num'],
        ers_v: ['org_id', 'invoice_id', 'shipment_header_id'], rtv_dm_v: ['org_id', 'invoice_id', 'shipment_header_id'], grn_taxinv_v: ['org_id', 'receipt_num', 'tax_invoice_num'],
        sup_v: ['vendor_id', 'org_id', 'vendor_site_id', 'pan'], sup_bank_v: ['vendor_id', 'account_hash'], site_tol_v: ['vendor_id', 'vendor_site_id'],
        sales_doc_v: ['org_id', 'doc_number', 'doc_date'], imp_ship_v: ['org_id', 'shipment_no', 'shipment_date'], imp_ship_ref_v: ['org_id', 'shipment_no', 'ref_no'],
        exp_ship_ref_v: ['org_id', 'invoice_date', 'ref_no'], osp_challan_v: ['org_id', 'challan_no', 'challan_date'], lcm_exp_v: ['org_id', 'custom_invoice_no', 'creation_date'] };
      return (base[v] ?? ['org_id', 'po_header_id', 'location_id']).map(n => ({ name: n, type: /date/.test(n) ? 'date' as const : /_id$|price|org/.test(n) ? 'number' as const : 'text' as const }));
    };
    const asked: string[] = [];
    let price = 10;
    const ora: OracleSource = {
      async columns(sql) { return cols(/xxdk_ap_portal_(\w+)/.exec(sql)![1]); },
      async select(sql, b: any = {}) {
        asked.push(sql.replace(/\s+/g, ' ').slice(0, 90));
        if (/FROM dual/.test(sql)) return [{ now: new Date() }];
        if (/po_chg_v/.test(sql)) return b.o === 722 ? [{ po_header_id: 1 }] : [];
        if (/sup_chg_v/.test(sql)) return [];
        if (/JOIN apps\.xxdk_ap_portal_grn_v/.test(sql)) return [];
        if (/SELECT po_header_id FROM apps\.xxdk_ap_portal_po_hdr_v/.test(sql)) return b.o === 722 ? [{ po_header_id: 1 }, { po_header_id: 2 }] : [];
        const v = /xxdk_ap_portal_(\w+)/.exec(sql)![1];
        if (v === 'po_v' && b.o === 722) return Object.keys(b).filter(k => /^p\d/.test(k)).map(k => ({ org_id: 722, po_header_id: b[k], po_line_id: b[k] * 10, unit_price: price, need_by_date: new Date(2026, 11, 1, 10, 30), item_description: `Item ${b[k]}` }));
        if (v === 'grn_v' && b.o === 722) return [{ org_id: 722, po_header_id: 1, shipment_header_id: 500, receipt_num: 'R1' }];
        if (v === 'ers_v' && b.o === 722) return [{ org_id: 722, invoice_id: 7001, shipment_header_id: 500 }];
        return [];
      },
    };
    const cfg = await copyCfg(pool);
    for (const o of [0, 722, 102, 1193, 1499, 1801]) await fullLoad(ora, o, cfg);
    expect((await pool.query(`SELECT count(*)::int n FROM mx.po_v WHERE org_id=722`)).rows[0].n).toBe(2);
    expect((await pool.query(`SELECT need_by_date FROM mx.po_v WHERE po_header_id=1`)).rows[0].need_by_date).toEqual(new Date(2026, 11, 1, 10, 30));   // wall time kept
    expect((await pool.query(`SELECT count(*)::int n FROM mx.ers_v`)).rows[0].n).toBe(1);
    // reads come from the copy now
    resetCopyState(); asked.length = 0;
    const m = mirrored(ora);
    expect((await m.select(`SELECT unit_price FROM apps.xxdk_ap_portal_po_v WHERE org_id = :o AND po_header_id = :p`, { o: 722, p: 1 }))[0].unit_price).toBe(10);
    expect(asked).toHaveLength(0);
    // Oracle changes PO 1: only PO 1 is taken again
    price = 12; asked.length = 0;
    const r = await incremental(ora, 722, cfg);
    expect(r.pos).toBe(1);
    expect(asked.filter(q => /po_v WHERE org_id = :o AND po_header_id IN \(:p0\)/.test(q))).toHaveLength(1);
    expect((await pool.query(`SELECT unit_price FROM mx.po_v WHERE po_header_id=1`)).rows[0].unit_price).toBe(12);
    expect((await pool.query(`SELECT unit_price FROM mx.po_v WHERE po_header_id=2`)).rows[0].unit_price).toBe(10);
    const runs = (await pool.query(`SELECT kind, org_id, seconds FROM mx_run ORDER BY id`)).rows;
    expect(runs.filter(x => x.kind === 'FULL')).toHaveLength(6);
    expect(runs.at(-1)).toMatchObject({ kind: 'CHANGES', org_id: 722 });
    // overlapping run: skipped and recorded
    let release!: () => void; let held = false;
    const slow: OracleSource = { ...ora, async select(sql, b) { if (/FROM dual/.test(sql) && !held) { held = true; await new Promise<void>(res => { release = res; }); } return ora.select(sql, b); } };
    const first = copyTick(slow, async () => {}, () => {});
    await new Promise(res => setTimeout(res, 50));
    expect(await copyTick(ora, async () => {}, () => {})).toBe('skipped');
    release?.(); await first.catch(() => {});
    expect((await pool.query(`SELECT count(*)::int n FROM mx_run WHERE kind='SKIPPED'`)).rows[0].n).toBe(1);
  });
});

describe('PO revisions (Decision Log 3.36)', () => {
  const cur = [
    { po_header_id: 1, po_number: 'P1', authorization_status: 'REQUIRES REAPPROVAL', revision_num: 2, line_num: 1, shipment_num: 1, line_location_id: 11, unit_price: 50, price_override: 50, quantity: 120, gst_pct: 18, gst_rate_code: 'IGST 18', item_description: 'Resin', terms_name: '60 days' },
    { po_header_id: 1, po_number: 'P1', authorization_status: 'REQUIRES REAPPROVAL', revision_num: 2, line_num: 2, shipment_num: 1, line_location_id: 12, unit_price: 9, quantity: 5, gst_pct: 18, item_description: 'New line', terms_name: '60 days' },
  ];
  const appr = [{ po_header_id: 1, approved_revision: 1, approved_date: '2026-11-01', line_location_id: 11, unit_price: 45, price_override: 45, quantity: 100, item_description: 'Resin', terms_name: '45 days', gst_changed: 'N' }];
  it('suppliers see the approved revision only (new shipment hidden, GST = approved value x rate); DK users get the list of changes', () => {
    const s = asApproved(cur, appr);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ authorization_status: 'APPROVED', revision_num: 1, price_override: 45, quantity: 100, terms_name: '45 days', gst_amount: 810 });
    expect(asApproved(cur, [{ ...appr[0], gst_changed: 'Y' }])[0].gst_amount).toBeNull();
    const ch = revisionChanges(cur, appr);
    expect(ch).toEqual(expect.arrayContaining([
      expect.objectContaining({ line: 1, what: 'Price', approved: '45', now: '50' }), expect.objectContaining({ line: 1, what: 'Quantity', approved: '100', now: '120' }),
      expect.objectContaining({ line: 2, what: 'New shipment' }), expect.objectContaining({ line: 0, what: 'Payment terms', approved: '45 days', now: '60 days' })]));
  });
  it('a PO never approved is not shown to the supplier', async () => {
    const ora: OracleSource = { async select() { return []; } };
    const rows = await supplierView(ora, 722, [{ po_header_id: 5, authorization_status: 'IN PROCESS', line_location_id: 1 }, { po_header_id: 6, authorization_status: 'APPROVED', line_location_id: 2 }]);
    expect(rows.map(r => r.po_header_id)).toEqual([6]);
  });
});

describe('point 6: suppliers outside India', () => {
  it('state / province, ZIP per country, address line 1 not the country', () => {
    expect(foreignAddressErrors('US', { province: '', pin: '380002', addressLine1: 'USA' })).toEqual({
      province: 'State / province is mandatory', pin: 'US ZIP is 12345 or 12345-6789', addressLine1: 'Address line 1 is the street address, not the country' });
    expect(foreignAddressErrors('US', { province: 'Texas', pin: '77002', addressLine1: '1200 Smith St' }).province).toMatch(/2-letter/);
    expect(foreignAddressErrors('US', { province: 'tx', pin: '77002-1234', addressLine1: '1200 Smith St' })).toEqual({});
    expect(foreignAddressErrors('AE', { province: 'Dubai', pin: '', addressLine1: 'JAFZA' })).toEqual({});
    expect(oracleProvince('US', 'tx')).toBe('TX'); expect(oracleProvince('DE', 'Bavaria')).toBe('Bavaria');
  });
});

describe('points 3 and 8: agreement size; saved invoices keep their file, reminder at 30 days, removed at 60', () => {
  it('agreement larger than the setting is refused with the advice', async () => {
    await makeUser('apf@dorfketal.com', ['AP_FINANCE']); const ck = await signIn(app, 'apf@dorfketal.com');
    await pool.query(`UPDATE setting SET value='1' WHERE key='agreement_doc_max_mb'`);
    const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(1_200_000, 32)]).toString('base64');
    const r = await app.inject({ method: 'POST', url: '/api/reading', headers: { cookie: ck }, payload: { purpose: 'AGREEMENT', file: { fileName: 'a.pdf', mime: 'application/pdf', base64: big } } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('The file is larger than 1 MB – split it or save it as a smaller PDF');
    await pool.query(`UPDATE setting SET value='30' WHERE key='agreement_doc_max_mb'`);
  });
  it('the file is kept with the saved invoice and comes back; reminder and removal', async () => {
    const uid = await makeUser('sup8@example.com', ['SUPPLIER'], 'SUPPLIER'); const ck = await signIn(app, 'sup8@example.com');
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(500, 32)]).toString('base64');
    const s = await app.inject({ method: 'PUT', url: '/api/drafts', headers: { cookie: ck }, payload: { form: 'invoice', title: 'INV-8', data: { d: { invoiceNum: 'INV-8' }, file: 'x.pdf' },
      file: { fileName: 'x.pdf', mime: 'application/pdf', base64: pdf } } });
    expect(s.statusCode, s.body).toBe(200);
    const list = (await app.inject({ method: 'GET', url: '/api/drafts?form=invoice', headers: { cookie: ck } })).json();
    expect(list[0]).toMatchObject({ title: 'INV-8', hasFile: true, fileName: 'x.pdf' });
    const f = (await app.inject({ method: 'GET', url: `/api/drafts/${s.json().id}/file`, headers: { cookie: ck } })).json();
    expect(f).toMatchObject({ fileName: 'x.pdf', mime: 'application/pdf', base64: pdf });
    await pool.query(`UPDATE form_draft SET updated_at = now() - interval '31 days' WHERE id=$1`, [s.json().id]);
    expect(await draftHousekeeping(pool)).toEqual([1, 0]);
    expect(await lastMail('sup8@example.com')).toMatch(/INV-8/);
    expect(await draftHousekeeping(pool)).toEqual([0, 0]);                       // once
    await pool.query(`UPDATE form_draft SET updated_at = now() - interval '61 days' WHERE id=$1`, [s.json().id]);
    expect(await draftHousekeeping(pool)).toEqual([0, 1]);
    expect((await pool.query(`SELECT count(*)::int n FROM form_draft WHERE app_user_id=$1`, [uid])).rows[0].n).toBe(0);
  });
});
