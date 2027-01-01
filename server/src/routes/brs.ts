// v48f BRS pages (tracker row 27; mock-ups approved 21-Dec 13:53, 5.34): Daily statements, Work queue, Charge rules, Monthly BRS,
// Masters > Bank accounts (BRS) and BRS owners, drawback scroll upload (B15), AP upload of statements (BOB / SBI / HDFC).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool } from '../db.js';
import { audit } from '../lib/audit.js';
import { hasRole, requireUser } from '../lib/auth.js';
import { oracle, oracleConfigured } from '../lib/oracle.js';
import { ouName } from '../lib/ou.js';
import { ITEM_TYPES, decide, identify, ingestFile, laterMatch, monthBrs, type BrsOracle } from '../lib/brs/engine.js';
import { brsOracle } from '../lib/brs/oracleBrs.js';
import { setBrsOracle } from '../lib/brs/jobs.js';
import { parseCsv } from '../lib/brs/readers.js';

// v48l (tracker row 63, Mitesh 31-Dec 16:52): BRS work only with the BRS roles / EXIM Team; AP Finance and AP Manager view only
const VIEW = ['BRS_PREPARER', 'BRS_REVIEWER', 'EXIM_TEAM', 'AP_FINANCE', 'AP_MANAGER', 'CFO', 'AVP_FINANCE'];
const WORK = ['BRS_PREPARER', 'EXIM_TEAM'];
export const BRS_OWNER_ROLES = ['BRS_PREPARER', 'BRS_REVIEWER', 'EXIM_TEAM'];
const me = (req: FastifyRequest) => req.user!.id;
let testOra: BrsOracle | null = null;
export function setTestBrsOracle(o: BrsOracle | null) { testOra = o; setBrsOracle(o); }
const ora = async () => testOra ?? (oracleConfigured() ? brsOracle(await oracle()) : null);
const num = (v: unknown) => v == null ? null : Number(v);

/** Unit of a shipping bill in the customs master (B15): own exports by the DK invoice series, SEZ supplies of other companies by the SEZ port. */
export async function unitOfSb(sb: string): Promise<number | null> {
  const d = (await pool.query(`SELECT is_dkcil, gstin, port_code, invoice_nos FROM customs_doc WHERE doc_type='SB' AND doc_no=$1 ORDER BY (copy='FINAL') DESC LIMIT 1`, [sb])).rows[0];
  if (!d) return null;
  if (!d.is_dkcil) return d.port_code === 'INAJM6' ? 1801 : d.port_code === 'INBHD6' ? 1193 : null;
  const s = /\b([TFMDH])PRE\//i.exec(String(d.invoice_nos ?? ''))?.[1]?.toUpperCase();
  const bySeries: Record<string, number> = { T: 722, F: 1499, M: 1801, D: 102, H: 1193 };
  if (s) return bySeries[s];
  const orgs = (await pool.query(`SELECT DISTINCT org_id FROM ou_location WHERE dk_gstin=$1 AND active`, [d.gstin])).rows;
  return orgs.length === 1 ? Number(orgs[0].org_id) : null;
}

