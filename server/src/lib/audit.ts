import type { Q } from '../db.js';

export async function audit(db: Q, e: {
  actorId: number | null; action: string; entity?: string; entityKey?: string;
  oldValue?: unknown; newValue?: unknown; ip?: string;
}): Promise<void> {
  await db.query(
    `INSERT INTO audit_event(actor_id, action, entity, entity_key, old_value, new_value, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [e.actorId, e.action, e.entity ?? null, e.entityKey ?? null,
     e.oldValue === undefined ? null : JSON.stringify(e.oldValue),
     e.newValue === undefined ? null : JSON.stringify(e.newValue), e.ip ?? null]);
}
