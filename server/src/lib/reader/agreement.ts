// AI reading of agreements (Mitesh 24-Nov; prototype "Agreements & rate contracts": "AI reads the agreement into a rate card
// once; Finance confirms it"). The draft fills the New agreement page; a second Finance user approves it (D31, maker-checker).
// Built against the samples in Testing Data\Agreements (24-Nov): stamp-paper first pages, addenda that change rates from a date
// (Indev Infra 3 and 4), yearly escalation tables (10% a year), INR rates billed in USD, an extension letter for a tank (APSEZ T-10),
// a labour agreement whose Annexure-I has the billing rate per day per skill, a tiffin rate contract, travel-agent fee tables
// whose dates are only in the file name, and spreadsheet rate contracts (Rego stationery, Wowtruck lanes, export freight).
export const DOC_KINDS = ['Agreement', 'Addendum', 'Extension letter', 'MOU', 'Rate contract', 'Rate card / quotation', 'Work order', 'Not an agreement'];
export const CONTRACT_KINDS = ['Period contract', 'Rate contract', 'Service agreement', 'Rate card', 'Lease / rent', 'Retainer'];
export const FREQUENCIES = ['Monthly', 'Quarterly', 'Half-yearly', 'Yearly', 'Per order', 'Per transaction', 'One time'];

export function agreementPrompt() {
  return `You read supplier agreements, addenda, extension letters, MOUs, rate contracts and rate cards for Dorf Ketal Chemicals India Ltd ("DK").
Extract what is written. Do not guess: leave a field null when the document does not say it.
If the file is not an agreement or rate card at all (e.g. a tax invoice, a bill, a purchase order), set document_kind = "Not an agreement",
say what it is in notes, and fill nothing else. Part of an agreement (some pages only) IS an agreement: read what is there and use incomplete.
If figures and words differ (e.g. "INR 3.46 ... Rupees Thirty One, Paise Forty Six"), use the amount in words and record the difference in
legibility_issues. List in legibility_issues only billing values – rates, amounts, quantities, dates, parties – that you could not read with
certainty (garbled, cut off, illegible scan). Not signatures, spelling mistakes, blanks left in the original, or clauses without amounts.
If the pages are clearly only part of a longer document (e.g. pages 15-17 of an agreement, a schedule without the main body), say so in incomplete. The pages may start with stamp paper or a cover:
read past them. Ignore attached government notifications (e.g. minimum wage tables) unless the agreement adopts them as its rates.

Document
- document_kind: one of ${DOC_KINDS.join(', ')}. An addendum or extension changes an earlier agreement: give parent_agreement_no and
  parent_agreement_date (the principal agreement it refers to) and addendum_no.
- agreement_no: this document's number / reference (e.g. "APSEZ/LT/DKCIPL/DSFA/2025-26/72", "DKL/HR/Contract/040/2025"). title: short name (supplier + subject).
- executed_on: date signed / executed. valid_from, valid_to: the period it covers (YYYY-MM-DD). open_ended = true for "till further notice".
  If the pages have no dates but the file name has them (e.g. "agreement 01 Apr 2025 to 30 Aug 2026"), use them and set dates_from_file_name = true.
- supplier_name: the party Dorf Ketal contracts with and pays (the service provider / landlord / contractor). In a freight auction sheet
  the carriers or shipping lines that bid are not the supplier: the supplier is the company that issued the rate contract (often in the file
  name); carriers go in the rate row's make. supplier_gstin, supplier_pan as printed.
- previous_supplier_name: only when the document records that the SUPPLIER changed its name (e.g. "formerly known as ..."). Never a Dorf Ketal name.
- dk_entity and dk_location: the Dorf Ketal party and the site / plant / warehouse it covers. dk_gstin if printed.
- contract_type: one of ${CONTRACT_KINDS.join(', ')}. billing_basis in a few words (e.g. "Monthly: rate per KL of tank capacity, minimum one month",
  "Per day per worker by skill", "Per ticket fee + fares at actual", "Per trip by lane and vehicle").
- billing_frequency: one of ${FREQUENCIES.join(', ')}.
- rate_currency (currency of the rates) and billing_currency (currency of the bill, if different, e.g. rates in INR billed in USD).
  exchange_rate_rule: how the agreement says to convert between them (e.g. "RBI reference rate on invoice date"), null if not stated.
- gst_treatment: "extra" (GST charged on top), "included", or null if not stated.
- value_cap: total contract value or ceiling. monthly_amount: fixed amount per month, if any.
- escalation_pct and escalation_note: periodic increase (e.g. 10% a year from the second year).
- payment_terms (as written) and payment_terms_days (number of days; 0 for "immediate against bill").
- minimum_billing: minimum charge or billing commitment (e.g. "minimum one month irrespective of use", "upto 18 trips / month").
- lock_in, renewal_notice (notice before expiry to extend), termination_notice, ld_clause (penalty / liquidated damages in one line), security_deposit.

Charges (the agreed commercial terms; one row per charge per period)
- charge (name as written), basis (unit: per sq.ft per month, per pallet, per KL per month, per tank per day, per day per worker, per ticket ...),
  fee (number) or pct (percentage, e.g. service charge 10%) or at_actual = true (pass-through, e.g. airfare, taxes, visa fees),
  rate_text when the rate is not one number ("as per quotation", "will advise before submitting"). When the rate is a sum, fee is the total
  per unit and rate_text shows the parts ("Rs.125 + Rs.25 incidental" → fee 150). A charge stated as "Nil" has fee 0.
  quantity and quantity_uom when a fixed quantity is billed (55,000 sq.ft, 3,400 pallet positions, tank 1,533.105 KL), currency,
  valid_from / valid_to for that rate (escalation years, addendum effective dates), hsn_sac and gst_rate_percent if stated, remarks
  (free time, detention after free time, what the charge includes).
- A year-wise escalation table gives one row per year with its dates. A rate changed by an addendum gives the new rate from its effective date.
- For a labour or manpower agreement, give the billing rate per day (and per month) for each category (unskilled, semi-skilled, skilled, ...),
  the service charge %, and any overtime rule, as charges.

Rates (rate cards / rate contracts with many items or lanes)
- rates: item (description), make, from, to, vehicle_type, uom, rate, currency, gst_rate_percent, remarks — up to 300 rows. Use the agreed / new /
  proposed-by-supplier rate, not an old or "current cost" column.
- For a spreadsheet, do NOT copy rows: fill sheet_maps instead, one per sheet that holds agreed rates. For each: sheet (name), header_row (row
  number), first_data_row, columns: the column letter for item, make, from, to, vehicle_type, size, cargo, uom, rate, currency, gst_rate_percent,
  remarks (only those present); currency / uom when the whole sheet has one. Pick the column with the rate DK agreed to pay (e.g. "New Rate",
  "Freight proposed by …", "WOW RATE", the L1 / final rate) — not "DK current cost", "freight as of …", other bidders, or saving %. Sheets with
  bids of several suppliers, summaries or duplicates: use = false. When rates differ by carrier / shipping line, map that column to make.

Billing control
- documents_with_bill: documents the supplier must send with each bill (attendance, wage register, PF / ESIC challans, salary bank proof, LR,
  log book, tiffin slips ...).
- billing_rules: other rules to check a bill against (e.g. "bill within 7 days after month end", "OT at double the daily rate", "heating billed per hour with surveyor log").
- signed_by_dk: the Dorf Ketal signatory (name, title). notes: anything unusual, short.
Record the result with the record_agreement tool.`;
}

