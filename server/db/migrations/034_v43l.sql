-- v43l (Mitesh review of the Wowtruck bills, Document1 25-Nov)
-- 17: Direct Tax review only for foreign suppliers. Bills of a supplier with an Indian GSTIN on the bill that were marked
--     import (the reading gave a non-India country) are put right; their Direct Tax review is dropped.
UPDATE invoice i SET is_import = false, dt_status = NULL, dt_review = NULL
 WHERE i.is_import
   AND EXISTS (SELECT 1 FROM supplier_site s WHERE s.id = i.sup_gst_site_id AND s.gstin IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM supplier_case k WHERE k.id = i.case_id AND k.data->>'domestic' = 'Import')
   AND i.status NOT IN ('IN_ORACLE','PAID','PART_PAID');

-- 3/7: shipment reference for exports too (shipping bill), and container numbers in their own field (Mitesh 25-Nov:
--      "this is export shipment; the import reference captured is actually the container number")
ALTER TABLE invoice_line DROP CONSTRAINT IF EXISTS invoice_line_import_ref_type_check;
ALTER TABLE invoice_line ADD CONSTRAINT invoice_line_import_ref_type_check CHECK (import_ref_type IN ('BL','AWB','BOE','SB','CONSIGNMENT','JOB','CONTAINER'));
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS container_no text;
UPDATE invoice_line SET container_no = import_ref, import_ref = NULL, import_ref_type = NULL WHERE import_ref_type = 'CONTAINER';

-- v43l: one agreement read from several files (Wowtruck Inward / Outward / Export rate sheets, Mitesh 25-Nov)
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS extra_reading_ids bigint[] NOT NULL DEFAULT '{}';
