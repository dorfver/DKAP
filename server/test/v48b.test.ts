// v48b (Decision Log 4.11 / 4.12, Mitesh 11-Dec 20:55 Document2, 20:58 "all agree from A to E", 21:12, 21:32): customs master of
// import BOEs and export shipping bills. Reader output = real ICEGATE copies read by the customs-reader service (test/fixtures/customs).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { setOracleSource } from '../src/lib/oracle.js';
import { billRefs, customsCfg, customsForInvoice, customsReadTick, docFrom, icegateStamp, isCustomsMail, isoDate, readFile, setCustomsReader, squash, storeFile } from '../src/lib/customs.js';
import { backlogTick, resumeBacklog, startBacklog } from '../src/lib/customsBacklog.js';
import { intakeRun } from '../src/lib/mailIntake.js';
import { freshApp, makeUser, signIn } from './helpers.js';

setOracleSource({ async select() { return []; }, async call(p: string) { throw new Error('unexpected ' + p); } });
const FX = (n: string) => JSON.parse(readFileSync(join(process.cwd(), 'test/fixtures/customs', `${n}.json`), 'utf8'));
const BOE_15 = '303769310082026INAJM6BE1110920261324';      // Z, 15 containers, master BL EGLV091600396112, IGM 1205925
const BOE_LIC = '855634509042026INAJM6BE1090420261512';     // 21 RoDTEP licence debits
const SB_LEO = '904553827112026INNSA1SB22281120261057';     // SB 9045538 LEO, container MSNU3664810, export invoice DPRE/26-27/0189
const SB_FIRST = '941301609122026INAJM6SB21091220261132';   // SB 9413016 first copy

// the reader stand-in: a "PDF" is the name of its fixture (or a doc object), as the service would return it
const pdfOf = (doc: any) => Buffer.from('%PDF-1.4 ' + JSON.stringify(doc));
let readerDown = false;
setCustomsReader(async (b: Buffer) => {
  if (readerDown) throw new Error('connect ECONNREFUSED customs-reader:8090');
  const t = b.toString('utf8');
  if (!t.startsWith('%PDF-1.4 ')) return { ok: false, error: 'Not a PDF file' };
  const doc = JSON.parse(t.slice(9));
  if (doc.notIcegate) return { ok: false, error: 'Not an ICEGATE Bill of Entry or Shipping Bill copy' };
  return { ok: true, doc, reader: 'test reader' };
});

let app: FastifyInstance; let fin: string; let finId: number; let adm: string; let caseId: number; let otherCase: number; let taloja: number; let gstSite: number;
const bill = async (o: { num: string; date?: string; status?: string; lines: any[]; caseId?: number }) => {
  const id = Number((await pool.query(`INSERT INTO invoice(case_id, submitted_by, kind, doc_type, invoice_num, invoice_date, sup_gst_site_id, ou_location_id, org_id,
      taxable_total, gst_total, invoice_total, status) VALUES ($1,$2,'NONPO','Tax Invoice',$3,$4,$5,$6,722,1000,0,1000,$7) RETURNING id`,
    [o.caseId ?? caseId, finId, o.num, o.date ?? '2026-12-01', gstSite, taloja, o.status ?? 'AP_REVIEW'])).rows[0].id);
  let n = 0;
  for (const l of o.lines) await pool.query(`INSERT INTO invoice_line(invoice_id, line_no, description, hsn_sac, qty, rate, taxable, gst_type, gst_rate, gst_amount, import_ref, import_ref_type, container_no, sales_doc_no)
      VALUES ($1,$2,$3,$4,1,1000,1000,'NONE',0,0,$5,$6,$7,$8)`, [id, ++n, l.desc ?? 'Clearing charges', l.sac ?? '996713', l.importRef ?? null, l.importRefType ?? null, l.container ?? null, l.salesDoc ?? null]);
  return id;
};
const add = async (fixture: string, name?: string, patch: any = {}) => {
  const f = await storeFile(pool, { name: name ?? `${fixture}.pdf`, bytes: pdfOf({ ...FX(fixture), ...patch }), source: 'UPLOAD' });
  return readFile(pool, f.id);
};

