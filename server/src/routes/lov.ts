import type { FastifyInstance } from 'fastify';
import { pool } from '../db.js';
import { requireUser } from '../lib/auth.js';
import { lovList, lovSets } from '../lib/lov.js';

const SUPPLIER_SETS = new Set(['city', 'hsn', 'sac', 'state']);

export default async function lovRoutes(app: FastifyInstance) {
  app.get('/api/lov', { preHandler: requireUser('AP_FINANCE', 'ADMIN', 'MASTER_DATA') }, async () => lovSets());
  app.get('/api/lov/:set', { preHandler: requireUser() }, async (req, reply) => {
    const { set } = req.params as { set: string };
    const { parent } = req.query as { parent?: string };
    // suppliers see only the public lists their own pages use - never other suppliers, employees, approvers, agreements or GL values
    if (req.user!.userType === 'SUPPLIER' && !SUPPLIER_SETS.has(set)) return reply.code(403).send({ error: 'Your role does not allow this' });
    const list = await lovList(pool, set, parent || undefined);
    if (!list) return reply.code(404).send({ error: ['hsn', 'sac'].includes(set)
      ? 'The government HSN / SAC list is not loaded yet' : `The list "${set}" is not loaded yet` });
    return list;
  });
}
