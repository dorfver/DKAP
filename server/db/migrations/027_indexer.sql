-- 027_indexer.sql  v42: Indexer queue for invoices that arrive by e-mail or as scans (prototype "Indexer queue", D30; R4 / R7 of the AI reading brief).
-- An indexer uploads the file, the portal reads it, the indexer confirms the fields against the image and links the supplier.
-- Portal suppliers: a bill is created for them (same checks and approval route as a supplier submission).
-- Suppliers not in the portal (imports, R7): the confirmed fields are kept for AP; booked in Oracle outside the portal until v44.
INSERT INTO role VALUES ('INDEXER', 'Indexer', 'Confirms the fields of e-mailed and scanned invoices; cannot approve, release or change supplier master data') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS index_item (
  id            bigserial PRIMARY KEY,
  ref           text UNIQUE NOT NULL,                   -- EMI-0000001
  reading_id    bigint NOT NULL REFERENCES doc_reading(id),
  source        text NOT NULL DEFAULT 'EMAIL' CHECK (source IN ('EMAIL','SCAN','UPLOAD')),
  mail_from     text, mail_subject text, mail_box text,
  org_id        bigint,                                 -- default OU (mailbox / DK GSTIN read)
  status        text NOT NULL DEFAULT 'READING' CHECK (status IN ('READING','TO_INDEX','SENT','NOT_IN_PORTAL','REJECTED')),
  why           text,
  case_id       bigint REFERENCES supplier_case(id),
  fields        jsonb NOT NULL DEFAULT '{}',            -- confirmed values (R4 / R7)
  invoice_id    bigint REFERENCES invoice(id),
  note          text,
  skipped_until timestamptz,
  created_by    bigint NOT NULL REFERENCES app_user(id),
  indexed_by    bigint REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  indexed_at    timestamptz
);
CREATE SEQUENCE IF NOT EXISTS index_item_seq;
CREATE INDEX IF NOT EXISTS index_item_status ON index_item(status, created_at);

ALTER TABLE invoice ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'PORTAL';
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS index_item_id bigint REFERENCES index_item(id);