beforeAll(async () => {
  app = await freshApp();
  const ou = readFileSync(join(process.cwd(), 'db/seed/ou_location.json'), 'utf8');
  await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active, note)
    SELECT org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, COALESCE(sez,false), COALESCE(isd,false), COALESCE(active,true), note
      FROM json_populate_recordset(NULL::ou_location, $1::json)`, [ou]);
  taloja = Number((await pool.query(`SELECT id FROM ou_location WHERE org_id=722 AND inv_org_id=726`)).rows[0].id);
  finId = await makeUser('fin48b@dorfketal.com', ['AP_FINANCE']); await makeUser('adm48b@dorfketal.com', ['ADMIN']);
  fin = await signIn(app, 'fin48b@dorfketal.com'); adm = await signIn(app, 'adm48b@dorfketal.com');
  const mk = async (name: string, pan: string, vendor: number) => Number((await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, vendor_id, supplier_number, pan)
     VALUES ('NEW','ACTIVE',$1,'c@example.com','{722}','x','x','x',$2,$3,$4,$5) RETURNING id`, [name, finId, vendor, String(vendor), pan])).rows[0].id);
  caseId = await mk('H MANGALDAS AND CO', 'AAAFH2136E', 5114801); otherCase = await mk('OTHER CHA LTD', 'AABCO1234F', 5114802);
  gstSite = Number((await pool.query(`INSERT INTO supplier_site(case_id, reg_type, gstin, state_code, city) VALUES ($1,'Registered','27AAAFH2136E1ZQ','27','MUMBAI') RETURNING id`, [caseId])).rows[0].id);
});
afterAll(async () => { setCustomsReader(null); await app.close(); });

describe('v48b ICEGATE mails (4.12, 21:12): sender and subject, spaces and case ignored', () => {
  it('recognises the four ICEGATE subjects with their double spaces, and only from ICEGATE', async () => {
    const cfg = await customsCfg(pool);
    for (const s of ['Electronic first copy of BoE for Bill of Entry', 'Electronic Final OOC copy of BoE for Bill of Entry',
      'Electronic First copy of SB   for Shipping Bill', 'Electronic Final  LEO copy of SB   for Shipping Bill'])
      expect(isCustomsMail(cfg, 'noreply@icegate.gov.in', s)).toBe(true);
    expect(isCustomsMail(cfg, 'NoReply@IceGate.gov.in', 'electronic final  leo copy of sb')).toBe(true);
    expect(isCustomsMail(cfg, 'mitesh.katelia@dorfketal.com', 'Electronic Final OOC copy of BoE')).toBe(false);   // forwarded by hand: not ICEGATE
    expect(isCustomsMail(cfg, 'noreply@icegate.gov.in', 'ICEGATE password expiry')).toBe(false);
    expect(squash('A  b   C')).toBe('a b c');
  });
  it('reads dates and ICEGATE stamps as printed', () => {
    expect(isoDate('10/08/2026')).toBe('2026-08-10'); expect(isoDate('11-09-2026')).toBe('2026-09-11'); expect(isoDate('27-NOV-26')).toBe('2026-11-27');
    expect(icegateStamp('904553827112026INNSA1SB22281120261057.pdf')).toBe('202611281057');
  });
});

