-- 007_supplier_oracle.sql  Supplier creation in Oracle through XXDK_AP_PORTAL_PKG (TC-OB routes, D2.21)
-- and a new OU for an existing supplier (FSD A5).

ALTER TABLE supplier_case DROP CONSTRAINT supplier_case_status_check;
ALTER TABLE supplier_case ADD CONSTRAINT supplier_case_status_check CHECK (status IN
  ('PENDING_INVITE','INVITED','DRAFT','SUBMITTED','RETURNED','REVIEWED','APPROVED','CREATING','ORACLE_ERROR',
   'ACTIVE','REJECTED','CANCELLED'));

ALTER TABLE supplier_case
  ADD COLUMN portal_ref   text,                         -- S + 6 digits; Oracle group_id 'DKAP-' || portal_ref
  ADD COLUMN new_ou_ids   int[] NOT NULL DEFAULT '{}',  -- EXISTING supplier: OUs without a site yet (A5)
  ADD COLUMN oracle_step  text,                         -- next / failed step of the Oracle creation
  ADD COLUMN oracle_log   jsonb NOT NULL DEFAULT '[]',  -- [{at, step, status, message, requestId}]
  ADD COLUMN oracle_req   bigint;                       -- concurrent request being waited for
UPDATE supplier_case SET portal_ref = 'S' || lpad(id::text, 6, '0');
CREATE UNIQUE INDEX supplier_case_ref ON supplier_case(portal_ref);

ALTER TABLE supplier_site
  ADD COLUMN site_code      text,                        -- Oracle VENDOR_SITE_CODE (DK pattern CITY-194C)
  ADD COLUMN oracle_status  text,                        -- PENDING / SITE / BANK / REGISTRATIONS / DONE
  ADD COLUMN ext_bank_account_id bigint;

INSERT INTO setting(key, value, description) VALUES
  ('oracle_supplier_create', 'false',
   'true = an approved supplier is created in Oracle by the portal (XXDK_AP_PORTAL_PKG); false = Master Data creates it and links the supplier number'),
  ('supplier_site_defaults', '{"722":{"liabCcid":662262,"prepayCcid":662263},"102":{"liabCcid":8169,"prepayCcid":8170},"1193":{"liabCcid":1132960,"prepayCcid":1132961},"1499":{"liabCcid":1210925,"prepayCcid":1210926},"1801":{"liabCcid":1020,"prepayCcid":1021}}',
   'New supplier site defaults per OU: payGroup, terms, msmeTerms (Micro/Small, max 45 days), paymentMethod, liabCcid (221101), prepayCcid (436401). Accounts decided 13-Nov; the rest from pre-check S4'),
  ('supplier_vendor_type', '{"P":"INDIVIDUAL-IND","H":"INDIVIDUAL-IND","*":"COMPANY-IND"}',
   'TDS Vendor Type reporting code by the 4th letter of the PAN (FOR TAX REVIEW)')
ON CONFLICT (key) DO NOTHING;
