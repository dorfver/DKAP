-- v39 (23-Nov): the portal submits Journal Import itself (package v2.7 submit_journal_import, Mitesh 23-Nov).
-- Journal Import request id per OU, next to gl_groups.
ALTER TABLE provision_run ADD COLUMN IF NOT EXISTS gl_requests jsonb NOT NULL DEFAULT '{}'::jsonb;
