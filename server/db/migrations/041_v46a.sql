-- v46a (Mitesh 27-Nov 19:19 "finalized"; Decision Log 3.27): PO screens as the prototype.
-- PO invoices go through the one Submit invoice page and the one bill review. The prototype's trail
-- Submitted > AP review > Released > Validated > Paid: AP "Approve" releases the bill (status RELEASED) and the
-- portal shows what AP keys on Oracle's ERS invoice; Validated = read-back matches and Oracle validated (IN_ORACLE).
ALTER TABLE invoice DROP CONSTRAINT IF EXISTS invoice_status_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_status_check CHECK (status IN
  ('DRAFT','PENDING_APPROVAL','QUERY','SUPPLIER_CONFIRM','AP_REVIEW','RELEASED','POSTING','ORACLE_ERROR','IN_ORACLE','REJECTED','CANCELLED'));

-- READY: every issue decided, AP can approve (before release); the waits after release are unchanged
ALTER TABLE invoice DROP CONSTRAINT IF EXISTS invoice_po_stage_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_po_stage_check CHECK (po_stage IN
  ('GRN_CONFIRM','CHECKS','ORACLE_FIX','READY','AWAITING_DELIVERY','WAITING_ORACLE','AP_TO_KEY','DONE'));

-- issue card (Q1): Accept / Ask with the outcome; LD handled in the LD panel
ALTER TABLE po_check ADD COLUMN IF NOT EXISTS severity text CHECK (severity IN ('HIGH','MEDIUM','LOW'));
ALTER TABLE po_check ADD COLUMN IF NOT EXISTS line_desc text;

-- AP release of a PO bill (Approve = release; comment when issues were still open)
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS po_release_note text;

-- PO attachments a supplier may see (PC39 lists the categories in use; quotation comparisons are DK internal)
INSERT INTO setting(key, value, description) VALUES
  ('po_attachment_supplier_categories', '["To Supplier"]',
   'v46a: Oracle attachment categories of a PO that the supplier sees on the Attachments tab (others are for Dorf Ketal only)')
ON CONFLICT (key) DO NOTHING;
