-- v48k (Decision Log 5.99zzzz1, Mitesh 30-Dec 17:57 "finalized"): review claude/DK_AP_v48k_Review.md - lists from Oracle (views v1.46)
-- AR receipt methods filled from Oracle V80 (L2): the Oracle bank account, currency, where the row came from and when Oracle last had it
ALTER TABLE ar_receipt_method ADD COLUMN IF NOT EXISTS bank_account_id bigint;
ALTER TABLE ar_receipt_method ADD COLUMN IF NOT EXISTS currency text;
ALTER TABLE ar_receipt_method ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'PORTAL';
ALTER TABLE ar_receipt_method ADD COLUMN IF NOT EXISTS oracle_checked_at timestamptz;
-- AR misc rules (L4): the Oracle activity name next to its id (account and CCID filled from the activity)
ALTER TABLE ar_misc_rule ADD COLUMN IF NOT EXISTS activity_name text;
-- AR sales persons (L5 / E2): the employee whose e-mail the statement goes to (employee master)
ALTER TABLE ar_sales_person ADD COLUMN IF NOT EXISTS employee_code text;
-- Settings › BRS activities and Advance % of PO payment terms: plain descriptions (the forms pick from Oracle, review L7)
UPDATE setting SET description = 'Per unit: the Oracle Receivables activity (miscellaneous cash) of each bank charge kind – bank, bank guarantee, export, import, GST, drawback – and, where needed, the receipt method of a bank account. Picked from Oracle (views v1.46); an account without a method here uses its row of Masters › AR receipt methods.'
 WHERE key = 'brs_activities';
UPDATE setting SET description = 'Advance % allowed by Oracle PO payment terms whose text does not say it ("20% advance …" is read by itself). Terms are picked from Oracle''s payment terms list.'
 WHERE key = 'advance_terms_pct';
