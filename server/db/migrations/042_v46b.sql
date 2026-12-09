-- v46b (Mitesh 29-Nov 12:42 "finalized"; Decision Log 3.29).
-- 1. OPM organisations: after the GRN the lot waits for QC (lot status Awaiting_QC_approval) - new stage AWAITING_QC
--    after release, and a daily e-mail to the unit's QC address (po_contacts.qc) while a lot of a portal bill waits.
-- 2. Only the PO copy is shown as a PO attachment: setting po_attachment_supplier_categories is no longer used
--    (kept, settings are never deleted - ITGC no-hard-delete rule).
-- 3. Package v3.2: the portal no longer sends REFERENCE_1 / REFERENCE_2 (nothing to store here).
ALTER TABLE invoice DROP CONSTRAINT IF EXISTS invoice_po_stage_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_po_stage_check CHECK (po_stage IN
  ('GRN_CONFIRM','CHECKS','ORACLE_FIX','READY','AWAITING_DELIVERY','AWAITING_QC','WAITING_ORACLE','AP_TO_KEY','DONE'));

UPDATE setting SET value = value || '{"qc":{"722":"","102":"","1193":"","1499":"","1801":""}}'::jsonb
 WHERE key = 'po_contacts' AND NOT (value ? 'qc');
UPDATE setting SET value = value || '{"qcWaitStatuses":["Awaiting_QC_approval"]}'::jsonb
 WHERE key = 'po_match' AND NOT (value ? 'qcWaitStatuses');
UPDATE setting SET description = 'Not used since v46b (29-Nov): the PO page shows only the PO copy, no other Oracle attachments.'
 WHERE key = 'po_attachment_supplier_categories';

-- QC check on a bill line (lot of an OPM organisation waiting for quality)
ALTER TABLE po_check DROP CONSTRAINT IF EXISTS po_check_code_check;
ALTER TABLE po_check ADD CONSTRAINT po_check_code_check CHECK (code IN
  ('PRICE','QTY','HSN','GST_TYPE','GST_RATE','GST_AMT','TOTAL','INV_REF','GSTIN','DELIVERY','LD','GRN','QC'));
