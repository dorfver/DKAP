import { actorStore } from './db.js';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from './config.js';
import { pool } from './db.js';
import aboutRoutes from './routes/about.js';
import testMailboxRoutes from './routes/testMailbox.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import masterRoutes from './routes/masters.js';
import lovRoutes from './routes/lov.js';
import oracleRoutes from './routes/oracle.js';
import supplierRoutes from './routes/suppliers.js';
import sanctionRoutes from './routes/sanctions.js';
import bankChangeRoutes from './routes/bankChange.js';
import invoiceRoutes from './routes/invoices.js';
import nonpoRoutes from './routes/nonpo.js';
import readingRoutes from './routes/reading.js';
import agreementRoutes from './routes/agreements.js';
import draftRoutes from './routes/drafts.js';
import directTaxRoutes from './routes/directTax.js';
import workRoutes from './routes/work.js';
import poRoutes from './routes/po.js';
import v47Routes from './routes/v47.js';
import v47gRoutes from './routes/v47g.js';
import customsRoutes from './routes/customs.js';
import otvRoutes from './routes/otv.js';
import v48fRoutes from './routes/v48f.js';
import brsRoutes from './routes/brs.js';
import arRoutes from './routes/ar.js';
import bgRoutes from './routes/bg.js';
import expRoutes from './routes/exp.js';
import { loadCvr } from './lib/gl.js';

export async function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? true, trustProxy: true, bodyLimit: 1_048_576 });
  // v45: every request carries its actor (set once the session is known) for the database change log
  app.addHook('onRequest', (req, _reply, done) => { actorStore.run({ userId: null, ip: req.ip ?? null }, done); });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });

  // Oracle cross-validation rules in memory for every account check (cached 10 minutes)
  app.addHook('preHandler', async () => { try { await loadCvr(pool); } catch { /* table not there yet during the first migration */ } });
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    // an invoice copy is shown in a frame of the portal's own pages (Invoice PDF tab): same origin only
    const framed = reply.hasHeader('X-Frame-Options');
    if (!framed) reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', `default-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-ancestors ${framed ? "'self'" : "'none'"}`);
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error(err);
    reply.code(status).send({ error: status === 500 ? 'Something went wrong. The error has been logged.' : err.message });
  });

  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true, env: config.env };
  });

  // Local test version only (APP_ENV=dev): shows the e-mails the portal would have sent,
  // so login codes and set-password links can be used without a mail server. Never registered in UAT / PROD.
  if (config.env === 'dev') {
    app.get('/api/dev/mail', async () => (await pool.query(
      `SELECT id, to_address, subject, body, created_at FROM mail_outbox ORDER BY id DESC LIMIT 50`)).rows);
  }

  await app.register(aboutRoutes);   // v46f
  await app.register(testMailboxRoutes);   // v48j UAT test mailbox (5.99zzzv)
  await app.register(authRoutes);
  await app.register(userRoutes);
  await app.register(masterRoutes);
  await app.register(agreementRoutes);
  await app.register(draftRoutes);
  await app.register(directTaxRoutes);
  await app.register(lovRoutes);
  await app.register(oracleRoutes);
  await app.register(supplierRoutes);
  await app.register(sanctionRoutes);
  await app.register(bankChangeRoutes);
  await app.register(invoiceRoutes);
  await app.register(readingRoutes);
  await app.register(nonpoRoutes);
  await app.register(workRoutes);
  await app.register(poRoutes);
  await app.register(v47Routes);   // v47
  await app.register(v47gRoutes);  // v47g
  await app.register(customsRoutes);  // v48b customs master (Decision Log 4.12)
  await app.register(otvRoutes);      // v48f one-time vendor (tracker row 9)
  await app.register(v48fRoutes);     // v48f help, ageing report, PO extras
  await app.register(brsRoutes);      // v48f bank reconciliation (tracker row 27)
  await app.register(arRoutes);       // v48g AR receipt automation (tracker rows 40 - 54)
  await app.register(bgRoutes);       // v48g bank guarantees (tracker rows 14 / 15)
  await app.register(expRoutes);      // v48h employee expenses (5.99zzzk / 5.99zzzm)

  const web = resolve(config.webDir);
  if (existsSync(web)) {
    await app.register(fastifyStatic, { root: web });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/api/') ? reply.code(404).send({ error: 'Not found' }) : reply.sendFile('index.html'));
  }
  return app;
}
