-- v46 (Mitesh 27-Nov "Finalized"): PO / GRN / invoices. Decision Log D07, D13, D25, D26, 3.24, 3.25;
-- claude/DK_AP_v46_PO_GRN_Invoice_Readiness.md.
-- PO bills are created in Oracle by Pay on Receipt (ERS). The portal never loads them: it links the supplier's bill to the
-- GRN(s), checks it against the PO / GRN / ERS invoice, tells AP what to key on the ERS invoice and reads Oracle back.

-- ---------------------------------------------------------------- PO bill on the invoice record
ALTER TABLE invoice DROP CONSTRAINT IF EXISTS invoice_kind_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_kind_check CHECK (kind IN ('NONPO','LD','RECURRING','ADVANCE','PO'));
ALTER TABLE invoice DROP CONSTRAINT IF EXISTS invoice_status_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_status_check CHECK (status IN
  ('DRAFT','PENDING_APPROVAL','QUERY','SUPPLIER_CONFIRM','AP_REVIEW','POSTING','ORACLE_ERROR','IN_ORACLE','REJECTED','CANCELLED'));
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_header_id  bigint;        -- Oracle PO (V09)
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_stage      text CHECK (po_stage IN
  ('GRN_CONFIRM','CHECKS','ORACLE_FIX','AWAITING_DELIVERY','WAITING_ORACLE','AP_TO_KEY','DONE'));
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_stage_at   timestamptz;   -- when the bill entered the stage (waits and alerts)
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_terms_basis text CHECK (po_terms_basis IN ('INVOICE','RECEIPT'));
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_expected   jsonb;         -- what AP keys on the ERS invoice(s): number, received date, description
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_synced_at  timestamptz;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_alerted    jsonb NOT NULL DEFAULT '{}';  -- wait alerts already sent {stage: date}
CREATE INDEX IF NOT EXISTS invoice_po ON invoice(po_header_id) WHERE kind = 'PO';

ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS po_line_location_id bigint;   -- PO shipment the line bills
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS po_line_num  integer;
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS po_shipment_num integer;

-- ---------------------------------------------------------------- GRN links (one or more per bill line)
CREATE TABLE po_grn_link (
  id                 bigserial PRIMARY KEY,
  invoice_id         bigint NOT NULL REFERENCES invoice(id),
  line_no            integer NOT NULL,
  org_id             integer NOT NULL,
  shipment_header_id bigint NOT NULL,
  shipment_line_id   bigint NOT NULL,
  receipt_num        text NOT NULL,
  qty                numeric(16,4) NOT NULL,          -- quantity of this GRN line taken by the bill line
  method             text NOT NULL CHECK (method IN ('AUTO','SUPPLIER','AP')),
  score              integer,
  candidates         jsonb NOT NULL DEFAULT '[]',     -- what was shown (top three), for the audit
  active             boolean NOT NULL DEFAULT true,
  linked_by          bigint REFERENCES app_user(id),
  linked_at          timestamptz NOT NULL DEFAULT now(),
  unlinked_by        bigint REFERENCES app_user(id),
  unlinked_at        timestamptz,
  unlink_reason      text
);
CREATE INDEX po_grn_link_inv ON po_grn_link(invoice_id) WHERE active;
CREATE INDEX po_grn_link_sl ON po_grn_link(shipment_line_id) WHERE active;

-- ---------------------------------------------------------------- ERS invoice links (D07: one-to-many, INVOICE_ID unique)
CREATE TABLE po_ers_link (
  id                 bigserial PRIMARY KEY,
  invoice_id         bigint NOT NULL REFERENCES invoice(id),
  org_id             integer NOT NULL,
  ers_invoice_id     bigint NOT NULL,
  ers_num_original   text NOT NULL,                   -- ERS-<GRN>-<seq> at link time (GST stays under it, TC-3.5)
  shipment_header_id bigint,
  receipt_num        text,
  suffix             text,                            -- A, B ... when one bill has several ERS invoices
  amount             numeric(16,2),
  current            jsonb NOT NULL DEFAULT '{}',     -- last read: number, received date, description, status, holds, paid
  diffs              jsonb NOT NULL DEFAULT '[]',     -- what differs from what AP had to key
  active             boolean NOT NULL DEFAULT true,
  linked_at          timestamptz NOT NULL DEFAULT now(),
  synced_at          timestamptz
);
CREATE UNIQUE INDEX po_ers_link_one ON po_ers_link(ers_invoice_id) WHERE active;
CREATE INDEX po_ers_link_inv ON po_ers_link(invoice_id) WHERE active;

