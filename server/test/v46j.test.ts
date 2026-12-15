// v46j (Mitesh 03-Dec 01:38, Decision Log 3.44): Indexer file shown inside the page, supplier linked by itself on one GSTIN match
// (and not again after Change), e-mail file (.eml) upload under "Came by: E-mail", work-owner clash refused in plain words when
// requested and at approval, views version read with its letter.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { gstinCheckDigit } from '../src/lib/kyc.js';
import { older } from '../src/lib/oracleVersion.js';
import { freshApp, makeUser, signIn } from './helpers.js';

const PAN = 'ZZZCD0046J';
const gst = (st: string) => { const g = st + PAN + '1Z'; return g + gstinCheckDigit(g); };
const pdf = (n: string) => ({ fileName: `${n}.pdf`, mime: 'application/pdf', base64: Buffer.from(`%PDF-1.4\n% ${n} ${'x'.repeat(30)}\n%%EOF`).toString('base64') });
let app: FastifyInstance; let idx: string; let fin1: string; let fin2: string; let caseId: number;
const call = (method: any, url: string, payload?: any, c = idx) => app.inject({ method, url, payload, headers: { cookie: c } });

beforeAll(async () => {
  app = await freshApp();
  await makeUser('idx46j@dorfketal.com', ['INDEXER']);
  await makeUser('fin1@dorfketal.com', ['AP_FINANCE', 'AP_ADMIN']); await makeUser('fin2@dorfketal.com', ['AP_FINANCE', 'AP_ADMIN']);
  const s = await makeUser('sunil.uat@dorfketal.com', ['AP_FINANCE']); const a = await makeUser('amarjeet.uat@dorfketal.com', ['AP_FINANCE']);
  await pool.query(`UPDATE app_user SET full_name='Sunil Valjibhai Chavda' WHERE id=$1`, [s]);
  await pool.query(`UPDATE app_user SET full_name='Amarjeet Kumar' WHERE id=$1`, [a]);
  await pool.query(`INSERT INTO ou_location(org_id,ou_name,company_segment,inv_org_id,location_id,location_code,dashboard_location,dk_gstin,state_code,location_segment,sez,isd,active)
                    VALUES (1801,'DKCM','21',1,1,'MUN','Mundra','24AAACD3819P1Z1','24','105',false,false,true) ON CONFLICT DO NOTHING`);
  const appr = await makeUser('appr46j@dorfketal.com', ['APPROVER']);
  caseId = Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE','WOWTRUCK TEST PVT LTD','wt@example.com','{722}','x','x','x',$1,5113946,'29934',$2) RETURNING id`, [appr, PAN])).rows[0].id);
  await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered',$2,'27','THANE')`, [caseId, gst('27')]);
  idx = await signIn(app, 'idx46j@dorfketal.com'); fin1 = await signIn(app, 'fin1@dorfketal.com'); fin2 = await signIn(app, 'fin2@dorfketal.com');
});
afterAll(async () => { await app.close(); });

const readDone = async (itemId: number, result: any) => {
  const rid = (await pool.query(`SELECT reading_id FROM index_item WHERE id=$1`, [itemId])).rows[0].reading_id;
  await pool.query(`UPDATE doc_reading SET status='DONE', result=$2, sources='{}', checks='[]' WHERE id=$1`, [rid, JSON.stringify(result)]);
};

