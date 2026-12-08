-- v42 (24-Nov-2026): AI reading of invoices (open point R2, decisions R1-R8 of the AI Invoice Reading brief),
-- every header and line field agreed for non-PO bills, and the account split by product sold / employee.
-- Reading chain: e-invoice QR -> PDF text layer -> Claude (Haiku 5.5, Sonnet 5.5 when a check FAILS) -> OCR off.
-- The original file, the reading and every AI call stay in this database (India); nothing is kept by the AI provider.

-- one reading per uploaded file (supplier upload, Indexer, agreement)
CREATE TABLE doc_reading (
  id            bigserial PRIMARY KEY,
  purpose       text NOT NULL CHECK (purpose IN ('INVOICE','AGREEMENT')),
  owner_id      bigint REFERENCES app_user(id),               -- who uploaded it
  case_id       bigint REFERENCES supplier_case(id),          -- supplier, when a supplier uploaded it
  file_name     text NOT NULL,
  mime          text NOT NULL,
  size_bytes    integer NOT NULL,
  sha256        text NOT NULL,
  content       bytea NOT NULL,
  status        text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','READING','DONE','FAILED')),
  pages         integer,
  pages_sent    text,                                          -- e.g. 1T,2I (T = text layer, I = image)
  qr            jsonb,                                         -- signed e-invoice QR fields (when found with a DK buyer GSTIN)
  result        jsonb,                                         -- fields read (merged: QR wins)
  sources       jsonb NOT NULL DEFAULT '{}',                   -- field -> QR | TEXT | AI | NONE
  checks        jsonb NOT NULL DEFAULT '[]',
  status_level  text,                                          -- PASS / WARN / FAIL of the rule checks
  model         text,
  fallback_used boolean NOT NULL DEFAULT false,
  cost_usd      numeric(12,6) NOT NULL DEFAULT 0,
  api_seconds   numeric(10,1) NOT NULL DEFAULT 0,
  wall_seconds  numeric(10,1),
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  done_at       timestamptz
);
CREATE INDEX doc_reading_status ON doc_reading(status, created_at);

-- every call to the AI service (CERT-In: kept in India for at least 180 days; brief s.7)
CREATE TABLE ai_call (
  id            bigserial PRIMARY KEY,
  reading_id    bigint REFERENCES doc_reading(id) ON DELETE SET NULL,
  model         text NOT NULL,
  input_tokens  integer,
  output_tokens integer,
  cost_usd      numeric(12,6) NOT NULL DEFAULT 0,
  seconds       numeric(10,1),
  result        text NOT NULL,                                 -- ok / the failed checks / error text
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_call_month ON ai_call(created_at);

-- header fields (R4, R7, R8, F2-F7 of the v42 coverage matrix)
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS reading_id        bigint REFERENCES doc_reading(id);
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS is_import         boolean NOT NULL DEFAULT false;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS supplier_name_read text;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS supplier_country  text;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS currency          text NOT NULL DEFAULT 'INR';
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS dk_internal_ref   text;          -- R8b: DK stamp, never the invoice number
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS reimbursement     numeric(14,2) NOT NULL DEFAULT 0;  -- pass-through, not taxable
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS ack_no            text;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS ack_date          date;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS eway_bill         text;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS field_sources     jsonb NOT NULL DEFAULT '{}';  -- field -> QR / TEXT / AI / TYPED
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS confirmed_fields  jsonb NOT NULL DEFAULT '[]';  -- R4 fields the supplier / Indexer ticked

-- line fields (L1-L5): references that drive the account and the duplicate checks
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS sales_doc_no    text;   -- DK sales document on a freight line
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS sales_doc_type  text CHECK (sales_doc_type IN ('AR_INVOICE','GST_INVOICE','CUSTOM_INVOICE','COMMERCIAL_INVOICE','DELIVERY','ANY'));
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS import_ref      text;   -- BL / AWB, Bill of Entry, import consignment / job number
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS import_ref_type text CHECK (import_ref_type IN ('BL','AWB','BOE','CONSIGNMENT','JOB','CONTAINER'));
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS lr_no           text;   -- lorry receipt / consignment note
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS vehicle_no      text;
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS eway_bill       text;
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS employee_code   text;   -- traveller / guest (employee master)
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS traveller_name  text;   -- as printed, when no code is on the bill
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS period          text;   -- YYYY-MM (rent, storage, agreement billing)
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS reimbursement   boolean NOT NULL DEFAULT false;  -- pass-through line, no GST
CREATE INDEX IF NOT EXISTS invoice_line_sales_doc ON invoice_line(upper(sales_doc_no)) WHERE sales_doc_no IS NOT NULL;
CREATE INDEX IF NOT EXISTS invoice_line_lr ON invoice_line(upper(lr_no)) WHERE lr_no IS NOT NULL;

-- distributions: one line split by product sold (freight) or kept whole (G2-G5)
CREATE TABLE invoice_line_dist (
  id          bigserial PRIMARY KEY,
  invoice_id  bigint NOT NULL REFERENCES invoice(id) ON DELETE CASCADE,
  line_id     bigint NOT NULL REFERENCES invoice_line(id) ON DELETE CASCADE,
  dist_no     integer NOT NULL,
  amount      numeric(14,2) NOT NULL,                        -- taxable value of this part
  gl_account  text NOT NULL,
  basis       text,                                          -- how the account was built (shown to AP)
  UNIQUE (line_id, dist_no)
);

INSERT INTO setting(key, value, description) VALUES
  ('ai_reading', '{"enabled": false, "primaryModel": "claude-haiku-5-5", "fallbackModel": "claude-sonnet-5-5", "monthlyCapUsd": 50, "timeoutSeconds": 60, "maxTextPages": 6, "maxImagePages": 4, "imageDpi": 150, "jpegQuality": 80}',
   'AI reading of invoices and agreements (R2). The API key is set on the server (ANTHROPIC_API_KEY), never here. Off = QR and text layer only; the supplier types the rest.'),
  ('ai_prices', '{"claude-haiku-5-5": [0.10, 0.50], "claude-sonnet-5-5": [2.00, 10.00]}',
   'USD per million input / output tokens, to keep the monthly spend under the cap (Anthropic price list, 23-Nov-2026)'),
  ('freight_client_export', '"1211"', 'GL client segment for international freight outward (17-Nov); 1201 is used until 1211 exists in Oracle'),
  ('expense_line_refs', '{"SALES_DOC": ["624201","624202","624203","624207","624208","624210","624214"], "IMPORT_REF": ["612201","612202","612203","612206"], "LR": ["612208","612214","624207","624208","624214"], "EMPLOYEE": ["621401","621402","621403","621404","621405","621406","621407","621408","621409"]}',
   'Which line references a bill needs, by natural account of its matrix row: DK sales document (freight outward / export / detention), import reference (import freight, C&F, THC, detention), LR (freight), employee (travel)')
ON CONFLICT (key) DO NOTHING;
