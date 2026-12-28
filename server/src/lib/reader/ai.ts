// The AI step of the reading chain (step 3c of the brief). Claude through the Anthropic Messages API; the key is
// set on the server only (ANTHROPIC_API_KEY). The prompt and the record schema are the ones tested in UAT round 1
// (script v2, 23-Nov) plus the line references agreed for non-PO bills (v42 coverage matrix L1-L5, PO number for
// all invoices). Production may switch to Amazon Bedrock India (brief s.7): only this file changes.
export const DOC_TYPES = ['tax invoice', 'bill of supply', 'credit note', 'debit note', 'import invoice', 'utility bill', 'not a supplier document', 'other'];

export function invoicePrompt(dkGstins: string[]) {
  return `You read supplier invoices for Dorf Ketal Chemicals India Ltd (the buyer, "DK").
Extract the data exactly as printed. Do not guess: leave a field null if it is not on the document.

Which document:
- A file can hold several documents (invoice plus annexures, delivery challans, POs, LR / POD, or third-party invoices).
  Extract only the supplier's invoice (or debit / credit note) addressed TO Dorf Ketal.
- If the seller is Dorf Ketal itself, that page is DK's own sales invoice attached as proof: skip it and read the
  supplier's document instead (e.g. a transporter's freight invoice on page 1). DK's own sales invoice numbers printed on
  the supplier's bill are references (sales_doc_no), see below.

Parties:
- DK GSTINs: ${dkGstins.join(', ')}.
- buyer_gstin = the GSTIN in the "Bill to" / "Billed to" / "Buyer" block, even when it is labelled UIN or GSTIN/UIN. Copy that
  value; never replace it with another DK GSTIN from the list. Not the "Ship to" / consignee / delivery GSTIN.
- GSTIN is 15 characters. Copy it character by character.
- Import invoices from foreign suppliers usually have no GSTIN for either party. Then set is_import = true, fill
  supplier_country and buyer_name, and leave the GSTINs null unless printed.
- unregistered_supplier = true when an Indian supplier states it is not registered under GST or prints no GSTIN.
- seller_address = the supplier's own address as printed (one line, commas between parts); seller_state = its state name;
  seller_pin = its PIN code; seller_email = the supplier's e-mail if printed; seller_udyam = the supplier's Udyam / MSME
  registration number if printed (e.g. "UDYAM-MH-26-0012345"); else null.

Numbers and references:
- invoice_number = the supplier's own invoice / document number printed in the document header.
- Handwritten or stamped notes added by Dorf Ketal are NOT the invoice number.
  dk_internal_ref = only Dorf Ketal's own document / shipment stamp, e.g. "Sudha M/26-27/0138", "Mansi M/26-27/0191" (name, M/, year,
  number). One value; null if there is no such stamp. Approver names, "PAG 10", remarks are not dk_internal_ref.
- po_number = Dorf Ketal's purchase order number, if printed or stamped (PO, P.O., Order No., Your order, "P-U 1212 5197").
- grn_ref = Dorf Ketal's GRN / inward / gate-entry number, if printed or stamped (GRN, Inward No., GI No.).
- Supplier sales order, delivery and booking numbers are not DK references: mention them in notes only.
- Dates as YYYY-MM-DD. Amounts as plain positive numbers in the invoice currency. Credit and debit notes also positive;
  document_type says what the document is.
- taxable_amount = value on which GST is charged. cgst / sgst / igst / cess = tax amounts in money (read them from the tax
  summary if they are not printed per line; 0 if no GST is charged).
- reimbursement_amount = everything in the total that is NOT taxable value and NOT GST: air / rail tickets, pure-agent or
  pass-through costs, non-taxable incidental charges, exempt items. Else 0.
- round_off = rounding line, signed as printed. total_amount = grand total payable incl. GST, reimbursements and round-off,
  before TDS. It should equal taxable_amount + GST + reimbursement_amount + round_off.
- lines = goods or service lines only (no tax, subtotal or total rows). Freight, packing and other charges printed as their
  own lines ARE lines. line amount = value of that line before GST. reimbursement = true for a pass-through line.
- For each line also read, when printed on or next to that line (else null):
  sales_doc_no: Dorf Ketal's sales / AR / GST / custom / commercial invoice number or delivery number the freight is for
  (e.g. "INV NO DPRE/26-27/0148", "Voucher Ref: MPRE/26-27/1789", "Dorf Reference No DOM/26121365" or EXP/26130057 – a DK GST
  invoice, not the supplier's job number – or an OSP challan TCHN/26111132); several numbers comma-separated;
  import_ref and import_ref_type: the shipment document – bill of lading (BL), air waybill (AWB), bill of entry for imports
  (BOE, "BE NO"), shipping bill for exports (SB, "S/B NO"), or Dorf Ketal's import shipment number (SHIPMENT, e.g. "M/26-27/0098";
  printed with the consignment number in front, "REF NO 504346/M/26-27/0098" = consignment 504346 + shipment M/26-27/0098);
  container_no: container numbers (4 letters + 7 digits, e.g. EOLU8601474), never in import_ref;
  The transporter's / forwarder's own job, booking and voucher numbers ("Other Reference: EXP/MUM/601/2026-2027",
  "JOB NO IMP/...", "Voucher No: EXEM/M/0160/2627") are NOT Dorf Ketal references: leave them out;
  lr_no (lorry receipt / consignment note), vehicle_no, eway_bill;
  employee_code and traveller_name: the Dorf Ketal employee / passenger / guest the travel or hotel line is for;
  period: the month the line is for, as YYYY-MM (rent, storage, monthly services).
- Transport / freight lines (road, sea, air; v46i lane rates): also read, from the line, the narration, the LR or the annexure:
  lane_from and lane_to (places as printed, e.g. "Taloja", "Mundra", "Nhava Sheva", "Melbourne"), vehicle_type (e.g. "16 MT",
  "Tempo", "40 ft trailer", "ODC", "20'", "40'"), carrier (the truck / shipping company that ran the trip, when it is not the
  invoicing supplier, e.g. "Gajanan Good"), hazardous (true for HAZ / DG cargo, false for NON HAZ, else null) and trips
  (number of trips / containers billed on the line). Else null.
- document_type: one of ${DOC_TYPES.join(', ')}. Use "not a supplier document" when the file holds no supplier invoice
  or note addressed to DK: e.g. only a DK cover / approval sheet, a delivery order, or a debit note issued BY Dorf Ketal to the
  supplier (DK's letterhead or stamp as issuer). Then fill only notes.
- other_documents: every other document inside the same file, with its type and the page it starts on – e.g. a transporter's
  LR / consignment note and the signed proof of delivery scanned after the invoice (v48f: these count as attached).
Record the result with the record_invoice tool.`;
}

