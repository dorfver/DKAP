// v46i (Mitesh 02-Dec "finalized"; Decision Log 3.40-3.42): reading order and retry, bill-to location, UAT mail allow-list,
// invoice mailbox through Microsoft Graph, lane rates of transport bills, unit names instead of ids, note per audience.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { freshApp, makeUser, signIn } from './helpers.js';
import { isoDate, textAiDiffs, textHeaderFields } from '../src/lib/reader/textHeader.js';
import { isTransient } from '../src/lib/reader/ai.js';
import { billToBlock, dkLocationPick } from '../src/lib/reader/tidy.js';
import { readingTick } from '../src/lib/reader/reader.js';
import { allowed } from '../src/lib/mail.js';
import { intakeRun, usableAttachments } from '../src/lib/mailIntake.js';
import { laneRates, lineChecks } from '../src/lib/agreements.js';
import { ouName, ouNames } from '../src/lib/ou.js';

let app: FastifyInstance;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); });

const WOWTRUCK = `WOWTRUCK TECHNOLOGIES PVT LTD  GSTIN: 27AAECE0871E1ZV
To
DORF-KETAL CHEMICALS INDIA LIMITED
Address: W-165B,W-166B,W-167B, J-10/2,J-10/3,J-11/1, MIDC Taloja Raigad
Maharashtra - 410208, India  GSTIN: 27AAACD3819P1ZB
Consignee (Ship to)  DORF-KETAL CHEMICALS INDIA LIMITED  Malad
Invoice No: WT102650075
Invoice Date: 08-10-2026
Approver: 1st Approver-Manoj Gawankar Sir, AIRPORT TO MALAD, BILL TO MALAD
Freight Income - Intercity TRANSPORT RS. 429   996511   429.00
Total Taxable Value  429.00
Total CGST 38.61
Total SGST 38.61
Grand Total ₹ 506.22`;

