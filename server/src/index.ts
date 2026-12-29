import { refreshRefCases } from './lib/intake.js';
import { buildApp } from './app.js';
import { config } from './config.js';
import { disableInactiveUsers, endExpiredUsers } from './routes/users.js';
import { oracleConfigured } from './lib/oracle.js';
import { runDueJobs } from './lib/oracleSync.js';
import { supplierTick } from './lib/supplierCreate.js';
import { batchTick, invoiceTick, lateGstTick } from './lib/invoices.js';
import { recurringTick } from './lib/nonpoExtras.js';
import { sanctionTick } from './lib/sanctions.js';
import { readingTick } from './lib/reader/reader.js';
import { pool, settingNum } from './db.js';
import { msmeRecheck, sendWorkDigest, syncWork, tickWork } from './lib/work.js';
import { docExpiryAlerts, inviteReminders } from './routes/suppliers.js';
import { collectPoCopies, poBillTick, poCopyCfg, poCopyTick, processPoCopies } from './lib/po.js';

const app = await buildApp();
await app.listen({ host: '0.0.0.0', port: config.port });
// v46f: every start writes the running version to the audit trail (ITGC A9)
try {
  const { release } = await import('./lib/release.js'); const { audit } = await import('./lib/audit.js');
  const r = release(); await audit(pool, { actorId: null, action: 'PORTAL_STARTED', entity: 'release', entityKey: r.version, newValue: { buildTime: r.buildTime } });
} catch (e) { app.log.warn(e, 'start-up audit failed'); }

import { draftHousekeeping } from './lib/drafts.js';
import { purgeTestMailbox } from './lib/testMailbox.js';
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
    if (oracleConfigured()) {                              // v46h: PO reminders to buyers, suppliers and AP (off until go-live)
      const { poReminderTick } = await import('./lib/poReminders.js'); const { oracle } = await import('./lib/oracle.js');
      const r = await poReminderTick(pool, await oracle()).catch(e => { app.log.error(e, 'po reminders failed'); return [] as string[]; });
      if (r.length) app.log.info(`po reminders: ${r.join('; ')}`);
    }
    const tm = await purgeTestMailbox(pool);              // v48j: login codes / links in the UAT test mailbox wiped after keepDays or when off
    if (tm) app.log.info(`test mailbox: ${tm} code / link mail(s) wiped`);
    const [dr, dx] = await draftHousekeeping(pool);       // v46g point 8: saved invoices, 30-day reminder / 60-day removal
    if (dr || dx) app.log.info(`saved invoices: ${dr} reminder(s), ${dx} removed`);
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
        const bt = await batchTick();                 // v46e point 18: batches per OU every oracle_batch.minutes
        if (bt.batches || bt.bills) app.log.info(`oracle batch: ${bt.batches} batch(es), ${bt.bills} bill(s)`);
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

// v46i (3.41 pts 4-6): invoice mailbox (Microsoft Graph) every mail_intake.everyMinutes, one server at a time; off until enabled
let intakeBusy = false; let intakeLast = 0;
const intakeJob = async () => {
  if (intakeBusy) return;
  intakeBusy = true;
  const c = await pool.connect();
  try {
    const { intakeCfg, intakeRun, graphConfigured } = await import('./lib/mailIntake.js');
    const cfg = await intakeCfg(pool);
    if (!cfg.enabled || !graphConfigured() || Date.now() - intakeLast < cfg.everyMinutes * 60_000) return;
    if (!(await c.query('SELECT pg_try_advisory_lock(7310149) AS ok')).rows[0].ok) return;
    try {
      intakeLast = Date.now();
      const r = await intakeRun(pool);
      if (r.mails) app.log.info(`invoice mailbox: ${r.mails} mail(s), ${r.items} invoice file(s) to the Indexer queue`);
    } finally { await c.query('SELECT pg_advisory_unlock(7310149)'); }
  } catch (e) { app.log.error(e, 'invoice mailbox failed'); } finally { c.release(); intakeBusy = false; }
};
setInterval(intakeJob, 60_000).unref();

