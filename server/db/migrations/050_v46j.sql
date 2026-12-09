-- v46j (Mitesh 03-Dec 01:38, Decision Log 3.44 point 6): the Indexer queue links the supplier by itself when the supplier GSTIN on the
-- invoice matches exactly one active portal supplier. supplier_by records how the link was made, so a supplier the Indexer
-- removed (Change) is not linked again automatically.
ALTER TABLE index_item ADD COLUMN IF NOT EXISTS supplier_by text CHECK (supplier_by IN ('AUTO_GSTIN','INDEXER'));
COMMENT ON COLUMN index_item.supplier_by IS 'v46j: AUTO_GSTIN = linked by the portal (one GSTIN match); INDEXER = picked or removed by the Indexer';
