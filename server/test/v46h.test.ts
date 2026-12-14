// v46h (Mitesh 01-Dec; Decision Log 3.36 v46h): POs older than 2 years leave the portal; notices and reminders to buyers, suppliers, AP.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { freshApp, makeUser, signIn } from './helpers.js';
import { setOracleSource, type Row } from '../src/lib/oracle.js';
import { cutoff, leavesOn, tooOld } from '../src/lib/poAge.js';
import { ageNotices, poReminderTick, reapprovalReminders, remCfg } from '../src/lib/poReminders.js';

const day = 86_400_000;
const ago = (months: number, days = 0) => { const d = new Date(); d.setMonth(d.getMonth() - months); d.setDate(d.getDate() - days); return d; };
let hdr: Row[] = [];
setOracleSource({
  async select(sql: string, b: any = {}) {
    if (/po_buyer_v/.test(sql)) return [{ agent_id: 61, email_address: 'buyer@dorfketal.com' }];
    if (/po_tot_v/.test(sql)) return hdr.filter(h => h.org_id === b.o).map(h => ({ po_header_id: h.po_header_id, po_value: 1000, received_value: 400, billed_value: 0 }));
    if (/MAX\(po_last_update_date\)/.test(sql)) return hdr.filter(h => h.org_id === b.o).map(h => ({ po_header_id: h.po_header_id, changed: new Date(Date.now() - 20 * day) }));
    if (/po_hdr_v/.test(sql) && /authorization_status IN/.test(sql)) return hdr.filter(h => h.org_id === b.o && h.authorization_status !== 'APPROVED');
    if (/po_hdr_v/.test(sql)) return hdr.filter(h => h.org_id === b.o && h.po_date >= ago(24) && h.po_date < ago(22));
    return [];
  },
});
let app: FastifyInstance;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); setOracleSource(null); });

describe('v46h point 1: 2 years from the PO date', () => {
  it('too old / leaves the portal on', () => {
    expect(tooOld(ago(24, 1), 24)).toBe(true); expect(tooOld(ago(23, 20), 24)).toBe(false);
    const d = new Date(2024, 11, 15); expect(leavesOn(d, 24)).toEqual(new Date(2026, 11, 15));
    expect(cutoff(24, new Date(2026, 11, 1))).toEqual(new Date(2024, 11, 1));
  });
});