describe('v48b reader result -> document', () => {
  it('BOE: number, date, BL, containers, invoices; totals from the item lines; Dorf Ketal by PAN', () => {
    const r = docFrom(FX(BOE_15), ['AAACD3819P']);
    expect(r).toMatchObject({ doc_type: 'BOE', doc_key: 'BOE/INAJM6/3037693/2026-08-10', doc_no: '3037693', copy: 'FINAL', be_type: 'Z', is_dkcil: true,
      igm_no: '1205925', mawb_no: 'EGLV091600396112', n_containers: 15, leo_ooc_date: '2026-09-11', check_result: 'OK' });
    expect(r.amounts).toMatchObject({ bcd: 2487199.1, igst: 6461743.4, totalDuty: 9197662.4 });
    expect(r.amounts.assessableValue).toBeCloseTo(33162655.23, 1);
    expect(r.refs.filter(x => x.kind === 'CONTAINER')).toHaveLength(15);
    expect(r.refs).toContainEqual({ kind: 'BL', value: 'EGLV091600396112' });
    expect(r.refs).toContainEqual({ kind: 'INVOICE', value: 'IN95/2607005001' });
    expect(docFrom(FX(BOE_LIC), ['AAACD3819P']).amounts.licenceDebitDuty).toBe(462.4);
  });
  it('SB: LEO = final, FOB / drawback / RoDTEP, export invoice and container indexed', () => {
    const r = docFrom(FX(SB_LEO), ['AAACD3819P']);
    expect(r).toMatchObject({ doc_type: 'SB', doc_no: '9045538', doc_date: '2026-11-27', copy: 'FINAL', is_dkcil: true, leo_ooc_date: '2026-11-28', container_nos: 'MSNU3664810' });
    expect(r.amounts).toMatchObject({ fobInr: 5780915.45, drawback: 69371, rodtep: 40466 });
    expect(r.refs).toContainEqual({ kind: 'INVOICE', value: 'DPRE/26-27/0189' });
    expect(docFrom(FX(SB_FIRST), ['AAACD3819P']).copy).toBe('FIRST');
    expect(docFrom(FX(SB_LEO), ['ZZZZZ9999Z']).is_dkcil).toBe(false);
  });
});

describe('v48b copies: final before first, every file kept, never read twice', () => {
  it('a first copy after the final one is kept but not used; the same file again is not stored twice', async () => {
    const a = await add(SB_LEO);
    expect(a.status).toBe('READ');
    const firstCopy = await add(SB_LEO, '904553827112026INNSA1SB21271120261819.pdf', { copy: 'FIRST', leo_date: null });
    expect(firstCopy.docId).toBe(a.docId);
    const d = (await pool.query(`SELECT copy, leo_ooc_date::text FROM customs_doc WHERE id=$1`, [a.docId])).rows[0];
    expect(d).toEqual({ copy: 'FINAL', leo_ooc_date: '2026-11-28' });
    expect((await pool.query(`SELECT used FROM customs_file WHERE doc_id=$1 ORDER BY id`, [a.docId])).rows.map(r => r.used)).toEqual([true, false]);
    const again = await storeFile(pool, { name: 'x.pdf', bytes: pdfOf(FX(SB_LEO)), source: 'EMAIL' });
    expect(again.isNew).toBe(false);
  });
  it('the final copy replaces a first copy received earlier', async () => {
    const f = await add(SB_FIRST);
    expect((await pool.query(`SELECT copy FROM customs_doc WHERE id=$1`, [f.docId])).rows[0].copy).toBe('FIRST');
    await add(SB_FIRST, '941301609122026INAJM6SB22101220261200.pdf', { copy: 'LEO', leo_date: '2026-12-10', leo_no: '9/77' });
    expect((await pool.query(`SELECT copy, leo_ooc_date::text AS d FROM customs_doc WHERE id=$1`, [f.docId])).rows[0]).toEqual({ copy: 'FINAL', d: '2026-12-10' });
    expect((await pool.query(`SELECT action FROM audit_event WHERE entity='customs_doc' AND entity_key=$1 AND action LIKE 'CUSTOMS%' ORDER BY id`, [String(f.docId)])).rows.map(r => r.action))
      .toEqual(['CUSTOMS_DOC_ADDED', 'CUSTOMS_COPY_REPLACED']);
  });
  it('a PDF that is no ICEGATE copy goes to Not readable; reader down = tried again, then Not readable', async () => {
    expect((await add(SB_LEO, 'invoice.pdf', { notIcegate: true })).status).toBe('NOT_READABLE');
    readerDown = true;
    const f = await storeFile(pool, { name: 'later.pdf', bytes: pdfOf({ ...FX(BOE_LIC) }), source: 'UPLOAD' });
    expect((await readFile(pool, f.id)).status).toBe('RETRY');
    expect((await pool.query(`SELECT status, tries FROM customs_file WHERE id=$1`, [f.id])).rows[0]).toEqual({ status: 'NEW', tries: 1 });
    readerDown = false;
    expect(await customsReadTick(pool)).toBeGreaterThanOrEqual(1);
    expect((await pool.query(`SELECT status FROM customs_file WHERE id=$1`, [f.id])).rows[0].status).toBe('READ');
  });
});

