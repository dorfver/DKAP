// Site codes (Mitesh 24-Nov): a second GST registration in a city already used by the supplier gets the state code
import { expect, it } from 'vitest';
import { siteCode } from '../src/lib/supplierCreate.js';
it('site codes', () => {
  const t = ['Mumbai', 'Mumbai-TDS'];
  expect(siteCode('Mumbai', null, t, '27', t)).toBe('MUMBAI-27');
  expect(siteCode('Mumbai', 'Sec. 194(C)', [...t, 'MUMBAI-27'], '27', t)).toBe('MUMBAI-27-194C');
  expect(siteCode('Thane', 'Sec. 194(C)', [], '27', [])).toBe('THANE-194C');
  expect(siteCode('Dahej', 'Sec. 194(Q)', ['DAHEJ-194C'], '24', [])).toBe('DAHEJ-194Q');   // same registration: no state code
  expect(siteCode('Taloja', 'Sec. 194(C)', ['taloja-194c'], '27', [])).toBe('TALOJA-194C-2');
});
