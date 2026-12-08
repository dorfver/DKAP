-- Rest of the non-PO scope (Mitesh 22-Nov): credit / debit notes incl. the late-GST rule (D12), LD debit memos,
-- documents added later and internal queries on every bill, delegation (D33), MSME 45-day tracking (D22),
-- supporting-document checklist (D35), agreements & rate contracts (D31), recurring bills, advances (D32),
-- month-end provision (I26) and the Sec 393 TDS code mapping (D23).

-- invoice kinds: NONPO (supplier), LD (debit memo raised by Dorf Ketal), RECURRING (generated from a schedule), ADVANCE (prepayment)
ALTER TABLE invoice DROP CONSTRAINT invoice_kind_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_kind_check CHECK (kind IN ('NONPO','LD','RECURRING','ADVANCE'));
ALTER TABLE invoice DROP CONSTRAINT invoice_doc_type_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_doc_type_check CHECK (doc_type IN ('Tax Invoice','Debit Note','Credit Note','Bill of Supply','Debit Memo','Advance'));
ALTER TABLE invoice DROP CONSTRAINT invoice_status_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_status_check CHECK (status IN
  ('PENDING_APPROVAL','QUERY','SUPPLIER_CONFIRM','AP_REVIEW','POSTING','ORACLE_ERROR','IN_ORACLE','REJECTED','CANCELLED'));
ALTER TABLE invoice ALTER COLUMN ou_location_id DROP NOT NULL;     -- an advance has no GST location
ALTER TABLE invoice ADD COLUMN msme boolean NOT NULL DEFAULT false;          -- Micro / Small (D22)
ALTER TABLE invoice ADD COLUMN msme_due date;                                 -- invoice date + 45 days
ALTER TABLE invoice ADD COLUMN late_gst boolean NOT NULL DEFAULT false;       -- credit note after the GST time limit (D12)
ALTER TABLE invoice ADD COLUMN confirm_due timestamptz;                       -- supplier must answer by (D12)
ALTER TABLE invoice ADD COLUMN confirm_reminded boolean NOT NULL DEFAULT false;
ALTER TABLE invoice ADD COLUMN agreement_id integer;
ALTER TABLE invoice ADD COLUMN schedule_id integer;
ALTER TABLE invoice ADD COLUMN period text;                                   -- YYYY-MM for recurring bills
ALTER TABLE invoice ADD COLUMN purpose text;                                  -- advance purpose / LD reason
ALTER TABLE invoice ADD COLUMN po_number text;                                -- advance against a PO (PRE-<PO>)
ALTER TABLE invoice ADD COLUMN created_by_dk bigint REFERENCES app_user(id);  -- LD / advance / recurring: who raised it
ALTER TABLE invoice ALTER COLUMN submitted_by DROP NOT NULL;
CREATE INDEX invoice_msme ON invoice(msme_due) WHERE msme AND status NOT IN ('REJECTED','CANCELLED');

-- documents: the invoice copy, supporting documents (checklist), documents added later (any role)
ALTER TABLE invoice_doc ADD COLUMN kind text NOT NULL DEFAULT 'INVOICE' CHECK (kind IN ('INVOICE','SUPPORTING','LATER'));
ALTER TABLE invoice_doc ADD COLUMN doc_name text;                            -- checklist document name
ALTER TABLE invoice_doc ADD COLUMN note text;