const NUM = { type: ['number', 'null'] }, STR = { type: ['string', 'null'] }, BOOL = { type: ['boolean', 'null'] };
export const INVOICE_TOOL = {
  name: 'record_invoice',
  description: 'Record the data read from the invoice.',
  input_schema: {
    type: 'object',
    properties: {
      document_type: { type: ['string', 'null'], description: 'one of: ' + DOC_TYPES.join(', ') },
      is_import: BOOL, unregistered_supplier: BOOL, seller_name: STR, supplier_country: STR, seller_gstin: STR, buyer_name: STR, buyer_gstin: STR,
      seller_address: STR, seller_state: STR, seller_pin: STR, seller_email: STR, seller_udyam: STR,
      invoice_number: STR, invoice_date: STR, dk_internal_ref: STR, po_number: STR, grn_ref: STR, currency: STR, place_of_supply: STR, reverse_charge: BOOL,
      irn: STR, ack_no: STR, ack_date: STR, eway_bill: STR,
      taxable_amount: NUM, cgst: NUM, sgst: NUM, igst: NUM, cess: NUM, round_off: NUM, reimbursement_amount: NUM, total_amount: NUM,
      invoice_page: { type: ['integer', 'null'] },
      lines: { type: 'array', items: { type: 'object', properties: {
        description: STR, hsn_sac: STR, quantity: NUM, uom: STR, rate: NUM, amount: NUM, gst_rate_percent: NUM, reimbursement: BOOL,
        sales_doc_no: STR, import_ref: STR, import_ref_type: STR, container_no: STR, lr_no: STR, vehicle_no: STR, eway_bill: STR,
        employee_code: STR, traveller_name: STR, period: STR,
        lane_from: STR, lane_to: STR, vehicle_type: STR, carrier: STR, hazardous: BOOL, trips: NUM } } },
      notes: { type: ['string', 'null'], description: 'anything unclear or unusual, short' },
      other_documents: { type: 'array', description: 'other documents inside the same file, with the page they start on', items: { type: 'object', properties: {
        type: { type: ['string', 'null'], description: 'LR (lorry receipt / consignment note / bilty), POD (proof of delivery / delivery acknowledgement), EWAY (e-way bill), DC (delivery challan), PO, ANNEXURE, OTHER' },
        page: { type: ['integer', 'null'] }, number: STR } } },
    },
    required: ['document_type', 'seller_name', 'invoice_number', 'invoice_date', 'total_amount', 'lines'],
  },
};