describe('v48b mail intake: ICEGATE mails to the customs master, not to the Indexer', () => {
  it('stores the PDF, logs the mail as CUSTOMS and moves it to "Customs processed"', async () => {
    Object.assign(config.graph, { tenantId: 't-1', clientId: 'c-1', clientSecret: 'secret', mailbox: 'aptestho@dorfketal.com' });
    await pool.query(`UPDATE setting SET value = value || '{"enabled":true}'::jsonb WHERE key='mail_intake'`);
    const moved: string[] = [];
    const pdf = pdfOf(FX(BOE_15)).toString('base64');
    const f: typeof fetch = (async (u: any, init: any = {}) => {
      const url = String(u); const ok = (b: any) => new Response(JSON.stringify(b), { status: 200 });
      if (url.includes('/oauth2/v2.0/token')) return ok({ access_token: 'tok' });
      if (url.includes('/mailFolders/inbox/messages')) return ok({ value: [
        { id: 'c1', internetMessageId: '<ice1@x>', subject: 'Electronic Final OOC copy of BoE for Bill of Entry', from: { emailAddress: { address: 'noreply@icegate.gov.in' } }, receivedDateTime: '2026-09-11T08:00:00Z', hasAttachments: true }] });
      if (url.endsWith('/messages/c1/attachments')) return ok({ value: [{ '@odata.type': '#microsoft.graph.fileAttachment', name: `${BOE_15}.pdf`, contentBytes: pdf }] });
      if (url.includes('/mailFolders?$filter')) return ok({ value: [{ id: 'F-CP' }] });
      if (url.includes('/move')) { moved.push(JSON.parse(init.body).destinationId); return ok({}); }
      throw new Error('unexpected ' + url);
    }) as any;
    const r = await intakeRun(pool, f);
    expect(r).toMatchObject({ mails: 1, items: 0, customs: 1 });
    expect(moved).toEqual(['F-CP']);
    expect((await pool.query(`SELECT status, items FROM mail_intake WHERE message_id='<ice1@x>'`)).rows[0]).toEqual({ status: 'CUSTOMS', items: 1 });
    expect((await pool.query(`SELECT count(*)::int AS n FROM index_item WHERE mail_subject LIKE 'Electronic%'`)).rows[0].n).toBe(0);
    await customsReadTick(pool);
    expect((await pool.query(`SELECT d.doc_no, f.source FROM customs_file f JOIN customs_doc d ON d.id=f.doc_id WHERE f.mail_id='<ice1@x>'`)).rows[0]).toEqual({ doc_no: '3037693', source: 'EMAIL' });
  });

  it('backlog folder (21:32): the Admin job reads it page by page, leaves the mails, keeps each file once; resume after a failure', async () => {
    const pages: Record<string, any> = {
      first: { value: [{ id: 'b1', subject: 'Electronic Final  LEO copy of SB   for Shipping Bill', from: { emailAddress: { address: 'noreply@icegate.gov.in' } }, hasAttachments: true },
                       { id: 'b2', subject: 'RE: something', from: { emailAddress: { address: 'x@y' } }, hasAttachments: false }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next-page' },
      next: { value: [{ id: 'b3', subject: 'Electronic Final OOC copy of BoE for Bill of Entry', from: { emailAddress: { address: 'noreply@icegate.gov.in' } }, hasAttachments: true }] },
    };
    let failNext = true;
    const f: typeof fetch = (async (u: any) => {
      const url = String(u); const ok = (b: any) => new Response(JSON.stringify(b), { status: 200 });
      if (url.includes('/oauth2/v2.0/token')) return ok({ access_token: 'tok' });
      if (url.includes('/mailFolders?$filter')) return ok({ value: [{ id: 'F-BL' }] });
      if (url.includes('/mailFolders/F-BL/messages')) return ok(pages.first);
      if (url === 'https://graph.microsoft.com/v1.0/next-page') { if (failNext) { failNext = false; return new Response('{"error":{"message":"throttled"}}', { status: 429 }); } return ok(pages.next); }
      if (url.endsWith('/messages/b1/attachments')) return ok({ value: [{ '@odata.type': '#microsoft.graph.fileAttachment', name: `${SB_LEO}.pdf`, contentBytes: pdfOf(FX(SB_LEO)).toString('base64') }] });
      if (url.endsWith('/messages/b3/attachments')) return ok({ value: [{ '@odata.type': '#microsoft.graph.fileAttachment', name: `${BOE_LIC}.pdf`, contentBytes: pdfOf(FX(BOE_LIC)).toString('base64') + '' }] });
      throw new Error('unexpected ' + url);
    }) as any;
    const admId = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='adm48b@dorfketal.com'`)).rows[0].id);
    const run = await startBacklog(pool, admId);
    expect(await backlogTick(pool, f)).toBe(2);
    expect((await pool.query(`SELECT mails, files, new_files, status FROM customs_backlog_run WHERE id=$1`, [run])).rows[0]).toEqual({ mails: 2, files: 1, new_files: 0, status: 'RUNNING' });
    await backlogTick(pool, f);                                                // next page throttled: FAILED, kept where it stopped
    expect((await pool.query(`SELECT status, next_link FROM customs_backlog_run WHERE id=$1`, [run])).rows[0]).toMatchObject({ status: 'FAILED', next_link: 'https://graph.microsoft.com/v1.0/next-page' });
    await resumeBacklog(pool, admId, run);
    expect(await backlogTick(pool, f)).toBe(1);
    expect((await pool.query(`SELECT mails, files, status FROM customs_backlog_run WHERE id=$1`, [run])).rows[0]).toEqual({ mails: 3, files: 2, status: 'DONE' });
    Object.assign(config.graph, { tenantId: '', clientId: '', clientSecret: '', mailbox: '' });
  });
});

describe('v48b bill references (Document2 point 4): any reference links the bill, none is mandatory', () => {
  it('collects BOE / SB / BL / container / DK invoice references from the lines', () => {
    const r = billRefs([{ line_no: 1, import_ref: '3037693', import_ref_type: 'BOE', container_no: 'EGHU3560589, EGSU2147682' },
      { line_no: 2, sales_doc_no: 'DPRE/26-27/0189' }, { line_no: 3, import_ref: 'MSNU3664810' }]);
    expect(r.refs.map(x => `${x.lineNo}:${x.kind}:${x.value}`)).toEqual(['1:BOE:3037693', '1:CONTAINER:EGHU3560589', '1:CONTAINER:EGSU2147682', '2:DK_INVOICE:DPRE/26-27/0189', '3:CONTAINER:MSNU3664810']);
    expect(r.customsRefs).toBe(4);   // the DK invoice alone does not make check A apply
  });
});

describe('v48b checks A-E on the bill and the Stop at Send (Mitesh 20:58 "all agree from A to E")', () => {
  it('found by container only, Dorf Ketal, dated after: A / B / E pass and the documents are listed', async () => {
    const id = await bill({ num: 'CHA-1', date: '2026-09-20', lines: [{ container: 'EGSU 2147682' }] });
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.customs.docs.map((d: any) => d.doc_no)).toEqual(['3037693']);
    const c = Object.fromEntries(v.checks.filter((x: any) => x.area === 'Customs').map((x: any) => [x.check.slice(0, 1), x.result]));
    expect(c).toEqual({ A: 'PASS', B: 'PASS', D: 'PASS', E: 'PASS' });
  });
  it('A: no reference matches -> Warning; the bill links by itself once the copy arrives', async () => {
    const id = await bill({ num: 'CHA-2', lines: [{ importRef: '2000044', importRefType: 'BOE' }] });
    let v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.checks.find((x: any) => x.check.startsWith('A '))).toMatchObject({ result: 'WARN', owner: 'Finance' });
    await add('200004420062026INAJM6BE1220620261117');
    v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.checks.find((x: any) => x.check.startsWith('A ')).result).toBe('PASS');
  });
  it('B: another company\'s BOE -> Stop; Send needs a reason (logged)', async () => {
    await add(BOE_LIC, 'other.pdf', { be_no: '7777777', importer_gstin: '27AABCX1234X1Z5', importer_name: 'CUSTOMER BUYING FROM SEZ' });
    const id = await bill({ num: 'CHA-3', lines: [{ importRef: '7777777', importRefType: 'BOE' }] });
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.checks.find((x: any) => x.check.startsWith('B '))).toMatchObject({ result: 'FAIL', owner: 'Finance' });
    expect(v.customs.stops).toHaveLength(1);
    const r = await app.inject({ method: 'POST', url: `/api/invoices/${id}/send`, payload: {}, headers: { cookie: fin } });
    expect(r.statusCode).toBe(400); expect(r.json().customsConfirmNeeded).toBe(true);
    await app.inject({ method: 'POST', url: `/api/invoices/${id}/send`, payload: { customsConfirm: 'Re-billed to the customer, approved by AP Manager' }, headers: { cookie: fin } });
    expect((await pool.query(`SELECT new_value FROM audit_event WHERE action='INVOICE_CUSTOMS_CONFIRMED' AND entity_key=$1`, [String(id)])).rows[0].new_value.reason)
      .toBe('Re-billed to the customer, approved by AP Manager');
  });
  it('C: the BOE number and the container on one line point to different documents -> Warning', async () => {
    const id = await bill({ num: 'CHA-4', date: '2026-12-05', lines: [{ importRef: '3037693', importRefType: 'BOE', container: 'MSNU3664810' }] });
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${id}`, headers: { cookie: fin } })).json();
    expect(v.checks.find((x: any) => x.check.startsWith('C '))).toMatchObject({ result: 'WARN' });
  });
  it('D: same supplier, same charge, same document -> Stop as a possible duplicate; another supplier or charge is fine', async () => {
    const a = await bill({ num: 'FWD-1', date: '2026-12-02', lines: [{ salesDoc: 'DPRE/26-27/0189', container: 'MSNU3664810', sac: '996521' }] });
    await app.inject({ method: 'GET', url: `/api/invoices/${a}`, headers: { cookie: fin } });
    const b = await bill({ num: 'FWD-2', date: '2026-12-03', lines: [{ importRef: '9045538', importRefType: 'SB', sac: '996521' }] });
    const v = (await app.inject({ method: 'GET', url: `/api/invoices/${b}`, headers: { cookie: fin } })).json();
    expect(v.checks.find((x: any) => x.check.startsWith('D '))).toMatchObject({ result: 'FAIL' });
    expect(v.checks.find((x: any) => x.check.startsWith('D ')).message).toContain('FWD-1');
    const c = await bill({ num: 'FWD-3', date: '2026-12-03', lines: [{ importRef: '9045538', importRefType: 'SB', sac: '998599' }] });   // other charge
    expect((await customsForInvoice(pool, c)).stops).toEqual([]);
    const o = await bill({ num: 'OTH-1', date: '2026-12-03', caseId: otherCase, lines: [{ importRef: '9045538', importRefType: 'SB', sac: '996521' }] });
    expect((await customsForInvoice(pool, o)).stops).toEqual([]);
    await pool.query(`UPDATE invoice SET status='REJECTED' WHERE id=$1`, [a]);                                     // a rejected bill does not count
    expect((await customsForInvoice(pool, b)).stops).toEqual([]);
  });
  it('E: bill dated before the document -> Warning; v48e (4.33): a shipping bill from an unusual port -> Info only, BOEs not checked for the port', async () => {
    const id = await bill({ num: 'CHA-5', date: '2026-08-01', lines: [{ importRef: '3037693', importRefType: 'BOE' }] });
    expect((await customsForInvoice(pool, id)).checks.find(x => x.check.startsWith('E '))!.result).toBe('WARN');
    await pool.query(`UPDATE setting SET value='{"722":["INNSA1","INBOM4"]}'::jsonb WHERE key='customs_unit_ports'`);
    const id2 = await bill({ num: 'CHA-6', date: '2026-10-01', lines: [{ importRef: '3037693', importRefType: 'BOE' }] });
    const c2 = (await customsForInvoice(pool, id2)).checks;
    expect(c2.find(x => x.check === 'E · Usual port')).toBeUndefined();            // import: any port
    expect(c2.find(x => x.check === 'E · Dates')!.result).toBe('PASS');
    await pool.query(`UPDATE setting SET value='{"722":["INBOM4"]}'::jsonb WHERE key='customs_unit_ports'`);   // SB 9045538 is INNSA1
    const id3 = await bill({ num: 'CHA-7', date: '2026-12-20', lines: [{ importRef: '9045538', importRefType: 'SB', sac: '996521' }] });
    const e3 = (await customsForInvoice(pool, id3)).checks.find(x => x.check === 'E · Usual port')!;
    expect(e3.result).toBe('INFO'); expect(e3.message).toMatch(/not a usual export port/);
    expect((await customsForInvoice(pool, id3)).stops.join(' ')).not.toMatch(/port/);
    await pool.query(`UPDATE setting SET value='{}'::jsonb WHERE key='customs_unit_ports'`);
  });
  it('a bill without customs references gets no customs rows; the supplier never sees them', async () => {
    const id = await bill({ num: 'LOCAL-1', lines: [{ desc: 'Local transport', salesDoc: 'TAL/26-27/1' }] });
    expect((await customsForInvoice(pool, id)).applies).toBe(false);
  });
});

