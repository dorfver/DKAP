// v40 (Mitesh 23-Nov review): masters from lists – matrix approvers are portal users (name / e-mail from the user), no Excel rows,
// supplier from the Oracle list, expense groups decide the documents, recurring bills only from an agreement.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { requiredDocs } from '../src/lib/invoices.js';
import { freshApp, makeUser, signIn } from './helpers.js';

let app: FastifyInstance; let fin1: string; let fin2: string; let apprId: number;
const inj = (cookie: string, method: string, url: string, payload?: any) => app.inject({ method: method as any, url, headers: { cookie }, payload });
const ask = (cookie: string, entity: string, values: any, action = 'CREATE') => inj(cookie, 'POST', `/api/masters/${entity}/requests`, { action, values, reason: 'v40 test' });
const approve = async (id: number) => (await inj(fin2, 'POST', `/api/change-requests/${id}/approve`, {})).statusCode;

beforeAll(async () => {
  app = await freshApp();
  await makeUser('fin1@dorfketal.com', ['AP_FINANCE']); await makeUser('fin2@dorfketal.com', ['AP_FINANCE']);
  apprId = await makeUser('manoj.gawankar@dorfketal.com', ['APPROVER']);
  const nob = await makeUser('nikhil.kush@dorfketal.com', ['REQUESTER']);   // not an approver
  await pool.query(`INSERT INTO employee(code, name) VALUES ('P00020','Manoj Gawankar'),('P02164','Nikhil Kush') ON CONFLICT DO NOTHING`);
  await pool.query(`UPDATE app_user SET employee_code='P00020', full_name='Manoj Gawankar' WHERE id=$1`, [apprId]);
  await pool.query(`UPDATE app_user SET employee_code='P02164' WHERE id=$1`, [nob]);
  await pool.query(`INSERT INTO lov_value(set_code, code, meaning, parent, attrs, source) VALUES
    ('ou','722','DKCT Taloja OU',NULL,'{"company":"11"}','t'), ('oracle_supplier','29934','WOWTRUCK TECHNOLOGIES PVT. LTD.',NULL,'{}','t'),
    ('oracle_site','6001','TALOJA · OU 722','29934','{"orgId":722,"tds":"SEC. 194(C)"}','t'),
    ('gl_account','612208','FREIGHT INWARD',NULL,'{}','t'), ('gl_account','612201','IMPORT FREIGHT',NULL,'{}','t'), ('gl_account','612206','DETENTION',NULL,'{}','t'),
    ('gl_account','621101','RENT',NULL,'{}','t'),
    ('gl_client','1201','India Common',NULL,'{}','t'), ('gl_company','11','Taloja',NULL,'{}','t'), ('gl_product','9951','Corporate',NULL,'{}','t'),
    ('gl_cost_centre','330','Admin',NULL,'{}','t'), ('gl_location','101','Malad HO',NULL,'{}','t'), ('gl_intercompany','00','-',NULL,'{}','t'),
    ('gl_future1','0000','-',NULL,'{}','t'), ('gl_future2','000','-',NULL,'{}','t')
    ON CONFLICT DO NOTHING`);
  fin1 = await signIn(app, 'fin1@dorfketal.com'); fin2 = await signIn(app, 'fin2@dorfketal.com');
});
afterAll(async () => { await app.close(); });

