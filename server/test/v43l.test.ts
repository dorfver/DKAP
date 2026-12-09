// v43l (Mitesh review of the Wowtruck bills, Document1, 25-Nov): references, rounding, Direct Tax only for imports, approvers from the bill
import { describe, expect, it } from 'vitest';
import { computeLines, docMatches, totals } from '../src/lib/invoices.js';
import { isContainer, namedPeople, tidyRefs } from '../src/lib/reader/tidy.js';
import { isImport } from '../src/lib/reader/rules.js';
import { siteCode } from '../src/lib/supplierCreate.js';

describe('reading references on Wowtruck bills (points 3, 4, 7, 8)', () => {
  it('container numbers by ISO 6346 check digit, not IFSC codes', () => {
    expect(isContainer('EOLU8601474')).toBe(true);
    expect(isContainer('ICIC0000001')).toBe(false);
  });
  it('moves the container out of the import reference, drops forwarder job numbers, fills the DK export invoice', () => {
    const r: any = { lines: [{ import_ref: 'EOLU8601474', import_ref_type: 'CONTAINER', sales_doc_no: 'EXP/MUM/601/2026-2027' }] };
    tidyRefs(r, 'INV NO DPRE/26-27/0148 S/B NO 1234567');
    expect(r.lines[0].container_no).toBe('EOLU8601474');
    expect(r.lines[0].sales_doc_no).toBe('DPRE/26-27/0148');
    expect(r.lines[0].import_ref_type).not.toBe('CONTAINER');
  });
  it('approvers named in the narration', () => {
    expect(namedPeople('Approver: 1st Approver-Paris Sir, 2nd Approver-Manoj Puthran Sir\n')).toEqual(['Paris', 'Manoj Puthran']);
  });
});

describe('GST rounding (point 8): CGST and SGST rounded half by half', () => {
  it('4863.56 at 18% gives 437.72 + 437.72', () => {
    const l = computeLines([{ description: 'Freight', qty: 1, rate: 4863.56, gstType: 'CGST+SGST', gstRate: 18 } as any]);
    expect(l[0].gstAmount).toBe(875.44);
    expect(totals(l, 0).total).toBe(5739);
  });
});

describe('Direct Tax only for imports (point 12)', () => {
  it('an Indian GSTIN seller is never an import', () => {
    expect(isImport({ seller_gstin: '27AAACW1234A1Z5', supplier_country: 'Singapore', currency: 'INR' } as any)).toBe(false);
  });
});

describe('required documents named differently (points 13, 18)', () => {
  it('LR copy matches "Proof of delivery / LR"', () => {
    expect(docMatches('Proof of delivery (LR)', 'LR copy.pdf')).toBe(true);
    expect(docMatches('Attendance sheet', 'LR copy.pdf')).toBe(false);
  });
});

describe('site code (point 1)', () => {
  it('"Mumbai City" makes MUMBAI codes', () => {
    expect(siteCode('Mumbai City', '194C', ['MUMBAI', 'MUMBAI-194C'], '27')).toBe('MUMBAI-27-194C');
    expect(siteCode('Mumbai City', null, [], '27')).toBe('MUMBAI');
  });
});

describe('v43m: consignment + Oracle import shipment number (Mitesh 25-Nov 14:56)', () => {
  it('504346/M/26-27/0098 splits into consignment 504346 and shipment M/26-27/0098', () => {
    const r: any = { lines: [{ import_ref: '504346/M/26-27/0098', import_ref_type: 'CONSIGNMENT' }] };
    tidyRefs(r, '');
    expect(r.lines[0]).toMatchObject({ import_ref: 'M/26-27/0098', import_ref_type: 'SHIPMENT', consignment_no: '504346' });
  });
});
