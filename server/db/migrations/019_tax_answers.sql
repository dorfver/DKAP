-- Mitesh 22-Nov (answers to the v34 tax / Finance points)
-- 1) Sec 393 mapping (D23) as signed off in the P2 Tax pack item 9 (01-Nov): exact Oracle section codes in use on DKCI sites.
--    Effective for invoices dated on or after 01-Apr-2026; earlier invoices show the old 194x section.
--    194(A), 194LC and 195 are outside the portal (old section kept).
ALTER TABLE tds_section_map ADD COLUMN effective_from date NOT NULL DEFAULT DATE '2026-04-01';
DELETE FROM tds_section_map;
INSERT INTO tds_section_map(oracle_section, payee_type, sec393_code, description, note) VALUES
 ('SEC. 194(Q)',        'ANY',            '1031', 'Purchase of goods (resident seller), 0.1%', 'Sec 393(1); P2 item 9, 01-Nov'),
 ('Sec. 194(C)',        'INDIVIDUAL/HUF', '1023', 'Contractor - individual / HUF, 1%',         'PAN 4th character P or H; P2 item 9.5'),
 ('Sec. 194(C)',        'OTHERS',         '1024', 'Contractor - company / firm / LLP / others, 2%', 'PAN 4th character not P / H; P2 item 9.5'),
 ('Sec. 194(J)',        'ANY',            '1027', 'Professional fees, 10%',                    'Director fees (1028) stay outside the portal; P2 item 9.6'),
 ('SEC. 194(J)-TECH',   'ANY',            '1026', 'Technical services, 2%',                    'P2 item 9'),
 ('Sec. 194(I)',        'ANY',            '1009', 'Rent - land / building / furniture, 10%',   'All 147 old 194(I) sites are land/building; P2 item 9.7'),
 ('SEC. 194(I) - P&M',  'ANY',            '1008', 'Rent - plant and machinery, 2%',            'P2 item 9'),
 ('SEC. 194I(A)',       'ANY',            '1008', 'Rent - plant and machinery, 2%',            'P2 item 9'),
 ('SEC. 194(H)',        'ANY',            '1006', 'Commission / brokerage, 2%',                'P2 item 9'),
 ('Sec. 194(A)',        'ANY',            NULL,   'Interest',                                  'Outside the portal; old section kept (P2 item 9.8)'),
 ('SEC. 194(LC)',       'ANY',            NULL,   'Interest on foreign-currency borrowing',    'Outside the portal; use old section (P2 item 9.9)'),
 ('Sec. 195',           'ANY',            NULL,   'Non-resident payments',                     'Outside the portal; use old section (P2 item 9.9)');

-- 2) Late GST (D12, decided 17-Nov, restated 22-Nov): every supplier GST document (invoice, debit note, credit note) of a
--    financial year must reach the portal by the cut-off; FY 2025-26 = 30-Sep-2026. Finance may add a year.
INSERT INTO setting(key, value, description) VALUES
 ('late_gst_cutoff', '{"2025-26":"2026-09-30"}', 'Late GST (D12): last date a supplier GST document of the financial year may reach the portal; after it, processed without GST once the supplier accepts. A year not listed: 30-Sep after the FY end')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, description = EXCLUDED.description;
UPDATE setting SET description = 'Days a supplier has to accept a late-GST document (invoice, debit or credit note) without GST (D12); reminder after 1 day, auto-reject after' WHERE key = 'late_gst_reply_days';

-- 3) Provision liability (Mitesh 22-Nov): 225406 for every OU, company of the OU
UPDATE setting SET value = '{"722":"11.225406.0000.0000.000.000.00.0000.000","102":"12.225406.0000.0000.000.000.00.0000.000","1193":"13.225406.0000.0000.000.000.00.0000.000","1499":"14.225406.0000.0000.000.000.00.0000.000","1801":"21.225406.0000.0000.000.000.00.0000.000"}',
       description = 'Provision liability account per OU (Cr side of the month-end provision): <company>.225406 - outstanding liability (Mitesh 22-Nov)'
 WHERE key = 'provision_liability_account';