// v48b (Decision Log 4.12): customs master - ICEGATE PDFs waiting are sent to the customs reader (container customs-reader),
// and a backlog run started by the Admin reads one page of the backlog folder each minute. One server at a time (advisory lock).
let customsBusy = false;
const customsJob = async () => {
  if (customsBusy) return; customsBusy = true;
  const c = await pool.connect();
  try {
    if (!(await c.query('SELECT pg_try_advisory_lock(7310150) AS ok')).rows[0].ok) return;
    try {
      const { customsReadTick } = await import('./lib/customs.js');
      const { backlogTick } = await import('./lib/customsBacklog.js');
      const b = await backlogTick(pool).catch(e => { app.log.error(e, 'customs backlog failed'); return 0; });
      const n = await customsReadTick(pool, 40);
      if (b || n) app.log.info(`customs master: ${b} backlog mail(s), ${n} BOE / shipping bill copies read`);
    } finally { await c.query('SELECT pg_advisory_unlock(7310150)'); }
  } catch (e) { app.log.error(e, 'customs master failed'); } finally { c.release(); customsBusy = false; }
};
setInterval(customsJob, 60_000).unref();

// v45 ITGC A1: seal new audit rows onto the hash chain every 20 seconds (one server at a time inside the database)
const sealJob = async () => { try { await pool.query('SELECT seal_audit()'); } catch (e) { app.log.error(e, 'audit sealing failed'); } };
setInterval(sealJob, 20_000).unref();

// v44 My work: owners, SLA clock, reminders and escalations (Mon-Sat working days) - every 5 minutes, one server at a time
let workBusy = false;
const workJob = async () => {
  if (workBusy) return;
  workBusy = true;
  const c = await pool.connect();
  try {
    if (!(await c.query('SELECT pg_try_advisory_lock(7310144) AS ok')).rows[0].ok) return;
    try {
      await msmeRecheck(pool).catch(e => app.log.warn(e, 'MSME re-check against Oracle failed'));
      // v47g (point 6): reference records follow the nightly Oracle copy, once a day (IST date kept in gst_notice)
      if ((await pool.query(`INSERT INTO gst_notice(kind, key) VALUES ('REFCASE_REFRESH', to_char(now() AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD')) ON CONFLICT DO NOTHING RETURNING 1`)).rowCount) {
        const r = await refreshRefCases(pool).catch(e => { app.log.warn(e, 'reference record refresh failed'); return null; });
        if (r && (r.refreshed || r.inactive)) app.log.info(`reference records: ${r.refreshed} site(s) added, ${r.inactive} supplier(s) no longer active in Oracle`);
      }
      // v48a point 25a (Decision Log 4.08): Pre-loaded suppliers tab - minimum Oracle data and last transaction date, every hour
      if ((await pool.query(`INSERT INTO gst_notice(kind, key) VALUES ('PRELOAD_SNAPSHOT', to_char(now() AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24')) ON CONFLICT DO NOTHING RETURNING 1`)).rowCount) {
        const { refreshPreloadSnapshot } = await import('./lib/preloadView.js');
        await refreshPreloadSnapshot(pool).catch(e => app.log.warn(e, 'pre-loaded suppliers snapshot failed'));
      }
      await syncWork(pool);
      const n = await tickWork(pool);
      if (n) app.log.info(`my work: ${n} reminder(s) / escalation(s) queued for the daily mail`);
      // v48d (4.21 point 7): one mail a day at 10:00 IST per receiver and activity
      const dg = await sendWorkDigest(pool).catch(e => { app.log.warn(e, 'daily my-work mail failed'); return 0; });
      if (dg) app.log.info(`my work: ${dg} daily mail(s) sent`);
    } finally { await c.query('SELECT pg_advisory_unlock(7310144)'); }
  } catch (e) { app.log.error(e, 'work job failed'); } finally { c.release(); workBusy = false; }
};
setInterval(workJob, 300_000).unref();
setTimeout(workJob, 45_000).unref();