-- ---------------------------------------------------------------- PO / GRN checks with AP's decision
CREATE TABLE po_check (
  id            bigserial PRIMARY KEY,
  invoice_id    bigint NOT NULL REFERENCES invoice(id),
  code          text NOT NULL CHECK (code IN ('PRICE','QTY','HSN','GST_TYPE','GST_RATE','GST_AMT','TOTAL','INV_REF','GSTIN','DELIVERY','LD')),
  line_no       integer NOT NULL DEFAULT 0,          -- 0 = whole bill
  result        text NOT NULL CHECK (result IN ('PASS','WARN','FAIL','INFO')),
  expected      text,
  actual        text,
  message       text NOT NULL,
  amount        numeric(16,2),                       -- difference / proposed debit note or adjustment
  decision      text CHECK (decision IN ('ACCEPT','DEBIT_NOTE','ADJUSTMENT','ORACLE_WRONG','SUPPLIER_WRONG')),
  team          text CHECK (team IN ('BUYER','STORES','TAX')),
  decision_note text,
  decided_by    bigint REFERENCES app_user(id),
  decided_at    timestamptz,
  active        boolean NOT NULL DEFAULT true,       -- false once a re-check replaced it
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX po_check_inv ON po_check(invoice_id) WHERE active;

-- ---------------------------------------------------------------- "Oracle wrong": a fix by Buyer / Stores / Tax (e-mail only, 3.24 Q4)
CREATE TABLE po_fix_task (
  id           bigserial PRIMARY KEY,
  invoice_id   bigint NOT NULL REFERENCES invoice(id),
  check_code   text NOT NULL,
  line_no      integer NOT NULL DEFAULT 0,
  team         text NOT NULL CHECK (team IN ('BUYER','STORES','TAX')),
  email        text,                                 -- who was told
  what         text NOT NULL,                        -- what to correct in Oracle
  status       text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED','CANCELLED')),
  opened_by    bigint REFERENCES app_user(id),
  opened_at    timestamptz NOT NULL DEFAULT now(),
  reminded_at  timestamptz,
  reminders    integer NOT NULL DEFAULT 0,
  closed_at    timestamptz,
  closed_note  text
);
CREATE INDEX po_fix_open ON po_fix_task(invoice_id) WHERE status = 'OPEN';

-- ---------------------------------------------------------------- PO copy (3.25): printed by the portal's own Oracle procedure
CREATE TABLE po_copy (
  id            bigserial PRIMARY KEY,
  ref           text UNIQUE NOT NULL DEFAULT next_ref('DC'),
  org_id        integer NOT NULL,
  po_header_id  bigint NOT NULL,
  po_number     text NOT NULL,
  revision_num  integer NOT NULL DEFAULT 0,
  vendor_id     bigint,
  program       text,
  request_id    bigint,
  status        text NOT NULL DEFAULT 'TO_PRINT' CHECK (status IN ('TO_PRINT','REQUESTED','DONE','FAILED')),
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text,
  file_name     text,
  content       bytea,
  size_bytes    integer,
  sha256        text,
  emailed_at    timestamptz,
  emailed_to    text,
  reason        text NOT NULL DEFAULT 'APPROVED' CHECK (reason IN ('APPROVED','ACTIVATION','ON_DEMAND')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  done_at       timestamptz,
  UNIQUE (po_header_id, revision_num)
);
CREATE INDEX po_copy_open ON po_copy(status) WHERE status IN ('TO_PRINT','REQUESTED');
ALTER TABLE supplier_case ADD COLUMN IF NOT EXISTS po_backfill_at timestamptz;   -- one-time print of open POs at activation

-- ---------------------------------------------------------------- settings (maker-checker in Masters › Settings)
INSERT INTO setting(key, value, description) VALUES
 ('po_match', '{"autoScore":80,"lead":20,"shortQtyPct":0.5,"gstTolerance":1,"dateWindowDays":60,"unclaimedDays":15,"deliveryAlertDays":5,"oracleAlertDays":2,"fixReminderDays":2,"receiptTermsWords":["RECEIPT","GRN"]}',
  'PO bills (D07, D26, 3.24): auto-link score and lead, minor short quantity %, GST tolerance ₹, GRN date window, days before an ERS invoice counts as not claimed, wait alerts, reminder days for Oracle fixes, words in a payment term that mean "from receipt of goods"'),
 ('po_contacts', '{"stores":{"722":"","102":"","1193":"","1499":"","1801":""},"tax":"","buyerFallback":""}',
  'Who is e-mailed when Oracle must be corrected for a PO bill (3.24 Q4): Stores e-mail per OU, Tax e-mail; the PO buyer is read from Oracle, buyerFallback when Oracle has no e-mail'),
 ('po_copy', '{"enabled":true,"intervalMinutes":15,"maxAttempts":3,"emailSupplier":true,"attachPdf":true}',
  'PO copy for suppliers (3.25): portal prints every approved / revised PO of a portal supplier through its own Oracle procedure and e-mails it with the PDF'),
 ('portal_go_live', '""', 'Go-live date (YYYY-MM-DD): ERS invoices dated before it are never claimed on the portal (3.24 Q6)')
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------- audit trail and no deletes (v45 A2 / A4) on the new tables
DO $$
DECLARE t text[]; u text; common text := '{updated_at,content,password_hash,account_enc,secret_hash,checks,oracle_log,last_seen_at,synced_at}';
BEGIN
  FOREACH t SLICE 1 IN ARRAY ARRAY[['po_grn_link','invoice_id','{candidates}'], ['po_ers_link','invoice_id','{current}'], ['po_check','invoice_id','{}'],
                                   ['po_fix_task','invoice_id','{reminded_at,reminders}'], ['po_copy','ref','{content}']] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS row_change_log ON %I', t[1]);
    EXECUTE format('CREATE TRIGGER row_change_log AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION row_change_log(%L, %L)',
                   t[1], t[2], (common::text[] || t[3]::text[])::text);
  END LOOP;
  FOREACH u IN ARRAY ARRAY['po_grn_link','po_ers_link','po_check','po_fix_task','po_copy'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS no_hard_delete ON %I', u);
    EXECUTE format('CREATE TRIGGER no_hard_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION no_hard_delete()', u);
  END LOOP;
END $$;