describe('3.42 pt 4: PDF text header, retry, bill-to location', () => {
  it('reads labelled header fields from the PDF text; lines are not read from the text', () => {
    expect(textHeaderFields([WOWTRUCK])).toEqual({ invoice_number: 'WT102650075', invoice_date: '2026-10-08', total_amount: 506.22, taxable_amount: 429, cgst: 38.61, sgst: 38.61 });
    expect(textHeaderFields(['Invoice No. Date 12'])).toEqual({});                 // "Date" is not an invoice number
    expect(isoDate('8-Oct-26')).toBe('2026-10-08'); expect(isoDate('31/02/2026')).toBeNull();
    expect(textAiDiffs({ invoice_number: 'WT102650075', total_amount: 506.22 }, { invoice_number: 'WT1O2650075', total_amount: 506.22 }))
      .toEqual(['invoice number: PDF text WT102650075, AI WT1O2650075']);
  });
  it('a network failure or an overloaded service is tried again; a refused request is not', () => {
    expect(isTransient(new Error('fetch failed'))).toBe(true);
    expect(isTransient(Object.assign(new Error('AI service 529: overloaded'), { status: 529 }))).toBe(true);
    expect(isTransient(Object.assign(new Error('AI service 400: bad request'), { status: 400 }))).toBe(false);
  });
  it('the bill-to block stops at the consignee; PIN first, then the town; GSTIN and address of different units go to the Indexer', async () => {
    expect(billToBlock(WOWTRUCK)).toMatch(/410208/); expect(billToBlock(WOWTRUCK)).not.toMatch(/Malad/);
    await pool.query(`DELETE FROM ou_location WHERE location_id IN (991,992,993)`);
    await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, postal_code, town) VALUES
      (722,'DKCT Taloja OU','11',726,991,'TALOJA','Taloja','27AAACD3819P1ZB','27','103','410208','Taloja'),
      (722,'DKCT Taloja OU','11',727,992,'MALAD HO','Malad HO','27AAACD3819P1ZB','27','101','400064','Mumbai'),
      (1193,'DKCD Dahej OU','13',1200,993,'DAHEJ','Dahej','24AAACD3819P1ZC','24','111','392130','Dahej')`);
    const taloja = Number((await pool.query(`SELECT id FROM ou_location WHERE location_id=991`)).rows[0].id);
    expect((await dkLocationPick(pool, '27AAACD3819P1ZB', WOWTRUCK)).id).toBe(taloja);          // shared GSTIN: PIN 410208 in the bill-to block
    expect((await dkLocationPick(pool, null, WOWTRUCK)).id).toBe(taloja);                       // no GSTIN read: the bill-to address alone
    const clash = await dkLocationPick(pool, '24AAACD3819P1ZC', WOWTRUCK);                      // Dahej GSTIN, Taloja address
    expect(clash.id).toBeNull(); expect(clash.note).toMatch(/GSTIN 24AAACD3819P1ZC is Dahej, the bill-to address is Taloja/);
  });
  it('an AI call that fails on the network is queued again (1, 3, 6 minutes), then read', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    await pool.query(`UPDATE setting SET value = value || '{"enabled":true,"monthlyCapUsd":50}'::jsonb WHERE key='ai_reading'`);
    const sup = (await makeUser('v46i.sup@example.com', ['SUPPLIER'], 'SUPPLIER'), await signIn(app, 'v46i.sup@example.com'));
    const png = Buffer.alloc(30_000, 1); // not an image the QR finder reads: AI only
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    void png;
    const id = (await app.inject({ method: 'POST', url: '/api/reading', headers: { cookie: sup }, payload: { purpose: 'INVOICE', file: { fileName: 'scan.png', mime: 'image/png', base64: pngB64 } } })).json().id;
    let down = true;
    const f: typeof fetch = (async (_u: any, init: any) => {
      if (down) throw new TypeError('fetch failed');
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({ content: [{ type: 'tool_use', name: body.tool_choice?.name ?? 'record_invoice', input: { document_type: 'tax invoice', seller_name: 'X', invoice_number: 'A1', invoice_date: '2026-11-01', total_amount: 118, taxable_amount: 100, cgst: 9, sgst: 9, lines: [] } }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200 });
    }) as any;
    await readingTick(f);
    let r = (await pool.query(`SELECT status, retries, next_try_at > now() AS later FROM doc_reading WHERE id=$1`, [id])).rows[0];
    expect(r).toMatchObject({ status: 'QUEUED', retries: 1, later: true });
    await readingTick(f);                                                       // not due yet: nothing happens
    expect((await pool.query(`SELECT retries FROM doc_reading WHERE id=$1`, [id])).rows[0].retries).toBe(1);
    down = false; await pool.query(`UPDATE doc_reading SET next_try_at = now() - interval '1 second' WHERE id=$1`, [id]);
    await readingTick(f);
    r = (await pool.query(`SELECT status, result->>'invoice_number' AS inv FROM doc_reading WHERE id=$1`, [id])).rows[0];
    expect(r).toEqual({ status: 'DONE', inv: 'A1' });
    delete process.env.ANTHROPIC_API_KEY;
  });
});

describe('3.41: UAT mail allow-list and the invoice mailbox', () => {
  it('only addresses on mail_allow_to are sent outside PROD; an empty list sends nothing', async () => {
    await pool.query(`UPDATE setting SET value='[]'::jsonb WHERE key='mail_allow_to'`);
    expect(await allowed(pool, 'mitesh.katelia@dorfketal.com')).toBe(false);
    await pool.query(`UPDATE setting SET value='["Mitesh.Katelia@dorfketal.com"]'::jsonb WHERE key='mail_allow_to'`);
    expect(await allowed(pool, 'mitesh.katelia@dorfketal.com')).toBe(true);
    expect(await allowed(pool, 'someone@supplier.example')).toBe(false);
    expect(await allowed(pool, 'mitesh.katelia@dorfketal.com, someone@supplier.example')).toBe(false);
  });

  it('keeps PDF / image attachments, not inline logos', () => {
    const pdf = Buffer.from('%PDF-1.4 test').toString('base64'), logo = Buffer.alloc(500, 1).toString('base64'), photo = Buffer.alloc(60_000, 1).toString('base64');
    const a = usableAttachments([{ '@odata.type': '#microsoft.graph.fileAttachment', name: 'INV-1.pdf', contentBytes: pdf },
      { '@odata.type': '#microsoft.graph.fileAttachment', name: 'logo.png', contentBytes: logo, isInline: true },
      { '@odata.type': '#microsoft.graph.fileAttachment', name: 'scan.JPG', contentBytes: photo },
      { '@odata.type': '#microsoft.graph.itemAttachment', name: 'fwd.msg' }, { '@odata.type': '#microsoft.graph.fileAttachment', name: 'sheet.xlsx', contentBytes: pdf }]);
    expect(a.map(x => [x.name, x.mime])).toEqual([['INV-1.pdf', 'application/pdf'], ['scan.JPG', 'image/jpeg']]);
  });

  it('reads new mails into the Indexer queue, moves them, never twice; a mail without an invoice goes to "Not an invoice"', async () => {
    Object.assign(config.graph, { tenantId: 't-1', clientId: 'c-1', clientSecret: 'secret', mailbox: 'aptestho@dorfketal.com' });
    await pool.query(`UPDATE setting SET value = value || '{"enabled":true}'::jsonb WHERE key='mail_intake'`);
    const pdf = Buffer.from('%PDF-1.4 invoice v46i ' + Date.now()).toString('base64');
    const moved: string[] = []; const created: string[] = [];
    const f: typeof fetch = (async (u: any, init: any = {}) => {
      const url = String(u); const ok = (b: any) => new Response(JSON.stringify(b), { status: 200 });
      if (url.includes('/oauth2/v2.0/token')) { expect(String(init.body)).toContain('client_credentials'); return ok({ access_token: 'tok' }); }
      expect(init.headers.authorization).toBe('Bearer tok');
      if (url.includes('/mailFolders/inbox/messages')) return ok({ value: [
        { id: 'm1', internetMessageId: '<a1@x>', subject: 'Invoice WT1', from: { emailAddress: { address: 'bills@wowtruck.example' } }, receivedDateTime: '2026-12-02T10:00:00Z', hasAttachments: true },
        { id: 'm2', internetMessageId: '<a2@x>', subject: 'Hello', from: { emailAddress: { address: 'x@y.example' } }, receivedDateTime: '2026-12-02T10:01:00Z', hasAttachments: false }] });
      if (url.endsWith('/messages/m1/attachments')) return ok({ value: [{ '@odata.type': '#microsoft.graph.fileAttachment', name: 'WT1.pdf', contentBytes: pdf }] });
      if (url.includes('/mailFolders?$filter')) return ok({ value: [] });
      if (url.endsWith('/mailFolders') && init.method === 'POST') { const n = JSON.parse(init.body).displayName; created.push(n); return ok({ id: `F-${n}` }); }
      if (url.includes('/move')) { moved.push(`${url.split('/messages/')[1].split('/')[0]}>${JSON.parse(init.body).destinationId}`); return ok({}); }
      throw new Error('unexpected ' + url);
    }) as any;
    const r1 = await intakeRun(pool, f);
    expect(r1).toEqual({ mails: 2, items: 1, skipped: 0, customs: 0, replies: 0 });   // v48b: customs counter, v48c: replies counter
    expect(moved).toEqual(['m1>F-Processed', 'm2>F-Not an invoice']);
    const item = (await pool.query(`SELECT i.ref, i.source, i.mail_from, i.created_by, r.file_name FROM index_item i JOIN doc_reading r ON r.id=i.reading_id WHERE i.intake_id IS NOT NULL ORDER BY i.id DESC LIMIT 1`)).rows[0];
    expect(item).toMatchObject({ source: 'EMAIL', mail_from: 'bills@wowtruck.example', created_by: null, file_name: 'WT1.pdf' });
    expect(item.ref).toMatch(/^EM\d{8}$/);
    const r2 = await intakeRun(pool, f);                                         // same mails still listed (move failed elsewhere): not read twice
    expect(r2.items).toBe(0); expect(r2.skipped).toBe(2);
    expect((await pool.query(`SELECT status FROM mail_intake ORDER BY id`)).rows.map(x => x.status)).toEqual(['DONE', 'NOT_INVOICE']);
    await expect(pool.query(`DELETE FROM mail_intake`)).rejects.toThrow();     // kept: no hard delete
    Object.assign(config.graph, { tenantId: '', clientId: '', clientSecret: '', mailbox: '' });
  });
});

describe('3.42 pt 8: lane rates of transport bills', () => {
  const rates = [
    { item: 'Freight', make: 'New Gajanan', vehicle_type: '16 MT capacity vehicle', from_place: 'Ambernath', to_place: 'Hyderabad', rate: 102000, currency: 'INR' },
    { item: 'Freight', make: 'Gajanan Good', vehicle_type: '16 MT capacity vehicle', from_place: 'Ambernath', to_place: 'Hyderabad', rate: 98000, currency: 'INR' },
    { item: 'Freight', make: 'Fast & Best', vehicle_type: 'Tempo', from_place: 'Ahmedabad', to_place: 'Dadra', rate: 21525, currency: 'INR' },
    { item: 'Australia · HAZ', make: 'Jaguar Shipping', vehicle_type: "20'", from_place: 'MUNDRA', to_place: 'Melbourne', rate: 1344, currency: 'USD' },
    { item: 'Australia · NON HAZ', make: 'Babaji Shivram', vehicle_type: "20'", from_place: 'MUNDRA', to_place: 'Melbourne', rate: 1160, currency: 'USD' }];
  const a = { agreement_no: 'OYA-26-2737', rate_currency: 'INR' };
  const o = { invoiceDate: '2026-10-08', tolerancePct: 0.1 };
  const line = (x: object) => ({ lineNo: 1, description: 'Freight', qty: 1, rate: 98000, taxable: 98000, laneFrom: 'Ambernath', laneTo: 'Hyderabad', vehicleType: '16 MT', ...x });
  it("uses the rate of the carrier named on the LR (option a)", () => {
    const c = lineChecks(a, [], rates, [line({ carrier: 'Gajanan Good' })], o);
    expect(c).toHaveLength(1); expect(c[0]).toMatchObject({ check: 'Line 1 lane rate', result: 'PASS' });
    const over = lineChecks(a, [], rates, [line({ carrier: 'Gajanan Good', rate: 101000, taxable: 101000 })], o)[0];
    expect(over.result).toBe('WARN'); expect(over.message).toMatch(/billed 101000 per trip, agreed 98000; over by 3000/);
  });
  it('several carriers and none named: Finance picks; lane or vehicle not in the card: WARN; HAZ picks the HAZ row; per trip', () => {
    expect(lineChecks(a, [], rates, [line({})], o)[0].message).toMatch(/no carrier named on the line; rates New Gajanan INR 102000, Gajanan Good INR 98000/);
    expect(lineChecks(a, [], rates, [line({ laneTo: 'Chennai', carrier: 'Gajanan Good' })], o)[0].message).toMatch(/Lane Ambernath → Chennai is not in the rate card/);
    expect(lineChecks(a, [], rates, [line({ vehicleType: 'ODC', carrier: 'Gajanan Good' })], o)[0].message).toMatch(/has no rate for ODC/);
    expect(laneRates(rates, line({ laneFrom: 'Mundra', laneTo: 'Melbourne', vehicleType: "20'", hazardous: true }) as any).rows.map(r => r.make)).toEqual(['Jaguar Shipping']);
    const trips = lineChecks(a, [], rates, [line({ carrier: 'Fast & Best', laneFrom: 'Ahmedabad', laneTo: 'Dadra', vehicleType: 'Tempo', qty: 1, rate: 43050, taxable: 43050, trips: 2 })], o)[0];
    expect(trips).toMatchObject({ result: 'PASS' }); expect(trips.message).toMatch(/21525 per trip/);
    expect(lineChecks(a, [], rates, [line({ laneFrom: 'Mundra', laneTo: 'Melbourne', vehicleType: "20'", hazardous: false, carrier: 'Babaji Shivram' })], o)[0].result).toBe('INFO');   // USD card, INR bill
  });
});

describe('3.42 pts 1, 6: unit names, note per audience', () => {
  it('shows units by name, never the Oracle number', () => {
    expect(ouName(1801)).toBe('Mundra'); expect(ouName('1193')).toBe('Dahej'); expect(ouName(4)).toBe('another unit');
    expect(ouNames([1801, 1801, 722])).toBe('Mundra, Taloja / Mumbai');
  });
  it('suppliers get only the supplier lines of the update note and no internal details', async () => {
    const sup = (await makeUser('v46i.note@example.com', ['SUPPLIER'], 'SUPPLIER'), await signIn(app, 'v46i.note@example.com'));
    const fin = (await makeUser('v46i.fin@dorfketal.com', ['AP_FINANCE']), await signIn(app, 'v46i.fin@dorfketal.com'));
    const s = (await app.inject({ method: 'GET', url: '/api/about', headers: { cookie: sup } })).json();
    const d = (await app.inject({ method: 'GET', url: '/api/about', headers: { cookie: fin } })).json();
    expect(s.migration).toBeUndefined(); expect(s.oracle).toBeUndefined();
    expect(d.notes.length).toBeGreaterThan(s.notes.length);
  });
});