// v47 (Decision Log 3.48 - 3.56): GSTR-2B match (hourly), GST hold A1 checks and alerts, 2B / supplier notices, advance application
// read-back, advance reminders and ageing, the daily reconciliation mail - every 10 minutes, one server at a time
let v47Busy = false; let lastMatch = 0;
const v47Job = async () => {
  if (v47Busy) return;
  v47Busy = true;
  const c = await pool.connect();
  try {
    if (!(await c.query('SELECT pg_try_advisory_lock(7310147) AS ok')).rows[0].ok) return;
    try {
      const { match2b, gstHoldTick, gstNoticeTick, paidNotIn2bDigest } = await import('./lib/gstr2b.js');
      const { confirmApplications, advanceReminderTick } = await import('./lib/advances.js');
      const { reconMailTick } = await import('./lib/recon.js');
      if (Date.now() - lastMatch > 3_600_000) { lastMatch = Date.now(); await match2b(pool).catch(e => app.log.error(e, 'GSTR-2B match failed')); }
      const h = await gstHoldTick(pool).catch(e => { app.log.error(e, 'GST hold check failed'); return 0; });
      const g = await gstNoticeTick(pool).catch(e => { app.log.error(e, 'GSTR-2B notices failed'); return 0; });
      await paidNotIn2bDigest(pool).catch(e => { app.log.error(e, 'paid-not-in-2B daily mail failed'); return 0; });   // v48d (4.19 E72)
      const a = await confirmApplications(pool).catch(e => { app.log.error(e, 'advance read-back failed'); return 0; });
      const r = await advanceReminderTick(pool).catch(e => { app.log.error(e, 'advance reminders failed'); return 0; });
      const m = await reconMailTick(pool).catch(e => { app.log.error(e, 'reconciliation mail failed'); return 0; });
      if (h || g || a || r || m) app.log.info(`v47 jobs: ${h} GST hold change(s), ${g} 2B notice(s), ${a} advance application(s) confirmed, ${r} advance reminder(s), ${m} reconciliation mail(s)`);
    } finally { await c.query('SELECT pg_advisory_unlock(7310147)'); }
  } catch (e) { app.log.error(e, 'v47 job failed'); } finally { c.release(); v47Busy = false; }
};
setInterval(v47Job, 600_000).unref();
setTimeout(v47Job, 60_000).unref();

// v46 PO bills (every 5 minutes): read the ERS invoices back, re-check, move the stage, chase Oracle fixes and waits.
// PO copies (every po_copy.intervalMinutes, default 15): print approved / revised POs of portal suppliers and e-mail them (3.25).
// v46d (Mitesh 30-Nov point 13b): the bill tick and the PO copies run separately, so one failing does not stop the other;
// print requests already submitted are collected every minute.
let poBusy = false; let poCopyLast = 0; let copyBusy = false;
const poJob = async () => {
  if (!oracleConfigured() || poBusy) return;
  poBusy = true;
  const c = await pool.connect();
  try {
    if (!(await c.query('SELECT pg_try_advisory_lock(7310146) AS ok')).rows[0].ok) return;
    try {
      try {
        const r = await poBillTick(pool);
        if (r.synced || r.reminders || r.alerts) app.log.info(`po bills: ${r.synced} read back, ${r.reminders} reminder(s), ${r.alerts} alert(s)`);
      } catch (e) { app.log.error(e, 'po bill tick failed'); }
      // v48c1 (Decision Log 4.20, Mitesh 14-Dec 14:24): PO_COPY_JOB=off stops the automatic PO copies (the desktop printed 10 POs in
      // EBS_TEST every 15 minutes); a user's "PO copy" button still works. Default on (UAT / PROD); the desktop compose file sets off.
      if (String(process.env.PO_COPY_JOB ?? 'on').toLowerCase() !== 'off') try {
        const cfg = await poCopyCfg(pool);
        if (Date.now() - poCopyLast >= cfg.intervalMinutes * 60_000) {
          poCopyLast = Date.now();
          const p = await poCopyTick(pool);
          if (p && (p.queued || p.done || p.failed)) app.log.info(`po copies: ${p.queued} queued, ${p.requested} printed, ${p.done} sent, ${p.failed} failed`);
        } else if (cfg.enabled) {
          const { oracle } = await import('./lib/oracle.js');
          await processPoCopies(pool, await oracle());     // copies waiting to print (retries, "print now" that failed to submit)
        }
      } catch (e) { app.log.error(e, 'po copy job failed'); }
    } finally { await c.query('SELECT pg_advisory_unlock(7310146)'); }
  } catch (e) { app.log.error(e, 'po job failed'); } finally { c.release(); poBusy = false; }
};
const copyCollect = async () => {
  if (!oracleConfigured() || copyBusy) return;
  copyBusy = true;
  try {
    if (!(await pool.query(`SELECT 1 FROM po_copy WHERE status='REQUESTED' LIMIT 1`)).rowCount) return;
    const c = await pool.connect();
    try {
      if (!(await c.query('SELECT pg_try_advisory_lock(7310147) AS ok')).rows[0].ok) return;
      try {
        const { oracle } = await import('./lib/oracle.js');
        const ora = await oracle();
        const p = await collectPoCopies(pool, ora);   // only prints already submitted; no new submits here
        if (p.done || p.failed) app.log.info(`po copies collected: ${p.done} sent, ${p.failed} failed`);
      } finally { await c.query('SELECT pg_advisory_unlock(7310147)'); }
    } finally { c.release(); }
  } catch (e) { app.log.error(e, 'po copy collect failed'); } finally { copyBusy = false; }
};
setInterval(copyCollect, 60_000).unref();
// v46g point 7: the portal's copy of Oracle data (lib/mirror.ts): changes every 15 minutes, full load at night; one Oracle connection;
// a run is skipped (and recorded) while the previous one is still going; the advisory lock keeps it to one server process.
const oracleCopy = async () => {
  if (!oracleConfigured()) return;
  const c = await pool.connect();
  try {
    if (!(await c.query('SELECT pg_try_advisory_lock(7310148) AS ok')).rows[0].ok) return;
    try {
      const { oracleLive } = await import('./lib/oracle.js'); const { copyTick } = await import('./lib/mirror.js');
      const { roleEmails } = await import('./lib/sanctions.js'); const { sendMail } = await import('./lib/mail.js');
      const r = await copyTick(await oracleLive(), async (subject, body) => { for (const to of await roleEmails(pool, 'ADMIN')) await sendMail(pool, to, subject, body); },
        m => app.log.warn(m));
      if (r !== 'nothing due' && r !== 'disabled') app.log.info(`oracle copy: ${r}`);
    } finally { await c.query('SELECT pg_advisory_unlock(7310148)'); }
  } catch (e) { app.log.error(e, 'oracle copy failed'); } finally { c.release(); }
};
setInterval(oracleCopy, 60_000).unref();
setInterval(poJob, 300_000).unref();
setTimeout(poJob, 60_000).unref();

