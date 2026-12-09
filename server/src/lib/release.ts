// v46f (Mitesh 30-Nov 23:44 "finalized"): portal version and build time on every page, About page, update note, TEST label.
// release.json (repo root) carries the version and the "what changed" lines; the build time is written by the Docker build
// (/app/build_time); without it (local npm run) the server start time is used.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// v46i (3.42 pt 1): notes = Dorf Ketal users; supplierNotes = only what changes on the supplier's own screens (none = no note)
export type Release = { version: string; date: string; notes: string[]; supplierNotes: string[]; buildTime: string };
const started = new Date().toISOString();
let cached: Release | null = null;

export function release(): Release {
  if (cached) return cached;
  const file = [process.env.RELEASE_FILE, join(process.cwd(), 'release.json'), join(process.cwd(), '..', 'release.json')].find(f => f && existsSync(f));
  const r = file ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const bt = [process.env.BUILD_TIME_FILE ?? join(process.cwd(), 'build_time')].find(f => existsSync(f));
  cached = { version: String(r.version ?? 'dev'), date: String(r.date ?? ''), notes: Array.isArray(r.notes) ? r.notes.map(String) : [],
    supplierNotes: Array.isArray(r.supplierNotes) ? r.supplierNotes.map(String) : [],
    buildTime: bt ? readFileSync(bt, 'utf8').trim() : started };
  return cached;
}
export const startedAt = started;