export default async function brsRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------------ accounts (Masters > Bank accounts (BRS), AP Admin)
  app.get('/api/brs/accounts', { preHandler: requireUser(...VIEW, 'AP_ADMIN') }, async () => (await pool.query(`
      SELECT a.*, (SELECT max(statement_date)::text FROM brs_statement s WHERE s.account_id=a.id) AS last_date,
             (SELECT closing FROM brs_statement s WHERE s.account_id=a.id ORDER BY statement_date DESC LIMIT 1) AS last_closing,
             (SELECT count(*) FROM brs_queue q WHERE q.account_id=a.id AND q.status='OPEN') AS open_items
        FROM brs_account a ORDER BY a.bank_name, a.account_num`)).rows.map(r => ({ ...r, id: Number(r.id), last_closing: num(r.last_closing), open_items: Number(r.open_items) })));
  const acctBody = z.object({ bankAccountId: z.coerce.number().int().nullish(), bankBranchId: z.coerce.number().int().nullish(), bankName: z.string().trim().max(120).nullish(), branchName: z.string().trim().max(120).nullish(),
    accountNum: z.string().trim().max(40).nullish(), fileAccount: z.string().trim().max(60).nullish(), currency: z.string().trim().length(3).default('INR'), orgId: z.coerce.number().int().nullish(),
    format: z.enum(['BAI2', 'MT940', 'ICICI_CSV', 'TABLE', 'TYPED']), bankCode: z.string().trim().toUpperCase().max(20), channel: z.enum(['H2H', 'EMAIL', 'UPLOAD']), phase: z.coerce.number().int().min(1).max(9).default(1),   // v48l: no longer on the form (Mitesh "Remove this"); kept for old rows
   
    loadToOracle: z.boolean().default(false), autoPost: z.boolean().default(true), debitCode: z.string().trim().max(30).nullish(), creditCode: z.string().trim().max(30).nullish(),
    fileDueTime: z.string().regex(/^\d{2}:\d{2}$/).default('10:00'), active: z.boolean().default(true), note: z.string().trim().max(300).nullish() });
  app.post('/api/brs/accounts', { preHandler: requireUser('AP_ADMIN') }, async (req, reply) => {
    const b = acctBody.safeParse(req.body); if (!b.success) return reply.code(400).send({ error: b.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const d = b.data; const id = num((req.body as any)?.id);
    // v48k (review L1): bank, branch, account number, currency and Oracle ids come from Oracle's bank account (views v1.46 V79);
    // only the file format, channel, phase, due time, codes and the unit (among the account's Oracle units) are portal settings
    const loaded = (await pool.query(`SELECT 1 FROM lov_value WHERE set_code='ora_bank_account' LIMIT 1`)).rowCount;
    if (loaded) {
      if (!d.bankAccountId) return reply.code(400).send({ error: 'Pick the Oracle bank account' });
      const a = (await pool.query(`SELECT attrs FROM lov_value WHERE set_code='ora_bank_account' AND code=$1 AND enabled`, [String(d.bankAccountId)])).rows[0]?.attrs;
      if (!a) return reply.code(400).send({ error: `Oracle bank account ${d.bankAccountId} is not an active account in the 5 India units` });
      const orgs: number[] = a.orgIds ?? [];
      if (d.orgId && orgs.length && !orgs.includes(d.orgId)) return reply.code(400).send({ error: `The account is not used in that unit in Oracle (units: ${orgs.join(', ')})` });
      Object.assign(d, { bankName: a.bankName ?? d.bankName, branchName: a.branchName ?? null, accountNum: a.accountNum, currency: a.currency ?? d.currency,
        bankBranchId: a.bankBranchId ?? null, orgId: d.orgId ?? (orgs.length === 1 ? orgs[0] : null) });
    } else if (!d.bankName || !d.accountNum || d.accountNum.length < 4) return reply.code(400).send({ error: 'Bank and account number are needed (the Oracle bank account list is not loaded yet: views v1.46)' });
    const vals = [d.bankAccountId ?? null, d.bankBranchId ?? null, d.bankName, d.branchName ?? null, d.accountNum, d.fileAccount ?? null, d.currency, d.orgId ?? null, d.format, d.bankCode, d.channel, d.phase,
      d.loadToOracle, d.autoPost, d.debitCode ?? null, d.creditCode ?? null, d.fileDueTime, d.active, d.note ?? null];
    const old = id ? (await pool.query(`SELECT * FROM brs_account WHERE id=$1`, [id])).rows[0] : null;
    const r = id ? await pool.query(`UPDATE brs_account SET bank_account_id=$2, bank_branch_id=$3, bank_name=$4, branch_name=$5, account_num=$6, file_account=$7, currency=$8, org_id=$9, format=$10, bank_code=$11, channel=$12, phase=$13,
                                       load_to_oracle=$14, auto_post=$15, debit_code=$16, credit_code=$17, file_due_time=$18, active=$19, note=$20, updated_at=now() WHERE id=$1 RETURNING id`, [id, ...vals])
      : await pool.query(`INSERT INTO brs_account(bank_account_id, bank_branch_id, bank_name, branch_name, account_num, file_account, currency, org_id, format, bank_code, channel, phase, load_to_oracle, auto_post, debit_code, credit_code, file_due_time, active, note)
                          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`, vals);
    await audit(pool, { actorId: me(req), action: id ? 'BRS_ACCOUNT_CHANGED' : 'BRS_ACCOUNT_ADDED', entity: 'brs_account', entityKey: String(r.rows[0].id), oldValue: old ?? undefined, newValue: d, ip: req.ip });
    return { id: Number(r.rows[0].id) };
  });
  // stop switch per account (B13): AP Manager or AP Admin
  app.post('/api/brs/accounts/:id/stop', { preHandler: requireUser('BRS_REVIEWER', 'AP_ADMIN') }, async (req, reply) => {
    const on = !!(req.body as any)?.autoPost; const note = String((req.body as any)?.note ?? '').trim();
    if (note.length < 3) return reply.code(400).send({ error: 'Give the reason' });
    await pool.query(`UPDATE brs_account SET auto_post=$2, updated_at=now() WHERE id=$1`, [Number((req.params as any).id), on]);
    await audit(pool, { actorId: me(req), action: on ? 'BRS_POSTING_STARTED' : 'BRS_POSTING_STOPPED', entity: 'brs_account', entityKey: String((req.params as any).id), newValue: { note }, ip: req.ip });
    return { ok: true };
  });

  // ------------------------------------------------------------------ owners (5.36): AP Admin, maker-checker
  // v48k (review E3): owners are picked from portal users with the EXIM Team, AP Finance or AP Manager role, shown with employee code and unit
  // (the page used /api/dk-people, which an AP Admin may not read - the list stayed empty)
  app.get('/api/brs/owner-candidates', { preHandler: requireUser('AP_ADMIN', ...VIEW) }, async () => (await pool.query(
    `SELECT u.id, u.full_name, u.employee_code, e.unit, string_agg(DISTINCT g.role_code, ', ') AS roles
       FROM app_user u JOIN role_grant g ON g.app_user_id=u.id AND g.status='ACTIVE' AND g.role_code = ANY($1::text[])
       LEFT JOIN employee e ON e.code=u.employee_code WHERE u.status IN ('ACTIVE','INVITED') GROUP BY u.id, e.unit ORDER BY u.full_name`, [BRS_OWNER_ROLES])).rows
    .map(r => ({ id: Number(r.id), name: r.full_name, label: `${r.full_name}${r.employee_code ? ` (${r.employee_code}${r.unit ? ` · ${r.unit}` : ''})` : ''} – ${String(r.roles).replace(/_/g, ' ').toLowerCase()}` })));
  app.get('/api/brs/owners', { preHandler: requireUser(...VIEW, 'AP_ADMIN') }, async () => ({
    types: Object.entries(ITEM_TYPES).map(([code, label]) => ({ code, label })),
    rows: (await pool.query(`SELECT o.*, u1.full_name AS owner1, u2.full_name AS owner2, a.account_num, a.bank_name, rq.full_name AS requested_by_name FROM brs_owner o LEFT JOIN app_user u1 ON u1.id=o.owner1_id LEFT JOIN app_user u2 ON u2.id=o.owner2_id
                              LEFT JOIN brs_account a ON a.id=o.account_id LEFT JOIN app_user rq ON rq.id=o.requested_by WHERE o.status IN ('ACTIVE','PENDING') ORDER BY o.item_type, a.account_num NULLS FIRST`)).rows }));
  app.post('/api/brs/owners', { preHandler: requireUser('AP_ADMIN') }, async (req, reply) => {
    const b = z.object({ itemType: z.string().regex(/^T\d{1,2}$/), accountId: z.coerce.number().int().nullish(), owner1Id: z.coerce.number().int(), owner2Id: z.coerce.number().int().nullish() }).safeParse(req.body);
    if (!b.success || !ITEM_TYPES[b.data.itemType]) return reply.code(400).send({ error: 'Item type and 1st owner are needed' });
    for (const id of [b.data.owner1Id, b.data.owner2Id].filter(Boolean)) {
      const ok = (await pool.query(`SELECT 1 FROM role_grant WHERE app_user_id=$1 AND status='ACTIVE' AND role_code = ANY($2::text[])`, [id, BRS_OWNER_ROLES])).rowCount;
      if (!ok) return reply.code(400).send({ error: 'Owners hold the role EXIM Team, AP Finance or AP Manager (access to the BRS pages)' });
    }
    const id = Number((await pool.query(`INSERT INTO brs_owner(item_type, account_id, owner1_id, owner2_id, status, requested_by) VALUES ($1,$2,$3,$4,'PENDING',$5) RETURNING id`,
      [b.data.itemType, b.data.accountId ?? null, b.data.owner1Id, b.data.owner2Id ?? null, me(req)])).rows[0].id);
    await audit(pool, { actorId: me(req), action: 'BRS_OWNER_REQUESTED', entity: 'brs_owner', entityKey: String(id), newValue: b.data, ip: req.ip });
    return { id, status: 'PENDING' };
  });
  app.post('/api/brs/owners/:id/:what', { preHandler: requireUser('AP_ADMIN') }, async (req, reply) => {
    const { id, what } = req.params as { id: string; what: string };
    const o = (await pool.query(`SELECT * FROM brs_owner WHERE id=$1`, [Number(id)])).rows[0];
    if (!o || o.status !== 'PENDING' || !['approve', 'reject'].includes(what)) return reply.code(400).send({ error: 'Nothing waiting' });
    if (Number(o.requested_by) === me(req)) return reply.code(403).send({ error: 'A second AP Admin approves' });
    if (what === 'approve') {
      await pool.query(`UPDATE brs_owner SET status='ENDED', updated_at=now() WHERE status='ACTIVE' AND item_type=$1 AND COALESCE(account_id,0)=COALESCE($2::bigint,0)`, [o.item_type, o.account_id]);
      await pool.query(`UPDATE brs_owner SET status='ACTIVE', decided_by=$2, updated_at=now() WHERE id=$1`, [o.id, me(req)]);
      await pool.query(`UPDATE brs_queue SET owner_id=$3 WHERE status='OPEN' AND item_type=$1 AND ($2::bigint IS NULL OR account_id=$2)`, [o.item_type, o.account_id, o.owner1_id]);
    } else await pool.query(`UPDATE brs_owner SET status='REJECTED', decided_by=$2, updated_at=now() WHERE id=$1`, [o.id, me(req)]);
    await audit(pool, { actorId: me(req), action: `BRS_OWNER_${what.toUpperCase()}`, entity: 'brs_owner', entityKey: id, ip: req.ip });
    return { ok: true };
  });

  // ------------------------------------------------------------------ daily statements
  app.get('/api/brs/statements', { preHandler: requireUser(...VIEW) }, async (req) => {
    const q = req.query as { accountId?: string; from?: string; to?: string; status?: string };
    const rows = (await pool.query(`SELECT s.id, s.ref, s.statement_number, s.statement_date::text AS date, s.opening, s.closing, s.total_dr, s.total_cr, s.dr_count, s.cr_count, s.status, s.checks, s.error,
                                           a.bank_name, a.account_num, a.id AS account_id, f.channel, f.file_name,
                                           (SELECT count(*) FROM brs_line l WHERE l.statement_id=s.id) AS lines,
                                           (SELECT count(*) FROM brs_line l WHERE l.statement_id=s.id AND l.status='RECONCILED') AS reconciled,
                                           (SELECT count(*) FROM brs_line l WHERE l.statement_id=s.id AND l.status IN ('QUEUE')) AS queued
                                      FROM brs_statement s JOIN brs_account a ON a.id=s.account_id LEFT JOIN brs_file f ON f.id=s.file_id
                                     WHERE ($1::bigint IS NULL OR s.account_id=$1) AND ($2::date IS NULL OR s.statement_date >= $2) AND ($3::date IS NULL OR s.statement_date <= $3) AND ($4::text IS NULL OR s.status=$4)
                                     ORDER BY s.statement_date DESC, a.account_num LIMIT 1000`, [q.accountId || null, q.from || null, q.to || null, q.status || null])).rows;
    return rows.map(r => ({ ...r, id: Number(r.id), opening: num(r.opening), closing: num(r.closing), total_dr: num(r.total_dr), total_cr: num(r.total_cr), lines: Number(r.lines), reconciled: Number(r.reconciled), queued: Number(r.queued) }));
  });
  app.get('/api/brs/statements/:id', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const s = (await pool.query(`SELECT s.*, s.statement_date::text AS date, a.bank_name, a.account_num, a.bank_code FROM brs_statement s JOIN brs_account a ON a.id=s.account_id WHERE s.id=$1`, [id])).rows[0];
    if (!s) return reply.code(404).send({ error: 'Not found' });
    const lines = (await pool.query(`SELECT id, line_no, trx_date::text AS trx_date, dc, amount, bank_code, text, bank_ref, bank_number, utr, item_type, rule, trx_code, number_written, org_id, receipt_number, oracle_status, matched_to, status, note
                                       FROM brs_line WHERE statement_id=$1 ORDER BY line_no`, [id])).rows.map(l => ({ ...l, id: Number(l.id), amount: Number(l.amount), unit: l.org_id ? ouName(l.org_id) : null, typeLabel: l.item_type ? ITEM_TYPES[l.item_type] : null }));
    const steps = (await pool.query(`SELECT at, step, status, message, request_id FROM brs_log WHERE statement_id=$1 ORDER BY id`, [id])).rows;
    return { ...s, id: Number(s.id), lines, steps };
  });
  app.post('/api/brs/upload', { preHandler: requireUser(...WORK), bodyLimit: 15 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ accountId: z.coerce.number().int().nullish(), fileName: z.string().trim().min(1).max(200), base64: z.string().min(4) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the file (and the account for an Excel / CSV export)' });
    const r = await ingestFile(pool, { channel: 'UPLOAD', name: b.data.fileName, buf: Buffer.from(b.data.base64, 'base64'), by: me(req), accountId: b.data.accountId ?? null });
    await audit(pool, { actorId: me(req), action: 'BRS_STATEMENT_UPLOADED', entity: 'brs_file', entityKey: String(r.fileId ?? ''), newValue: { file: b.data.fileName, statements: r.statements, error: r.error, duplicate: r.duplicate }, ip: req.ip });
    if (r.duplicate) return reply.code(409).send({ error: 'This file was already read' });
    if (r.error) return reply.code(400).send({ error: r.error });
    return r;
  });
  // typed lines (SBI PDF and any other bank without a file the portal reads)
  app.post('/api/brs/typed', { preHandler: requireUser(...WORK) }, async (req, reply) => {
    const b = z.object({ accountId: z.coerce.number().int(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), opening: z.coerce.number(), closing: z.coerce.number(), sourceFile: z.string().max(200).nullish(),
      lines: z.array(z.object({ trxDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), dc: z.enum(['D', 'C']), amount: z.coerce.number().positive(), text: z.string().trim().min(2).max(500), ref: z.string().trim().max(60).nullish() })).min(1).max(500) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const a = (await pool.query(`SELECT * FROM brs_account WHERE id=$1`, [b.data.accountId])).rows[0];
    if (!a) return reply.code(404).send({ error: 'Account not found' });
    const typed = [{ account: a.account_num, currency: a.currency, date: b.data.date, statementNumber: null, bankStatementId: null, opening: b.data.opening, closing: b.data.closing, format: 'TYPED', warnings: [] as string[],
      lines: b.data.lines.map((l, i) => ({ no: i + 1, trxDate: l.trxDate, valueDate: l.trxDate, dc: l.dc, amount: l.amount, code: l.dc === 'D' ? 'DR' : 'CR', text: l.text, bankRef: l.ref ?? null, number: l.ref ?? null, customerRef: null, utr: null })) }];
    const { check } = await import('../lib/brs/readers.js'); check(typed[0] as any);
    const r = await ingestFile(pool, { channel: 'UPLOAD', name: `typed ${a.account_num} ${b.data.date}${b.data.sourceFile ? ` (${b.data.sourceFile})` : ''}`, buf: Buffer.from(JSON.stringify(b.data)), by: me(req), typed: typed as any });
    await audit(pool, { actorId: me(req), action: 'BRS_STATEMENT_TYPED', entity: 'brs_file', entityKey: String(r.fileId ?? ''), newValue: { account: a.account_num, date: b.data.date, lines: b.data.lines.length }, ip: req.ip });
    return r;
  });
  app.post('/api/brs/statements/:id/retry', { preHandler: requireUser(...WORK) }, async (req, reply) => {
    const id = Number((req.params as any).id);
    const s = (await pool.query(`SELECT status FROM brs_statement WHERE id=$1`, [id])).rows[0];
    if (!s || !['ERROR', 'CHECK_FAILED', 'HELD'].includes(s.status)) return reply.code(400).send({ error: 'Only a statement in error, with failed checks or held can be tried again' });
    const note = String((req.body as any)?.note ?? '').trim();
    if (s.status === 'CHECK_FAILED' && note.length < 5) return reply.code(400).send({ error: 'The balances do not tie: say why it may go on (logged)' });
    await pool.query(`UPDATE brs_statement SET status='READ', error=NULL, updated_at=now() WHERE id=$1`, [id]);
    await identify(pool, await ora(), id);
    await audit(pool, { actorId: me(req), action: 'BRS_STATEMENT_RETRY', entity: 'brs_statement', entityKey: String(id), newValue: { from: s.status, note }, ip: req.ip });
    return { ok: true };
  });

  // ------------------------------------------------------------------ work queue
  app.get('/api/brs/queue', { preHandler: requireUser(...VIEW) }, async (req) => {
    const q = req.query as { type?: string; status?: string; mine?: string; accountId?: string };
    const rows = (await pool.query(`SELECT q.id, q.ref, q.item_type, q.title, q.detail, q.status, q.owner_role, q.created_at, q.tries, q.last_try_at, q.resolution, q.decided_at,
                                           u.full_name AS owner, d.full_name AS decided_by_name, a.bank_name, a.account_num, l.amount, l.dc, l.trx_date::text AS trx_date, l.text, l.line_no, s.statement_number, s.id AS statement_id,
                                           (CURRENT_DATE - q.created_at::date) AS age
                                      FROM brs_queue q LEFT JOIN app_user u ON u.id=q.owner_id LEFT JOIN app_user d ON d.id=q.decided_by LEFT JOIN brs_account a ON a.id=q.account_id
                                      LEFT JOIN brs_line l ON l.id=q.line_id LEFT JOIN brs_statement s ON s.id=COALESCE(q.statement_id, l.statement_id)
                                     WHERE ($1::text IS NULL OR q.item_type=$1) AND q.status=COALESCE($2,'OPEN') AND ($3::bigint IS NULL OR q.owner_id=$3) AND ($4::bigint IS NULL OR q.account_id=$4)
                                     ORDER BY q.created_at LIMIT 2000`, [q.type || null, q.status || null, q.mine === '1' ? me(req) : null, q.accountId || null])).rows;
    const counts = (await pool.query(`SELECT item_type, count(*) n FROM brs_queue WHERE status='OPEN' GROUP BY item_type`)).rows;
    return { rows: rows.map(r => ({ ...r, id: Number(r.id), amount: num(r.amount), age: Number(r.age), typeLabel: ITEM_TYPES[r.item_type] })), counts: Object.fromEntries(counts.map(c => [c.item_type, Number(c.n)])), types: ITEM_TYPES };
  });
  app.post('/api/brs/queue/:id/decide', { preHandler: requireUser(...WORK) }, async (req, reply) => {
    const b = z.object({ action: z.enum(['LINK', 'UNIT', 'RULE', 'DONE']), entryNumber: z.string().trim().max(40).optional(), entryKind: z.enum(['PAYMENT', 'MISC']).optional(), checkId: z.coerce.number().int().optional(),
      orgId: z.coerce.number().int().optional(), rule: z.object({ words: z.string().trim().min(3).max(120), kind: z.enum(['BANK', 'BG', 'EXPORT', 'IMPORT', 'GST']), unitSource: z.enum(['PAYMENT_REF', 'RECEIPT_REF', 'BG_REGISTER', 'FIXED', 'CHARGE_OF_LINE']), fixedOrgId: z.coerce.number().int().nullish() }).optional(),
      note: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick what to do and give a short note' });
    const id = Number((req.params as any).id);
    const q = (await pool.query(`SELECT owner_id, owner_role, item_type FROM brs_queue WHERE id=$1`, [id])).rows[0];
    if (!q) return reply.code(404).send({ error: 'Not found' });
    // the owner, the 2nd owner, or any user of the type's role; T21 review never by the preparer (handled on the monthly BRS)
    if (q.owner_id && Number(q.owner_id) !== me(req) && !hasRole(req.user, q.owner_role, 'BRS_REVIEWER')) return reply.code(403).send({ error: 'This item belongs to its owner (Masters › BRS owners)' });
    try { await decide(pool, await ora(), id, me(req), b.data as any); }
    catch (e: any) { return reply.code(e.statusCode ?? 500).send({ error: e.message }); }
    await audit(pool, { actorId: me(req), action: `BRS_QUEUE_${b.data.action}`, entity: 'brs_queue', entityKey: String(id), newValue: b.data, ip: req.ip });
    return { ok: true };
  });
  // try the daily look now for one line (after the team's entry is in Oracle)
  app.post('/api/brs/queue/:id/try-now', { preHandler: requireUser(...WORK) }, async (req, reply) => {
    const q = (await pool.query(`SELECT line_id FROM brs_queue WHERE id=$1 AND status='OPEN'`, [Number((req.params as any).id)])).rows[0];
    const o = await ora();
    if (!q?.line_id || !o) return reply.code(400).send({ error: 'Nothing to try (or Oracle not connected)' });
    return laterMatch(pool, o, { lineId: Number(q.line_id) });
  });

  // ------------------------------------------------------------------ charge rules (B4; one person decides, 5.15)
  app.get('/api/brs/rules', { preHandler: requireUser(...VIEW) }, async () => (await pool.query(`SELECT r.*, u.full_name AS decided_by_name,
      (SELECT count(*) FROM brs_line l WHERE l.rule LIKE 'B4 charge rule #' || r.id || ' %') AS used FROM brs_charge_rule r LEFT JOIN app_user u ON u.id=r.decided_by ORDER BY r.bank_code, r.words`)).rows
    .map(r => ({ ...r, id: Number(r.id), limit_inr: Number(r.limit_inr), used: Number(r.used), unit: r.fixed_org_id ? ouName(r.fixed_org_id) : null })));
  app.post('/api/brs/rules', { preHandler: requireUser(...WORK) }, async (req, reply) => {
    const b = z.object({ id: z.coerce.number().int().nullish(), bankCode: z.string().trim().toUpperCase().max(20), words: z.string().trim().min(3).max(120), kind: z.enum(['BANK', 'BG', 'EXPORT', 'IMPORT', 'GST']),
      unitSource: z.enum(['PAYMENT_REF', 'RECEIPT_REF', 'BG_REGISTER', 'FIXED', 'CHARGE_OF_LINE']), fixedOrgId: z.coerce.number().int().nullish(), limitInr: z.coerce.number().positive().max(10_000_000).default(50000),
      active: z.boolean().default(true), note: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const d = b.data;
    if (d.unitSource === 'FIXED' && !d.fixedOrgId) return reply.code(400).send({ error: 'A fixed unit rule needs the unit' });
    const old = d.id ? (await pool.query(`SELECT * FROM brs_charge_rule WHERE id=$1`, [d.id])).rows[0] : null;
    const r = d.id ? await pool.query(`UPDATE brs_charge_rule SET bank_code=$2, words=$3, kind=$4, unit_source=$5, fixed_org_id=$6, limit_inr=$7, active=$8, note=$9, decided_by=$10, decided_at=now() WHERE id=$1 RETURNING id`,
      [d.id, d.bankCode, d.words.toUpperCase(), d.kind, d.unitSource, d.fixedOrgId ?? null, d.limitInr, d.active, d.note, me(req)])
      : await pool.query(`INSERT INTO brs_charge_rule(bank_code, words, kind, unit_source, fixed_org_id, limit_inr, active, note, decided_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [d.bankCode, d.words.toUpperCase(), d.kind, d.unitSource, d.fixedOrgId ?? null, d.limitInr, d.active, d.note, me(req)]);
    await audit(pool, { actorId: me(req), action: d.id ? 'BRS_RULE_CHANGED' : 'BRS_RULE_ADDED', entity: 'brs_charge_rule', entityKey: String(r.rows[0].id), oldValue: old ?? undefined, newValue: d, ip: req.ip });
    return { id: Number(r.rows[0].id) };
  });

  // ------------------------------------------------------------------ drawback scrolls (B15): EXIM Team uploads the ICEGATE report
  app.post('/api/brs/scrolls', { preHandler: requireUser('EXIM_TEAM', 'BRS_PREPARER'), bodyLimit: 15 * 1024 * 1024 }, async (req, reply) => {
    const b = z.object({ fileName: z.string().max(200), base64: z.string().min(4) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'Pick the scroll report (.xlsx or .csv)' });
    const buf = Buffer.from(b.data.base64, 'base64');
    const sheets: string[][][] = [];
    if (buf.subarray(0, 2).toString('latin1') === 'PK') {
      const ExcelJS = (await import('exceljs')).default; const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any);
      wb.worksheets.forEach(ws => { const rows: string[][] = []; ws.eachRow(r => rows.push((r.values as any[]).slice(1).map(v => v instanceof Date ? v.toISOString().slice(0, 10) : String(v?.text ?? v?.result ?? v ?? '')))); sheets.push(rows); });
    } else sheets.push(parseCsv(buf.toString('latin1')));
    let added = 0, seen = 0, noUnit = 0;
    const day = (s: string) => { const t = String(s).trim(); const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t) ?? null; if (m) return t.slice(0, 10);
      const x = /^(\d{1,2})[-/.](\d{1,2}|[A-Za-z]{3})[-/.](\d{2,4})/.exec(t); if (!x) return null; const mo = isNaN(Number(x[2])) ? String(['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'].indexOf(x[2].toUpperCase()) + 1).padStart(2, '0') : x[2].padStart(2, '0');
      return `${x[3].length === 2 ? '20' + x[3] : x[3]}-${mo}-${x[1].padStart(2, '0')}`; };
    for (const rows of sheets) {
      const h = rows.findIndex(r => r.some(c => /shipping\s*bill/i.test(c)) && r.some(c => /scroll/i.test(c)));
      if (h < 0) continue;
      const col = (re: RegExp) => rows[h].findIndex(c => re.test(c));
      const [cSb, cSbD, cSc, cScD, cAmt, cPort] = [col(/shipping\s*bill\s*(no|number)?$/i) >= 0 ? col(/shipping\s*bill\s*(no|number)?$/i) : col(/shipping\s*bill/i), col(/(sb|shipping bill)\s*date/i), col(/scroll\s*(no|number)/i), col(/scroll\s*date/i), col(/amount/i), col(/port/i)];
      for (const r of rows.slice(h + 1)) {
        const sb = String(r[cSb] ?? '').trim(); const sc = String(r[cSc] ?? '').trim(); const scd = day(r[cScD] ?? ''); const amt = Number(String(r[cAmt] ?? '').replace(/,/g, ''));
        if (!sb || !sc || !scd || !(amt > 0)) continue;
        seen++;
        const org = await unitOfSb(sb); if (!org) noUnit++;
        const x = await pool.query(`INSERT INTO brs_scroll(sb_number, sb_date, scroll_no, scroll_date, amount, port, org_id, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                                    ON CONFLICT (sb_number, scroll_no) DO UPDATE SET org_id=COALESCE(brs_scroll.org_id, EXCLUDED.org_id)`, [sb, day(r[cSbD] ?? ''), sc, scd, amt, String(r[cPort] ?? '').trim() || null, org, me(req)]);
        added += x.rowCount ?? 0;
      }
    }
    await audit(pool, { actorId: me(req), action: 'BRS_SCROLLS_UPLOADED', entity: 'brs_scroll', entityKey: b.data.fileName, newValue: { rows: seen, noUnit }, ip: req.ip });
    // drawback lines waiting for a scroll are tried again at once
    const o = await ora(); let matched = 0;
    if (o) for (const l of (await pool.query(`SELECT id FROM brs_line WHERE item_type='T12' AND status IN ('WAITING','QUEUE')`)).rows) matched += (await laterMatch(pool, o, { lineId: Number(l.id) })).matched;
    return { rows: seen, saved: added, withoutUnit: noUnit, matched };
  });

  // ------------------------------------------------------------------ monthly BRS (B14): prepared and reviewed by two people
  app.get('/api/brs/month', { preHandler: requireUser(...VIEW) }, async (req, reply) => {
    const q = req.query as { accountId?: string; month?: string };
    if (!q.accountId || !/^\d{4}-\d{2}$/.test(String(q.month))) return reply.code(400).send({ error: 'Pick the account and the month' });
    const live = await monthBrs(pool, Number(q.accountId), String(q.month));
    const saved = (await pool.query(`SELECT m.*, p.full_name AS prepared_by_name, r.full_name AS reviewed_by_name FROM brs_month m LEFT JOIN app_user p ON p.id=m.prepared_by LEFT JOIN app_user r ON r.id=m.reviewed_by WHERE account_id=$1 AND month=$2`,
      [Number(q.accountId), q.month])).rows[0] ?? null;
    const rules = (await pool.query(`SELECT id, bank_code, words, kind, decided_at FROM brs_charge_rule WHERE to_char(decided_at,'YYYY-MM')=$1`, [q.month])).rows;   // new / changed rules of the month (B13)
    return { ...live, saved, newRules: rules };
  });
  app.post('/api/brs/month/:what', { preHandler: requireUser('BRS_PREPARER', 'BRS_REVIEWER') }, async (req, reply) => {
    const what = (req.params as any).what as string;
    const b = z.object({ accountId: z.coerce.number().int(), month: z.string().regex(/^\d{4}-\d{2}$/), note: z.string().trim().max(500).optional() }).safeParse(req.body);
    if (!b.success || !['prepare', 'review', 'return'].includes(what)) return reply.code(400).send({ error: 'Account and month are needed' });
    const m = (await pool.query(`SELECT * FROM brs_month WHERE account_id=$1 AND month=$2`, [b.data.accountId, b.data.month])).rows[0];
    if (what === 'prepare') {
      if (!hasRole(req.user, 'BRS_PREPARER')) return reply.code(403).send({ error: 'The BRS Preparer prepares the monthly BRS' });
      if (m?.status === 'REVIEWED') return reply.code(400).send({ error: 'Already reviewed' });
      const live = await monthBrs(pool, b.data.accountId, b.data.month);
      await pool.query(`INSERT INTO brs_month(account_id, month, bank_balance, book_balance, items, status, prepared_by, prepared_at, note) VALUES ($1,$2,$3,$4,$5,'PREPARED',$6,now(),$7)
                        ON CONFLICT (account_id, month) DO UPDATE SET bank_balance=$3, book_balance=$4, items=$5, status='PREPARED', prepared_by=$6, prepared_at=now(), note=$7, reviewed_by=NULL, reviewed_at=NULL`,
        [b.data.accountId, b.data.month, live.bankBalance, live.bookBalance, JSON.stringify(live.items), me(req), b.data.note ?? null]);
    } else {
      if (!m || m.status !== 'PREPARED') return reply.code(400).send({ error: 'Prepare it first' });
      if (Number(m.prepared_by) === me(req)) return reply.code(403).send({ error: 'The same person never prepares and reviews one monthly BRS' });
      if (!hasRole(req.user, 'BRS_REVIEWER')) return reply.code(403).send({ error: 'The BRS Reviewer reviews or returns the monthly BRS' });
      if (what === 'return' && String(b.data.note ?? '').length < 3) return reply.code(400).send({ error: 'Say what to correct' });
      await pool.query(`UPDATE brs_month SET status=$3, reviewed_by=$4, reviewed_at=now(), note=COALESCE($5, note) WHERE account_id=$1 AND month=$2`, [b.data.accountId, b.data.month, what === 'review' ? 'REVIEWED' : 'RETURNED', me(req), b.data.note ?? null]);
    }
    await audit(pool, { actorId: me(req), action: `BRS_MONTH_${what.toUpperCase()}`, entity: 'brs_month', entityKey: `${b.data.accountId}/${b.data.month}`, newValue: b.data, ip: req.ip });
    return { ok: true };
  });
  app.get('/api/brs/summary', { preHandler: requireUser(...VIEW) }, async () => ({
    enabled: !!((await pool.query(`SELECT value FROM setting WHERE key='brs'`)).rows[0]?.value?.enabled),
    accounts: Number((await pool.query(`SELECT count(*) n FROM brs_account WHERE active`)).rows[0].n),
    today: (await pool.query(`SELECT status, count(*) n FROM brs_statement WHERE created_at > now() - interval '24 hours' GROUP BY status`)).rows,
    open: Number((await pool.query(`SELECT count(*) n FROM brs_queue WHERE status='OPEN'`)).rows[0].n),
    oracle: oracleConfigured() || !!testOra,
  }));
}
