// v48c1 (Decision Log 4.20, Mitesh 14-Dec 14:24): Oracle can no longer hold the portal; screens read the copy whatever its age.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool, actorStore } from '../src/db.js';
import { freshApp } from './helpers.js';
import { connect, ORACLE_LIMITS } from '../src/lib/oracle.js';
import { copyAge, copyStatus, resetCopyState } from '../src/lib/mirror.js';

let app: FastifyInstance;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); });

const fakeConn = () => ({ callTimeout: 0, close: async () => undefined }) as any;

describe('v48c1 Oracle time limits', () => {
  it('a screen waits at most the queue limit for a connection, then gets a clear message; the late connection is released', async () => {
    const keep = ORACLE_LIMITS.queueMs; ORACLE_LIMITS.queueMs = 150;
    let released = false; let resolveLate!: (c: any) => void;
    const pool = { getConnection: () => new Promise(res => { resolveLate = res; }) } as any;
    try {
      const t0 = Date.now();
      await expect(actorStore.run({ userId: null, ip: null }, () => connect(pool, 'select'))).rejects.toThrow(/Oracle is not answering just now/);
      expect(Date.now() - t0).toBeLessThan(1500);
      resolveLate({ ...fakeConn(), close: async () => { released = true; } });
      await new Promise(r => setTimeout(r, 20));
      expect(released).toBe(true);
    } finally { ORACLE_LIMITS.queueMs = keep; }
  });

  it('call limits: 60 s for a screen SELECT, 120 s for a screen package call, 15 minutes for background jobs', async () => {
    const pool = { getConnection: async () => fakeConn() } as any;
    const sel = await actorStore.run({ userId: null, ip: null }, () => connect(pool, 'select'));
    const call = await actorStore.run({ userId: null, ip: null }, () => connect(pool, 'call'));
    const job = await connect(pool, 'select');                     // outside a request = a background job
    expect([sel.callTimeout, call.callTimeout, job.callTimeout]).toEqual([60_000, 120_000, 900_000]);
  });
});

describe('v48c1 copy-only reads', () => {
  it('a loaded part of the copy is served however old it is; copyAge reports how old', async () => {
    await pool.query(`DELETE FROM mx_state`);
    const old = new Date(Date.now() - 5 * 3_600_000).toISOString();
    for (const o of [102, 722, 1193, 1499, 1801]) for (const g of ['PO', 'DOC'])
      await pool.query(`INSERT INTO mx_state(grp, org_id, full_at, ok_at) VALUES ($1,$2,$3,$3)`, [g, o, old]);
    await pool.query(`INSERT INTO mx_state(grp, org_id, full_at, ok_at) VALUES ('SUP',0,$1,$1),('REF',0,$1,$1)`, [old]);
    resetCopyState();
    const st = await copyStatus(pool);
    expect(st.served.sort()).toEqual(['DOC', 'PO', 'REF', 'SUP']);   // before v48c1: none of them (older than 45 minutes) - screens went to live Oracle
    const a = await copyAge(pool);
    expect(a.enabled).toBe(true);
    expect(a.minutes).toBeGreaterThanOrEqual(299);
    expect(a.minutes! >= a.warnAfter).toBe(true);                     // the banner shows
  });

  it('a part never loaded is not served (first start reads Oracle, within the limits)', async () => {
    await pool.query(`DELETE FROM mx_state WHERE grp='PO' AND org_id=722`);
    resetCopyState();
    expect((await copyStatus(pool)).served).not.toContain('PO');
  });
});
