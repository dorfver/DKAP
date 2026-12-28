// v48f one-time vendor payments (tracker row 9; lib/otv.ts). Indexer marks / completes the e-mailed request; the bill then follows
// the non-PO route: AP Manager of the unit approves, AP review does the accounting and sends it to Oracle (supplier 10649).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool, tx } from '../db.js';
import { audit } from '../lib/audit.js';
import { requireUser } from '../lib/auth.js';
import { sendMail } from '../lib/mail.js';
import { encrypt } from '../lib/kyc.js';
import { otvCfg, otvChecks, parseApproval, payeeKey, type OtvIn } from '../lib/otv.js';
import { oracleRefCase } from './nonpo.js';
import { ouName } from '../lib/ou.js';

const ROLES = ['INDEXER', 'AP_FINANCE'];
const me = (req: FastifyRequest) => req.user!.id;
const body = z.object({
  orgId: z.coerce.number().int(), payeeName: z.string().trim().min(1).max(240), online: z.boolean().default(false),
  account: z.string().trim().max(40).nullish(), ifsc: z.string().trim().toUpperCase().max(11).nullish(),
  amount: z.coerce.number().positive().max(1e9), purpose: z.string().trim().min(3).max(240),
  docRef: z.string().trim().max(50).nullish(), docDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish().or(z.literal('')),
  approverEmail: z.string().trim().max(200), approvedAt: z.string().trim().max(40), approvalWords: z.string().trim().max(300),
  gstOnBill: z.boolean().optional(), tdsApplies: z.boolean().optional(),
  bankCheck: z.object({ done: z.boolean(), nameAtBank: z.string().trim().max(240).nullish(), note: z.string().trim().max(300).nullish() }).nullish(),
});

