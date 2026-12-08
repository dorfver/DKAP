-- v40 (Mitesh 23-Nov): "Do not load those cases from excel. It should be properly validated against portal user and their
-- email ids." The rows loaded from Approval Matrix.xlsx / Detention-Wowtruck.xlsx are taken out; the matrix is built in the
-- portal from lists (Oracle supplier, GL values, approvers = portal users with the Approver role). Rows a bill already used
-- are kept as ENDED for its history; the rest are deleted. seed.ts no longer loads the Excel file.
UPDATE approval_matrix SET status = 'ENDED', updated_at = now()
 WHERE source LIKE '%.xlsx%' AND id IN (SELECT matrix_id FROM invoice WHERE matrix_id IS NOT NULL);
DELETE FROM approval_matrix
 WHERE source LIKE '%.xlsx%' AND id NOT IN (SELECT matrix_id FROM invoice WHERE matrix_id IS NOT NULL);
