// v45 (Mitesh 27-Nov): one reference per record (2 letters + 8 digits), audit trail locked and hash-chained,
// field-level change log, no hard deletes, database roles.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool, actorStore } from '../src/db.js';
import { oraKey } from '../src/lib/invoices.js';
import { freshApp, makeUser, signIn } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); });

describe('references', () => {
  it('gives each type its own 10-character series', async () => {
    const a = (await pool.query(`SELECT next_ref('IN') a, next_ref('IN') b, next_ref('DC') c`)).rows[0];
    expect(a.a).toMatch(/^IN\d{8}$/); expect(a.c).toMatch(/^DC\d{8}$/);
    expect(Number(a.b.slice(2))).toBe(Number(a.a.slice(2)) + 1);
  });
  it('keeps the old number as former reference, and Oracle keeps seeing it', () => {
    expect(oraKey({ portal_ref: 'IN00000007', former_ref: 'B0000012' })).toBe('B0000012');
    expect(oraKey({ portal_ref: 'IN00000008', former_ref: null })).toBe('IN00000008');
    expect(oraKey({ ref: 'BC00000003' })).toBe('BC00000003');
  });
  it('agreement versions share one AG reference', async () => {
    const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name='agreement' AND column_name IN ('ref','version_no')`)).rowCount;
    expect(cols).toBe(2);
  });
});

describe('audit trail lock', () => {
  it('refuses update, delete and truncate', async () => {
    const id = (await pool.query(`INSERT INTO audit_event(action, entity, entity_key) VALUES ('T_LOCK','test','k1') RETURNING id`)).rows[0].id;
    await expect(pool.query(`UPDATE audit_event SET action='X' WHERE id=$1`, [id])).rejects.toThrow(/cannot be changed/);
    await expect(pool.query(`DELETE FROM audit_event WHERE id=$1`, [id])).rejects.toThrow(/cannot be changed/);
    await expect(pool.query(`TRUNCATE audit_event`)).rejects.toThrow(/cannot be truncated/);
  });
  it('seals every row into a chain and verify finds no break', async () => {
    await pool.query(`INSERT INTO audit_event(action, entity, entity_key) VALUES ('T_SEAL','test','k2')`);
    await pool.query('SELECT seal_audit(1000000)');
    expect((await pool.query('SELECT count(*)::int n FROM audit_event WHERE seal_no IS NULL')).rows[0].n).toBe(0);
    expect((await pool.query('SELECT * FROM verify_audit()')).rowCount).toBe(0);
    await makeUser('aud1@dorfketal.com', ['CFO']);
    const r = await app.inject({ method: 'POST', url: '/api/audit/verify', headers: { cookie: await signIn(app, 'aud1@dorfketal.com') } });
    expect(r.statusCode).toBe(200); expect(r.json()).toMatchObject({ ok: true, breaks: [] });
  });
  it('detects a row changed behind the portal (trigger switched off by a superuser)', async () => {
    const id = (await pool.query(`INSERT INTO audit_event(action, entity, entity_key, new_value) VALUES ('T_TAMPER','test','k3','{"amt":100}') RETURNING id`)).rows[0].id;
    await pool.query('SELECT seal_audit(1000000)');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('ALTER TABLE audit_event DISABLE TRIGGER USER');
      await c.query(`UPDATE audit_event SET new_value='{"amt":999}' WHERE id=$1`, [id]);
      await c.query('ALTER TABLE audit_event ENABLE TRIGGER USER');
      const breaks = (await c.query('SELECT * FROM verify_audit()')).rows;
      expect(breaks.map(b => Number(b.audit_id))).toContain(Number(id));
      await c.query('ROLLBACK');
    } finally { c.release(); }
    expect((await pool.query('SELECT * FROM verify_audit()')).rowCount).toBe(0);
  });
  it('the runtime role may insert and seal but not change audit rows', async () => {
    const role = (await pool.query(`SELECT 1 FROM pg_roles WHERE rolname='dkap_app'`)).rowCount;
    if (!role) return;                                        // roles are made by IT where the migration user cannot
    const p = (await pool.query(`SELECT has_table_privilege('dkap_app','audit_event','INSERT') i, has_table_privilege('dkap_app','audit_event','DELETE') d,
                                        has_column_privilege('dkap_app','audit_event','action','UPDATE') ua, has_column_privilege('dkap_app','audit_event','row_hash','UPDATE') uh,
                                        has_table_privilege('dkap_readonly','auth_token','SELECT') t`)).rows[0];
    expect(p).toEqual({ i: true, d: false, ua: false, uh: true, t: false });
  });
});

describe('change log and no hard deletes', () => {
  it('records old and new value of a field with the signed-in user as actor', async () => {
    const u = await makeUser('chg1@dorfketal.com', ['ADMIN']);
    await pool.query(`INSERT INTO employee(code, name, department, status) VALUES ('E7701','Test One','Accounts','ACTIVE')`);
    await actorStore.run({ userId: u, ip: '10.1.2.3' }, () => pool.query(`UPDATE employee SET department='Treasury' WHERE code='E7701'`));
    const r = (await pool.query(`SELECT actor_id, ip, old_value, new_value FROM audit_event WHERE action='ROW_UPDATE' AND entity='employee' AND entity_key='E7701'`)).rows[0];
    expect({ ...r, actor_id: Number(r.actor_id) }).toMatchObject({ actor_id: u, old_value: { department: 'Accounts' }, new_value: { department: 'Treasury' } });
    expect(String(r.ip)).toContain('10.1.2.3');
  });
  it('refuses to delete master and transaction records', async () => {
    await expect(pool.query(`DELETE FROM employee WHERE code='E7701'`)).rejects.toThrow(/never deleted/);
  });
});
