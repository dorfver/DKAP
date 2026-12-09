-- v46i (Decision Log 3.40-3.42, Mitesh 02-Dec-2026)

-- 3.42 pt 4: AI reading retried after a network error (3 times over about 10 minutes)
ALTER TABLE doc_reading ADD COLUMN IF NOT EXISTS retries     integer NOT NULL DEFAULT 0;
ALTER TABLE doc_reading ADD COLUMN IF NOT EXISTS next_try_at timestamptz;

-- 3.42 pt 4 / 3.41 pt 5: Dorf Ketal location found from the bill-to address (PIN code, town) - filled from Oracle V49 nightly
ALTER TABLE ou_location ADD COLUMN IF NOT EXISTS postal_code text;
ALTER TABLE ou_location ADD COLUMN IF NOT EXISTS town        text;
ALTER TABLE ou_location ADD COLUMN IF NOT EXISTS address     text;

-- 3.42 pt 8: lane of a transport bill line (Dorf Ketal only: Indexer / AP), compared with the agreement's rate card
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS lane_from    text;
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS lane_to      text;
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS vehicle_type text;
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS carrier      text;
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS hazardous    boolean;
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS trips        numeric(10,2);

-- 3.41 pt 3: UAT allow-list - mail to an address not on the list is kept as BLOCKED, not sent
ALTER TABLE mail_outbox DROP CONSTRAINT IF EXISTS mail_outbox_status_check;
ALTER TABLE mail_outbox ADD CONSTRAINT mail_outbox_status_check CHECK (status IN ('QUEUED','SENT','FAILED','LOGGED','BLOCKED'));
INSERT INTO setting(key, value, description) VALUES
 ('mail_allow_to', '[]'::jsonb,
  'UAT / TEST only (ignored when APP_ENV=prod): the only e-mail addresses the portal really sends to - Mitesh''s list of employees (Decision Log 3.41). Any other address is kept in the mail log as BLOCKED. Empty list = nothing is sent.')
ON CONFLICT (key) DO NOTHING;

-- 3.41 pt 4-6: e-mail intake (D30) from the invoice mailbox through Microsoft Graph
INSERT INTO setting(key, value, description) VALUES
 ('mail_intake', '{"enabled":false,"everyMinutes":5,"processedFolder":"Processed","notInvoiceFolder":"Not an invoice","maxPerRun":25,"secretExpires":"2027-05-31"}'::jsonb,
  'E-mail intake (D30, Decision Log 3.41): reads new mails of the mailbox in INTAKE_MAILBOX through Microsoft Graph every everyMinutes; each PDF / image attachment becomes an item in the Indexer queue. Mails are moved to processedFolder or notInvoiceFolder. secretExpires = expiry of the Graph client secret (Admin is warned 30 days before).')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS mail_intake (
  id           bigserial PRIMARY KEY,
  mailbox      text NOT NULL,
  message_id   text NOT NULL,              -- Graph immutable id / internet message id: a mail is never read twice
  received_at  timestamptz,
  mail_from    text,
  subject      text,
  attachments  integer NOT NULL DEFAULT 0,
  items        integer NOT NULL DEFAULT 0, -- Indexer items created
  status       text NOT NULL CHECK (status IN ('DONE','NOT_INVOICE','FAILED')),
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mailbox, message_id)
);
CREATE TABLE IF NOT EXISTS mail_intake_run (
  id          bigserial PRIMARY KEY,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  mails       integer NOT NULL DEFAULT 0,
  items       integer NOT NULL DEFAULT 0,
  status      text NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','OK','FAILED')),
  error       text
);

-- intake records are kept (no hard delete) and changes are logged like the other v46 tables
DO $$ BEGIN
  EXECUTE 'DROP TRIGGER IF EXISTS no_hard_delete ON mail_intake';
  EXECUTE 'CREATE TRIGGER no_hard_delete BEFORE DELETE ON mail_intake FOR EACH ROW EXECUTE FUNCTION no_hard_delete()';
  IF to_regproc('row_change_log') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS row_change_log ON mail_intake';
    EXECUTE $f$CREATE TRIGGER row_change_log AFTER INSERT OR UPDATE OR DELETE ON mail_intake FOR EACH ROW EXECUTE FUNCTION row_change_log('id', '{}')$f$;
  END IF;
END $$;

-- items created by the e-mail intake have no portal user as creator (shown as "E-mail intake")
ALTER TABLE index_item ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE index_item ADD COLUMN IF NOT EXISTS intake_id bigint REFERENCES mail_intake(id);

-- 3.42 pt 7: Retry of a rejected supplier site loads the corrected site again (package v3.5 reload_sites)
ALTER TABLE supplier_case ADD COLUMN IF NOT EXISTS site_reload boolean NOT NULL DEFAULT false;