const NUM = { type: ['number', 'null'] }, STR = { type: ['string', 'null'] }, BOOL = { type: ['boolean', 'null'] };
export const AGREEMENT_TOOL = {
  name: 'record_agreement',
  description: 'Record the data read from the agreement.',
  input_schema: {
    type: 'object',
    properties: {
      document_kind: STR, agreement_no: STR, title: STR, parent_agreement_no: STR, parent_agreement_date: STR, addendum_no: STR, executed_on: STR,
      valid_from: STR, valid_to: STR, open_ended: BOOL, dates_from_file_name: BOOL,
      supplier_name: STR, previous_supplier_name: STR, supplier_gstin: STR, supplier_pan: STR, dk_entity: STR, dk_location: STR, dk_gstin: STR,
      contract_type: STR, billing_basis: STR, billing_frequency: STR, rate_currency: STR, billing_currency: STR, exchange_rate_rule: STR, gst_treatment: STR,
      value_cap: NUM, monthly_amount: NUM, escalation_pct: NUM, escalation_note: STR, payment_terms: STR, payment_terms_days: NUM,
      minimum_billing: STR, lock_in: STR, renewal_notice: STR, termination_notice: STR, ld_clause: STR, security_deposit: STR, signed_by_dk: STR,
      charges: { type: 'array', items: { type: 'object', properties: { charge: STR, basis: STR, fee: NUM, pct: NUM, at_actual: BOOL, rate_text: STR,
        quantity: NUM, quantity_uom: STR, currency: STR, valid_from: STR, valid_to: STR, hsn_sac: STR, gst_rate_percent: NUM, remarks: STR } } },
      rates: { type: 'array', items: { type: 'object', properties: { item: STR, make: STR, from: STR, to: STR, vehicle_type: STR, uom: STR, rate: NUM,
        currency: STR, gst_rate_percent: NUM, remarks: STR } } },
      sheet_maps: { type: 'array', items: { type: 'object', properties: { sheet: STR, use: BOOL, header_row: NUM, first_data_row: NUM, currency: STR, uom: STR,
        columns: { type: 'object', properties: Object.fromEntries(['item', 'make', 'from', 'to', 'vehicle_type', 'size', 'cargo', 'uom', 'rate', 'currency', 'gst_rate_percent', 'remarks'].map(k => [k, STR])) } } } },
      documents_with_bill: { type: 'array', items: { type: 'string' } },
      legibility_issues: { type: 'array', items: { type: 'string' } }, incomplete: STR,
      billing_rules: { type: 'array', items: { type: 'string' } },
      notes: STR,
    },
    required: ['document_kind', 'title', 'supplier_name', 'contract_type', 'valid_from', 'charges', 'rates'],
  },
};

