// Applies db/migrations/*.sql in name order, each once, inside a transaction.
// Run from the server folder (or /app in the container): npm run migrate
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pool } from './db.js';

export async function migrate(dir = resolve(process.env.MIGRATIONS_DIR ?? 'db/migrations')): Promise<string[]> {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await pool.query('SELECT name FROM schema_migration')).rows.map(r => r.name));
  const files = readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = readFileSync(join(dir, f), 'utf8');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(sql);
      await c.query('INSERT INTO schema_migration(name) VALUES ($1)', [f]);
      await c.query('COMMIT');
      applied.push(f);
    } catch (e) {
      await c.query('ROLLBACK');
      throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
    } finally {
      c.release();
    }
  }
  // v45 B1: grants for the runtime role (dkap_app) and the read-only role, for every table including new ones
  await pool.query(`SELECT dkap_apply_grants()`).catch(() => { /* before migration 039, or roles not created by IT yet */ });
  // v45 B1: the migrate step (owner) gives the runtime and read-only roles their login password from its own environment;
  // the app container only ever receives APP_DB_PASSWORD. pgaudit: the app role logs DDL and role changes only.
  for (const [role, env] of [['dkap_app', 'APP_DB_PASSWORD'], ['dkap_readonly', 'READONLY_DB_PASSWORD']] as const) {
    const pw = process.env[env];
    if (!pw) continue;
    const sql = (await pool.query(`SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS s`, [role, pw])).rows[0].s;
    await pool.query(sql);
  }
  const pa = (await pool.query(`SELECT current_setting('shared_preload_libraries') ~ 'pgaudit' AS on`)).rows[0].on;
  if (pa) {
    await pool.query(`CREATE EXTENSION IF NOT EXISTS pgaudit`);
    await pool.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dkap_app') THEN ALTER ROLE dkap_app SET pgaudit.log = 'ddl,role'; END IF; END $$`);
  }
  return applied;
}

const isMain = process.argv[1]?.replace(/\\/g, '/').match(/migrate\.(ts|js)$/);
if (isMain) {
  migrate()
    .then(a => { console.log(a.length ? `Applied: ${a.join(', ')}` : 'Database is up to date'); return pool.end(); })
    .catch(e => { console.error(e.message); process.exit(1); });
}
