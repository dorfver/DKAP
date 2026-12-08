// Loads the starting master data from db/seed/*.json. Safe to run again: existing rows are left alone.
// After go-live every change to these masters goes through the portal with second-user approval.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pool, tx } from './db.js';
import { audit } from './lib/audit.js';
import { applyProductAllowed } from './lib/gl.js';

const dir = resolve(process.env.SEED_DIR ?? 'db/seed');
const load = (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown>[];

async function insert(table: string, rows: Record<string, unknown>[], conflict: string, skip: string[] = []) {
  return tx(async c => {
    let n = 0;
    for (const r of rows) {
      const cols = Object.keys(r).filter(k => !skip.includes(k));
      const res = await c.query(
        `INSERT INTO ${table}(${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) ${conflict}`,
        cols.map(k => r[k]));
      n += res.rowCount ?? 0;
    }
    await audit(c, { actorId: null, action: 'SEED', entity: table, entityKey: `${n} of ${rows.length}` });
    return n;
  });
}

export async function seed() {
  const out: Record<string, string> = {};
  const emp = load('employee.json').map(e => ({ ...e, end_date: e.status === 'ENDED' ? new Date().toISOString().slice(0, 10) : null }));
  out.employee = `${await insert('employee', emp, 'ON CONFLICT (code) DO NOTHING', ['note'])} of ${emp.length}`;
  const bl = load('business_line_map.json');
  out.business_line_map = `${await insert('business_line_map', bl, 'ON CONFLICT (business_line) DO NOTHING')} of ${bl.length}`;
  const h = load('ineligible_hsn.json');
  out.ineligible_hsn = `${await insert('ineligible_hsn', h, 'ON CONFLICT (code) DO NOTHING')} of ${h.length}`;
  const ou = load('ou_location.json');
  const have = (await pool.query('SELECT count(*)::int n FROM ou_location')).rows[0].n;
  out.ou_location = have ? `skipped (${have} rows exist)` : `${await insert('ou_location', ou, '')} of ${ou.length}`;
  // approval & GL matrix (D33): NOT loaded from Excel any more (Mitesh 23-Nov, migration 023) – built in the portal from lists
  out.approval_matrix = 'not loaded (built in the portal)';
  // lists of values: the files are the latest extracts, so existing values are refreshed, not skipped (bulk, one statement per file)
  let n = 0;
  for (const f of ['lov.json', 'lov_hsn_sac.json']) {
    const r = await pool.query(
      `INSERT INTO lov_value(set_code, code, meaning, parent, attrs, source)
       SELECT x.set_code, x.code, x.meaning, x.parent, COALESCE(x.attrs,'{}'), x.source FROM json_populate_recordset(NULL::lov_value, $1::json) x
        -- a list already refreshed from Oracle (Release 2) is newer than the install files: leave it alone
        WHERE NOT EXISTS (SELECT 1 FROM lov_value o WHERE o.set_code = x.set_code AND o.source LIKE 'Oracle EBS%')
       ON CONFLICT (set_code, code) DO UPDATE SET meaning=EXCLUDED.meaning, parent=EXCLUDED.parent, attrs=EXCLUDED.attrs,
              source=EXCLUDED.source, enabled=true, loaded_at=now()`, [readFileSync(join(dir, f), 'utf8')]);
    n += r.rowCount ?? 0;
  }
  await applyProductAllowed(pool);   // Product list limited to the products in use (setting gl_product_allowed)
  await audit(pool, { actorId: null, action: 'SEED', entity: 'lov_value', entityKey: `${n} values` });
  out.lov_value = `${n} values loaded or refreshed`;
  return out;
}

if (process.argv[1]?.replace(/\\/g, '/').match(/seed\.(ts|js)$/)) {
  seed().then(r => { console.table(r); return pool.end(); }).catch(e => { console.error(e.message); process.exit(1); });
}
