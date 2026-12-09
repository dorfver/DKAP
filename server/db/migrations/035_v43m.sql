-- v43m (Mitesh 25-Nov 14:56): "504346/M/26-27/0098" = consignment no. 504346 (not in Oracle) + Oracle import shipment number M/26-27/0098
ALTER TABLE invoice_line DROP CONSTRAINT IF EXISTS invoice_line_import_ref_type_check;
ALTER TABLE invoice_line ADD CONSTRAINT invoice_line_import_ref_type_check CHECK (import_ref_type IN ('BL','AWB','BOE','SB','CONSIGNMENT','SHIPMENT','JOB','CONTAINER'));
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS consignment_no text;
-- lines already saved with the joined reference are split the same way
UPDATE invoice_line
   SET consignment_no = substring(import_ref FROM '^\s*([^/\s]+)\s*/\s*[A-Z]/\d{2}-\d{2}/\d+\s*$'),
       import_ref     = substring(import_ref FROM '([A-Z]/\d{2}-\d{2}/\d+)\s*$'),
       import_ref_type = 'SHIPMENT'
 WHERE import_ref ~ '^\s*[^/\s]+\s*/\s*M/\d{2}-\d{2}/\d+\s*$';
