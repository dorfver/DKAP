-- 031 (v43, 24-Nov-2026): agreements & rate contracts as in the prototype (contracts / contractDetail, D31, D35; coverage s.4 A1-A9).
-- An agreement is read from its file by AI (doc_reading purpose AGREEMENT), confirmed by an AP Finance user (maker) and approved by a
-- second AP Finance user (checker) before it is used. An amendment / addendum is a new version; the old version is kept (SUPERSEDED).
-- Contract reference is not held in Oracle (decision 10a): Oracle history is matched by supplier + OU + invoice date in the period.

ALTER TABLE agreement DROP CONSTRAINT IF EXISTS agreement_status_check;
ALTER TABLE agreement ADD CONSTRAINT agreement_status_check
  CHECK (status IN ('DRAFT','PENDING_APPROVAL','ACTIVE','SUPERSEDED','ENDED','REJECTED'));
ALTER TABLE agreement ALTER COLUMN valid_to DROP NOT NULL;                       -- open-ended agreements (Travel Plus: "in perpetuity")
ALTER TABLE agreement DROP CONSTRAINT IF EXISTS agreement_supplier_number_org_id_agreement_no_key;

ALTER TABLE agreement ADD COLUMN IF NOT EXISTS version_no         integer NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX IF NOT EXISTS agreement_no_version ON agreement(supplier_number, org_id, agreement_no, version_no);
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS previous_id        integer REFERENCES agreement(id);   -- version it replaces
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS reading_id         bigint REFERENCES doc_reading(id);  -- the file and what AI read
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS document_kind      text;      -- Agreement, Addendum, Extension letter, MOU, Rate contract ...
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS parent_ref         text;      -- agreement an addendum changes (number / date as written)
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS executed_on        date;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS open_ended         boolean NOT NULL DEFAULT false;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS billing_frequency  text;      -- Monthly, Per transaction, Per order, Quarterly, One-time
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS rate_currency      text NOT NULL DEFAULT 'INR';
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS billing_currency   text NOT NULL DEFAULT 'INR';
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS exchange_rate_rule text;      -- decision 10c: else the rate on the invoice
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS gst_treatment      text;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS payment_terms      text;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS payment_terms_days integer;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS minimum_billing    text;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS lock_in            text;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS renewal_notice     text;      -- prototype "Renewal alert"
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS renewal_alert_days integer NOT NULL DEFAULT 90;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS termination_notice text;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS ld_clause          text;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS security_deposit   text;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS owner_name         text;      -- DK owner of the agreement (prototype "Owner")
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS gl_account         text;      -- the agreement's own account (provision of months not received, G8)
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS documents_with_bill jsonb NOT NULL DEFAULT '[]';
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS billing_rules      jsonb NOT NULL DEFAULT '[]';
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS reading_warnings   jsonb NOT NULL DEFAULT '[]';
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS created_by         bigint REFERENCES app_user(id);
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS created_at         timestamptz NOT NULL DEFAULT now();
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS confirmed_by       bigint REFERENCES app_user(id);
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS confirmed_at       timestamptz;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS approved_by        bigint REFERENCES app_user(id);
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS approved_at        timestamptz;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS review_note        text;      -- checker's reason when sent back

-- agreed charges (service agreements, period contracts): one row per charge, with its own validity (Indev addendum 4: from 1-Aug-25)
CREATE TABLE IF NOT EXISTS agreement_charge (
  id            serial PRIMARY KEY,
  agreement_id  integer NOT NULL REFERENCES agreement(id) ON DELETE CASCADE,
  seq           integer NOT NULL DEFAULT 1,
  charge        text NOT NULL,
  basis         text,                       -- per KL per month, per ticket, per day ...
  fee           numeric(16,4),              -- fixed amount per basis unit
  pct           numeric(8,4),               -- percentage (service charge 10%)
  at_actual     boolean NOT NULL DEFAULT false,
  rate_text     text,                       -- when the rate is not a plain number
  quantity      numeric(16,4),              -- fixed quantity (1,533.105 KL; 3,400 pallet positions)
  quantity_uom  text,
  currency      text NOT NULL DEFAULT 'INR',
  valid_from    date,
  valid_to      date,
  hsn_sac       text,
  gst_rate      numeric(6,3),
  remarks       text
);
CREATE INDEX IF NOT EXISTS agreement_charge_ag ON agreement_charge(agreement_id, seq);

-- rate card rows (rate contracts, lanes): richer than v18
ALTER TABLE agreement_rate ADD COLUMN IF NOT EXISTS make         text;
ALTER TABLE agreement_rate ADD COLUMN IF NOT EXISTS from_place   text;
ALTER TABLE agreement_rate ADD COLUMN IF NOT EXISTS to_place     text;
ALTER TABLE agreement_rate ADD COLUMN IF NOT EXISTS vehicle_type text;
ALTER TABLE agreement_rate ADD COLUMN IF NOT EXISTS currency     text NOT NULL DEFAULT 'INR';
ALTER TABLE agreement_rate ADD COLUMN IF NOT EXISTS gst_rate     numeric(6,3);
ALTER TABLE agreement_rate ADD COLUMN IF NOT EXISTS remarks      text;
ALTER TABLE agreement_rate ADD COLUMN IF NOT EXISTS source       text;      -- "Sheet!row" or page
CREATE INDEX IF NOT EXISTS agreement_rate_ag ON agreement_rate(agreement_id);

INSERT INTO setting(key, value, description) VALUES
 ('agreement_chase_day', '15', 'Day of the next month after which a monthly bill not received is chased with the supplier (prototype: 15th)'),
 ('agreement_rate_tolerance_pct', '0.1', 'Agreement check: billed amount may differ from the agreed amount by this % (prototype 0.1%) before it is a mismatch')
ON CONFLICT (key) DO NOTHING;
