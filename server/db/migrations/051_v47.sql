-- v47 (Mitesh 03-Dec 19:12 "finalized - both together", Decision Log 3.46-3.56 and 3.58):
--   A5 portal <-> Oracle reconciliation, A8 read-only Auditor role, Stores contacts master + Flag to buyer,
--   advance application (package v3.6) and repeat-advance control with the AVP / VP Finance role,
--   GSTR-2B upload / match and the GST hold of option A1 (AP splits the GST into a held instalment in Oracle, or decides not to).

-- ---------------------------------------------------------------- roles
INSERT INTO role VALUES ('AUDITOR', 'Auditor', 'Read-only: sees and exports every Dorf Ketal page, changes nothing (ITGC A8). Granted by one Admin, approved by a second, only to a user with a Valid until date; no other role with it')
ON CONFLICT DO NOTHING;
INSERT INTO role VALUES ('AVP_FINANCE', 'AVP / VP Finance', 'Approves, after the AP Manager, a new advance to a supplier whose earlier advance is past its expected invoice date (3.51); between the AP Manager and the CFO')
ON CONFLICT DO NOTHING;
INSERT INTO role VALUES ('GST_TAX', 'Tax team (GST)', 'Uploads GSTR-2B every month and follows the bills not in 2B (D19)')
ON CONFLICT DO NOTHING;

DO $$
DECLARE p text;
BEGIN
  FOREACH p IN ARRAY ARRAY['AA','AX','GR','BF','SC'] LOOP
    EXECUTE format('CREATE SEQUENCE IF NOT EXISTS ref_%s START 1', lower(p));
  END LOOP;
END $$;