describe('v48b Customs master page: who sees what', () => {
  it('AP Finance searches by container / BL / invoice and opens the copy; uploads and re-reads are Admin only', async () => {
    let r = await app.inject({ method: 'GET', url: '/api/customs/docs?q=EGSU2147682', headers: { cookie: fin } });
    expect(r.json().rows.map((x: any) => x.docNo)).toEqual(['3037693']);
    r = await app.inject({ method: 'GET', url: '/api/customs/docs?q=DPRE/26-27/0189&type=SB', headers: { cookie: fin } });
    expect(r.json().rows[0]).toMatchObject({ docNo: '9045538', copy: 'FINAL', isDkcil: true });
    const d = (await app.inject({ method: 'GET', url: `/api/customs/docs/${r.json().rows[0].id}`, headers: { cookie: fin } })).json();
    expect(d.files.length).toBeGreaterThanOrEqual(2); expect(d.bills.length).toBeGreaterThanOrEqual(1);
    expect((await app.inject({ method: 'GET', url: `/api/customs/files/${d.files[0].id}`, headers: { cookie: fin } })).headers['content-type']).toBe('application/pdf');
    expect((await app.inject({ method: 'POST', url: '/api/customs/upload', payload: { files: [{ name: 'a.pdf', base64: 'JVBERi0x' }] }, headers: { cookie: fin } })).statusCode).toBe(403);
    const up = await app.inject({ method: 'POST', url: '/api/customs/upload', payload: { files: [{ name: `${BOE_LIC}.pdf`, base64: pdfOf(FX(BOE_LIC)).toString('base64') }, { name: 'n.txt', base64: 'aGVsbG8=' }] }, headers: { cookie: adm } });
    expect(up.json()).toEqual({ new: 0, alreadyThere: 1, skipped: 1 });
    const st = (await app.inject({ method: 'GET', url: '/api/customs/status', headers: { cookie: fin } })).json();
    expect(st.counts.boe).toBeGreaterThanOrEqual(3); expect(st.reader.ok).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/api/customs/docs.xlsx', headers: { cookie: fin } })).statusCode).toBe(200);
  });
  it('suppliers and other staff roles have no access', async () => {
    await makeUser('req48b@dorfketal.com', ['REQUESTER']);
    const req = await signIn(app, 'req48b@dorfketal.com');
    expect((await app.inject({ method: 'GET', url: '/api/customs/docs', headers: { cookie: req } })).statusCode).toBe(403);
  });
});
