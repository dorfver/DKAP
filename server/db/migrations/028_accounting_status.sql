-- 028_accounting_status.sql  Non-PO accounting is owned by AP and the portal, never by approvers (Mitesh 24-Nov 11:21).
-- At submission the portal saves a full proposed account per line (PROPOSED), or PENDING when it cannot work one out
-- (no matrix row for the expense). AP finalises it at any stage after submission (FINAL), in parallel with the approvals.
-- The month-end provision uses only the saved accounts, line by line and part by part; for now a complete proposed account
-- is used (Mitesh 24-Nov 11:24), later the journal is blocked until AP has finalised (setting provision_requires_final_accounting).
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS acct_status text NOT NULL DEFAULT 'PENDING' CHECK (acct_status IN ('PENDING','PROPOSED','FINAL'));
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS acct_note text;
UPDATE invoice_line SET acct_status='FINAL' WHERE gl_account IS NOT NULL;      -- lines AP had already coded

ALTER TABLE provision_line ADD COLUMN IF NOT EXISTS acct_status text;           -- FINAL / PROPOSED / PENDING / AGREEMENT
ALTER TABLE provision_line ADD COLUMN IF NOT EXISTS line_ref text;              -- "line 2 part 1"

INSERT INTO setting(key, value, description) VALUES ('provision_requires_final_accounting', 'false', 'true = the month-end provision journal is blocked while any bill line has an account not finalised by AP (Mitesh 24-Nov: start with false, proposed accounts used)') ON CONFLICT (key) DO NOTHING;

-- lines created by AP / the portal with their account already set (LD memo, advances, recurring bills) are final
CREATE OR REPLACE FUNCTION invoice_line_acct_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.gl_account IS NOT NULL AND NEW.acct_status = 'PENDING' THEN NEW.acct_status := 'FINAL'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS invoice_line_acct_final ON invoice_line;
CREATE TRIGGER invoice_line_acct_final BEFORE INSERT ON invoice_line FOR EACH ROW EXECUTE FUNCTION invoice_line_acct_final();
