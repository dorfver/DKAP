// GL rules for expense accounts (Mitesh 24-Nov 10:50): defaults 9951 / 1201 / 211 / original location / 00 / 0000 / 000;
// product, client, cost centre and location never 0.
import { describe, expect, it } from 'vitest';
import { defaultExpenseAccount, zeroSegmentErrors, zeroSegmentFields } from '../src/lib/gl.js';

describe('GL expense-account rules', () => {
  it('builds the default combination', () => {
    expect(defaultExpenseAccount('11', '611201', '103')).toBe('11.611201.9951.1201.211.103.00.0000.000');
    expect(defaultExpenseAccount('21', '612605', '105')).toBe('21.612605.9951.1201.211.105.00.0000.000');
  });
  it('refuses 0 in product, client, cost centre or location on expense accounts only', () => {
    expect(zeroSegmentErrors('11.611201.9951.1201.211.103.00.0000.000')).toEqual([]);
    expect(zeroSegmentErrors('11.611201.0000.1201.000.103.00.0000.000')).toEqual(['Product cannot be 0 on an expense account', 'Cost centre cannot be 0 on an expense account']);
    expect(zeroSegmentErrors('11.624208.9951.0000.211.000.00.0000.000')).toHaveLength(2);
    expect(zeroSegmentErrors('11.225406.0000.0000.000.000.00.0000.000')).toEqual([]);   // provision liability: not an expense account
    expect(zeroSegmentFields({ client: '1201', cost_centre: '000' }, { client: 'Client', cost_centre: 'Cost centre' })).toBe('Cost centre cannot be 0 on an expense account');
  });
});

describe('Oracle cross-validation rules (seeded from EBS_TEST, LD_ACCT L4)', () => {
  it('applies the rules as Oracle does', async () => {
    const { freshApp } = await import('./helpers.js');
    const { pool } = await import('../src/db.js');
    const { loadCvr, cvrErrors, zeroSegmentErrors } = await import('../src/lib/gl.js');
    const app = await freshApp();
    await loadCvr(pool, true);
    expect(cvrErrors('11.624214.1321.1201.211.103.00.0000.000')).toEqual([]);
    // client 0000 on a freight expense of company 11 (E line 11.622320..0000 - 11.624300..0000)
    expect(cvrErrors('11.624214.1321.0000.211.103.00.0000.000')[0]).toMatch(/Client Segment Other than 0000/);
    // cost centre 000 on 61.612101-612699
    expect(cvrErrors('61.612500.1321.1201.000.103.00.0000.000').join()).toMatch(/Cost Center other than 000/);
    // 622319 is outside every expense range of company 11 in these rules: no error (Oracle accepts it, TC-INV-01)
    expect(zeroSegmentErrors('11.622319.0000.0000.000.000.00.0000.000')).toEqual([]);
    // price variance 611201 with the defaults passes
    expect(zeroSegmentErrors('11.611201.9951.1201.211.103.00.0000.000')).toEqual([]);
    await app.close();
  });
});

describe('Product list limited to the products in use (Mitesh 24-Nov 14:59)', () => {
  it('disables products outside setting gl_product_allowed, also after a refresh', async () => {
    const { freshApp } = await import('./helpers.js');
    const { pool } = await import('../src/db.js');
    const { applyProductAllowed } = await import('../src/lib/gl.js');
    await freshApp();
    await pool.query(`INSERT INTO lov_value(set_code, code, meaning, parent, attrs, enabled, source) VALUES
      ('gl_product','9951','Corporate',NULL,'{}',true,'test'), ('gl_product','1312','Fuel Additives - DRA',NULL,'{}',true,'test'),
      ('gl_product','3011','OT - Common',NULL,'{}',true,'test')
      ON CONFLICT (set_code, code) DO UPDATE SET enabled = true`);
    await applyProductAllowed(pool);
    const r = (await pool.query(`SELECT code, enabled FROM lov_value WHERE set_code='gl_product' AND code IN ('9951','1312','3011') ORDER BY code`)).rows;
    expect(r).toEqual([{ code: '1312', enabled: false }, { code: '3011', enabled: true }, { code: '9951', enabled: true }]);
    const allowed = (await pool.query(`SELECT value FROM setting WHERE key='gl_product_allowed'`)).rows[0].value as string[];
    expect(allowed).toHaveLength(21);
  });
});