-- ---------------------------------------------------------------- Stores contacts (3.49 / 3.50)
CREATE TABLE IF NOT EXISTS stores_contact (
  id           serial PRIMARY KEY,
  ref          text UNIQUE NOT NULL DEFAULT next_ref('SC'),
  org_id       int NOT NULL,
  location     text NOT NULL,                 -- dashboard location of the OU / GSTIN master
  owner1_login text, owner1_name text,
  owner2_login text, owner2_name text,
  note         text,
  status       text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS stores_contact_uk ON stores_contact(org_id, lower(location)) WHERE status='ACTIVE';

-- AP flags a GST rate / HSN (or other PO) issue to the PO buyer (no Tax e-mail, 3.49)
CREATE TABLE IF NOT EXISTS buyer_flag (
  id           bigserial PRIMARY KEY,
  ref          text UNIQUE NOT NULL DEFAULT next_ref('BF'),
  invoice_id   bigint NOT NULL REFERENCES invoice(id),
  po_number    text,
  issue        text NOT NULL CHECK (issue IN ('GST_RATE','HSN','PRICE','OTHER')),
  note         text NOT NULL,
  buyer_email  text,
  buyer_name   text,
  sent_by      bigint NOT NULL REFERENCES app_user(id),
  sent_at      timestamptz NOT NULL DEFAULT now(),
  status       text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  closed_by    bigint REFERENCES app_user(id),
  closed_at    timestamptz,
  close_note   text
);

-- ---------------------------------------------------------------- advances (3.49 - 3.53)
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS expected_invoice_date date;     -- advance: when the supplier's invoice is expected
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS adv_overdue_ok jsonb;          -- advance asked while another was overdue: what was overdue
-- a validated bill with open advances: AP applies them, or says why not now
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS adv_decision text CHECK (adv_decision IN ('APPLIED','NOT_NOW'));
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS adv_decision_note text;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS adv_decision_by bigint REFERENCES app_user(id);
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS adv_decision_at timestamptz;

CREATE TABLE IF NOT EXISTS advance_application (
  id                 bigserial PRIMARY KEY,
  ref                text UNIQUE NOT NULL DEFAULT next_ref('AA'),
  invoice_id         bigint NOT NULL REFERENCES invoice(id),   -- the portal bill the advance is applied on
  oracle_invoice_id  bigint NOT NULL,                          -- Oracle invoice (portal bill or its ERS invoice)
  org_id             int NOT NULL,
  prepay_invoice_id  bigint NOT NULL,                          -- Oracle prepayment
  prepay_num         text NOT NULL,
  advance_id         bigint REFERENCES invoice(id),            -- the portal advance, when it was raised on the portal
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  gl_date            date NOT NULL,
  status             text NOT NULL CHECK (status IN ('APPLYING','APPLIED','FAILED','MANUAL','CONFIRMED','CANCELLED')),
  message            text,
  requested_by       bigint NOT NULL REFERENCES app_user(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  applied_at         timestamptz,
  confirmed_at       timestamptz,                               -- seen in Oracle by the read-back (V55)
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS advance_application_inv ON advance_application(invoice_id);
CREATE INDEX IF NOT EXISTS advance_application_pp ON advance_application(prepay_invoice_id);

-- closing an advance without an invoice: refund, write-off or debit note, approved by the AP Manager (3.53)
CREATE TABLE IF NOT EXISTS advance_close (
  id                 bigserial PRIMARY KEY,
  ref                text UNIQUE NOT NULL DEFAULT next_ref('AX'),
  prepay_invoice_id  bigint NOT NULL,
  org_id             int NOT NULL,
  advance_id         bigint REFERENCES invoice(id),
  how                text NOT NULL CHECK (how IN ('REFUND','WRITE_OFF','DEBIT_NOTE')),
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  doc_ref            text,                                      -- refund UTR / receipt, debit note number
  note               text NOT NULL,
  status             text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  requested_by       bigint NOT NULL REFERENCES app_user(id),
  requested_at       timestamptz NOT NULL DEFAULT now(),
  decided_by         bigint REFERENCES app_user(id),
  decided_at         timestamptz,
  decision_note      text
);
-- reminders already sent per advance (Oracle prepayment id), so each goes once
CREATE TABLE IF NOT EXISTS advance_reminder (
  prepay_invoice_id  bigint NOT NULL,
  kind               text NOT NULL,                             -- BEFORE7 / ON_DATE / WEEK:<n> / ESC30 / MONTHLY:<yyyy-mm>
  sent_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (prepay_invoice_id, kind)
);

-- Oracle read-back (views v1.37): payment schedules of portal invoices (V54), prepayment applications (V55), open prepayments (V56)
CREATE TABLE IF NOT EXISTS ora_pay_sched (
  invoice_id          bigint NOT NULL,
  payment_num         int NOT NULL,
  org_id              int NOT NULL,
  gross_amount        numeric,
  amount_remaining    numeric,
  hold_flag           text,
  due_date            date,
  payment_status_flag text,
  ora_updated         timestamptz,
  synced_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (invoice_id, payment_num)
);
CREATE TABLE IF NOT EXISTS ora_prepay_appl (
  invoice_id          bigint NOT NULL,                          -- invoice the prepayment was applied on
  line_number         int NOT NULL,
  org_id              int NOT NULL,
  prepay_invoice_id   bigint NOT NULL,
  amount              numeric,                                  -- negative in Oracle (PREPAY line)
  cancelled_flag      text,
  ora_created         timestamptz,
  synced_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (invoice_id, line_number)
);
CREATE INDEX IF NOT EXISTS ora_prepay_appl_pp ON ora_prepay_appl(prepay_invoice_id);
CREATE TABLE IF NOT EXISTS ora_open_prepay (
  invoice_id          bigint PRIMARY KEY,
  org_id              int NOT NULL,
  invoice_num         text,
  vendor_id           bigint,
  vendor_site_id      bigint,
  invoice_amount      numeric,
  amount_paid         numeric,
  gl_date             date,
  left_to_apply       numeric,
  source              text,
  synced_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ora_open_prepay_vendor ON ora_open_prepay(vendor_id, org_id);

-- ---------------------------------------------------------------- GSTR-2B (D19, 3.54 / 3.56)
CREATE TABLE IF NOT EXISTS gstr2b_upload (
  id           bigserial PRIMARY KEY,
  ref          text UNIQUE NOT NULL DEFAULT next_ref('GR'),
  dk_gstin     text NOT NULL,
  period       text NOT NULL CHECK (period ~ '^\d{4}-\d{2}$'),    -- return period YYYY-MM
  file_name    text NOT NULL,
  sha256       text NOT NULL,
  rows_read    int NOT NULL DEFAULT 0,
  rows_new     int NOT NULL DEFAULT 0,
  rows_dup     int NOT NULL DEFAULT 0,
  uploaded_by  bigint NOT NULL REFERENCES app_user(id),
  uploaded_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gstr2b_row (
  id             bigserial PRIMARY KEY,
  upload_id      bigint NOT NULL REFERENCES gstr2b_upload(id),
  dk_gstin       text NOT NULL,
  period         text NOT NULL,
  supplier_gstin text NOT NULL,
  supplier_name  text,
  doc_type       text NOT NULL CHECK (doc_type IN ('INVOICE','CREDIT_NOTE','DEBIT_NOTE')),
  doc_num        text NOT NULL,
  doc_num_norm   text NOT NULL,
  doc_date       date,
  doc_value      numeric(14,2),
  taxable        numeric(14,2),
  igst           numeric(14,2) NOT NULL DEFAULT 0,
  cgst           numeric(14,2) NOT NULL DEFAULT 0,
  sgst           numeric(14,2) NOT NULL DEFAULT 0,
  cess           numeric(14,2) NOT NULL DEFAULT 0,
  rcm            boolean NOT NULL DEFAULT false,
  itc_available  boolean NOT NULL DEFAULT true,
  itc_reason     text,
  filing_date    date,
  created_at     timestamptz NOT NULL DEFAULT now()
);
-- the document key: the same document in a later 2B (or the same file twice) is kept once
CREATE UNIQUE INDEX IF NOT EXISTS gstr2b_row_key ON gstr2b_row(dk_gstin, supplier_gstin, doc_type, doc_num_norm, doc_date);

CREATE TABLE IF NOT EXISTS gst_match (
  invoice_id         bigint PRIMARY KEY REFERENCES invoice(id),
  status             text NOT NULL CHECK (status IN ('MATCHED','AMOUNT_DIFFERS','NOT_IN_2B','ITC_NOT_AVAILABLE')),
  row_id             bigint REFERENCES gstr2b_row(id),
  diff_note          text,
  period             text,                                       -- 2B period the bill was found in
  first_checked_at   timestamptz NOT NULL DEFAULT now(),
  checked_at         timestamptz NOT NULL DEFAULT now(),
  matched_at         timestamptz,
  -- option A1 (3.56): AP's decision on a bill due and not in 2B, and Oracle's read-back of it
  hold_state         text NOT NULL DEFAULT 'NONE' CHECK (hold_state IN ('NONE','TO_DECIDE','HELD','NOT_HELD','TO_RELEASE','RELEASED')),
  hold_note          text,
  hold_by            bigint REFERENCES app_user(id),
  hold_at            timestamptz,
  held_seen_at       timestamptz,                                -- read-back found a held instalment = the GST
  release_by         bigint REFERENCES app_user(id),
  release_at         timestamptz,
  release_seen_at    timestamptz,
  paid_alert_at      timestamptz,                                -- paid in full while not in 2B: alert sent
  paid_alert_ack_by  bigint REFERENCES app_user(id),
  paid_alert_ack_at  timestamptz,
  paid_alert_note    text,
  overdue_at         timestamptz,                                -- N months not in 2B: AP / Tax task opened
  overdue_done_by    bigint REFERENCES app_user(id),
  overdue_done_at    timestamptz,
  overdue_note       text,
  supplier_told_at   timestamptz
);
CREATE INDEX IF NOT EXISTS gst_match_status ON gst_match(status, hold_state);

-- notices sent once (2B upload reminders, supplier monthly list, reconciliation mail)
CREATE TABLE IF NOT EXISTS gst_notice (
  kind     text NOT NULL,
  key      text NOT NULL,
  sent_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, key)
);

-- ---------------------------------------------------------------- settings
INSERT INTO setting(key, value, description) VALUES
 ('advance_control', '{"oldAdvanceDays": 120, "remindBeforeDays": 7, "escalateAfterDays": 30}',
  'Advances (3.50 - 3.53): oldAdvanceDays = expected invoice date of advances paid before the portal (prepayment date + days); reminders this many days before the expected invoice date, on the date, then weekly; escalation to the AP Manager after escalateAfterDays overdue'),
 ('gstr2b', '{"uploadDay": 14, "holdDaysBeforeDue": 5, "amountTolerance": 1, "notIn2bMonths": 3, "supplierReminderDay": 16}',
  'GSTR-2B (D19, 3.54 / 3.56): Tax uploads on uploadDay (daily reminder from the next day until each DK GSTIN has the month); a bill not in 2B gets the AP hold task holdDaysBeforeDue days before its Oracle due date; amounts match within amountTolerance rupees; after notIn2bMonths months a task for AP / Tax; suppliers get the monthly list on supplierReminderDay'),
 ('recon', '{"cutoffHours": 24, "mailHour": 9}',
  'Portal <-> Oracle reconciliation (ITGC A5, 3.48): a bill sent to Oracle and not imported / validated within cutoffHours is an exception; the daily exception mail goes to the AP Managers at mailHour (IST)')
ON CONFLICT (key) DO NOTHING;

-- SLA of the new My work items
UPDATE setting SET value = value || '{
   "GST_HOLD":           {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": "AP_MANAGER"},
   "GST_RELEASE":        {"days": 2, "esc1": "REPORTING_MANAGER", "esc2": "AP_MANAGER"},
   "GST_PAID_NOT_IN_2B": {"days": 1, "esc1": "AP_MANAGER",        "esc2": null},
   "GST_2B_OVERDUE":     {"days": 5, "esc1": "AP_MANAGER",        "esc2": null},
   "ADVANCE_APPLY":      {"days": 2, "esc1": "REPORTING_MANAGER", "esc2": "AP_MANAGER"},
   "ADVANCE_CLOSE":      {"days": 2, "esc1": null,                "esc2": null},
   "BUYER_FLAG":         {"days": 3, "esc1": "AP_MANAGER",        "esc2": null}
 }'::jsonb WHERE key='work_sla';

-- ---------------------------------------------------------------- change log and no hard deletes for the new tables
DO $$
DECLARE t text[]; u text; common text := '{updated_at,content,password_hash,account_enc,secret_hash,checks,oracle_log,last_seen_at,synced_at}';
BEGIN
  FOREACH t SLICE 1 IN ARRAY ARRAY[['stores_contact','ref','{}'], ['buyer_flag','ref','{}'], ['advance_application','ref','{}'], ['advance_close','ref','{}'],
                                   ['gstr2b_upload','ref','{}'], ['gst_match','invoice_id','{checked_at}']] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS row_change_log ON %I', t[1]);
    EXECUTE format('CREATE TRIGGER row_change_log AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION row_change_log(%L, %L)',
                   t[1], t[2], (common::text[] || t[3]::text[])::text);
  END LOOP;
  FOREACH u IN ARRAY ARRAY['stores_contact','buyer_flag','advance_application','advance_close','gstr2b_upload','gstr2b_row','gst_match'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS no_hard_delete ON %I', u);
    EXECUTE format('CREATE TRIGGER no_hard_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION no_hard_delete()', u);
  END LOOP;
END $$;
