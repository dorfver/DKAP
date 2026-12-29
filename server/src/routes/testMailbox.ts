// v48j (Decision Log 5.99zzzv): Administration › Test mailbox (UAT) – Admins only, signed in, never in PROD. Shows the mails the
// portal kept instead of sending (addresses not on mail_allow_to). Opening the page writes an audit entry.
import type { FastifyInstance } from 'fastify';
import { pool } from '../db.js';
import { requireUser } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { testMailboxCfg } from '../lib/testMailbox.js';

export default async function testMailboxRoutes(app: FastifyInstance) {
  app.get('/api/test-mailbox', { preHandler: requireUser('ADMIN') }, async (req, reply) => {
    const c = await testMailboxCfg(pool);
    if (!c.on) return reply.code(404).send({ error: 'The UAT test mailbox is switched off on this server (Masters › Settings › mail_test_mailbox; never in PROD)' });
    const q = req.query as { to?: string; open?: string };
    const to = String(q.to ?? '').trim().toLowerCase();
    if (q.open === '1') await audit(pool, { actorId: req.user!.id, action: 'TEST_MAILBOX_OPENED', entity: 'mail_outbox', entityKey: 'test-mailbox', newValue: { filter: to || null } });
    const rows = (await pool.query(
      `SELECT id, to_address, subject, body, created_at FROM mail_outbox WHERE test_held AND ($1 = '' OR lower(to_address) LIKE '%' || $1 || '%')
        ORDER BY id DESC LIMIT 100`, [to])).rows;
    return { keepDays: c.keepDays, rows };
  });
}
