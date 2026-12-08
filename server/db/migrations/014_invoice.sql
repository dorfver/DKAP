-- Release 3, option A: non-PO supplier invoices (Mitesh 21-Nov). Oracle route proven on EBS_TEST
-- (TC-INV-01b / 03, Decision Log 2.88-2.89): XXDK_AP_PORTAL_PKG v2.5 load_invoice -> Payables Open
-- Interface Import -> Invoice Validation; GST through the OFI interface, TDS from the site default.
-- Flow (prototype vupload / inbox / apq): supplier submits with the PDF -> the Dorf Ketal person who used
-- the service approves -> AP Finance reviews (Oracle site, GL account, tax rates) -> Send to Oracle.

CREATE SEQUENCE invoice_ref_seq START 1;

CREATE TABLE invoice (
  id              bigserial PRIMARY KEY,
  portal_ref      text UNIQUE NOT NULL,                      -- B0000001 = Oracle REFERENCE_KEY1, group DKAP-B0000001
  case_id         bigint NOT NULL REFERENCES supplier_case(id),
  submitted_by    bigint NOT NULL REFERENCES app_user(id),
  kind            text NOT NULL DEFAULT 'NONPO' CHECK (kind IN ('NONPO')),
  doc_type        text NOT NULL CHECK (doc_type IN ('Tax Invoice','Debit Note','Credit Note','Bill of Supply')),
  invoice_num     text NOT NULL,
  invoice_date    date NOT NULL,
  sup_gst_site_id bigint REFERENCES supplier_site(id),        -- supplier's GST registration billed from
  ou_location_id  integer NOT NULL REFERENCES ou_location(id), -- Dorf Ketal GSTIN / location billed to
  org_id          integer NOT NULL,
  place_of_supply text,
  reverse_charge  boolean NOT NULL DEFAULT false,
  irn             text,
  orig_invoice_num  text,                                     -- credit / debit note: the original invoice
  orig_invoice_date date,
  description     text,
  round_off       numeric(14,2) NOT NULL DEFAULT 0,
  taxable_total   numeric(14,2) NOT NULL,
  gst_total       numeric(14,2) NOT NULL,
  invoice_total   numeric(14,2) NOT NULL,
  requester_id    bigint REFERENCES app_user(id),             -- the Dorf Ketal person who used the service
  status          text NOT NULL DEFAULT 'PENDING_APPROVAL'
                  CHECK (status IN ('PENDING_APPROVAL','QUERY','AP_REVIEW','POSTING','ORACLE_ERROR','IN_ORACLE','REJECTED','CANCELLED')),
  checks          jsonb NOT NULL DEFAULT '[]',
  note            text,                                       -- last query / rejection reason shown to the supplier
  -- AP review (Oracle coding)
  vendor_site_id  bigint,
  gl_date         date,
  approved_by     bigint REFERENCES app_user(id),
  approved_at     timestamptz,
  reviewed_by     bigint REFERENCES app_user(id),
  reviewed_at     timestamptz,
  -- Oracle
  oracle_step     text,
  oracle_req      bigint,
  oracle_log      jsonb NOT NULL DEFAULT '[]',
  oracle_invoice_id bigint,
  oracle_status   text,                                       -- validation status from Oracle (APPROVED, NEEDS REAPPROVAL ...)
  oracle_holds    jsonb NOT NULL DEFAULT '[]',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX invoice_dup ON invoice(case_id, upper(invoice_num), doc_type) WHERE status NOT IN ('REJECTED','CANCELLED');
CREATE INDEX invoice_status ON invoice(status, org_id);

CREATE TABLE invoice_line (
  id           bigserial PRIMARY KEY,
  invoice_id   bigint NOT NULL REFERENCES invoice(id) ON DELETE CASCADE,
  line_no      integer NOT NULL,
  description  text NOT NULL,
  hsn_sac      text,
  qty          numeric(16,4) NOT NULL DEFAULT 1,
  uom          text,
  rate         numeric(16,4) NOT NULL,
  taxable      numeric(14,2) NOT NULL,
  gst_type     text NOT NULL CHECK (gst_type IN ('IGST','CGST+SGST','NONE')),
  gst_rate     numeric(6,3) NOT NULL DEFAULT 0,
  gst_amount   numeric(14,2) NOT NULL DEFAULT 0,
  -- AP review
  gl_account   text,                                          -- 9 segments, dynamic insert Y (P4 Q4)
  blocked      boolean NOT NULL DEFAULT false,                -- Sec 17(5): no ITC, tax on the expense account
  tax_rate_ids jsonb NOT NULL DEFAULT '[]',                   -- Oracle tax rates [{id, rate, amount}], self-assessed for RCM
  UNIQUE (invoice_id, line_no)
);

CREATE TABLE invoice_doc (
  id          bigserial PRIMARY KEY,
  invoice_id  bigint NOT NULL REFERENCES invoice(id) ON DELETE CASCADE,
  file_name   text NOT NULL,
  mime        text NOT NULL,
  size_bytes  integer NOT NULL,
  sha256      text NOT NULL,
  content     bytea NOT NULL,
  uploaded_by bigint REFERENCES app_user(id),
  uploaded_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO setting(key, value, description) VALUES
  ('invoice_round_off_account', '{}', 'Round-off GL account per OU, e.g. {"722":"11.xxxxxx.0000.0000.000.000.00.0000.000"}; an invoice with a round-off cannot go to Oracle until it is set'),
  ('invoice_payment_method', '"DK_ELEC_METHOD"', 'Payment method sent on portal invoices (TC-INV-01: the payee may have none)'),
  ('invoice_max_age_days', '180', 'Invoices older than this get a warning'),
  ('oracle_invoice_poll_seconds', '30', 'Seconds between checks while an invoice is being posted to Oracle (10 to 300)')
ON CONFLICT (key) DO NOTHING;

-- Purchase GST rates per OU until the first Oracle refresh (V16, INV_PRECHECK IV7b 21-Nov). code = org:tax_rate_id
INSERT INTO lov_value(set_code, code, meaning, parent, attrs, source) VALUES
 ('gst_rate','722:14140','P CGST 9% - TAL','722','{"orgId":722,"taxRateId":14140,"type":"CGST","pct":9,"rcm":false}','INV_PRECHECK IV7b (21-Nov)'),
 ('gst_rate','722:14138','P CGST 2.5% - TAL','722','{"orgId":722,"taxRateId":14138,"type":"CGST","pct":2.5,"rcm":false}','INV_PRECHECK IV7b (21-Nov)'),
 ('gst_rate','722:14139','P CGST 6% - TAL','722','{"orgId":722,"taxRateId":14139,"type":"CGST","pct":6,"rcm":false}','INV_PRECHECK IV7b (21-Nov)'),
 ('gst_rate','722:14141','P CGST 14% - TAL','722','{"orgId":722,"taxRateId":14141,"type":"CGST","pct":14,"rcm":false}','INV_PRECHECK IV7b (21-Nov)'),
 ('gst_rate','722:14164','P SGST 9% - TAL','722','{"orgId":722,"taxRateId":14164,"type":"SGST","pct":9,"rcm":false}','TC-INV-01b (21-Nov)'),
 ('gst_rate','722:14166','P SGST 2.5% - TAL','722','{"orgId":722,"taxRateId":14166,"type":"SGST","pct":2.5,"rcm":false}','CRP2 run guide 8.2'),
 ('gst_rate','722:14099','P IGST 5% (T)','722','{"orgId":722,"taxRateId":14099,"type":"IGST","pct":5,"rcm":false}','INV_PRECHECK IV7b (21-Nov)'),
 ('gst_rate','722:14100','P IGST 12% (T)','722','{"orgId":722,"taxRateId":14100,"type":"IGST","pct":12,"rcm":false}','INV_PRECHECK IV7b (21-Nov)'),
 ('gst_rate','722:14101','P IGST 18% - TAL','722','{"orgId":722,"taxRateId":14101,"type":"IGST","pct":18,"rcm":false}','INV_PRECHECK IV7b (21-Nov)'),
 ('gst_rate','722:14102','P IGST 28% - TAL','722','{"orgId":722,"taxRateId":14102,"type":"IGST","pct":28,"rcm":false}','INV_PRECHECK IV7b (21-Nov)'),
 ('gst_rate','722:14189','P RCM CGST 9% - TAL','722','{"orgId":722,"taxRateId":14189,"type":"CGST","pct":9,"rcm":true}','INV_PRECHECK IV7 (21-Nov)'),
 ('gst_rate','722:14200','P RCM SGST 9% - TAL','722','{"orgId":722,"taxRateId":14200,"type":"SGST","pct":9,"rcm":true}','INV_PRECHECK IV7 (21-Nov)'),
 ('gst_rate','722:14187','P RCM CGST 2.5% - TAL','722','{"orgId":722,"taxRateId":14187,"type":"CGST","pct":2.5,"rcm":true}','INV_PRECHECK IV7 (21-Nov)'),
 ('gst_rate','722:14202','P RCM SGST 2.5% - TAL','722','{"orgId":722,"taxRateId":14202,"type":"SGST","pct":2.5,"rcm":true}','INV_PRECHECK IV7 (21-Nov)'),
 ('gst_rate','722:14121','P RCM IGST 18%','722','{"orgId":722,"taxRateId":14121,"type":"IGST","pct":18,"rcm":true}','INV_PRECHECK IV7 (21-Nov)'),
 ('gst_rate','722:14122','P RCM IGST 5%','722','{"orgId":722,"taxRateId":14122,"type":"IGST","pct":5,"rcm":true}','INV_PRECHECK IV7 (21-Nov)')
ON CONFLICT (set_code, code) DO NOTHING;