-- internal queries to Dorf Ketal colleagues (point 18): not visible to the supplier
CREATE TABLE invoice_query (
  id          bigserial PRIMARY KEY,
  invoice_id  bigint NOT NULL REFERENCES invoice(id) ON DELETE CASCADE,
  asked_by    bigint NOT NULL REFERENCES app_user(id),
  asked_to    bigint NOT NULL REFERENCES app_user(id),
  question    text NOT NULL,
  answer      text,
  answered_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- out of office & delegation (D33): approvals recorded "on behalf of"
CREATE TABLE delegation (
  id          bigserial PRIMARY KEY,
  user_id     bigint NOT NULL REFERENCES app_user(id),
  delegate_id bigint NOT NULL REFERENCES app_user(id),
  from_date   date NOT NULL,
  to_date     date NOT NULL,
  reason      text,
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (to_date >= from_date), CHECK (user_id <> delegate_id)
);

-- supporting-document checklist (D35): per GL natural account (or its first digits); M blocks, W warns
CREATE TABLE doc_checklist (
  id             serial PRIMARY KEY,
  account_prefix text NOT NULL,
  expense_group  text NOT NULL,
  document       text NOT NULL,
  level          text NOT NULL CHECK (level IN ('M','W')),
  active         boolean NOT NULL DEFAULT true,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_prefix, document)
);

