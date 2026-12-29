// v46f (Mitesh 30-Nov 23:44 "finalized"): version line, About page, one-time update note per user. Release log: after go-live.
import type { FastifyInstance } from 'fastify';
import { pool } from '../db.js';
import { hasRole, loadSession } from '../lib/auth.js';
import { release, startedAt } from '../lib/release.js';
import { oracleVersions } from '../lib/oracleVersion.js';
import { testMailboxCfg } from '../lib/testMailbox.js';

export async function displayCfg() {
  const v = ((await pool.query(`SELECT value FROM setting WHERE key='portal_display'`)).rows[0]?.value ?? {}) as { showBuildTime?: boolean; envLabel?: string };
  return { showBuildTime: v.showBuildTime !== false, envLabel: String(v.envLabel ?? '').trim() };
}

/** v47i (3.78 point 1): the "what changed" note shows only the versions released since the user last closed it (notes are newest
 *  first, each starting with its version, e.g. "v47h: ..."); the About page keeps the full list. A user who never closed one sees
 *  the current version's notes only. */
export function notesSince(notes: string[], seen: string | null, current: string): string[] {
  const tag = (n: string) => n.match(/^(v\d+[a-z0-9.]*)/i)?.[1]?.toLowerCase() ?? null;
  const out: string[] = []; let ver = current.toLowerCase();
  for (const n of notes) {
    const t = tag(n); if (t) ver = t;
    if (seen ? ver === seen.toLowerCase() : ver !== current.toLowerCase()) break;
    out.push(n);
  }
  return out;
}

export default async function aboutRoutes(app: FastifyInstance) {
  // public (sign-in page too): version, build time and the environment label only
  app.get('/api/about', async (req) => {
    const r = release(); const d = await displayCfg();
    const base = { version: r.version, buildTime: d.showBuildTime ? r.buildTime : null, envLabel: d.envLabel || null };
    const u = await loadSession(req).catch(() => null);
    if (!u) return base;
    req.user = u;
    const seen = (await pool.query('SELECT seen_release FROM app_user WHERE id=$1', [req.user.id])).rows[0]?.seen_release ?? null;
    const mig = (await pool.query(`SELECT name, applied_at FROM schema_migration ORDER BY name DESC LIMIT 1`)).rows[0] ?? null;
    let oracle: any = null;
    if (hasRole(req.user, 'ADMIN', 'AP_FINANCE')) { try { oracle = await oracleVersions(); } catch (e) { oracle = { error: (e as Error).message }; } }
    // v46i (3.42 pt 1): suppliers see only the supplier lines of the note and no internal details
    if (hasRole(req.user, 'SUPPLIER')) {
      const notes = r.supplierNotes; const newNotes = notesSince(notes, seen, r.version);
      return { ...base, buildTime: d.showBuildTime ? r.buildTime : null, date: r.date, notes, newNotes, seen, showNote: seen !== r.version && newNotes.length > 0 };
    }
    const newNotes = notesSince(r.notes, seen, r.version);
    const testMailbox = hasRole(req.user, 'ADMIN') ? (await testMailboxCfg(pool)).on : false;   // v48j: menu item for Admins on UAT
    return { ...base, buildTime: r.buildTime, date: r.date, notes: r.notes, newNotes, startedAt, migration: mig, seen, showNote: seen !== r.version && newNotes.length > 0, oracle, testMailbox };
  });
  // the user closed the "what changed" note of this version
  app.post('/api/about/seen', async (req, reply) => {
    req.user = (await loadSession(req).catch(() => null)) ?? undefined;
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await pool.query('UPDATE app_user SET seen_release=$2 WHERE id=$1', [req.user.id, release().version]);
    return { ok: true };
  });
}
