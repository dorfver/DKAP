-- v47e (Mitesh 07-Dec 18:29 "finalized", Decision Log 3.68)
-- ---------------------------------------------------------------- 1. GSTR-2B consolidated report
-- The Tax team downloads one consolidated GSTR-2B report for the whole entity (all Dorf Ketal GSTINs, several months; e.g.
-- "GSTR-2B Consolidated Report upto Oct-26.xlsx": one sheet, Return Period + Recipient GSTIN on every row, Invoice Key
-- "TYPE|DK GSTIN|supplier GSTIN|date|number"). The GST portal's own file (one GSTIN and month) still works.
--  * a document is kept once per doc_key (the report's Invoice Key; for the portal file the same form is built);
--    the same key again with other amounts updates the row (change_log), with the same amounts it is counted as unchanged;
--  * an amendment (B2BA / CDNA) is its own row; the document it amends gets amended_by and is no longer matched;
--  * an upload covers the GSTINs and months it names (gstins / periods) - the daily upload reminder reads those;
--  * the ISD GSTIN (ou_location.isd, or setting gstr2b.excludeGstins) gets GSTR-6A, not 2B (Decision Log 01-Nov): not on the
--    2B upload, its rows are skipped, its bills are not matched (6A upload: v48).
ALTER TABLE gstr2b_upload ALTER COLUMN dk_gstin DROP NOT NULL;
ALTER TABLE gstr2b_upload ALTER COLUMN period DROP NOT NULL;
ALTER TABLE gstr2b_upload DROP CONSTRAINT IF EXISTS gstr2b_upload_period_check;
ALTER TABLE gstr2b_upload ADD CONSTRAINT gstr2b_upload_period_check CHECK (period IS NULL OR period ~ '^\d{4}-\d{2}$');
ALTER TABLE gstr2b_upload
  ADD COLUMN IF NOT EXISTS layout        text NOT NULL DEFAULT 'GST_PORTAL' CHECK (layout IN ('GST_PORTAL','CONSOLIDATED')),
  ADD COLUMN IF NOT EXISTS gstins        text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS periods       text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS rows_updated  int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rows_amended  int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rows_skipped  int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS skip_note     text;
UPDATE gstr2b_upload SET gstins = ARRAY[dk_gstin] WHERE gstins = '{}' AND dk_gstin IS NOT NULL;
UPDATE gstr2b_upload SET periods = ARRAY[period] WHERE periods = '{}' AND period IS NOT NULL;

ALTER TABLE gstr2b_row
  ADD COLUMN IF NOT EXISTS doc_key            text,
  ADD COLUMN IF NOT EXISTS unique_id          text,
  ADD COLUMN IF NOT EXISTS table_type         text,            -- B2B, B2BA, CDN, CDNA (the portal file: its sheet)
  ADD COLUMN IF NOT EXISTS supply_type        text,            -- the report's Document Type: R, SEWP, SEWOP, DE, CBW, C, D
  ADD COLUMN IF NOT EXISTS orig_doc_num       text,
  ADD COLUMN IF NOT EXISTS orig_doc_num_norm  text,
  ADD COLUMN IF NOT EXISTS orig_doc_date      date,
  ADD COLUMN IF NOT EXISTS amended_by         bigint REFERENCES gstr2b_row(id),
  ADD COLUMN IF NOT EXISTS irn                text,
  ADD COLUMN IF NOT EXISTS ims_action         text,
  ADD COLUMN IF NOT EXISTS gen_date           date,
  ADD COLUMN IF NOT EXISTS updated_upload_id  bigint REFERENCES gstr2b_upload(id),
  ADD COLUMN IF NOT EXISTS updated_at         timestamptz,
  ADD COLUMN IF NOT EXISTS change_log         jsonb NOT NULL DEFAULT '[]';
UPDATE gstr2b_row SET doc_key = CASE doc_type WHEN 'CREDIT_NOTE' THEN 'CR' WHEN 'DEBIT_NOTE' THEN 'DR' ELSE 'INV' END
       || '|' || upper(dk_gstin) || '|' || upper(supplier_gstin) || '|' || COALESCE(to_char(doc_date, 'YYYY-MM-DD'), '') || '|' || upper(trim(doc_num))
 WHERE doc_key IS NULL;
ALTER TABLE gstr2b_row ALTER COLUMN doc_key SET NOT NULL;
-- v47's key let an amendment collide with the document it amends: the document key replaces it
DROP INDEX IF EXISTS gstr2b_row_key;
CREATE UNIQUE INDEX IF NOT EXISTS gstr2b_row_doc_key ON gstr2b_row(doc_key);
CREATE INDEX IF NOT EXISTS gstr2b_row_match ON gstr2b_row(dk_gstin, supplier_gstin, doc_type, doc_num_norm) WHERE amended_by IS NULL;
CREATE INDEX IF NOT EXISTS gstr2b_row_match_orig ON gstr2b_row(dk_gstin, supplier_gstin, doc_type, orig_doc_num_norm) WHERE amended_by IS NULL AND orig_doc_num_norm IS NOT NULL;

UPDATE setting SET value = value || '{"excludeGstins": ["27AAACD3819P3Z9"]}'::jsonb
 WHERE key = 'gstr2b' AND NOT (value ? 'excludeGstins');

-- ---------------------------------------------------------------- 5 / 6. Indexer: Save is kept on the queue item
-- Save on the Indexer screen used to make a personal "Saved, not sent" copy that the queue item did not know: reopening the item
-- started again from the reading (ticks lost) and each Save made another copy. Now the typed values, ticks and documents ticked as
-- "shown on the invoice" are kept on the item; it shows as "Saved - in progress (by ...)" and no longer as "To index".
ALTER TABLE index_item
  ADD COLUMN IF NOT EXISTS saved_data jsonb,
  ADD COLUMN IF NOT EXISTS saved_by   bigint REFERENCES app_user(id),
  ADD COLUMN IF NOT EXISTS saved_at   timestamptz;
