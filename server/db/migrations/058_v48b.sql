-- v48b (Decision Log 4.11 / 4.12, Mitesh 11-Dec-2026 20:55 Document2 + 20:58 "all agree from A to E"):
-- Customs master of import Bills of Entry (BOE) and export Shipping Bills (SB), read from the ICEGATE PDF copies.
--  - intake: ICEGATE mails in the portal mailbox (From noreply@icegate.gov.in, subject "... copy of BoE / SB ...") go to the customs
--    reader, not to the Indexer; a one-time Admin job reads a backlog folder of the same mailbox; Admin may also upload PDFs.
--  - reader: separate container (customs-reader); the portal keeps the file, the result and the copy history.
--  - final copy (BOE OOC / SB Let Export) is used before the first copy; every file is kept.
--  - logistics bills are linked to BOE / SB by any reference on them (BOE / SB no, DK invoice no, BL / AWB, container) - checks A-E.
-- Nothing is written to Oracle.

-- one row per document (BOE or SB), the copy in use
CREATE TABLE IF NOT EXISTS customs_doc (
  id            bigserial PRIMARY KEY,
  doc_type      text NOT NULL CHECK (doc_type IN ('BOE','SB')),
  doc_key       text NOT NULL UNIQUE,                 -- BOE/port/no/date or SB/port/no/date
  port_code     text,
  doc_no        text NOT NULL,
  doc_date      date,
  copy          text NOT NULL CHECK (copy IN ('FINAL','FIRST','OTHER')),   -- BOE OOC / SB LEO = FINAL
  be_type       text,                                 -- BOE: H / X / W / Z / M
  mode          text,                                 -- SEA / AIR / LAND / SEZ ...
  is_dkcil      boolean NOT NULL DEFAULT false,        -- importer / exporter GSTIN has a DKCIL PAN (setting customs_master.ourPans)
  gstin         text,
  iec           text,
  party_name    text,                                 -- importer (BOE) / exporter (SB)
  counterparty  text,                                 -- overseas supplier (BOE) / buyer (SB)
  cb_code       text,
  cb_name       text,
  igm_no        text,
  igm_date      date,
  mawb_no       text,                                 -- BOE sea: master BL; air: master AWB; SB: MAWB (air)
  mawb_date     date,
  hawb_no       text,                                 -- BOE sea: house BL; air: house AWB; SB: HAWB (air)
  hawb_date     date,
  container_nos text,
  invoice_nos   text,
  n_containers  integer,
  amounts       jsonb NOT NULL DEFAULT '{}',          -- BOE: assessable value, BCD, SWS, IGST, total duty, licence debit duty; SB: FOB, drawback, RoDTEP ...
  leo_ooc_date  date,                                 -- BOE OOC date / SB LEO date
  check_result  text,                                 -- 'OK' or what the reader could not reconcile
  data          jsonb NOT NULL,                       -- everything the reader returned (items, licences, invoices, containers ...)
  file_id       bigint,                               -- customs_file in use
  reader        text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customs_doc_no_ix ON customs_doc (doc_type, doc_no);
CREATE INDEX IF NOT EXISTS customs_doc_date_ix ON customs_doc (doc_date DESC);

-- every PDF received (mail, backlog folder, upload): kept, never read twice (sha256)
CREATE TABLE IF NOT EXISTS customs_file (
  id            bigserial PRIMARY KEY,
  sha256        text NOT NULL UNIQUE,
  file_name     text NOT NULL,
  size_bytes    integer NOT NULL,
  content       bytea NOT NULL,
  source        text NOT NULL CHECK (source IN ('EMAIL','BACKLOG','UPLOAD')),
  mail_from     text,
  mail_subject  text,
  mail_id       text,
  received_at   timestamptz,
  status        text NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','READ','NOT_READABLE')),
  error         text,
  doc_id        bigint REFERENCES customs_doc(id),
  copy          text,
  used          boolean NOT NULL DEFAULT false,        -- the copy the document row shows
  tries         integer NOT NULL DEFAULT 0,
  uploaded_by   bigint REFERENCES app_user(id),
  read_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customs_file_status_ix ON customs_file (status) WHERE status <> 'READ';
CREATE INDEX IF NOT EXISTS customs_file_doc_ix ON customs_file (doc_id);
ALTER TABLE customs_doc ADD CONSTRAINT customs_doc_file_fk FOREIGN KEY (file_id) REFERENCES customs_file(id);

-- look-up index: every number a bill may quote (normalised: upper case, letters and digits only)
CREATE TABLE IF NOT EXISTS customs_ref (
  doc_id     bigint NOT NULL REFERENCES customs_doc(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('DOC_NO','BL','AWB','CONTAINER','INVOICE')),
  value      text NOT NULL,                           -- as printed
  norm       text NOT NULL,                           -- A-Z 0-9 only
  PRIMARY KEY (doc_id, kind, norm)
);
CREATE INDEX IF NOT EXISTS customs_ref_norm_ix ON customs_ref (norm);

-- a logistics bill linked to the BOE / SB its references point to (refreshed when the bill is opened by AP and when new copies arrive)
CREATE TABLE IF NOT EXISTS invoice_customs_link (
  invoice_id  bigint NOT NULL REFERENCES invoice(id) ON DELETE CASCADE,
  line_no     integer NOT NULL,
  doc_id      bigint NOT NULL REFERENCES customs_doc(id),
  ref_kind    text NOT NULL,                          -- which reference on the bill found it (BOE / SB / BL / AWB / CONTAINER / DK_INVOICE)
  ref_value   text NOT NULL,
  charge_key  text NOT NULL,                          -- expense type of the bill's matrix row, else the line's SAC / HSN (check D)
  linked_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (invoice_id, line_no, doc_id, ref_kind, ref_value)
);
CREATE INDEX IF NOT EXISTS invoice_customs_link_doc_ix ON invoice_customs_link (doc_id, charge_key);

-- one-time backlog job: the Admin starts reading a folder of the portal mailbox (Decision Log 4.12, 21:32)
CREATE TABLE IF NOT EXISTS customs_backlog_run (
  id           bigserial PRIMARY KEY,
  folder       text NOT NULL,
  started_by   bigint REFERENCES app_user(id),
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  next_link    text,                                  -- Graph paging link: the job goes on where it stopped
  mails        integer NOT NULL DEFAULT 0,
  files        integer NOT NULL DEFAULT 0,
  new_files    integer NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','DONE','FAILED','STOPPED')),
  error        text
);

-- the mail of the intake log can now be a customs mail
ALTER TABLE mail_intake DROP CONSTRAINT IF EXISTS mail_intake_status_check;
ALTER TABLE mail_intake ADD CONSTRAINT mail_intake_status_check CHECK (status IN ('DONE','NOT_INVOICE','FAILED','CUSTOMS'));

-- kept (no hard delete) and changes logged like the other tables
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['customs_doc','customs_file','customs_backlog_run'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS no_hard_delete ON %I', t);
    EXECUTE format('CREATE TRIGGER no_hard_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION no_hard_delete()', t);
  END LOOP;
  IF to_regproc('row_change_log') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS row_change_log ON customs_doc';
    EXECUTE $f$CREATE TRIGGER row_change_log AFTER INSERT OR UPDATE OR DELETE ON customs_doc FOR EACH ROW EXECUTE FUNCTION row_change_log('id', '{data,updated_at}')$f$;
    EXECUTE 'DROP TRIGGER IF EXISTS row_change_log ON customs_backlog_run';
    EXECUTE $f$CREATE TRIGGER row_change_log AFTER INSERT OR UPDATE OR DELETE ON customs_backlog_run FOR EACH ROW EXECUTE FUNCTION row_change_log('id', '{next_link,mails,files,new_files}')$f$;
  END IF;
END $$;

INSERT INTO setting(key, value, description) VALUES
 ('customs_master',
  '{"enabled": true, "senders": ["noreply@icegate.gov.in"], "subjects": ["first copy of boe", "ooc copy of boe", "first copy of sb", "leo copy of sb"], "processedFolder": "Customs processed", "backlogFolder": "ICEGATE backlog", "ourPans": ["AAACD3819P"], "readEveryMinutes": 1, "maxTries": 3}'::jsonb,
  'Customs master (Decision Log 4.12): ICEGATE mails (from one of senders, subject containing one of subjects - spaces and case ignored) in the invoice mailbox go to the customs reader, then to processedFolder. backlogFolder = folder of the same mailbox the Admin reads once. ourPans = PANs counted as Dorf Ketal (check B). Reader address: CUSTOMS_READER_URL on the server.'),
 ('customs_unit_ports', '{}'::jsonb,
  'Customs master check E (Decision Log 4.12): ports each Dorf Ketal unit uses, e.g. {"722": ["INNSA1","INBOM4"], "1801": ["INAJM6","INMUN1"]} (key = Oracle org id). Empty = the port is not checked, only the dates.')
ON CONFLICT (key) DO NOTHING;
