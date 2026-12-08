-- 008_vendor_type.sql  TDS Vendor Type reporting codes from Oracle (screenshot of the Reporting Codes list, Mitesh 20-Nov),
-- chosen by the 4th letter of the PAN. FOR TAX REVIEW: B (BOI), G, L, J -> OTHER PERSONS-IND; LLP PANs carry F -> PARTNERSHP-IND.
UPDATE setting SET value = '{"C":"COMPANY-IND","P":"INDIVIDUAL-IND","H":"HINDU UNDIVIDED FAMILY-IND","F":"PARTNERSHP-IND","T":"TRUST-IND","A":"ASS_PERSON-IND","B":"OTHER PERSONS-IND","G":"OTHER PERSONS-IND","L":"OTHER PERSONS-IND","J":"OTHER PERSONS-IND","*":"OTHER PERSONS-IND"}',
                   description = 'TDS Vendor Type reporting code by the 4th letter of the PAN (codes as in Oracle; FOR TAX REVIEW)', updated_at = now()
 WHERE key = 'supplier_vendor_type'
   AND value = '{"P":"INDIVIDUAL-IND","H":"INDIVIDUAL-IND","*":"COMPANY-IND"}'::jsonb;
