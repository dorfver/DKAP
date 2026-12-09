// v47h (Decision Log 3.75 / 3.76, Mitesh 08-Dec 16:23 "finalized"): sanction screening summary and runs; supplier users with their supplier.
// Points 1 - 4 are screen changes: checked by test/ui-smoke.ts (browser) and the hooks lint (web: npm run lint).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db.js';
import { freshApp, makeUser, signIn } from './helpers.js';

let app: FastifyInstance; let fin: string; let adm: string;
beforeAll(async () => {
  app = await freshApp();
  await makeUser('fin47h@dorfketal.com', ['AP_FINANCE']); await makeUser('adm47h@dorfketal.com', ['ADMIN']);
  fin = await signIn(app, 'fin47h@dorfketal.com'); adm = await signIn(app, 'adm47h@dorfketal.com');
});
afterAll(async () => { await app.close(); });

describe('v47h sanction screening summary (3.75 point 5)', () => {
  it('gives the runs (re-screens and downloads) and the next re-screen date', async () => {
    await pool.query(`INSERT INTO sanction_run(kind, started_at, finished_at, screened, hits) VALUES ('WEEKLY', now() - interval '1 day', now() - interval '23 hours', 8852, 0)`);
    await pool.query(`INSERT INTO sanction_run(kind, finished_at, detail) VALUES ('DOWNLOAD', now(), '{"OFAC":{"status":"OK"}}')`);
    const r = (await app.inject({ method: 'GET', url: '/api/sanctions', headers: { cookie: fin } })).json();
    expect(r.run).toMatchObject({ screened: 8852, hits: 0 });
    expect(r.runs.map((x: any) => x.kind)).toEqual(['DOWNLOAD', 'WEEKLY']);
    expect(r.nextRescreen).toMatch(/^\d{4}-\d{2}-\d{2} after the 03:00 download$/);
    expect(r.rescreenDay).toBe(1);
    const d = new Date(r.nextRescreen.slice(0, 10) + 'T00:00:00Z');
    expect(d.getUTCDay()).toBe(1);                                                    // a Monday
    expect(d.getTime()).toBeGreaterThan(Date.now() - 864e5);
  });
});

describe('v47h users and roles: supplier users carry their supplier (3.75 / 3.76 point 6)', () => {
  it('lists a supplier login with its supplier number, name and request', async () => {
    const su = await makeUser('sup47h@example.com', ['SUPPLIER'], 'SUPPLIER');
    const fid = Number((await pool.query(`SELECT id FROM app_user WHERE login_id='fin47h@dorfketal.com'`)).rows[0].id);
    await pool.query(`INSERT INTO supplier_case(kind, status, legal_name, contact_email, ou_ids, purpose, sponsor, justification, invited_by, supplier_number, app_user_id)
      VALUES ('NEW','ACTIVE','V47H SUPPLIER LTD','sup47h@example.com','{722}','x','x','x',$1,'47801',$2)`, [fid, su]);
    const rows = (await app.inject({ method: 'GET', url: '/api/users', headers: { cookie: adm } })).json();
    expect(rows.find((u: any) => u.login_id === 'sup47h@example.com')).toMatchObject({ user_type: 'SUPPLIER', supplier_number: '47801', supplier_name: 'V47H SUPPLIER LTD' });
    expect(rows.find((u: any) => u.login_id === 'fin47h@dorfketal.com')).toMatchObject({ user_type: 'STAFF', supplier_number: null });
    expect((await app.inject({ method: 'GET', url: '/api/users', headers: { cookie: fin } })).statusCode).toBe(403);   // Administration only
  });
});
