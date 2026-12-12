// v47j (Decision Log 3.82, Mitesh 08-Dec 20:39 "finalized - Option B"): on a new UAT server the bootstrap users go on the UAT mail
// list (mail_allow_to) by themselves, so their set-password e-mail and login codes are not held as BLOCKED.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { pool } from '../src/db.js';
import { addToMailAllow, allowed } from '../src/lib/mail.js';
import { freshApp } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => { app = await freshApp(); });
afterAll(async () => { await app.close(); });

describe('v47j UAT mail list for the bootstrap users (3.82)', () => {
  it('adds new addresses once, in lower case, and records it in the audit trail', async () => {
    await pool.query(`UPDATE setting SET value='["tester@dorfketal.com"]' WHERE key='mail_allow_to'`);
    expect(await addToMailAllow(pool, ['Mitesh.Test@dorfketal.com', 'tester@dorfketal.com'], 'test')).toEqual(['mitesh.test@dorfketal.com']);
    expect(await addToMailAllow(pool, ['mitesh.test@dorfketal.com'], 'test')).toEqual([]);
    expect(await allowed(pool, 'mitesh.test@dorfketal.com')).toBe(true);
    expect((await pool.query(`SELECT value FROM setting WHERE key='mail_allow_to'`)).rows[0].value).toEqual(['tester@dorfketal.com', 'mitesh.test@dorfketal.com']);
    const a = (await pool.query(`SELECT new_value FROM audit_event WHERE action='MAIL_ALLOW_ADDED' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(a.new_value).toEqual({ added: ['mitesh.test@dorfketal.com'], reason: 'test' });
  });

  it('the bootstrap command on an empty UAT portal: both users on the list, their set-password mails not BLOCKED', async () => {
    await pool.query(`DELETE FROM mail_outbox`); await pool.query(`UPDATE setting SET value='[]' WHERE key='mail_allow_to'`);
    expect((await pool.query(`SELECT count(*)::int n FROM app_user`)).rows[0].n).toBe(0);   // a new server
    const out = execFileSync('npx', ['tsx', 'src/bootstrap.ts', 'first.admin@dorfketal.com', 'First Admin', 'second.admin@dorfketal.com', 'Second Admin'],
      { env: { ...process.env, APP_ENV: 'uat', ADMIN_WITH_FINANCE: 'true', MAIL_LOG_ONLY: 'false', GRAPH_CLIENT_SECRET: '' }, encoding: 'utf8' });
    expect(out).toMatch(/Added to the UAT mail list \(mail_allow_to\): first\.admin@dorfketal\.com, second\.admin@dorfketal\.com/);
    expect((await pool.query(`SELECT value FROM setting WHERE key='mail_allow_to'`)).rows[0].value).toEqual(['first.admin@dorfketal.com', 'second.admin@dorfketal.com']);
    const mails = (await pool.query(`SELECT to_address, status FROM mail_outbox ORDER BY id`)).rows;
    expect(mails).toHaveLength(2);
    expect(mails.every(m => m.status !== 'BLOCKED')).toBe(true);
  });
});
