// v48g AR receipt automation pages (tracker rows 40 - 54, G1 - G15): Receipts (queue and receipt page), Deductions to approve (KPI / LD
// owners), Deduction register, Advances on account (move to invoices), Daily control per bank account, Export realisation, Outstanding
// statements; Masters (receipt methods, deduction codes / activities, approval limits, misc rules, UTR rules, sales persons) are in Masters.
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool, tx } from '../db.js';
import { audit } from '../lib/audit.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { ouName } from '../lib/ou.js';
import { aiAdviceReader } from '../lib/ar/advice.js';
import { addAdvice, approve, approveMove, arCfg, arLimits, arLog, checks, confirmCustomer, dailyControl, giveBack, levelOf, ownerDecide, planOf, prepareMove, prefill, savePlan, submit, suggest, type Plan } from '../lib/ar/engine.js';
import { arOra, makeStatement, outstandingBySales, realisation, salesRows, SALES_COLS, sendStatement } from '../lib/ar/jobs.js';
import { applyLoad, parseRules, resolvePersons, RULE_COLS } from '../lib/ar/salesRules.js';
import { alertCfg, alertFromFile, confirmCredit, creditReturned, itemFromAlert } from '../lib/ar/alerts.js';

const VIEW = ['AR_TEAM', 'AR_APPROVER', 'AR_HEAD', 'CFO', 'AVP_FINANCE', 'AP_MANAGER'];
const PREP = ['AR_TEAM'];
const APPR = ['AR_APPROVER', 'AR_HEAD'];
const me = (req: FastifyRequest) => req.user!.id;
const roles = (req: FastifyRequest) => (req.user?.roles ?? []).map(r => r.role);
const num = (v: unknown) => v == null ? null : Number(v);
const ds = (d: any) => d == null ? null : d instanceof Date ? new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10) : String(d).slice(0, 10);
const bad = (reply: any, e: any) => reply.code(e?.status ?? 400).send({ error: e?.message ?? String(e) });
const MIMES: Record<string, string> = { pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv', txt: 'text/plain', eml: 'message/rfc822' };

export default async function arRoutes(app: FastifyInstance) {
  app.get('/api/ar/summary', { preHandler: requireUser(...VIEW, 'SALES_HOD', 'SUPPLY_CHAIN') }, async () => {
    const cfg = await arCfg(pool);
    const c = (await pool.query(`SELECT status, count(*)::int AS n FROM ar_item GROUP BY status`)).rows;
    const owners = (await pool.query(`SELECT c.owner, count(*)::int AS n FROM ar_deduction d JOIN ar_deduction_code c ON c.code=d.code JOIN ar_item i ON i.id=d.item_id WHERE d.owner_status='PENDING' AND i.status='PREPARED' GROUP BY c.owner`)).rows;
    return { enabled: cfg.enabled, counts: Object.fromEntries(c.map(r => [r.status, r.n])), ownerPending: Object.fromEntries(owners.map(r => [r.owner, r.n])),
      moves: Number((await pool.query(`SELECT count(*) AS n FROM ar_move WHERE status='PREPARED'`)).rows[0].n) };
  });

  // ------------------------------------------------------------------ queue
  app.get('/api/ar/items', { preHandler: requireUser(...VIEW) }, async (req) => {
    const q = req.query as { status?: string; q?: string; from?: string; to?: string };
    const rows = (await pool.query(`SELECT i.id, i.ref, i.trx_date::text AS date, i.amount, i.currency, i.receipt_number, i.payer_text, i.kind, i.status, i.customer_name, i.customer_number,
                                           i.approver_level, i.error, i.return_note, i.tries, i.suggestion, i.source, i.credit_confirmed_at, i.line_id IS NOT NULL AS line_found, i.returned_note, a.bank_name, a.account_num, (CURRENT_DATE - i.trx_date) AS age,
                                           p.full_name AS prepared_by_name, ap.full_name AS approved_by_name,
                                           (SELECT string_agg(DISTINCT l.trx_number, ', ') FROM ar_line l WHERE l.item_id=i.id) AS invoices,
                                           (SELECT count(*) FROM ar_advice v WHERE v.item_id=i.id)::int AS advices
                                      FROM ar_item i JOIN brs_account a ON a.id=i.account_id LEFT JOIN app_user p ON p.id=i.prepared_by LEFT JOIN app_user ap ON ap.id=i.approved_by
                                     WHERE ($1::text IS NULL OR i.status = ANY(string_to_array($1, ','))) AND ($2::date IS NULL OR i.trx_date >= $2) AND ($3::date IS NULL OR i.trx_date <= $3)
                                       AND ($4::text IS NULL OR i.ref ILIKE '%'||$4||'%' OR i.receipt_number ILIKE '%'||$4||'%' OR i.payer_text ILIKE '%'||$4||'%' OR i.customer_name ILIKE '%'||$4||'%' OR i.bank_text ILIKE '%'||$4||'%')
                                     ORDER BY i.trx_date DESC, i.id DESC LIMIT 2000`, [q.status || null, q.from || null, q.to || null, q.q || null])).rows;
    return rows.map(r => ({ ...r, id: Number(r.id), amount: Number(r.amount), age: Number(r.age), top: (r.suggestion ?? [])[0]?.customerName ?? null }));
  });
  app.get('/api/ar/items/:id', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const it = (await pool.query(`SELECT i.*, i.trx_date::text AS date, a.bank_name, a.account_num, a.bank_code, l.text AS line_text, l.utr, l.bank_ref, l.customer_ref, l.oracle_line_id, l.status AS line_status, l.matched_to,
                                         s.statement_number, s.ref AS statement_ref, r.name AS misc_rule_name, p.full_name AS prepared_by_name, ap.full_name AS approved_by_name
                                    FROM ar_item i JOIN brs_account a ON a.id=i.account_id LEFT JOIN brs_line l ON l.id=i.line_id LEFT JOIN brs_statement s ON s.id=l.statement_id
                                    LEFT JOIN ar_misc_rule r ON r.id=i.misc_rule_id LEFT JOIN app_user p ON p.id=i.prepared_by LEFT JOIN app_user ap ON ap.id=i.approved_by WHERE i.id=$1`, [id])).rows[0];
    if (!it) return reply.code(404).send({ error: 'Not found' });
    const advices = (await pool.query(`SELECT id, file_name, read_status, read_by, result, error, uploaded_at FROM ar_advice WHERE item_id=$1 ORDER BY id`, [id])).rows;
    const receipts = (await pool.query(`SELECT org_id, amount, currency, receipt_number, cash_receipt_id, status, posted_at FROM ar_receipt WHERE item_id=$1 ORDER BY org_id`, [id])).rows.map(r => ({ ...r, unit: ouName(r.org_id), amount: Number(r.amount) }));
    const log = (await pool.query(`SELECT at, step, status, message FROM ar_log WHERE item_id=$1 ORDER BY id`, [id])).rows;
    const ora = await arOra();
    const problems = ['TO_PREPARE', 'RETURNED', 'PREPARED', 'HELD'].includes(it.status) ? await checks(pool, ora, id).catch(e => [String(e.message)]) : [];
    const alert = it.source === 'ALERT' ? (await pool.query(`SELECT a.ref, a.bank_code, a.sender, a.subject, a.received_at, a.account_mask, a.credit_date::text AS credit_date, a.credit_time, a.mode, a.utr, a.payer, a.payer_ifsc, a.auth_result, a.channel,
                                                                    u.full_name AS confirmed_by_name FROM ar_alert a LEFT JOIN ar_item i ON i.id=a.item_id LEFT JOIN app_user u ON u.id=i.credit_confirmed_by WHERE a.item_id=$1 ORDER BY a.id LIMIT 1`, [id])).rows[0] ?? null : null;
    return { ...it, alert, id: Number(it.id), amount: Number(it.amount), receipt_amount: num(it.receipt_amount), rate: num(it.rate), gl_date: ds(it.gl_date),
      plan: await planOf(pool, id), advices, receipts, log, problems, oracle: !!ora,
      levelNow: it.status === 'PREPARED' ? await levelOf(pool, id, null) : it.approver_level };
  });
  app.post('/api/ar/items/:id/suggest', { preHandler: requireUser(...PREP) }, async (req) => ({ suggestions: await suggest(pool, await arOra(), Number((req.params as any).id)) }));
  app.get('/api/ar/customers', { preHandler: requireUser(...VIEW) }, async (req) => {
    const ora = await arOra(); if (!ora) return [];
    return ora.customers(String((req.query as any).q ?? ''));
  });
  app.post('/api/ar/items/:id/customer', { preHandler: requireUser(...PREP) }, async (req, reply) => {
    const b = z.object({ customerId: z.coerce.number().int().positive() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the customer' });
    const ora = await arOra();
    const c = ora ? await ora.customer(b.data.customerId) : null;
    if (!c) return reply.code(400).send({ error: 'Customer not found in Oracle' });
    try { await tx(db => confirmCustomer(db, ora, Number((req.params as any).id), c, me(req), req.ip)); } catch (e) { return bad(reply, e); }
    return { ok: true };
  });
  app.post('/api/ar/items/:id/advice', { preHandler: requireUser(...PREP), bodyLimit: 20 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ fileName: z.string().trim().min(3).max(200), base64: z.string().min(4) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the advice file (PDF, Excel, CSV or text)' });
    const ext = b.data.fileName.toLowerCase().split('.').pop() ?? '';
    const mime = MIMES[ext]; if (!mime) return reply.code(400).send({ error: 'Advice files: PDF, XLSX, CSV, TXT or EML' });
    const buf = Buffer.from(b.data.base64, 'base64');
    if (buf.length > 15 * 1024 * 1024) return reply.code(400).send({ error: 'The file is larger than 15 MB' });
    if (ext === 'pdf' && buf.subarray(0, 4).toString('hex') !== '25504446') return reply.code(400).send({ error: 'The file content is not a real PDF' });
    if (ext === 'xlsx' && buf.subarray(0, 2).toString() !== 'PK') return reply.code(400).send({ error: 'The file content is not a real Excel file' });
    const cfg = await arCfg(pool);
    const ai = cfg.aiAdvice ? await aiAdviceReader(pool) : null;
    try { return await addAdvice(pool, await arOra(), Number((req.params as any).id), { name: b.data.fileName, mime, buf, sha: createHash('sha256').update(buf).digest('hex') }, me(req), ai); }
    catch (e) { return bad(reply, e); }
  });
  app.get('/api/ar/advice/:id/file', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const a = (await pool.query(`SELECT file_name, mime, content FROM ar_advice WHERE id=$1`, [Number((req.params as any).id)])).rows[0];
    if (!a) return reply.code(404).send({ error: 'Not found' });
    return reply.header('content-type', a.mime).header('content-disposition', `inline; filename="${String(a.file_name).replace(/[^\w. -]/g, '_')}"`).send(a.content);
  });
  app.post('/api/ar/items/:id/prefill', { preHandler: requireUser(...PREP) }, async (req, reply) => {
    const ora = await arOra(); if (!ora) return reply.code(400).send({ error: 'Oracle is not connected' });
    return prefill(pool, ora, Number((req.params as any).id));
  });
  app.get('/api/ar/items/:id/invoices', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const it = (await pool.query(`SELECT customer_id FROM ar_item WHERE id=$1`, [Number((req.params as any).id)])).rows[0];
    const ora = await arOra(); if (!ora) return reply.code(400).send({ error: 'Oracle is not connected' });
    const cust = Number((req.query as any).customerId ?? it?.customer_id ?? 0);
    const nums = String((req.query as any).numbers ?? '').split(/[\s,;]+/).filter(Boolean);
    if (nums.length) return ora.invoicesByNumber(nums);
    if (!cust) return reply.code(400).send({ error: 'Confirm the customer first' });
    return ora.openInvoices(cust);
  });
  const planBody = z.object({
    kind: z.enum(['CUSTOMER', 'ADVANCE', 'WATER', 'MISC']), miscRuleId: z.coerce.number().int().nullish(), receiptCurrency: z.string().length(3).nullish(), receiptAmount: z.coerce.number().positive().nullish(),
    glDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(), firc: z.string().trim().max(60).nullish(), note: z.string().trim().max(500).nullish(),
    lines: z.array(z.object({ kind: z.enum(['INVOICE', 'ON_ACCOUNT']), orgId: z.coerce.number().int(), customerTrxId: z.coerce.number().int().nullish(), paymentScheduleId: z.coerce.number().int().nullish(),
      trxNumber: z.string().max(60).nullish(), trxDate: z.string().nullish(), invoiceCurrency: z.string().length(3).optional(), balanceBefore: z.coerce.number().nullish(),
      amountApplied: z.coerce.number().min(0), amountAppliedFrom: z.coerce.number().min(0).nullish(), blDate: z.string().nullish(), customerId: z.coerce.number().int().nullish(), siteUseId: z.coerce.number().int().nullish(),
      deductions: z.array(z.object({ code: z.string().max(20), amount: z.coerce.number().min(0), fy: z.string().max(10).nullish(), note: z.string().max(200).nullish() })).max(20).optional() })).max(300),
  });
  app.post('/api/ar/items/:id/plan', { preHandler: requireUser(...PREP) }, async (req, reply) => {
    const b = planBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const codes = new Set((await pool.query(`SELECT code FROM ar_deduction_code WHERE status='ACTIVE'`)).rows.map(r => r.code));
    const badCode = b.data.lines.flatMap(l => l.deductions ?? []).find(d => !codes.has(d.code));
    if (badCode) return reply.code(400).send({ error: `Unknown reason code ${badCode.code}` });
    if (b.data.kind === 'ADVANCE' && b.data.lines.some(l => l.kind !== 'ON_ACCOUNT')) return reply.code(400).send({ error: 'An advance has only an On Account line (no GST at receipt: goods only – tax team to confirm)' });
    try { await tx(db => savePlan(db, Number((req.params as any).id), b.data as Plan, me(req), req.ip)); } catch (e) { return bad(reply, e); }
    return { ok: true, problems: await checks(pool, await arOra(), Number((req.params as any).id)) };
  });
  app.post('/api/ar/items/:id/submit', { preHandler: requireUser(...PREP) }, async (req, reply) => {
    const p = await tx(async db => submit(db, await arOra(), Number((req.params as any).id), me(req), req.ip));
    if (p.length) return reply.code(400).send({ error: `Fix first: ${p.join('; ')}`, problems: p });
    return { ok: true };
  });
  app.post('/api/ar/items/:id/approve', { preHandler: requireUser(...APPR) }, async (req, reply) => {
    try { await tx(async db => approve(db, await arOra(), Number((req.params as any).id), { id: me(req), login: req.user!.loginId, roles: roles(req) }, req.ip)); } catch (e) { return bad(reply, e); }
    return { ok: true };
  });
  app.post('/api/ar/items/:id/return', { preHandler: requireUser(...APPR) }, async (req, reply) => {
    const note = String((req.body as any)?.note ?? '').trim();
    if (note.length < 5) return reply.code(400).send({ error: 'Say what to correct' });
    try { await giveBack(pool, Number((req.params as any).id), me(req), note, req.ip); } catch (e) { return bad(reply, e); }
    return { ok: true };
  });
  // the approver decides the GL date when the period closed between approval and posting (design note §8)
  app.post('/api/ar/items/:id/gl-date', { preHandler: requireUser(...APPR) }, async (req, reply) => {
    const b = z.object({ glDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), note: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'GL date and reason are needed' });
    const id = Number((req.params as any).id);
    const it = (await pool.query(`SELECT status, gl_date FROM ar_item WHERE id=$1`, [id])).rows[0];
    if (!it || it.status !== 'HELD') return reply.code(400).send({ error: 'Only a held receipt gets a new GL date' });
    await pool.query(`UPDATE ar_item SET gl_date=$2, status='APPROVED', error=NULL, updated_at=now() WHERE id=$1`, [id, b.data.glDate]);
    await audit(pool, { actorId: me(req), action: 'AR_GL_DATE_CHANGED', entity: 'ar_item', entityKey: String(id), oldValue: { glDate: ds(it.gl_date) }, newValue: b.data, ip: req.ip });
    return { ok: true };
  });
  // Oracle was not reachable / a temporary refusal: the approver sends the same approved receipt again (retry never re-sends what is in Oracle)
  app.post('/api/ar/items/:id/post-again', { preHandler: requireUser(...APPR) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const r = await pool.query(`UPDATE ar_item SET status='APPROVED', updated_at=now() WHERE id=$1 AND status='ERROR' RETURNING id`, [id]);
    if (!r.rowCount) return reply.code(400).send({ error: 'Only a refused receipt can be sent again' });
    await audit(pool, { actorId: me(req), action: 'AR_POST_AGAIN', entity: 'ar_item', entityKey: String(id), ip: req.ip });
    return { ok: true };
  });
  // not a customer receipt (own transfer, refund, interest ...): back to the BRS work queue as "not identified"
  app.post('/api/ar/items/:id/not-receipt', { preHandler: requireUser(...PREP, ...APPR) }, async (req, reply) => {
    const id = Number((req.params as any).id); const note = String((req.body as any)?.note ?? '').trim();
    if (note.length < 5) return reply.code(400).send({ error: 'Say what the credit is' });
    const it = (await pool.query(`SELECT i.*, s.id AS statement_id FROM ar_item i LEFT JOIN brs_line l ON l.id=i.line_id LEFT JOIN brs_statement s ON s.id=l.statement_id WHERE i.id=$1`, [id])).rows[0];
    if (!it || !['NEW', 'TO_PREPARE', 'RETURNED'].includes(it.status)) return reply.code(400).send({ error: 'Only an item not yet sent for approval' });
    await tx(async db => {
      await db.query(`UPDATE ar_item SET status='NOT_RECEIPT', note=$2, updated_at=now() WHERE id=$1`, [id, note]);
      if (it.line_id) {
        await db.query(`UPDATE brs_line SET item_type='T19', status='QUEUE', note=$2, updated_at=now() WHERE id=$1`, [it.line_id, `AR: not a customer receipt – ${note}`]);
        const { queue } = await import('../lib/brs/engine.js');
        await queue(db, { accountId: Number(it.account_id), statementId: it.statement_id ? Number(it.statement_id) : null, lineId: Number(it.line_id), type: 'T19', title: `Credit ${Number(it.amount).toFixed(2)} – not a customer receipt (AR): ${note}`.slice(0, 300) });
      }
      await audit(db, { actorId: me(req), action: 'AR_NOT_RECEIPT', entity: 'ar_item', entityKey: String(id), newValue: { note }, ip: req.ip });
    });
    return { ok: true };
  });
  // a wrong receipt found after posting: reversed (Reverse Payment, reason) and prepared again - never edited
  app.post('/api/ar/items/:id/reverse', { preHandler: requireUser(...APPR) }, async (req, reply) => {
    const id = Number((req.params as any).id); const reason = String((req.body as any)?.reason ?? '').trim();
    if (reason.length < 5) return reply.code(400).send({ error: 'Give the reason' });
    const it = (await pool.query(`SELECT * FROM ar_item WHERE id=$1`, [id])).rows[0];
    if (!it || !['POSTED', 'RECONCILED', 'REVERSAL'].includes(it.status)) return reply.code(400).send({ error: 'Only a posted receipt can be reversed' });
    const ora = await arOra(); if (!ora) return reply.code(400).send({ error: 'Oracle is not connected' });
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    for (const r of (await pool.query(`SELECT * FROM ar_receipt WHERE item_id=$1 AND status='POSTED'`, [id])).rows) {
      const res = await ora.reverse({ orgId: Number(r.org_id), cashReceiptId: Number(r.cash_receipt_id), reason, date: today });
      await arLog(pool, { itemId: id, step: `REVERSE ${ouName(r.org_id)}`, status: res.status === 'S' ? 'OK' : 'ERROR', message: res.message });
      if (res.status !== 'S') return reply.code(400).send({ error: `Oracle refused the reversal: ${res.message}` });
      await pool.query(`UPDATE ar_receipt SET status='REVERSED' WHERE id=$1`, [r.id]);
    }
    await pool.query(`DELETE FROM ar_receipt WHERE item_id=$1 AND status='REVERSED'`, [id]);
    await pool.query(`UPDATE ar_deduction SET adjustment_id=NULL, adjustment_number=NULL, adj_type=NULL WHERE item_id=$1`, [id]);
    // v48h (row 55): an alert receipt whose credit was returned is closed after the reversal; any other reversed receipt is prepared again
    await pool.query(`UPDATE ar_item SET status=$3, return_note=$2, approved_by=NULL, approved_at=NULL, posted_at=NULL, updated_at=now() WHERE id=$1`, [id, `Reversed: ${reason}`, it.status === 'REVERSAL' ? 'CANCELLED' : 'RETURNED']);
    await audit(pool, { actorId: me(req), action: 'AR_RECEIPT_REVERSED', entity: 'ar_item', entityKey: String(id), newValue: { reason }, ip: req.ip });
    return { ok: true };
  });

  // ------------------------------------------------------------------ v48h tracker row 55: bank credit alerts
  app.get('/api/ar/alerts', { preHandler: requireUser(...VIEW) }, async (req) => {
    const q = req.query as { status?: string; q?: string };
    const cfg = await alertCfg(pool);
    const rows = (await pool.query(`SELECT a.id, a.ref, a.bank_code, a.sender, a.subject, a.received_at, a.account_mask, a.amount, a.currency, a.credit_date::text AS credit_date, a.credit_time,
                                           a.mode, a.utr, a.payer, a.auth_result, a.status, a.note, a.channel, a.created_at, a.item_id, i.ref AS item_ref, i.status AS item_status,
                                           i.credit_confirmed_at, i.line_id IS NOT NULL AS line_found, b.bank_name, b.account_num
                                      FROM ar_alert a LEFT JOIN ar_item i ON i.id=a.item_id LEFT JOIN brs_account b ON b.id=a.account_id
                                     WHERE ($1::text IS NULL OR a.status = ANY(string_to_array($1, ',')))
                                       AND ($2::text IS NULL OR a.utr ILIKE '%'||$2||'%' OR a.payer ILIKE '%'||$2||'%' OR a.ref ILIKE '%'||$2||'%')
                                     ORDER BY a.id DESC LIMIT 1000`, [q.status || null, q.q || null])).rows;
    return { enabled: cfg.enabled, senders: cfg.senders, requireAuthPass: cfg.requireAuthPass, rows: rows.map(r => ({ ...r, id: Number(r.id), amount: num(r.amount), item_id: num(r.item_id) })) };
  });
  // saved alert e-mails (.msg / .eml / .txt): UAT, and alerts that reached another mailbox; the sender is still checked
  app.post('/api/ar/alerts/upload', { preHandler: requireUser(...PREP), bodyLimit: 5 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ name: z.string().min(3).max(200), data: z.string().min(10) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Choose the alert e-mail (.msg, .eml or .txt)' });
    if (!/\.(msg|eml|txt)$/i.test(b.data.name)) return reply.code(400).send({ error: 'Only .msg, .eml or .txt' });
    try {
      const r = await alertFromFile(pool, await arOra(), b.data.name, Buffer.from(b.data.data, 'base64'), me(req));
      await audit(pool, { actorId: me(req), action: 'AR_ALERT_UPLOADED', entity: 'ar_alert', entityKey: String(r.id), newValue: { file: b.data.name, status: r.status }, ip: req.ip });
      return r;
    } catch (e) { return bad(reply, e); }
  });
  // an alert whose masked account fits several accounts (one Kotak account serves several units): the AR team picks it
  app.post('/api/ar/alerts/:id/account', { preHandler: requireUser(...PREP) }, async (req, reply) => {
    const id = Number((req.params as any).id); const accountId = Number((req.body as any)?.accountId);
    const a = (await pool.query(`SELECT * FROM ar_alert WHERE id=$1`, [id])).rows[0];
    if (!a || a.status !== 'NO_ACCOUNT') return reply.code(400).send({ error: 'Only an alert without its account' });
    const acc = (await pool.query(`SELECT * FROM brs_account WHERE id=$1 AND active AND upper(bank_code)=upper($2)`, [accountId, a.bank_code])).rows[0];
    if (!acc || !String(acc.account_num).endsWith(String(a.account_mask ?? '').replace(/\D/g, ''))) return reply.code(400).send({ error: 'Pick an active account of the same bank ending in the digits of the alert' });
    if (a.utr && (await pool.query(`SELECT 1 FROM ar_alert WHERE bank_code=$1 AND utr=$2 AND status='TAKEN'`, [a.bank_code, a.utr])).rowCount) return reply.code(400).send({ error: 'This UTR is already taken' });
    await pool.query(`UPDATE ar_alert SET account_id=$2, status='TAKEN', note=$3 WHERE id=$1`, [id, accountId, `Account picked by ${req.user!.fullName}`]);
    const itemId = await itemFromAlert(pool, await arOra(), id);
    await audit(pool, { actorId: me(req), action: 'AR_ALERT_ACCOUNT', entity: 'ar_alert', entityKey: String(id), newValue: { accountId, itemId }, ip: req.ip });
    return { itemId };
  });
  app.post('/api/ar/items/:id/confirm-credit', { preHandler: requireUser(...PREP) }, async (req, reply) => {
    try { await confirmCredit(pool, Number((req.params as any).id), me(req), String((req.body as any)?.how ?? ''), req.ip); return { ok: true }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/ar/items/:id/credit-returned', { preHandler: requireUser(...PREP, ...APPR) }, async (req, reply) => {
    try { return { status: await creditReturned(pool, Number((req.params as any).id), me(req), String((req.body as any)?.note ?? ''), req.ip) }; } catch (e) { return bad(reply, e); }
  });

  // ------------------------------------------------------------------ deductions: owners (KPI / LD) and register (G11)
  app.get('/api/ar/deductions/pending', { preHandler: requireUser('SALES_HOD', 'SUPPLY_CHAIN', ...APPR) }, async (req) => {
    const own = [...(hasRole(req.user, 'SALES_HOD') ? ['KPI'] : []), ...(hasRole(req.user, 'SUPPLY_CHAIN') ? ['LD'] : [])];
    return (await pool.query(`SELECT d.id, d.code, c.label, d.amount, d.note, l.trx_number, l.invoice_currency, l.org_id, i.ref, i.customer_name, i.trx_date::text AS date, u.full_name AS prepared_by_name
                                FROM ar_deduction d JOIN ar_deduction_code c ON c.code=d.code JOIN ar_line l ON l.id=d.line_id JOIN ar_item i ON i.id=d.item_id LEFT JOIN app_user u ON u.id=i.prepared_by
                               WHERE d.owner_status='PENDING' AND i.status='PREPARED' AND ($1::text[] IS NULL OR c.owner = ANY($1)) ORDER BY i.trx_date`, [own.length ? own : null])).rows
      .map(r => ({ ...r, id: Number(r.id), amount: Number(r.amount), unit: ouName(r.org_id) }));
  });
  app.post('/api/ar/deductions/:id/decide', { preHandler: requireUser('SALES_HOD', 'SUPPLY_CHAIN') }, async (req, reply) => {
    const b = z.object({ approve: z.boolean(), note: z.string().trim().max(300).default('') }).safeParse(req.body);
    if (!b.success || (!b.data.approve && b.data.note.length < 5)) return reply.code(400).send({ error: 'A rejection needs the reason' });
    try { await tx(db => ownerDecide(db, Number((req.params as any).id), me(req), roles(req), b.data.approve, b.data.note, req.ip)); } catch (e) { return bad(reply, e); }
    return { ok: true };
  });
  app.get('/api/ar/register', { preHandler: requireUser(...VIEW) }, async (req) => {
    const q = req.query as { from?: string; to?: string; code?: string; q?: string };
    return (await pool.query(`SELECT d.id, i.ref, i.trx_date::text AS date, i.customer_name, i.customer_number, l.trx_number, l.org_id, l.invoice_currency, d.code, c.label, d.amount, d.fy,
                                     d.owner_status, ow.full_name AS owner_name, d.adj_type, d.adjustment_number, d.account, i.status, p.full_name AS prepared_by_name, ap.full_name AS approved_by_name,
                                     (SELECT string_agg(file_name, ', ') FROM ar_advice v WHERE v.item_id=i.id) AS advice, to_char(i.trx_date, 'YYYY-MM') AS month
                                FROM ar_deduction d JOIN ar_deduction_code c ON c.code=d.code JOIN ar_line l ON l.id=d.line_id JOIN ar_item i ON i.id=d.item_id
                                LEFT JOIN app_user p ON p.id=i.prepared_by LEFT JOIN app_user ap ON ap.id=i.approved_by LEFT JOIN app_user ow ON ow.id=d.owner_by
                               WHERE ($1::date IS NULL OR i.trx_date >= $1) AND ($2::date IS NULL OR i.trx_date <= $2) AND ($3::text IS NULL OR d.code=$3)
                                 AND ($4::text IS NULL OR i.customer_name ILIKE '%'||$4||'%' OR l.trx_number ILIKE '%'||$4||'%') ORDER BY i.trx_date DESC, d.id LIMIT 5000`,
      [q.from || null, q.to || null, q.code || null, q.q || null])).rows.map(r => ({ ...r, id: Number(r.id), amount: Number(r.amount), unit: ouName(r.org_id) }));
  });
  app.get('/api/ar/codes', { preHandler: requireUser(...VIEW) }, async () => ({
    codes: (await pool.query(`SELECT code, label, owner, account_rule, cost_centre, by_year FROM ar_deduction_code WHERE status='ACTIVE' ORDER BY sort`)).rows,
    rules: (await pool.query(`SELECT id, name, kind, org_id, invoice_prefix FROM ar_misc_rule WHERE status='ACTIVE' ORDER BY id`)).rows }));

  // ------------------------------------------------------------------ G8: advances on account -> invoices
  app.get('/api/ar/onaccount', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const ora = await arOra(); if (!ora) return reply.code(400).send({ error: 'Oracle is not connected' });
    const q = req.query as { customerId?: string; orgId?: string };
    return ora.onAccount({ customerId: q.customerId ? Number(q.customerId) : null, orgId: q.orgId ? Number(q.orgId) : null });
  });
  app.get('/api/ar/moves', { preHandler: requireUser(...VIEW) }, async () => (await pool.query(`SELECT m.*, p.full_name AS prepared_by_name, a.full_name AS approved_by_name FROM ar_move m
      LEFT JOIN app_user p ON p.id=m.prepared_by LEFT JOIN app_user a ON a.id=m.approved_by ORDER BY m.id DESC LIMIT 1000`)).rows.map(r => ({ ...r, id: Number(r.id), unit: ouName(r.org_id), on_account: num(r.on_account) })));
  app.post('/api/ar/moves', { preHandler: requireUser(...PREP) }, async (req, reply) => {
    const b = z.object({ orgId: z.coerce.number().int(), cashReceiptId: z.coerce.number().int(), receiptNumber: z.string().max(60), customerName: z.string().max(240), onAccount: z.coerce.number().positive(),
      currency: z.string().length(3).default('INR'), itemId: z.coerce.number().int().nullish(),
      lines: z.array(z.object({ customerTrxId: z.coerce.number().int(), paymentScheduleId: z.coerce.number().int(), trxNumber: z.string().max(60), amount: z.coerce.number().positive() })).min(1).max(100) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    try { return { id: await prepareMove(pool, b.data, me(req)) }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/ar/moves/:id/approve', { preHandler: requireUser(...APPR) }, async (req, reply) => {
    try { return { status: await approveMove(pool, await arOra(), Number((req.params as any).id), { id: me(req), roles: roles(req) }) }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/ar/moves/:id/return', { preHandler: requireUser(...APPR) }, async (req, reply) => {
    const note = String((req.body as any)?.note ?? '').trim(); if (note.length < 5) return reply.code(400).send({ error: 'Say what to correct' });
    const r = await pool.query(`UPDATE ar_move SET status='RETURNED', error=$2 WHERE id=$1 AND status IN ('PREPARED','ERROR') RETURNING id`, [Number((req.params as any).id), note]);
    if (!r.rowCount) return reply.code(400).send({ error: 'Nothing waiting' });
    await audit(pool, { actorId: me(req), action: 'AR_MOVE_RETURNED', entity: 'ar_move', entityKey: String((req.params as any).id), newValue: { note }, ip: req.ip });
    return { ok: true };
  });

  // ------------------------------------------------------------------ v48l (tracker row 64): sales person of each outstanding invoice
  // by the AR sales person rules; invoices no rule covers or whose rules disagree are confirmed by the AR preparer
  app.get('/api/ar/sales-invoices', { preHandler: requireUser(...VIEW) }, async (_req, reply) => {
    const ora = await arOra(); if (!ora) return reply.code(400).send({ error: 'Oracle is not connected' });
    try {
      const d = await outstandingBySales(pool, ora);
      const people = new Map((await pool.query(`SELECT id, salesrep FROM ar_sales_person`)).rows.map(r => [Number(r.id), String(r.salesrep)]));
      const nm = (ids: number[]) => ids.map(i => people.get(i) ?? `#${i}`).join(' / ');
      const seen = new Set<number>();
      const rows = d.rows.filter(r => !seen.has(r.customerTrxId) && seen.add(r.customerTrxId)).map(r => { const a = d.by.get(r.customerTrxId);
        return { customerTrxId: r.customerTrxId, orgId: r.orgId, unit: ouName(r.orgId), trxNumber: r.trxNumber, trxDate: r.trxDate, customerName: r.customerName, location: r.location,
          item: r.itemDescription, balance: r.balance, currency: r.currency, status: a?.status ?? 'NO_RULE', salesPersons: a ? nm(a.salesPersonIds) : '', noStatement: !!a?.noStatement,
          region: a?.region ?? null, ruleId: a?.ruleId ?? null,
          candidates: (a?.candidates ?? []).slice(0, 6).map(c => ({ ...c, salesPersons: nm(c.salesPersonIds) })) }; });
      const count = (k: string) => rows.filter(r => r.status === k).length;
      return { rows, counts: { RULE: count('RULE'), CONFIRMED: count('CONFIRMED'), TO_CONFIRM: count('TO_CONFIRM'), NO_RULE: count('NO_RULE') } };
    } catch (e) { return bad(reply, e); }
  });
  app.post('/api/ar/sales-invoices/:id/confirm', { preHandler: requireUser(...PREP, ...APPR) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const b = z.object({ salesPersonIds: z.array(z.coerce.number().int()).max(2).default([]), noStatement: z.boolean().default(false), region: z.string().trim().max(60).nullish(),
      ruleId: z.coerce.number().int().nullish(), orgId: z.coerce.number().int().nullish(), trxNumber: z.string().max(40).nullish(), note: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the sales person(s) – or No statement – and say why (3+ characters)' });
    if (!b.data.noStatement && !b.data.salesPersonIds.length) return reply.code(400).send({ error: 'Pick one or two sales persons, or No statement' });
    if (b.data.salesPersonIds.length && (await pool.query(`SELECT count(*)::int AS n FROM ar_sales_person WHERE status='ACTIVE' AND id = ANY($1::bigint[])`, [b.data.salesPersonIds])).rows[0].n !== b.data.salesPersonIds.length)
      return reply.code(400).send({ error: 'A sales person picked is not active in Masters › AR Sales Persons' });
    const old = (await pool.query(`SELECT * FROM ar_invoice_sales WHERE customer_trx_id=$1`, [id])).rows[0] ?? null;
    await pool.query(`INSERT INTO ar_invoice_sales(customer_trx_id, org_id, trx_number, sales_person_ids, no_statement, region, rule_id, confirmed_by, confirmed_at, note)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9)
                      ON CONFLICT (customer_trx_id) DO UPDATE SET sales_person_ids=$4, no_statement=$5, region=$6, rule_id=$7, confirmed_by=$8, confirmed_at=now(), note=$9`,
      [id, b.data.orgId ?? null, b.data.trxNumber ?? null, b.data.noStatement ? [] : b.data.salesPersonIds, b.data.noStatement, b.data.region ?? null, b.data.ruleId ?? null, me(req), b.data.note]);
    await audit(pool, { actorId: me(req), action: 'AR_INVOICE_SALES_CONFIRMED', entity: 'ar_invoice_sales', entityKey: String(id), oldValue: old, newValue: b.data, ip: req.ip });
    return { ok: true };
  });
  app.post('/api/ar/sales-invoices/:id/clear', { preHandler: requireUser(...PREP, ...APPR) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const old = (await pool.query(`DELETE FROM ar_invoice_sales WHERE customer_trx_id=$1 RETURNING *`, [id])).rows[0];
    if (!old) return reply.code(404).send({ error: 'Not confirmed by hand' });
    await audit(pool, { actorId: me(req), action: 'AR_INVOICE_SALES_CLEARED', entity: 'ar_invoice_sales', entityKey: String(id), oldValue: old, ip: req.ip });
    return { ok: true };
  });
  // Excel load of the rules (template DK_AP_AR_Sales_Person_Rules_First_Load_v1.0.xlsx): read, report, wait for a second AR approver / AR Head
  app.get('/api/ar/sales-rules/template-columns', { preHandler: requireUser(...VIEW) }, async () => ({ columns: RULE_COLS }));
  app.get('/api/ar/sales-rules/loads', { preHandler: requireUser(...VIEW) }, async () => (await pool.query(`SELECT l.id, l.file_name, l.status, l.uploaded_at, l.decided_at, l.note, l.report,
      jsonb_array_length(l.rows) AS rules, u.full_name AS uploaded_by_name, d.full_name AS decided_by_name, l.uploaded_by
      FROM ar_sales_rule_load l LEFT JOIN app_user u ON u.id=l.uploaded_by LEFT JOIN app_user d ON d.id=l.decided_by ORDER BY l.id DESC LIMIT 50`)).rows
    .map(r => ({ ...r, id: Number(r.id), uploaded_by: Number(r.uploaded_by) })));
  app.get('/api/ar/sales-rules/loads/:id', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const l = (await pool.query(`SELECT * FROM ar_sales_rule_load WHERE id=$1`, [Number((req.params as any).id)])).rows[0];
    return l ? { ...l, id: Number(l.id) } : reply.code(404).send({ error: 'Not found' });
  });
  app.post('/api/ar/sales-rules/upload', { preHandler: requireUser(...PREP, ...APPR), bodyLimit: 10 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ fileName: z.string().max(200), base64: z.string().min(10) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the Excel file of the rules' });
    if ((await pool.query(`SELECT 1 FROM ar_sales_rule_load WHERE status='PENDING'`)).rowCount) return reply.code(409).send({ error: 'A rules load is already waiting for approval: approve or reject it first' });
    const { rows, problems } = await parseRules(Buffer.from(b.data.base64, 'base64'));
    if (!rows.length) return reply.code(400).send({ error: problems.join('; ') || 'No rule found in the file' });
    const { report } = await resolvePersons(pool, rows);
    const id = Number((await pool.query(`INSERT INTO ar_sales_rule_load(file_name, rows, report, uploaded_by) VALUES ($1,$2,$3,$4) RETURNING id`,
      [b.data.fileName, JSON.stringify(rows), JSON.stringify([...problems, ...report]), me(req)])).rows[0].id);
    await audit(pool, { actorId: me(req), action: 'AR_SALES_RULES_UPLOADED', entity: 'ar_sales_rule_load', entityKey: String(id), newValue: { fileName: b.data.fileName, rules: rows.length, problems: problems.length + report.length }, ip: req.ip });
    return { id, rules: rows.length, report: [...problems, ...report] };
  });
  app.post('/api/ar/sales-rules/loads/:id/:what', { preHandler: requireUser(...APPR) }, async (req, reply) => {
    const { id, what } = req.params as { id: string; what: string };
    if (!['approve', 'reject'].includes(what)) return reply.code(404).send({ error: 'Not found' });
    const note = String((req.body as any)?.note ?? '').trim();
    const l = (await pool.query(`SELECT * FROM ar_sales_rule_load WHERE id=$1`, [Number(id)])).rows[0];
    if (!l || l.status !== 'PENDING') return reply.code(400).send({ error: 'This load is not waiting for approval' });
    if (Number(l.uploaded_by) === me(req)) return reply.code(403).send({ error: 'The person who uploaded the rules never approves them' });
    if (what === 'reject' && note.length < 3) return reply.code(400).send({ error: 'Say why it is rejected' });
    try {
      const out = await tx(async c => {
        const r = what === 'approve' ? await applyLoad(c, { rows: l.rows }) : null;
        await c.query(`UPDATE ar_sales_rule_load SET status=$2, decided_by=$3, decided_at=now(), note=$4 WHERE id=$1`, [Number(id), what === 'approve' ? 'APPROVED' : 'REJECTED', me(req), note || null]);
        return r;
      });
      await audit(pool, { actorId: me(req), action: `AR_SALES_RULES_${what === 'approve' ? 'APPROVED' : 'REJECTED'}`, entity: 'ar_sales_rule_load', entityKey: id, newValue: { note, ...(out ?? {}) }, ip: req.ip });
      return { ok: true, ...(out ?? {}) };
    } catch (e) { return bad(reply, e); }
  });

  // ------------------------------------------------------------------ reports: daily control, realisation (G14), statements (G15)
  app.get('/api/ar/control', { preHandler: requireUser(...VIEW) }, async (req) => {
    const q = req.query as { from?: string; to?: string };
    const to = q.to || new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const from = q.from || new Date(Date.parse(to) - 30 * 86_400_000).toISOString().slice(0, 10);
    return dailyControl(pool, from, to);
  });
  app.get('/api/ar/realisation', { preHandler: requireUser(...VIEW, 'EXIM_TEAM') }, async (_req, reply) => {
    const ora = await arOra(); if (!ora) return reply.code(400).send({ error: 'Oracle is not connected' });
    return realisation(pool, ora);
  });
  app.post('/api/ar/items/:id/firc', { preHandler: requireUser(...PREP) }, async (req, reply) => {
    const firc = String((req.body as any)?.firc ?? '').trim();
    if (firc.length < 4) return reply.code(400).send({ error: 'Give the FIRC / e-BRC number' });
    const id = Number((req.params as any).id);
    const old = (await pool.query(`SELECT firc_ref FROM ar_item WHERE id=$1`, [id])).rows[0];
    if (!old) return reply.code(404).send({ error: 'Not found' });
    await pool.query(`UPDATE ar_item SET firc_ref=$2, updated_at=now() WHERE id=$1`, [id, firc]);
    await audit(pool, { actorId: me(req), action: 'AR_FIRC_RECORDED', entity: 'ar_item', entityKey: String(id), oldValue: { firc: old.firc_ref }, newValue: { firc }, ip: req.ip });
    return { ok: true };
  });
  // v48k (Q1, 30-Dec): AR approval limits as Oracle has them (views v1.46 V82), matched to portal users; read-only
  app.get('/api/ar/limits', { preHandler: requireUser(...VIEW, 'ADMIN') }, async () => {
    const matched = await arLimits(pool);
    const oracle = (await pool.query(`SELECT attrs, loaded_at FROM lov_value WHERE set_code='ora_ar_limit' AND enabled ORDER BY meaning`)).rows;
    const heads = (await pool.query(`SELECT u.full_name, u.login_id, u.employee_code FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code='AR_HEAD'
                                       WHERE u.status IN ('ACTIVE','INVITED') ORDER BY u.full_name`)).rows;
    return { source: oracle.length ? 'ORACLE' : 'PORTAL', loadedAt: oracle[0]?.loaded_at ?? null, matched, heads,
      unmatched: oracle.map(r => r.attrs).filter(a => !matched.some(m => m.oracleUser === a.userName && m.currency === a.currency)) };
  });
  app.get('/api/ar/statements', { preHandler: requireUser(...VIEW) }, async () => (await pool.query(`SELECT s.id, s.ref, s.as_of::text AS as_of, s.status, s.created_at, s.sent_at, p.salesrep, p.email,
      jsonb_array_length(s.rows) AS invoices, u.full_name AS sent_by_name FROM ar_statement s JOIN ar_sales_person p ON p.id=s.sales_person_id LEFT JOIN app_user u ON u.id=s.sent_by ORDER BY s.id DESC LIMIT 1000`)).rows.map(r => ({ ...r, id: Number(r.id) })));
  app.get('/api/ar/statements/:id', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const s = (await pool.query(`SELECT s.*, s.as_of::text AS as_of_d, p.salesrep, p.email FROM ar_statement s JOIN ar_sales_person p ON p.id=s.sales_person_id WHERE s.id=$1`, [Number((req.params as any).id)])).rows[0];
    if (!s) return reply.code(404).send({ error: 'Not found' });
    return { ...s, id: Number(s.id), columns: SALES_COLS, table: salesRows(s.rows, s.as_of_d, s.remarks ?? {}) };
  });
  app.post('/api/ar/statements', { preHandler: requireUser(...PREP, ...APPR) }, async (req, reply) => {
    const ora = await arOra(); if (!ora) return reply.code(400).send({ error: 'Oracle is not connected' });
    const ids = ((req.body as any)?.salesPersonIds ?? []).map(Number).filter(Boolean);
    if (!ids.length) return reply.code(400).send({ error: 'Pick the sales person(s)' });
    try { const out = []; for (const id of ids) out.push(await makeStatement(pool, ora, id, me(req))); return { ids: out }; } catch (e) { return bad(reply, e); }
  });
  app.post('/api/ar/statements/:id/remarks', { preHandler: requireUser(...PREP, ...APPR) }, async (req, reply) => {
    const b = z.record(z.string(), z.object({ remark: z.string().max(300).optional(), comment: z.string().max(300).optional(), bg: z.string().max(60).optional() })).safeParse((req.body as any)?.remarks);
    if (!b.success) return reply.code(400).send({ error: 'Remarks not readable' });
    const r = await pool.query(`UPDATE ar_statement SET remarks=$2 WHERE id=$1 AND status='DRAFT' RETURNING id`, [Number((req.params as any).id), JSON.stringify(b.data)]);
    if (!r.rowCount) return reply.code(400).send({ error: 'Only a draft statement can change' });
    return { ok: true };
  });
  app.post('/api/ar/statements/:id/send', { preHandler: requireUser(...PREP, ...APPR) }, async (req, reply) => {
    try { await sendStatement(pool, Number((req.params as any).id), me(req)); } catch (e) { return bad(reply, e); }
    await audit(pool, { actorId: me(req), action: 'AR_STATEMENT_SENT', entity: 'ar_statement', entityKey: String((req.params as any).id), ip: req.ip });
    return { ok: true };
  });
  app.post('/api/ar/statements/:id/cancel', { preHandler: requireUser(...PREP, ...APPR) }, async (req, reply) => {
    const r = await pool.query(`UPDATE ar_statement SET status='CANCELLED' WHERE id=$1 AND status='DRAFT' RETURNING id`, [Number((req.params as any).id)]);
    if (!r.rowCount) return reply.code(400).send({ error: 'Only a draft statement can be cancelled' });
    return { ok: true };
  });

  // ------------------------------------------------------------------ G1: account switched on for AR after its EBS_TEST load test (AR Head)
  app.get('/api/ar/accounts', { preHandler: requireUser(...VIEW) }, async () => (await pool.query(`SELECT id, bank_name, account_num, currency, bank_code, org_id, ar_on, ar_tested, load_to_oracle, active FROM brs_account ORDER BY bank_name, account_num`)).rows.map(r => ({ ...r, id: Number(r.id) })));
  app.post('/api/ar/accounts/:id/switch', { preHandler: requireUser('AR_HEAD') }, async (req, reply) => {
    const b = z.object({ on: z.boolean(), tested: z.string().trim().max(300).default('') }).safeParse(req.body);
    if (!b.success || (b.data.on && b.data.tested.length < 5)) return reply.code(400).send({ error: 'Switching on needs the evidence of the account\'s own EBS_TEST load test (date, workbook)' });
    const id = Number((req.params as any).id);
    const old = (await pool.query(`SELECT ar_on, ar_tested FROM brs_account WHERE id=$1`, [id])).rows[0];
    if (!old) return reply.code(404).send({ error: 'Account not found' });
    await pool.query(`UPDATE brs_account SET ar_on=$2, ar_tested=CASE WHEN $2 THEN $3 ELSE ar_tested END, updated_at=now() WHERE id=$1`, [id, b.data.on, b.data.tested]);
    await audit(pool, { actorId: me(req), action: b.data.on ? 'AR_ACCOUNT_ON' : 'AR_ACCOUNT_OFF', entity: 'brs_account', entityKey: String(id), oldValue: old, newValue: b.data, ip: req.ip });
    return { ok: true };
  });
}