-- agreements & rate contracts (D31): rate card per supplier; invoices are checked against it
CREATE TABLE agreement (
  id              serial PRIMARY KEY,
  supplier_number text NOT NULL,
  org_id          integer NOT NULL,
  agreement_no    text NOT NULL,
  title           text NOT NULL,
  valid_from      date NOT NULL,
  valid_to        date NOT NULL,
  monthly_amount  numeric(14,2),                 -- monthly agreements: provision for months not billed
  escalation_pct  numeric(6,2),
  note            text,
  status          text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (supplier_number, org_id, agreement_no)
);
CREATE TABLE agreement_rate (
  id            serial PRIMARY KEY,
  agreement_id  integer NOT NULL REFERENCES agreement(id),
  item          text NOT NULL,
  hsn_sac       text,
  uom           text,
  rate          numeric(16,4) NOT NULL,
  status        text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE invoice ADD CONSTRAINT invoice_agreement_fk FOREIGN KEY (agreement_id) REFERENCES agreement(id);
ALTER TABLE invoice_line ADD COLUMN agreement_rate_id integer REFERENCES agreement_rate(id);

-- recurring bills (point 15): fixed monthly charges with no supplier invoice (rent, leases)
CREATE TABLE recurring_schedule (
  id               serial PRIMARY KEY,
  supplier_number  text NOT NULL,
  org_id           integer NOT NULL,
  ou_location_id   integer NOT NULL REFERENCES ou_location(id),
  vendor_site_id   bigint NOT NULL,
  description      text NOT NULL,
  hsn_sac          text,
  amount           numeric(14,2) NOT NULL,        -- taxable value per month
  gst_type         text NOT NULL DEFAULT 'NONE' CHECK (gst_type IN ('IGST','CGST+SGST','NONE')),
  gst_rate         numeric(6,3) NOT NULL DEFAULT 0,
  reverse_charge   boolean NOT NULL DEFAULT false, -- unregistered landlord: RCM 18% (decided 13-Nov)
  gl_account       text NOT NULL,
  day_of_month     integer NOT NULL CHECK (day_of_month BETWEEN 1 AND 28),
  valid_from       date NOT NULL,
  valid_to         date NOT NULL,
  agreement_id     integer REFERENCES agreement(id),
  last_period      text,                           -- YYYY-MM of the last bill made
  status           text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE invoice ADD CONSTRAINT invoice_schedule_fk FOREIGN KEY (schedule_id) REFERENCES recurring_schedule(id);
CREATE UNIQUE INDEX invoice_schedule_period ON invoice(schedule_id, period) WHERE schedule_id IS NOT NULL AND status NOT IN ('REJECTED','CANCELLED');

-- month-end provision (I26): run per cut-off; lines = non-PO bills of the month not booked + months not billed on monthly agreements
CREATE TABLE provision_run (
  id           serial PRIMARY KEY,
  cut_off      date NOT NULL UNIQUE,
  step         integer NOT NULL DEFAULT 0,       -- 0 open, 1 month closed (AP main user), 2 finalised, 3 sent to GL
  closed_by    bigint REFERENCES app_user(id), closed_at timestamptz,
  finalised_by bigint REFERENCES app_user(id), finalised_at timestamptz,
  sent_by      bigint REFERENCES app_user(id), sent_at timestamptz,
  gl_groups    jsonb NOT NULL DEFAULT '{}',      -- {"722": 380913, ...} GL_INTERFACE group per OU
  log          jsonb NOT NULL DEFAULT '[]'
);
CREATE TABLE provision_line (
  id              bigserial PRIMARY KEY,
  run_id          integer NOT NULL REFERENCES provision_run(id) ON DELETE CASCADE,
  invoice_id      bigint REFERENCES invoice(id),
  agreement_id    integer REFERENCES agreement(id),
  period          text,
  org_id          integer NOT NULL,
  supplier_number text,
  supplier_name   text,
  document        text,
  doc_date        date,
  stage           text,
  account         text,
  amount          numeric(14,2) NOT NULL,
  removed         boolean NOT NULL DEFAULT false,
  removed_reason  text,
  removed_by      bigint REFERENCES app_user(id)
);

-- Sec 393 TDS payment codes (Income-tax Act 2025) <-> Oracle 194x sections still set up (D23, portal-only, from 01-Apr-2026)
CREATE TABLE tds_section_map (
  id              serial PRIMARY KEY,
  oracle_section  text NOT NULL,                  -- e.g. 'Sec. 194(C)'
  payee_type      text NOT NULL DEFAULT 'ANY',    -- ANY, INDIVIDUAL/HUF, OTHERS (194(C) by PAN type)
  sec393_code     text,                           -- blank = Tax to supply
  description     text,
  note            text,
  status          text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (oracle_section, payee_type)
);
INSERT INTO tds_section_map(oracle_section, payee_type, sec393_code, description, note) VALUES
 ('Sec. 194(C)', 'INDIVIDUAL/HUF', '1023', 'Contractors - individual / HUF', 'D23: 194(C) code by PAN type (1023/1024) - Tax to confirm which is which'),
 ('Sec. 194(C)', 'OTHERS', '1024', 'Contractors - others', 'D23: Tax to confirm'),
 ('Sec. 194(J)', 'ANY', '1027', 'Professional / technical fees', 'D23: 194(J) defaults to 1027'),
 ('Sec. 194(H)', 'ANY', NULL, 'Commission / brokerage', 'Tax to supply the code'),
 ('Sec. 194(I)', 'ANY', NULL, 'Rent', 'Tax to supply the code'),
 ('SEC. 194(Q)', 'ANY', NULL, 'Purchase of goods', 'Tax to supply the code')
ON CONFLICT DO NOTHING;

INSERT INTO setting(key, value, description) VALUES
  ('late_gst_reply_days', '2', 'Days a supplier has to accept a late-GST credit note without GST (D12); reminder after 1 day, auto-reject after'),
  ('msme_alert_days', '7', 'MSME invoices due within this many days are flagged (45 days from the invoice date, D22)'),
  ('ld_account_natural', '"611214"', 'Natural account for LD debit memos (<company>.611214..., point 9)'),
  ('advance_prepay_account', '{"722":"11.436401.0000.0000.000.000.00.0000.000","102":"12.436401.0000.0000.000.000.00.0000.000","1193":"13.436401.0000.0000.000.000.00.0000.000","1499":"14.436401.0000.0000.000.000.00.0000.000","1801":"21.436401.0000.0000.000.000.00.0000.000"}', 'Prepayment account per OU for advances (Book2.xlsx 13-Nov)'),
  ('provision_liability_account', '{"1801":"21.225406.0000.0000.000.000.00.0000.000"}', 'Provision liability account per OU (Cr side of the month-end provision); Mundra from TC-3.10, other OUs to be set'),
  ('provision_ledger_id', '2042', 'Ledger of the month-end provision journal'),
  ('tds_keywords', '{"194(J)":["professional","consultan","technical","legal","audit","royalty"],"194(C)":["transport","freight","labour","contract","catering","printing","housekeeping","security"],"194(I)":["rent","lease","hire"],"194(H)":["commission","brokerage"]}', 'Words in the line description that suggest a TDS section to AP (point 13); suggestion only')
ON CONFLICT (key) DO NOTHING;
