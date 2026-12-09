import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/lib/auth.js';

export const PW = 'Str0ng!Passw0rd';

export async function resetDb() {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  // lists of values from the Oracle extract, in one statement (fast)
  const lov = readFileSync(join(process.cwd(), 'db/seed/lov.json'), 'utf8');
  await pool.query(`INSERT INTO lov_value(set_code, code, meaning, parent, attrs, source)
                    SELECT set_code, code, meaning, parent, COALESCE(attrs,'{}'), source
                      FROM json_populate_recordset(NULL::lov_value, $1::json)`, [lov]);
}

export async function freshApp(): Promise<FastifyInstance> {
  await resetDb();
  // v46e: the bill tests before v46e test the one-at-a-time path ("Send now"); batch tests (v46e) switch batches on
  await pool.query(`UPDATE setting SET value='{"enabled":false,"minutes":15}' WHERE key='oracle_batch'`);
  return buildApp({ logger: process.env.TEST_LOG === '1' });
}

/** Creates an ACTIVE staff user with a password and the given active roles (test shortcut). */
export async function makeUser(login: string, roles: string[] = [], type: 'STAFF' | 'SUPPLIER' = 'STAFF') {
  const h = await hashPassword(PW);
  const id = Number((await pool.query(
    `INSERT INTO app_user(login_id, full_name, user_type, password_hash, password_set_at, status)
     VALUES ($1,$1,$2,$3,now(),'ACTIVE') RETURNING id`, [login, type, h])).rows[0].id);
  for (const r of roles)
    await pool.query(`INSERT INTO role_grant(app_user_id, role_code, status, requested_by, decided_by) VALUES ($1,$2,'ACTIVE',$1,$1)`, [id, r]);
  return id;
}

export async function lastMail(to: string): Promise<string> {
  return (await pool.query('SELECT body FROM mail_outbox WHERE to_address=$1 ORDER BY id DESC LIMIT 1', [to])).rows[0]?.body ?? '';
}

/** Full sign-in: password, then the e-mailed code. Returns the cookie header. */
export async function signIn(app: FastifyInstance, login: string, pw = PW): Promise<string> {
  const r1 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { loginId: login, password: pw } });
  if (r1.statusCode !== 200) throw new Error(`login ${r1.statusCode} ${r1.body}`);
  const code = (await lastMail(login)).match(/code is (\d{6})/)![1];
  const r2 = await app.inject({ method: 'POST', url: '/api/auth/verify', payload: { challengeId: r1.json().challengeId, code } });
  if (r2.statusCode !== 200) throw new Error(`verify ${r2.statusCode} ${r2.body}`);
  const c = r2.cookies.find(x => x.name === 'dkap_sid')!;
  return `dkap_sid=${c.value}`;
}
