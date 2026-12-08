-- LD debit memo (Mitesh 23-Nov): against an invoice / PO, or standalone
ALTER TABLE invoice ADD COLUMN ld_mode text CHECK (ld_mode IN ('AGAINST','STANDALONE'));
ALTER TABLE invoice ADD COLUMN against_invoice_id bigint REFERENCES invoice(id);   -- portal bill the LD is raised against
ALTER TABLE invoice ADD COLUMN against_oracle_invoice_id bigint;                   -- Oracle invoice (e.g. PO / Pay on Receipt) it is raised against
CREATE INDEX invoice_against ON invoice(against_invoice_id) WHERE against_invoice_id IS NOT NULL;
CREATE INDEX invoice_against_ora ON invoice(against_oracle_invoice_id) WHERE against_oracle_invoice_id IS NOT NULL;
UPDATE invoice SET ld_mode = CASE WHEN orig_invoice_num IS NULL THEN 'STANDALONE' ELSE 'AGAINST' END WHERE kind = 'LD';
