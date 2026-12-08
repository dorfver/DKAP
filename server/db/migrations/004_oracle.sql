-- Release 2 part 1: read-back from Oracle EBS through the XXDK_AP_PORTAL_* views (TSD s.7).
-- The portal only READS Oracle here. Copies are kept so screens never wait on Oracle.

-- One row per job run: what ran, when, how many rows, and the error if it failed.
CREATE TABLE ora_sync_run (
  id           bigserial PRIMARY KEY,
  job          text NOT NULL,                 -- LOV | STATUS
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       text NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','OK','FAILED')),
  rows_read    int NOT NULL DEFAULT 0,
  detail       jsonb NOT NULL DEFAULT '{}',
  error        text,
  started_by   bigint REFERENCES app_user(id)  -- NULL = scheduler
);
CREATE INDEX ora_sync_run_job ON ora_sync_run(job, started_at DESC);

-- Where each incremental read stopped (Oracle LAST_UPDATE_DATE of the newest row seen).
CREATE TABLE ora_sync_state (
  key          text PRIMARY KEY,
  watermark    timestamptz NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- V01 invoice status
CREATE TABLE ora_invoice (
  invoice_id          bigint PRIMARY KEY,
  org_id              int NOT NULL,
  invoice_num         text NOT NULL,
  invoice_date        date,
  invoice_type        text,
  vendor_id           bigint,
  vendor_site_id      bigint,
  source              text,
  currency            text,
  invoice_amount      numeric,
  amount_paid         numeric,
  amount_remaining    numeric,
  first_due_date      date,
  validation_status   text,
  payment_status_flag text,
  schedule_hold_flag  text,
  cancelled_date      date,
  gl_date             date,
  ora_created         timestamptz,
  ora_updated         timestamptz,
  synced_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ora_invoice_vendor ON ora_invoice(vendor_id, invoice_date DESC);
CREATE INDEX ora_invoice_num ON ora_invoice(org_id, invoice_num);

-- V02 holds
CREATE TABLE ora_hold (
  hold_id             bigint PRIMARY KEY,
  invoice_id          bigint NOT NULL,
  org_id              int NOT NULL,
  hold_code           text,
  hold_reason         text,
  hold_date           date,
  release_code        text,
  release_reason      text,
  status_flag         text,
  ora_updated         timestamptz,
  synced_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ora_hold_invoice ON ora_hold(invoice_id);

-- V03 payments, with the UTR from V04 (only the UTR is shown, Decision Log 2.45-2.47)
CREATE TABLE ora_payment (
  invoice_payment_id  bigint PRIMARY KEY,
  invoice_id          bigint NOT NULL,
  org_id              int NOT NULL,
  amount_paid         numeric,
  check_id            bigint NOT NULL,
  check_number        text,
  payment_voucher     text,
  check_date          date,
  payment_method      text,
  status              text,
  void_date           date,
  reversal_flag       text,
  utr                 text,
  bank_value_date     date,
  synced_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ora_payment_invoice ON ora_payment(invoice_id);
CREATE INDEX ora_payment_check ON ora_payment(check_id);

INSERT INTO setting(key, value, description) VALUES
  ('oracle_status_minutes', '30', 'Minutes between reads of invoice, hold, payment and UTR status from Oracle (TSD s.7)'),
  ('oracle_lov_hour', '2', 'Hour of the night (0-23, server time) when the lists of values are refreshed from Oracle'),
  ('oracle_first_load_days', '90', 'Days of history read from Oracle the first time the status read runs')
ON CONFLICT (key) DO NOTHING;