/** v46i (3.42 pt 4): a network failure or an overloaded / unavailable service is tried again later, not read as "nothing found". */
export function isTransient(e: any): boolean {
  const st = Number(e?.status ?? 0);
  if ([408, 429, 500, 502, 503, 504, 529].includes(st)) return true;
  if (st) return false;
  const m = String(e?.message ?? e ?? '').toLowerCase();
  return /fetch failed|network|econnreset|econnrefused|etimedout|enotfound|eai_again|socket|timeout|timed out|aborted|terminated/.test(m);
}

export type Content = { type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };
export type CallResult = { data: any | null; inputTokens: number; outputTokens: number; costUsd: number; seconds: number };

/** One Messages API call that must answer with the given tool. Some models do not accept a forced tool (Sonnet 5.5,
 *  round 1): then the call is repeated with tool_choice auto, the prompt still asks for the tool. */
export async function callClaude(opts: { model: string; system: string; tool: any; content: Content[]; timeoutSeconds: number;
  prices: Record<string, [number, number]>; fetchImpl?: typeof fetch; maxTokens?: number }): Promise<CallResult> {
  const key = process.env.ANTHROPIC_API_KEY ?? '';
  if (!key) throw new Error('AI reading is on but ANTHROPIC_API_KEY is not set on the server');
  // v48e (Decision Log 4.24): compose passes an empty ANTHROPIC_BASE_URL when .env leaves it blank - empty means the direct address
  const base = (process.env.ANTHROPIC_BASE_URL?.trim() || 'https://api.anthropic.com').replace(/\/$/, '');
  const f = opts.fetchImpl ?? fetch;
  const t0 = Date.now();
  const send = async (choice: any) => {
    const r = await f(`${base}/v1/messages`, {
      method: 'POST', signal: AbortSignal.timeout(opts.timeoutSeconds * 1000),
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: opts.model, max_tokens: opts.maxTokens ?? 8000, system: opts.system, tools: [opts.tool], tool_choice: choice,
        messages: [{ role: 'user', content: opts.content }] }),
    });
    const body: any = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, body };
  };
  let res = await send({ type: 'tool', name: opts.tool.name });
  if (!res.ok && JSON.stringify(res.body).includes('tool_choice')) res = await send({ type: 'auto' });
  if (!res.ok) {
    const e: any = new Error(`AI service ${res.status}: ${String(res.body?.error?.message ?? res.body?.error?.type ?? 'error').slice(0, 300)}`);
    e.status = res.status; throw e;
  }
  const u = res.body.usage ?? {};
  const inp = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), out = u.output_tokens ?? 0;
  const [pin, pout] = opts.prices[opts.model] ?? [0, 0];
  const data = (res.body.content ?? []).find((b: any) => b.type === 'tool_use')?.input ?? null;
  return { data, inputTokens: inp, outputTokens: out, costUsd: inp / 1e6 * pin + out / 1e6 * pout, seconds: (Date.now() - t0) / 1000 };
}
