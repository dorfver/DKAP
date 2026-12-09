-- v46e (Mitesh 30-Nov 22:43 "Finalized"; Decision Log 3.33)
-- Point 4: a wrong requester / 1st approver chosen by the supplier.
--   4.1 the approver returns the bill to AP ("Not mine"): status ROUTING_FIX, counted per supplier (wrong_requester)
--   4.3 3rd time in 90 days: AP may return the bill to the supplier; MSME suppliers never, unless flagged "Return like non-MSME"
ALTER TABLE invoice DROP CONSTRAINT IF EXISTS invoice_status_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_status_check CHECK (status IN
  ('DRAFT','PENDING_APPROVAL','QUERY','SUPPLIER_CONFIRM','AP_REVIEW','RELEASED','POSTING','ORACLE_ERROR','IN_ORACLE','REJECTED','CANCELLED','ROUTING_FIX'));
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS routing_fix jsonb;

CREATE TABLE IF NOT EXISTS wrong_requester (
  id                serial PRIMARY KEY,
  case_id           bigint NOT NULL REFERENCES supplier_case(id),
  invoice_id        bigint NOT NULL REFERENCES invoice(id),
  named_user_id     bigint,                 -- the person the supplier named (who said "not mine")
  returned_by       bigint NOT NULL,
  reason            text NOT NULL,
  suggested_user_id bigint,
  outcome           text CHECK (outcome IN ('FIXED','RETURNED')),
  outcome_by        bigint,
  outcome_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wrong_requester_case ON wrong_requester(case_id, created_at);

-- MSME suppliers are never returned to the supplier, unless they carry this flag (maker-checker master)
CREATE TABLE IF NOT EXISTS supplier_return_flag (
  id              serial PRIMARY KEY,
  supplier_number text NOT NULL,
  supplier_name   text,
  note            text,
  status          text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS supplier_return_flag_uk ON supplier_return_flag(supplier_number) WHERE status = 'ACTIVE';

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['wrong_requester','supplier_return_flag'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS no_hard_delete ON %I', t);
    EXECUTE format('CREATE TRIGGER no_hard_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION no_hard_delete()', t);
    IF to_regproc('row_change_log') IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS row_change_log ON %I', t);
      EXECUTE format($f$CREATE TRIGGER row_change_log AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION row_change_log('id', '{updated_at}')$f$, t);
    END IF;
  END LOOP;
END $$;

INSERT INTO setting(key, value, description) VALUES
 ('wrong_requester', '{"warnAt":2,"returnAt":3,"days":90}',
  'Wrong requester chosen by the supplier (3.33): within "days", the "warnAt"-th time the supplier gets a warning e-mail; from the "returnAt"-th time AP may return the bill to the supplier (MSME suppliers only when flagged "Return like non-MSME")')
ON CONFLICT (key) DO NOTHING;

-- Point 18 (Mitesh 30-Nov): batch send to Oracle - every 15 minutes per OU one interface group, one Payables
-- Open Interface Import and one Invoice Validation (package v3.4); "Send now" for urgent bills; credit and debit
-- notes in the batch; advances one by one.
CREATE TABLE IF NOT EXISTS oracle_batch (
  id           serial PRIMARY KEY,
  org_id       int NOT NULL,
  group_id     text NOT NULL UNIQUE,
  status       text NOT NULL DEFAULT 'LOADING' CHECK (status IN ('LOADING','IMPORTING','VALIDATING','DONE','ERROR')),
  invoices     int NOT NULL DEFAULT 0,
  loaded       int NOT NULL DEFAULT 0,
  failed       int NOT NULL DEFAULT 0,
  import_req   bigint,
  validate_req bigint,
  message      text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS batch_id int REFERENCES oracle_batch(id);
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS queued_at timestamptz;
DO $$ BEGIN
  EXECUTE 'DROP TRIGGER IF EXISTS no_hard_delete ON oracle_batch';
  EXECUTE 'CREATE TRIGGER no_hard_delete BEFORE DELETE ON oracle_batch FOR EACH ROW EXECUTE FUNCTION no_hard_delete()';
END $$;
INSERT INTO setting(key, value, description) VALUES
 ('oracle_batch', '{"enabled":true,"minutes":15}',
  'Batch send to Oracle (3.33 / point 18): bills sent by AP wait for the next batch (every "minutes" per OU: one interface group, one import, one validation). "Send now" and advances go at once. enabled false = every bill at once as before')
ON CONFLICT (key) DO NOTHING;
