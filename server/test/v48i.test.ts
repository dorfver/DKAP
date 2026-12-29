// v48i (Decision Log 5.99zzzq, Mitesh 29-Dec 11:50): expense claims and advances always go to the employee supplier's OFFICE pay site.
import { describe, expect, it } from 'vitest';
import { employeeSites, employeeSupplier } from '../src/lib/exp/oracleExp.js';

const ora = (rows: any[]) => ({ async select() { return rows; } }) as any;
const row = (id: number, code: string) => ({ vendor_id: 700, vendor_site_id: id, segment1: 'E700', vendor_site_code: code });

describe('v48i: OFFICE site for expense claims', () => {
  it('HOME has the lower site id, OFFICE is still used', async () => {
    const s = await employeeSupplier(ora([row(10, 'HOME'), row(20, 'OFFICE')]), 'P00001', 722);
    expect(s?.vendorSiteId).toBe(20); expect(s?.siteCode).toBe('OFFICE');
  });
  it('HOME / OFFICE / PROVISIONAL: OFFICE; spaces and case do not matter', async () => {
    const s = await employeeSites(ora([row(5, 'HOME'), row(6, ' office '), row(7, 'PROVISIONAL')]), 'P00890', 722);
    expect(s.office?.vendorSiteId).toBe(6); expect(s.others).toEqual(['HOME', 'PROVISIONAL']); expect(s.officeCount).toBe(1);
  });
  it('no OFFICE site: nothing is picked (no fallback to HOME); the other sites are reported', async () => {
    const s = await employeeSites(ora([row(5, 'HOME')]), 'P00002', 102);
    expect(s.office).toBeNull(); expect(s.others).toEqual(['HOME']);
    expect(await employeeSupplier(ora([row(5, 'HOME')]), 'P00002', 102)).toBeNull();
  });
  it('no employee supplier at all: null, no sites', async () => {
    const s = await employeeSites(ora([]), 'T00099', 102);
    expect(s.office).toBeNull(); expect(s.others).toEqual([]);
  });
  it('two OFFICE sites: the first (lowest id) is used and counted for the warning', async () => {
    const s = await employeeSites(ora([row(30, 'OFFICE'), row(31, 'OFFICE')]), 'P00003', 1801);
    expect(s.office?.vendorSiteId).toBe(30); expect(s.officeCount).toBe(2);
  });
});