describe('v46h points 2 and 5: notices and reminders', () => {
  it('notice 30 days and again 15 days before a PO leaves: one e-mail per buyer, AP summary per OU (v48d: none to suppliers); each once', async () => {
    const fin = await makeUser('ap.taloja@dorfketal.com', ['AP_FINANCE']);
    const sup = await makeUser('vend@example.com', ['SUPPLIER'], 'SUPPLIER');
    await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, app_user_id, vendor_id, supplier_number)
      VALUES ('NEW','ACTIVE','OLD PO VENDOR','vend@example.com','{722}','x','x','x',$1,$2,7001,'77001')`, [fin, sup]);
    await pool.query(`UPDATE app_user SET status='ACTIVE' WHERE id=$1`, [sup]);
    const leaveIn = (days: number) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + days); d.setMonth(d.getMonth() - 24); return d; };
    hdr = [{ po_header_id: 1, org_id: 722, po_number: 'P-OLD-1', po_date: leaveIn(25), vendor_id: 7001, vendor_name: 'OLD PO VENDOR', agent_id: 61, buyer_name: 'Buyer', authorization_status: 'APPROVED' },
           { po_header_id: 2, org_id: 722, po_number: 'P-OLD-2', po_date: leaveIn(10), vendor_id: 7001, vendor_name: 'OLD PO VENDOR', agent_id: 61, buyer_name: 'Buyer', authorization_status: 'APPROVED' },
           { po_header_id: 3, org_id: 722, po_number: 'P-NEW', po_date: leaveIn(50), vendor_id: 7001, vendor_name: 'OLD PO VENDOR', agent_id: 61, buyer_name: 'Buyer', authorization_status: 'APPROVED' }];
    const cfg = await remCfg(pool);
    // v48d (4.19 E56, Mitesh "do not send this notification to supplier"): buyer + AP summary only
    expect(await ageNotices(pool, await (await import('../src/lib/oracle.js')).oracle(), cfg)).toBe(2);
    const mails = (await pool.query(`SELECT to_address, subject, body FROM mail_outbox ORDER BY id DESC LIMIT 2`)).rows;
    expect(mails.map(m => m.to_address).sort()).toEqual(['ap.taloja@dorfketal.com', 'buyer@dorfketal.com']);
    const toBuyer = mails.find(m => m.to_address === 'buyer@dorfketal.com')!;
    expect(toBuyer.body).toMatch(/P-OLD-1/); expect(toBuyer.body).toMatch(/P-OLD-2/); expect(toBuyer.body).not.toMatch(/P-NEW/);
    expect((await pool.query(`SELECT count(*)::int n FROM mail_outbox WHERE to_address='vend@example.com'`)).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT po_header_id, kind FROM po_notice ORDER BY 1`)).rows).toEqual([{ po_header_id: '1', kind: 'AGE1' }, { po_header_id: '2', kind: 'AGE2' }]);
    expect(await ageNotices(pool, await (await import('../src/lib/oracle.js')).oracle(), cfg)).toBe(0);              // once per stage
  });

  it('Monday reapproval reminder per buyer, copy AP when a bill waits; off until Admin switches it on', async () => {
    hdr = [{ po_header_id: 11, org_id: 722, po_number: 'P-REV', po_date: ago(3), authorization_status: 'REQUIRES REAPPROVAL', revision_num: 2, agent_id: 61, buyer_name: 'Buyer', vendor_name: 'V' }];
    const ora = await (await import('../src/lib/oracle.js')).oracle();
    expect(await poReminderTick(pool, ora)).toEqual([]);                                    // all off by default
    const caseId = (await pool.query(`SELECT id FROM supplier_case LIMIT 1`)).rows[0].id;
    await pool.query(`INSERT INTO invoice(case_id, kind, doc_type, invoice_num, invoice_date, org_id, status, taxable_total, gst_total, invoice_total, checks, po_header_id, po_number)
      VALUES ($1,'PO','Tax Invoice','B-1',current_date,722,'AP_REVIEW',1,0,1,'[]',11,'P-REV')`, [caseId]);
    const n = await reapprovalReminders(pool, ora, await remCfg(pool));
    expect(n).toBe(2);                                                                      // buyer + AP copy
    const m = (await pool.query(`SELECT to_address, body FROM mail_outbox ORDER BY id DESC LIMIT 2`)).rows;
    expect(m.map(x => x.to_address).sort()).toEqual(['ap.taloja@dorfketal.com', 'buyer@dorfketal.com']);
    expect(m[0].body).toMatch(/P-REV.*last changed 20 days ago – a supplier bill waits/);
  });
});

describe('v46h1: closure reminder only for POs of the last 2 years', () => {
  it('asks V53 for POs inside po_months with no receipt for 12 months; nothing older', async () => {
    const asked: string[] = [];
    const ora = { async select(sql: string) { asked.push(sql); if (/po_buyer_v/.test(sql)) return [{ agent_id: 61, email_address: 'buyer@dorfketal.com' }];
      if (/po_old_v/.test(sql)) return [{ org_id: 722, po_header_id: 50, po_number: 'P-NR', po_date: ago(14), agent_id: 61, buyer_name: 'Buyer', vendor_name: 'V', ordered_value: 10, received_value: 0, billed_value: 0, last_receipt: null }];
      return []; } };
    const { closureReminders } = await import('../src/lib/poReminders.js');
    expect(await closureReminders(pool, ora as any, await remCfg(pool))).toBeGreaterThanOrEqual(1);
    const q = asked.find(x => /po_old_v/.test(x))!;
    expect(q).toMatch(/po_date >= ADD_MONTHS\(TRUNC\(SYSDATE\), -24\)/); expect(q).not.toMatch(/po_date < ADD_MONTHS\(TRUNC\(SYSDATE\), -24\)/);
    const m = (await pool.query(`SELECT body FROM mail_outbox WHERE to_address='buyer@dorfketal.com' ORDER BY id DESC LIMIT 1`)).rows[0].body;
    expect(m).toMatch(/P-NR.*nothing received yet/);
  });
});