export default async function otvRoutes(app: FastifyInstance) {
  const item = async (id: number) => (await pool.query(`SELECT i.*, r.content, r.file_name, r.mime, r.size_bytes, r.sha256 FROM index_item i JOIN doc_reading r ON r.id=i.reading_id WHERE i.id=$1`, [id])).rows[0];

  // the Indexer marks (or unmarks) an item as a one-time vendor payment; the approval is read from the mail chain
  app.post('/api/indexer/items/:id/otv', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await item(Number((req.params as any).id));
    if (!x || x.status !== 'TO_INDEX') return reply.code(400).send({ error: 'Only an item to index can be marked' });
    const on = (req.body as any)?.otv !== false;
    await pool.query(`UPDATE index_item SET otv=$2, otv_by=CASE WHEN $2 THEN 'INDEXER' ELSE NULL END WHERE id=$1`, [x.id, on]);
    await audit(pool, { actorId: me(req), action: on ? 'OTV_MARKED' : 'OTV_UNMARKED', entity: 'index_item', entityKey: String(x.id), ip: req.ip });
    return { otv: on, approval: on ? parseApproval(x.mail_body ?? '') : null, cfg: await otvCfg(pool) };
  });
  app.get('/api/indexer/items/:id/otv', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await item(Number((req.params as any).id));
    if (!x) return reply.code(404).send({ error: 'Not found' });
    const cfg = await otvCfg(pool);
    return { otv: !!x.otv, by: x.otv_by, mailBody: x.mail_body ?? null, approval: parseApproval(x.mail_body ?? ''), limit: cfg.limit, maxPerPayee: cfg.maxPerPayee,
      units: Object.keys(cfg.sites).map(o => ({ orgId: Number(o), name: ouName(o), site: cfg.sites[o] })) };
  });
  app.post('/api/indexer/items/:id/otv/preview', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await item(Number((req.params as any).id));
    const b = body.safeParse(req.body);
    if (!x || !b.success) return reply.code(400).send({ error: 'Unit, payee, amount, purpose and the approval are needed for the checks' });
    const r = await otvChecks(pool, b.data as OtvIn, { forwardedBy: x.mail_from, indexerId: me(req) });
    return { checks: r.checks, route: r.apm ? `${r.apm.full_name} (AP Manager) → AP review (accounting) → Oracle` : null };
  });
  app.post('/api/indexer/items/:id/otv/submit', { preHandler: requireUser(...ROLES) }, async (req, reply) => {
    const x = await item(Number((req.params as any).id));
    if (!x || x.status !== 'TO_INDEX') return reply.code(400).send({ error: 'Already done' });
    if (!x.otv) return reply.code(400).send({ error: 'Mark the item as a one-time vendor payment first' });
    const b = body.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: b.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    const d = b.data as OtvIn;
    const { checks, apm } = await otvChecks(pool, d, { forwardedBy: x.mail_from, indexerId: me(req) });
    const fails = checks.filter(c => c.result === 'FAIL');
    if (fails.length || !apm) return reply.code(400).send({ error: `Fix first: ${fails.map(c => `${c.check} (${c.message})`).join('; ')}`, checks });
    const cfg = await otvCfg(pool);
    const site = (await pool.query(`SELECT code FROM lov_value WHERE set_code='oracle_site' AND parent=$1 AND (attrs->>'orgId')::int=$2 AND upper(attrs->>'siteCode')=upper($3) LIMIT 1`,
      [cfg.supplierNumber, d.orgId, cfg.sites[String(d.orgId)]])).rows[0];
    if (!site) return reply.code(400).send({ error: `One-time supplier ${cfg.supplierNumber} has no active site ${cfg.sites[String(d.orgId)]} in ${ouName(d.orgId)} in the portal's copy of Oracle` });
    const acct = d.online ? null : String(d.account).replace(/\s/g, '');
    const id = await tx(async db => {
      const caseId = await oracleRefCase(db, cfg.supplierNumber, me(req));
      const ref = String((await db.query(`SELECT next_ref('IN') AS r`)).rows[0].r);
      const num = (d.docRef || `OTV-${ref}`).slice(0, 50);
      const otv = { payeeName: d.payeeName, online: d.online, last4: acct ? acct.slice(-4) : null, ifsc: d.online ? null : d.ifsc, payeeKey: payeeKey(d),
        method: d.online ? cfg.onlineMethod : cfg.elecMethod, purpose: d.purpose, itemId: Number(x.id), forwardedBy: x.mail_from ?? null,
        approval: { email: d.approverEmail, at: d.approvedAt, words: d.approvalWords }, bankCheck: d.bankCheck ?? null };
      const nid = Number((await db.query(`INSERT INTO invoice(portal_ref, case_id, kind, doc_type, invoice_num, invoice_date, org_id, description, purpose, vendor_site_id,
            taxable_total, gst_total, invoice_total, status, current_approver_id, created_by_dk, approval_chain, checks, otv, otv_acct_enc)
          VALUES ($1,$2,'NONPO','Invoice',$3,$4,$5,$6,$6,$7,$8,0,$8,'PENDING_APPROVAL',$9,$10,$11,$12,$13,$14) RETURNING id`,
        [ref, caseId, num, d.docDate || new Date().toISOString().slice(0, 10), d.orgId, `One-time vendor: ${d.payeeName} – ${d.purpose}`.slice(0, 300), Number(site.code), d.amount,
         apm.id, me(req), JSON.stringify([{ level: 1, name: `${apm.full_name} (AP Manager)`, userId: apm.id, status: 'PENDING', role: 'AP_MANAGER' }]), JSON.stringify(checks),
         JSON.stringify(otv), acct ? encrypt(acct) : null])).rows[0].id);
      await db.query(`INSERT INTO invoice_line(invoice_id, line_no, description, qty, rate, taxable, gst_type, gst_rate, gst_amount) VALUES ($1,1,$2,1,$3,$3,'NONE',0,0)`,
        [nid, `${d.payeeName}: ${d.purpose}`.slice(0, 240), d.amount]);
      await db.query(`INSERT INTO invoice_doc(invoice_id, kind, doc_name, file_name, mime, size_bytes, sha256, content, uploaded_by) VALUES ($1,'INVOICE','Request / invoice (e-mail intake)',$2,$3,$4,$5,$6,$7)`,
        [nid, x.file_name, x.mime, x.size_bytes, x.sha256, x.content, me(req)]);
      await db.query(`UPDATE index_item SET status='SENT', invoice_id=$2, indexed_by=$3, indexed_at=now() WHERE id=$1`, [x.id, nid, me(req)]);
      await audit(db, { actorId: me(req), action: 'OTV_REQUESTED', entity: 'invoice', entityKey: String(nid), newValue: { ...otv, amount: d.amount, orgId: d.orgId }, ip: req.ip });
      const u = (await db.query('SELECT login_id FROM app_user WHERE id=$1', [apm.id])).rows[0];
      if (u) await sendMail(db, u.login_id, `One-time vendor payment to approve: ${d.payeeName} (${ref})`,
        `A one-time vendor payment of ₹${d.amount.toFixed(2)} to ${d.payeeName} (${d.purpose}, ${ouName(d.orgId)}) waits for your approval: Approvals › My approvals.\n\nApproval in the mail: ${d.approverEmail}, "${d.approvalWords}".`);
      return nid;
    });
    return { id };
  });
}
