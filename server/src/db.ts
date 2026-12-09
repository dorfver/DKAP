import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from './config.js';

/** v45 (ITGC A2): who is acting in this request - the database change log (row_change_log) records it with every change. */
export type Actor = { userId: number | null; ip: string | null };
export const actorStore = new AsyncLocalStorage<Actor>();
const actorSql = `SELECT set_config('dkap.actor', $1, true), set_config('dkap.ip', $2, true)`;
const actorArgs = (a: Actor) => [a.userId ? String(a.userId) : '', a.ip ?? ''];

// DATE columns come back as 'YYYY-MM-DD' text, never as a JS Date at local midnight: on a server running on India time a
// Date turned the invoice date one day earlier in toISOString() (found 22-Nov on the masters list and the Oracle payload)
pg.types.setTypeParser(1082, (v: string) => v);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

// A write outside tx() during a request runs in its own short transaction that carries the actor, so the change log
// names the user (reads and background jobs go straight through).
const WRITE = /^\s*(WITH[\s\S]*?\)\s*)?(INSERT|UPDATE|DELETE)\b/i;
const rawQuery = pool.query.bind(pool) as (...a: any[]) => any;
(pool as any).query = function (text: any, values?: any, cb?: any) {
  const a = actorStore.getStore();
  const sql = typeof text === 'string' ? text : text?.text;
  if (!a?.userId || typeof cb === 'function' || typeof values === 'function' || !sql || !WRITE.test(sql)) return rawQuery(text, values, cb);
  return (async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN'); await c.query(actorSql, actorArgs(a));
      const r = await c.query(text, values);
      await c.query('COMMIT'); return r;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  })();
};

export type Q = { query: pg.Pool['query'] };

/** Run fn inside one transaction; commits on success, rolls back on any error. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const a = actorStore.getStore();
    if (a?.userId) await c.query(actorSql, actorArgs(a));
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export async function settingNum(db: Q, key: string): Promise<number> {
  const r = await db.query('SELECT value FROM setting WHERE key = $1', [key]);
  if (!r.rowCount) throw new Error(`Setting ${key} missing`);
  return Number(r.rows[0].value);
}