describe('v40 masters from lists', () => {
  it('approval matrix: no Excel rows are seeded', async () => {
    expect((await pool.query(`SELECT count(*)::int n FROM approval_matrix WHERE source LIKE '%.xlsx%' AND status='ACTIVE'`)).rows[0].n).toBe(0);
  });

  it('matrix row: approver must be a portal Approver; supplier, type of expense and names are filled by the portal', async () => {
    const base = { org_id: 722, supplier_number: '29934', natural_account: '612208', client: '1201' };
    const bad = await ask(fin1, 'approval_matrix', { ...base, approver1_email: 'nikhil.kush@dorfketal.com' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/approver1_email.*not in the list/);
    expect((await ask(fin1, 'approval_matrix', { ...base, supplier_number: '99999', approver1_email: 'manoj.gawankar@dorfketal.com' })).statusCode).toBe(400);
    const ok = await ask(fin1, 'approval_matrix', { ...base, approver1_email: 'manoj.gawankar@dorfketal.com', approver1_name: 'typed name is ignored' });
    expect(ok.statusCode).toBe(200);
    expect(await approve(ok.json().id)).toBe(200);
    const row = (await pool.query(`SELECT * FROM approval_matrix WHERE supplier_number='29934' AND status='ACTIVE'`)).rows[0];
    expect(row).toMatchObject({ supplier_name: 'WOWTRUCK TECHNOLOGIES PVT. LTD.', expense_type: 'FREIGHT INWARD', approver1_name: 'Manoj Gawankar', approver1_email: 'manoj.gawankar@dorfketal.com' });
  });

  it('expense groups: a bill account picks the group by single account or range; its documents are required', async () => {
    expect((await requiredDocs(pool, '612208')).map(d => d.document)).toContain('Lorry receipt (LR) / consignment note');
    const imp = await requiredDocs(pool, '612204');                       // inside 612201-612206
    expect(imp.every(d => d.group === 'Import freight, C&F, THC, detention')).toBe(true);
    expect(imp.length).toBe(3);
    expect(await requiredDocs(pool, '612207')).toEqual([]);              // outside every group
    const g = await ask(fin1, 'expense_group', { name: 'Test group', accounts: '612201-6122' });
    expect(g.statusCode).toBe(400);
  });

  it('recurring schedule only from an agreement; supplier and OU come from it; GL account segments from the lists', async () => {
    await pool.query(`INSERT INTO ou_location(org_id, ou_name, company_segment, inv_org_id, location_id, location_code, dashboard_location, dk_gstin, state_code, location_segment, sez, isd, active)
                      VALUES (722,'DKCT Taloja OU','11',734,19264,'TALOJA HO','Malad HO','27AAACD3819P1ZB','27','101',false,false,true) ON CONFLICT DO NOTHING`);
    const loc = (await pool.query(`SELECT id FROM ou_location WHERE org_id=722 ORDER BY id LIMIT 1`)).rows[0].id;
    const a = await ask(fin1, 'agreement', { supplier_number: '29934', org_id: 722, agreement_no: 'RENT-01', title: 'Office rent', contract_type: 'Lease / rent agreement',
      valid_from: '2026-04-01', valid_to: '2027-03-31', monthly_amount: 350000 });
    expect(a.statusCode).toBe(200); expect(await approve(a.json().id)).toBe(200);
    const agr = (await pool.query(`SELECT id FROM agreement WHERE agreement_no='RENT-01'`)).rows[0].id;
    const sched = { agreement_id: agr, ou_location_id: Number(loc), vendor_site_id: 6001, description: 'Office premises rent', amount: 350000, gst_type: 'NONE', gst_rate: 18,
      reverse_charge: true, day_of_month: 1, valid_from: '2026-04-01', valid_to: '2027-03-31' };
    const badAcct = await ask(fin1, 'recurring_schedule', { ...sched, gl_account: '11.621101.9951.1201.330.101.00.0000.999' });
    expect(badAcct.json().error).toMatch(/segment 9/);
    const outside = await ask(fin1, 'recurring_schedule', { ...sched, gl_account: '11.621101.9951.1201.330.101.00.0000.000', valid_to: '2027-06-30' });
    expect(outside.json().error).toMatch(/inside the agreement/);
    const ok = await ask(fin1, 'recurring_schedule', { ...sched, gl_account: '11.621101.9951.1201.330.101.00.0000.000' });
    expect(ok.statusCode).toBe(200); expect(await approve(ok.json().id)).toBe(200);
    expect((await pool.query(`SELECT supplier_number, org_id FROM recurring_schedule WHERE agreement_id=$1`, [agr])).rows[0]).toMatchObject({ supplier_number: '29934', org_id: 722 });
    const page = (await inj(fin1, 'GET', '/api/recurring')).json();
    expect(page.rows[0]).toMatchObject({ supplier_name: 'WOWTRUCK TECHNOLOGIES PVT. LTD.', tds_section: 'SEC. 194(C)', canGenerate: false });
    expect(page.rows[0].rcm).toBe(63000);
  });
});