// v48f (tracker rows 32 / 37 / 27): bills stopped by a duplicate second load linked (hourly), agreement expiry notices (daily),
// bank reconciliation intake, matching and receipts (every minute) - one server at a time
let v48fBusy = false; let lastRelink = 0; let lastBg = 0;
const v48fJob = async () => {
  if (v48fBusy) return;
  v48fBusy = true;
  const c = await pool.connect();
  try {
    if (!(await c.query('SELECT pg_try_advisory_lock(7310148) AS ok')).rows[0].ok) return;
    try {
      if (Date.now() - lastRelink > 3_600_000) {
        lastRelink = Date.now();
        const { relinkDuplicates } = await import('./lib/invoices.js');
        const n = await relinkDuplicates().catch(e => { app.log.error(e, 'duplicate relink failed'); return 0; });
        if (n) app.log.info(`v48f: ${n} bill(s) linked to the invoice their first interface row created`);
      }
      const { agreementExpiryTick } = await import('./lib/agreements.js');
      await agreementExpiryTick(pool).catch(e => app.log.error(e, 'agreement expiry notices failed'));
      const { brsTick } = await import('./lib/brs/jobs.js');
      await brsTick(pool, (m: string) => app.log.info(m)).catch(e => app.log.error(e, 'BRS job failed'));
      // v48g: AR receipts every minute (T22 lines, hourly payer retry, posting, reconciliation, monthly reports); bank guarantees daily
      const { arTick } = await import('./lib/ar/jobs.js');
      await arTick(pool, (m: string) => app.log.info(m)).catch(e => app.log.error(e, 'AR receipts job failed'));
      // v48h: employee expenses - audited claims and released advances to Oracle, paid status, GST match (hourly)
      const { expTick } = await import('./lib/exp/jobs.js');
      await expTick(pool, (m: string) => app.log.info(m)).catch(e => app.log.error(e, 'expenses job failed'));
      if (Date.now() - lastBg > 6 * 3_600_000) { lastBg = Date.now(); const { bgTick } = await import('./lib/bg.js'); await bgTick(pool).then(r => { if (r.reminders || r.expired || r.holds || r.releases) app.log.info(`BG: ${JSON.stringify(r)}`); }).catch(e => app.log.error(e, 'bank guarantee job failed')); }
    } finally { await c.query('SELECT pg_advisory_unlock(7310148)'); }
  } catch (e) { app.log.error(e, 'v48f job failed'); } finally { c.release(); v48fBusy = false; }
};
setInterval(v48fJob, 60_000).unref();
setTimeout(v48fJob, 90_000).unref();