describe('v46j Indexer', () => {
  let a: number;
  it('point 2: the invoice file may be shown inside the portal page (same origin)', async () => {
    a = (await call('POST', '/api/indexer/items', { file: pdf('wt1'), source: 'UPLOAD' })).json().id;
    const f = await call('GET', `/api/indexer/items/${a}/file`);
    expect(f.statusCode).toBe(200);
    expect(f.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(String(f.headers['content-security-policy'])).toContain("frame-ancestors 'self'");
  });
  it('point 6: one GSTIN match is linked by itself; after Change it is not linked again', async () => {
    await readDone(a, { seller_name: 'Wowtruck', seller_gstin: gst('27'), invoice_number: 'WT1', invoice_date: '2026-11-28', total_amount: 100 });
    const v = (await call('GET', `/api/indexer/items/${a}`)).json();
    expect(v.caseId).toBe(caseId); expect(v.supplierBy).toBe('AUTO_GSTIN');
    expect((await call('PUT', `/api/indexer/items/${a}/supplier`, { caseId: null })).statusCode).toBe(200);
    const w = (await call('GET', `/api/indexer/items/${a}`)).json();
    expect(w.caseId).toBeNull(); expect(w.supplierBy).toBe('INDEXER');
    expect((await pool.query(`SELECT count(*)::int n FROM audit_event WHERE action='INDEX_SUPPLIER_AUTO_LINKED' AND entity_key=$1`, [String(a)])).rows[0].n).toBe(1);
  });
  it('point 8: an e-mail file (.eml) gives one item per PDF attachment, with sender and subject; not under Scanned', async () => {
    const att = Buffer.from(`%PDF-1.4\n% attached invoice ${'y'.repeat(40)}\n%%EOF`).toString('base64');
    const eml = ['From: Wowtruck Billing <billing@wowtruck.example>', 'To: someone@dorfketal.com', 'Subject: Invoice WT2', 'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b1"', '', '--b1', 'Content-Type: text/plain', '', 'Please find the invoice attached.', '',
      '--b1', 'Content-Type: application/pdf; name="WT2.pdf"', 'Content-Disposition: attachment; filename="WT2.pdf"', 'Content-Transfer-Encoding: base64', '', att, '--b1--', ''].join('\r\n');
    const file = { fileName: 'Invoice WT2.eml', mime: 'message/rfc822', base64: Buffer.from(eml).toString('base64') };
    expect((await call('POST', '/api/indexer/items', { file, source: 'SCAN' })).statusCode).toBe(400);
    const r = await call('POST', '/api/indexer/items', { file, source: 'EMAIL' });
    expect(r.statusCode).toBe(200);
    expect(r.json().items).toHaveLength(1);
    expect(r.json().items[0]).toMatchObject({ fileName: 'WT2.pdf', mailFrom: 'billing@wowtruck.example', mailSubject: 'Invoice WT2', source: 'EMAIL' });
    const again = await call('POST', '/api/indexer/items', { file, source: 'EMAIL' });
    expect(again.statusCode).toBe(400); expect(again.json().error).toMatch(/already in the queue/);
    const noAtt = { ...file, base64: Buffer.from(['From: a@b.example', 'Subject: hello', '', 'no attachment'].join('\r\n')).toString('base64') };
    expect((await call('POST', '/api/indexer/items', { file: noAtt, source: 'EMAIL' })).json().error).toMatch(/no PDF/);
  });
});

describe('v46j work owners (point 1)', () => {
  const ask = (key: string, values: any) => call('POST', '/api/masters/work_owner/requests', { action: 'UPDATE', key, values, reason: 'test' }, fin1);
  it('a change that would give a second "All" row is refused when requested, in plain words', async () => {
    const po = (await pool.query(`SELECT id FROM work_owner WHERE work_type='INDEXING' AND location='Mundra' AND bill_kind='PO'`)).rows[0].id;
    const non = (await pool.query(`SELECT id FROM work_owner WHERE work_type='INDEXING' AND location='Mundra' AND bill_kind='NONPO'`)).rows[0].id;
    const r = await ask(String(non), { bill_kind: 'ALL' });
    expect(r.statusCode).toBe(400); expect(r.json().error).toMatch(/Indexing · Mundra already has a PO row/);
    // the clash Mitesh met: PO row already turned into All, then NONPO -> All
    await pool.query(`UPDATE work_owner SET bill_kind='ALL' WHERE id=$1`, [po]);
    const r2 = await ask(String(non), { bill_kind: 'ALL' });
    expect(r2.statusCode).toBe(400); expect(r2.json().error).toMatch(/Indexing · Mundra · All already exists/);
    await pool.query(`UPDATE work_owner SET bill_kind='PO' WHERE id=$1`, [po]);
    // owners on separate PO / NONPO rows are fine and approve
    const ok = await ask(String(non), { owner1_login: 'sunil.uat@dorfketal.com', owner2_login: 'amarjeet.uat@dorfketal.com' });
    expect(ok.json().error ?? '').toBe(''); expect(ok.statusCode).toBe(200);
    expect((await call('POST', `/api/change-requests/${ok.json().id}/approve`, {}, fin2)).statusCode).toBe(200);
    expect((await pool.query(`SELECT owner1_name FROM work_owner WHERE id=$1`, [non])).rows[0].owner1_name).toBe('Sunil Valjibhai Chavda');
  });
  it('a request that became a clash after it was raised is refused at approval with a message, not "Something went wrong"', async () => {
    const non = (await pool.query(`SELECT id FROM work_owner WHERE work_type='AP_REVIEW' AND location='Mundra' AND bill_kind='NONPO'`)).rows[0].id;
    const po = (await pool.query(`SELECT id FROM work_owner WHERE work_type='AP_REVIEW' AND location='Mundra' AND bill_kind='PO'`)).rows[0].id;
    await pool.query(`UPDATE work_owner SET status='ENDED' WHERE id=$1`, [po]);
    const r = await ask(String(non), { bill_kind: 'ALL' });
    expect(r.statusCode).toBe(200);
    await pool.query(`UPDATE work_owner SET status='ACTIVE' WHERE id=$1`, [po]);
    const ap = await call('POST', `/api/change-requests/${r.json().id}/approve`, {}, fin2);
    expect(ap.statusCode).toBe(400); expect(ap.json().error).toMatch(/already has a PO row.*Reject this request/);
    expect((await pool.query(`SELECT bill_kind FROM work_owner WHERE id=$1`, [non])).rows[0].bill_kind).toBe('NONPO');
  });
});

describe('v46j views version label', () => {
  it('v1.36a is read with its letter and is not older than v1.36a', () => {
    const c = 'DK AP Portal V53 | views v1.36a (01-Dec-2026, portal v46h1) | Open POs';
    expect((c.match(/views v(1\.\d+[a-z]?)/) ?? [])[1]).toBe('1.36a');
    expect(older('1.36a', '1.36a')).toBe(false); expect(older('1.36', '1.36a')).toBe(true);
  });
});