const isDate = (s: any) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
/** Lists may come back as one string: make them arrays. */
export function normaliseAgreement(d: Record<string, any>) {
  for (const k of ['documents_with_bill', 'billing_rules', 'legibility_issues']) if (typeof d[k] === 'string') d[k] = d[k].split(/;\s*|\n+/).map((x: string) => x.trim()).filter(Boolean);
  for (const k of ['charges', 'rates', 'sheet_maps']) if (d[k] != null && !Array.isArray(d[k])) d[k] = [];
  return d;
}

/** fails: the reading is wrong (second reading with the fallback model). warns: for Finance when confirming.
 *  retry: worth a second reading although nothing fails (parts not legible). Missing dates are not a reading error: many rate
 *  sheets have none (Wowtruck), so Finance enters them (24-Nov test: 3 needless second readings). */
export function agreementChecks(d: Record<string, any>): { fails: string[]; warns: string[]; retry: boolean; noRetry?: boolean } {
  const fails: string[] = [], warns: string[] = [];
  if (d.document_kind === 'Not an agreement') return { fails, warns: [`not an agreement${d.notes ? `: ${String(d.notes).slice(0, 120)}` : ''}`], retry: false, noRetry: true };
  if (!d.supplier_name) fails.push('missing supplier_name');
  if (!d.valid_from) warns.push('no start date in the document: enter it');
  else if (!isDate(d.valid_from)) fails.push('valid_from not a date (YYYY-MM-DD)');
  if (d.valid_to && !isDate(d.valid_to)) fails.push('valid_to not a date (YYYY-MM-DD)');
  if (!d.valid_to && !d.open_ended) warns.push('no end date and not marked open-ended: enter it');
  if (isDate(d.valid_from) && isDate(d.valid_to) && d.valid_to < d.valid_from) fails.push('valid_to before valid_from');
  if (!(d.charges?.length) && !(d.rates?.length) && !(d.sheet_maps?.some((m: any) => m.use !== false))) fails.push('no charges or rates read');
  for (const c of d.charges ?? []) {
    if (c.fee == null && c.pct == null && !c.at_actual && !c.rate_text) warns.push(`charge "${c.charge ?? '?'}" has no rate`);
    if (c.valid_from && c.valid_to && isDate(c.valid_from) && isDate(c.valid_to) && c.valid_to < c.valid_from) fails.push(`charge "${c.charge}" period ends before it starts`);
  }
  if (['Addendum', 'Extension letter'].includes(d.document_kind) && !d.parent_agreement_no && !d.parent_agreement_date) warns.push('addendum / extension without the agreement it changes');
  if (d.dates_from_file_name) warns.push('dates taken from the file name: confirm them');
  if (d.billing_frequency === 'Monthly' && d.monthly_amount == null && !(d.charges?.length)) warns.push('monthly billing without an amount');
  // Mitesh 24-Nov: conversion as the agreement says; if it says nothing, the rate shown on the invoice is used
  if (d.billing_currency && d.rate_currency && d.billing_currency !== d.rate_currency && !d.exchange_rate_rule)
    warns.push(`rates in ${d.rate_currency}, billed in ${d.billing_currency}: no conversion rule in the agreement – the rate on each invoice will be used`);
  const ill = (d.legibility_issues ?? []).filter(Boolean);
  if (ill.length) warns.push(`not read with certainty: ${ill.slice(0, 4).join('; ')}${ill.length > 4 ? ` (+${ill.length - 4})` : ''} – check the image`);
  if (d.incomplete) warns.push(`document looks incomplete: ${d.incomplete}`);
  return { fails, warns, retry: ill.length > 0 || !!d.incomplete };
}
