import pg from 'pg';
import { config } from './config.js';

// DATE columns come back as 'YYYY-MM-DD' text, never as a JS Date at local midnight: on a server running on India time a
// Date turned the invoice date one day earlier in toISOString() (found 22-Nov on the masters list and the Oracle payload)
pg.types.setTypeParser(1082, (v: string) => v);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

export type Q = { query: pg.Pool['query'] };

/** Run fn inside one transaction; commits on success, rolls back on any error. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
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
