-- v46g (Mitesh 01-Dec 19:22 "finalized"; Decision Log 3.36)
-- point 3: agreement files up to 30 MB (invoices keep supplier_doc_max_mb)
INSERT INTO setting(key, value, description) VALUES
 ('agreement_doc_max_mb', '30', 'Largest agreement file AP Finance may upload for reading, in MB (PDF, JPG, PNG or .xlsx)')
ON CONFLICT (key) DO NOTHING;

-- point 6: state / province of a site outside India (US / Canada: the 2-letter code Oracle holds); sent to Oracle as the site STATE
ALTER TABLE supplier_site ADD COLUMN IF NOT EXISTS province text;

-- point 8: a saved invoice keeps its file (its reading, or the file itself); reminder after 30 days, removed after 60
ALTER TABLE form_draft ADD COLUMN IF NOT EXISTS reading_id   bigint REFERENCES doc_reading(id) ON DELETE SET NULL;
ALTER TABLE form_draft ADD COLUMN IF NOT EXISTS file_name    text;
ALTER TABLE form_draft ADD COLUMN IF NOT EXISTS file_mime    text;
ALTER TABLE form_draft ADD COLUMN IF NOT EXISTS file_content bytea;
ALTER TABLE form_draft ADD COLUMN IF NOT EXISTS reminded_at  timestamptz;
INSERT INTO setting(key, value, description) VALUES
 ('draft_keep', '{"remindDays":30,"removeDays":60}', 'Saved, not sent invoices: e-mail reminder after remindDays, removed after removeDays (from the last save)')
ON CONFLICT (key) DO NOTHING;

-- point 7: the portal's copy of Oracle data (lib/mirror.ts). Tables mx.<view> are created by the copy job from the views' own columns.
CREATE SCHEMA IF NOT EXISTS mx;
CREATE TABLE IF NOT EXISTS mx_state (
  grp      text NOT NULL CHECK (grp IN ('PO','SUP','DOC','REF')),
  org_id   int  NOT NULL,                      -- 0 = suppliers / reference lists (not by OU)
  full_at  timestamptz,                        -- last full load
  ok_at    timestamptz,                        -- last run that finished (full or changes)
  hw       timestamp,                          -- Oracle SYSDATE at the start of that run: the next run asks changes since hw less the look-back
  ers_id   bigint,                             -- highest ERS invoice id seen (new ERS invoices by id, not by date)
  PRIMARY KEY (grp, org_id));
CREATE TABLE IF NOT EXISTS mx_run (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,                   -- FULL / CHANGES / SKIPPED
  org_id      int  NOT NULL,
  started_at  timestamptz NOT NULL,
  seconds     numeric NOT NULL,
  rows_copied int NOT NULL DEFAULT 0,
  error       text);
CREATE INDEX IF NOT EXISTS mx_run_at ON mx_run(started_at DESC);
INSERT INTO setting(key, value, description) VALUES
 ('oracle_copy', '{"enabled":true,"minutes":15,"lookbackMinutes":5,"nightHour":1,"weeklyDay":0,"warnMinutes":10,"poMonths":24,"docMonths":12,"docDays":3}',
  'Portal copy of Oracle data: changes every minutes (look-back lookbackMinutes); first full load and the weekly re-check (weeklyDay, 0 = Sunday) at nightHour IST; Admin e-mailed when a run takes over warnMinutes; POs open or of the last poMonths, DK documents of the last docMonths (each run re-takes the last docDays)')
ON CONFLICT (key) DO NOTHING;

-- PO revisions (Decision Log 3.36 points 3, 10): a supplier bill saved while its PO is under revision (e-mail when approved again);
-- an AP bill blocked by a PO revision: since when, and the last reminder to the buyer
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_rev_wait         boolean NOT NULL DEFAULT false;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_rev_since        timestamptz;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_rev_reminded_at  timestamptz;
