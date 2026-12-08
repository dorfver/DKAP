import { buildApp } from './app.js';
import { config } from './config.js';
import { disableInactiveUsers, endExpiredUsers } from './routes/users.js';
import { oracleConfigured } from './lib/oracle.js';
import { runDueJobs } from './lib/oracleSync.js';
import { supplierTick } from './lib/supplierCreate.js';
import { invoiceTick, lateGstTick } from './lib/invoices.js';
import { recurringTick } from './lib/nonpoExtras.js';
import { sanctionTick } from './lib/sanctions.js';
import { readingTick } from './lib/reader/reader.js';
import { pool, settingNum } from './db.js';
import { docExpiryAlerts, inviteReminders } from './routes/suppliers.js';

const app = await buildApp();
await app.listen({ host: '0.0.0.0', port: config.port });

// nightly-style housekeeping, every hour
const housekeeping = async () => {
  try {
    const n = await disableInactiveUsers();
    if (n) app.log.info(`disabled ${n} inactive user(s)`);
    const e = await endExpiredUsers();
    if (e) app.log.info(`ended ${e} user(s) past their valid-until date`);
    const r = await inviteReminders();
    if (r) app.log.info(`sent ${r} invitation reminder(s)`);
    const x = await docExpiryAlerts();
    if (x) app.log.info(`sent ${x} document expiry alert(s)`);
  } catch (e) { app.log.error(e); }
};
setInterval(housekeeping, 3_600_000).unref();
void housekeeping();

// Oracle read-back (Release 2): every minute, start the jobs that are due (status every
// oracle_status_minutes, lists nightly at oracle_lov_hour). Only when Oracle is configured.
// An advisory lock keeps two portal containers from running the same job at once.
let oracleBusy = false;
const oracleTick = async () => {
  if (!oracleConfigured() || oracleBusy) return;
  oracleBusy = true;
  const c = await pool.connect();
  try {
    const lock = await c.query('SELECT pg_try_advisory_lock(7310101) AS ok');
    if (!lock.rows[0].ok) return;
    try {
      const started = await runDueJobs();
      if (started.length) app.log.info(`oracle jobs run: ${started.join(', ')}`);
    } finally {
      await c.query('SELECT pg_advisory_unlock(7310101)');
    }
  } catch (e) { app.log.error(e); } finally { c.release(); oracleBusy = false; }
};
setInterval(oracleTick, 60_000).unref();

// Supplier creation in Oracle: checked every oracle_supplier_poll_seconds (default 30, Mitesh 21-Nov) while a
// case is being created; a 10-second clock decides when the next check is due. Same advisory lock as above.
let supplierBusy = false; let supplierLast = 0;
const supplierClock = async () => {
  if (!oracleConfigured() || supplierBusy) return;
  supplierBusy = true;
  try {
    const every = Math.min(300, Math.max(10, (await settingNum(pool, 'oracle_supplier_poll_seconds').catch(() => 30)) || 30));
    if (Date.now() - supplierLast < every * 1000 - 500) return;
    if (!(await pool.query(`SELECT 1 FROM supplier_case WHERE status='CREATING' LIMIT 1`)).rowCount) return;
    supplierLast = Date.now();
    const c = await pool.connect();
    try {
      if (!(await c.query('SELECT pg_try_advisory_lock(7310101) AS ok')).rows[0].ok) return;
      try {
        const n = await supplierTick();
        if (n) app.log.info(`supplier creation: ${n} case(s) moved on`);
      } finally { await c.query('SELECT pg_advisory_unlock(7310101)'); }
    } finally { c.release(); }
  } catch (e) { app.log.error(e); } finally { supplierBusy = false; }
};
setInterval(supplierClock, 10_000).unref();

// Invoice posting to Oracle (Release 3): checked every oracle_invoice_poll_seconds (default 30) while an invoice is
// being posted; same 10-second clock pattern and advisory lock as supplier creation.
let invoiceBusy = false; let invoiceLast = 0;
const invoiceClock = async () => {
  if (!oracleConfigured() || invoiceBusy) return;
  invoiceBusy = true;
  try {
    const every = Math.min(300, Math.max(10, (await settingNum(pool, 'oracle_invoice_poll_seconds').catch(() => 30)) || 30));
    if (Date.now() - invoiceLast < every * 1000 - 500) return;
    if (!(await pool.query(`SELECT 1 FROM invoice WHERE status='POSTING' LIMIT 1`)).rowCount) return;
    invoiceLast = Date.now();
    const c = await pool.connect();
    try {
      if (!(await c.query('SELECT pg_try_advisory_lock(7310101) AS ok')).rows[0].ok) return;
      try {
        const n = await invoiceTick();
        if (n) app.log.info(`invoice posting: ${n} invoice(s) moved on`);
      } finally { await c.query('SELECT pg_advisory_unlock(7310101)'); }
    } finally { c.release(); }
  } catch (e) { app.log.error(e); } finally { invoiceBusy = false; }
};
setInterval(invoiceClock, 10_000).unref();

// Late-GST credit notes (D12) and recurring bills / MSME alerts: every 10 minutes, no Oracle needed
const nonpoHousekeeping = async () => {
  try {
    const n = await lateGstTick();
    const m = await recurringTick();
    if (n || m) app.log.info(`housekeeping: ${n} late-GST notice(s), ${m} recurring bill(s)`);
  } catch (e) { app.log.error(e); }
};
setInterval(nonpoHousekeeping, 600_000).unref();
setTimeout(nonpoHousekeeping, 30_000).unref();

// sanction lists: daily download, weekly re-screen (D34). Runs with or without Oracle (portal suppliers).
let sanctionBusy = false;
const sanctionJob = async () => {
  if (sanctionBusy) return;
  sanctionBusy = true;
  const c = await pool.connect();
  try {
    if (!(await c.query('SELECT pg_try_advisory_lock(7310102) AS ok')).rows[0].ok) return;
    try { const d = await sanctionTick(); if (d.length) app.log.info(`sanction screening: ${d.join(', ')}`); }
    finally { await c.query('SELECT pg_advisory_unlock(7310102)'); }
  } catch (e) { app.log.error(e); } finally { c.release(); sanctionBusy = false; }
};
setInterval(sanctionJob, 300_000).unref();
if (oracleConfigured()) app.log.info('Oracle read-back is on'); else app.log.info('Oracle read-back is off (ORACLE_PASSWORD not set)');

// v42: background reading of uploaded invoices and agreements (QR, text layer, AI) - every 3 seconds, up to 4 files at once
let readingBusy = false;
const readingClock = async () => {
  if (readingBusy) return;
  readingBusy = true;
  try { const n = await readingTick(); if (n) app.log.info(`document reading: ${n} file(s)`); }
  catch (e) { app.log.error(e, 'document reading failed'); }
  finally { readingBusy = false; }
};
setInterval(readingClock, 3_000).unref();
