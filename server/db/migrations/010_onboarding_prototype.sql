-- 010_onboarding_prototype.sql  Vendor onboarding rebuilt to the prototype and the design freeze (Mitesh 20-Nov):
-- GST sites (one per state registration) x invited OUs x approved TDS sections = Oracle sites (D08, D15, 2.12);
-- DK-only fields set by Finance; onboarding field settings (H / O / R); sanction screening (D34 option A);
-- bank change requests (FSD A6); CFO role for true sanction matches.

-- Master Data now starts the Oracle load from Ready for Oracle (prototype); the on/off setting of v17 is not used
DELETE FROM setting WHERE key = 'oracle_supplier_create';

INSERT INTO role VALUES ('CFO', 'CFO', 'Confirms or lifts a true sanction-list match (D34)') ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------- GST sites (supplier side)
ALTER TABLE supplier_site ALTER COLUMN org_id DROP NOT NULL;
ALTER TABLE supplier_site
  ADD COLUMN reg_type      text NOT NULL DEFAULT 'Registered',   -- Registered / Unregistered / Composite / SEZ / Importer
  ADD COLUMN address_line3 text,
  ADD COLUMN address_line4 text,
  ADD COLUMN country       text NOT NULL DEFAULT 'IN',
  ADD COLUMN oracle_known  boolean NOT NULL DEFAULT false;        -- taken from Oracle for an existing supplier
ALTER TABLE supplier_site ALTER COLUMN address_line1 DROP NOT NULL;
ALTER TABLE supplier_site ALTER COLUMN city DROP NOT NULL;
ALTER TABLE supplier_site ALTER COLUMN pin DROP NOT NULL;
ALTER TABLE supplier_site ALTER COLUMN state_code DROP NOT NULL;

ALTER TABLE supplier_bank
  ADD COLUMN swift text, ADD COLUMN iban text, ADD COLUMN bank_address text, ADD COLUMN micr text, ADD COLUMN ad_code text,
  ADD COLUMN currency text NOT NULL DEFAULT 'INR';
ALTER TABLE supplier_bank ALTER COLUMN ifsc DROP NOT NULL;

-- Oracle sites: one per GST site, OU and TDS section (the portal creates or links them)
CREATE TABLE supplier_oracle_site (
  id                  bigserial PRIMARY KEY,
  case_id             bigint NOT NULL REFERENCES supplier_case(id) ON DELETE CASCADE,
  gst_site_id         bigint NOT NULL REFERENCES supplier_site(id) ON DELETE CASCADE,
  org_id              int NOT NULL,
  tds_section         text,               -- Oracle section code, e.g. SEC. 194(C); NULL = no TDS (Finance approved)
  tds_name            text,               -- the tax the Finance user picked (shown on screens)
  site_code           text,
  primary_flag        boolean NOT NULL DEFAULT false,
  vendor_site_id      bigint,
  oracle_status       text,               -- SITE / BANK / REGISTRATIONS / DONE
  ext_bank_account_id bigint,
  UNIQUE (gst_site_id, org_id, tds_section)
);

ALTER TABLE supplier_case
  ADD COLUMN dk           jsonb NOT NULL DEFAULT '{}',   -- DK-only fields (Finance; never shown to the supplier)
  ADD COLUMN step         int NOT NULL DEFAULT 0,        -- last wizard step the supplier reached
  ADD COLUMN change_kind  text,                          -- ADD_SITE / NEW_OU when an active supplier comes back
  ADD COLUMN sanction     text,                          -- CLEAR / POSSIBLE / TRUE_MATCH
  ADD COLUMN sanction_at  timestamptz,
  ADD COLUMN master_by    bigint REFERENCES app_user(id),
  ADD COLUMN master_at    timestamptz,
  ADD COLUMN dup          jsonb,                         -- last Oracle duplicate check (Master Data)
  ADD COLUMN oracle_load  int NOT NULL DEFAULT 0;        -- loads so far; group_id DKAP-<ref>[-n] is new for each load
-- an active supplier can come back for another site / OU: one case per supplier user stays the rule

-- what the supplier sees in each step: H hidden / O optional / R required; locked fields are statutory or needed by Oracle
INSERT INTO setting(key, value, description) VALUES ('onboarding_fields', '{
 "trade":"O","business":"R","cin":"O","tan":"O","s194q":"R","ldc":"O","city":"R","pin":"R",
 "activity":"R","year":"R","acctType":"O","contact":"R","title":"O","phone":"R","email2":"O",
 "incorporation":"O","trc":"O","quality":"H"}',
 'Vendor onboarding fields shown to suppliers (Hidden / Optional / Required); locked fields are not listed')
ON CONFLICT (key) DO NOTHING;
INSERT INTO setting(key, value, description) VALUES
 ('supplier_vendor_type_lookup', '{"Domestic":"DOMESTIC","Import":"IMPORT"}',
  'Oracle supplier type (VENDOR TYPE lookup) by Domestic / Import. Master Data to confirm the IMPORT code (list ora_vendor_type)')
ON CONFLICT (key) DO NOTHING;

-- Lists for the DK-only fields until the first Oracle refresh: V20 (pay group, terms, payment method, currency) and
-- V18 (TDS taxes) replace them (Oracle connection › Refresh lists). FOR TAX REVIEW: the TDS rows are the prototype's sample.
INSERT INTO lov_value(set_code, code, meaning, attrs, source) VALUES
('ora_pay_group','EMPLOYEE PAYMENTS','EMPLOYEE PAYMENTS','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_pay_group','ENGINEERING & EQUIPMENT','ENGINEERING & EQUIPMENT','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_pay_group','RAW MATERIAL IMPORT','RAW MATERIAL IMPORT','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_pay_group','RAW MATERIAL DOMESTIC','RAW MATERIAL DOMESTIC','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_pay_group','DOMESTIC SERVICES','DOMESTIC SERVICES','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_pay_group','IMPORT SERVICES','IMPORT SERVICES','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_pay_group','STATUTORY','STATUTORY','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_pay_group','UTILITY','UTILITY','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_pay_group','OTHERS','OTHERS','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_ap_terms','Immediate','Immediate','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_ap_terms','7 days credit','7 days credit','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_ap_terms','15 days credit from Receipt of Goods','15 days credit from Receipt of Goods','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_ap_terms','30 Days Credit from Invoice Date','30 Days Credit from Invoice Date','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_ap_terms','30 Days credit from Receipt of Goods','30 Days credit from Receipt of Goods','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_ap_terms','45 days credit from Date of Invoice','45 days credit from Date of Invoice','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_ap_terms','45 days credit from Receipt of Goods','45 days credit from Receipt of Goods','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_ap_terms','60 Days Credit from Invoice Date','60 Days Credit from Invoice Date','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_ap_terms','90 days credit from Receipt of Goods','90 days credit from Receipt of Goods','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_payment_method','DK_ELEC_METHOD','DK Electronic Method','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_payment_method','DK_WIRE_METHOD','DK Wire Method','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_payment_method','DK_CHECK_METHOD','DK Check Method','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_payment_method','DK_DD_METHOD','DK DD Method','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_payment_method','DK_PDC_METHOD','DK PDC Method','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_currency','INR','INR','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_currency','USD','USD','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_currency','EUR','EUR','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_currency','GBP','GBP','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_currency','AED','AED','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_currency','SGD','SGD','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_currency','JPY','JPY','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_currency','CNY','CNY','{}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(C)-Company - Contractors @ 2%','Sec. 194(C)-Company - Contractors @ 2%','{"section": "Sec. 194(C)", "nature": "Contract work", "type": "Company"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(C)-Company - Advertising/Sub Cont @ 2%','Sec. 194(C)-Company - Advertising/Sub Cont @ 2%','{"section": "Sec. 194(C)", "nature": "Advertising / sub-contract", "type": "Company"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','SEC. 194(H)-Company - Commission/Brokerage. @ 10%','SEC. 194(H)-Company - Commission/Brokerage. @ 10%','{"section": "SEC. 194(H)", "nature": "Commission / brokerage", "type": "Company"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','SEC. 194(I)-Company - Rent Plant & Machinery @ 2%','SEC. 194(I)-Company - Rent Plant & Machinery @ 2%','{"section": "SEC. 194(I)", "nature": "Rent of plant & machinery", "type": "Company"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(I)-Company - Rent @ 10%','Sec. 194(I)-Company - Rent @ 10%','{"section": "Sec. 194(I)", "nature": "Rent of land / building", "type": "Company"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(J)-Company - Prof. Fees @ 10%','Sec. 194(J)-Company - Prof. Fees @ 10%','{"section": "Sec. 194(J)", "nature": "Professional / technical fees", "type": "Company"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(J)-Company - Lower Rate - Prof Fees @ 1%','Sec. 194(J)-Company - Lower Rate - Prof Fees @ 1%','{"section": "Sec. 194(J)", "nature": "Technical services (lower rate)", "type": "Company"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(C)-Individual - Contractors @ 1%','Sec. 194(C)-Individual - Contractors @ 1%','{"section": "Sec. 194(C)", "nature": "Contract work", "type": "Individual"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(C)-Individual - Advertising/Sub Cont @ 1%','Sec. 194(C)-Individual - Advertising/Sub Cont @ 1%','{"section": "Sec. 194(C)", "nature": "Advertising / sub-contract", "type": "Individual"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','SEC. 194(H)-Individual - Commission/Brokerage. @ 10%','SEC. 194(H)-Individual - Commission/Brokerage. @ 10%','{"section": "SEC. 194(H)", "nature": "Commission / brokerage", "type": "Individual"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','SEC. 194(I)-Individual - Rent Plant & Machinery @ 2%','SEC. 194(I)-Individual - Rent Plant & Machinery @ 2%','{"section": "SEC. 194(I)", "nature": "Rent of plant & machinery", "type": "Individual"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(I)-Individual - Rent @ 10%','Sec. 194(I)-Individual - Rent @ 10%','{"section": "Sec. 194(I)", "nature": "Rent of land / building", "type": "Individual"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(J)-Individual - Prof. Fees @ 10%','Sec. 194(J)-Individual - Prof. Fees @ 10%','{"section": "Sec. 194(J)", "nature": "Professional / technical fees", "type": "Individual"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(C)-Hindu Undivided Family - Contractors @ 1%','Sec. 194(C)-Hindu Undivided Family - Contractors @ 1%','{"section": "Sec. 194(C)", "nature": "Contract work", "type": "Hindu Undivided Family"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(C)-Hindu Undivided Family - Advertising/Sub Cont @ 1%','Sec. 194(C)-Hindu Undivided Family - Advertising/Sub Cont @ 1%','{"section": "Sec. 194(C)", "nature": "Advertising / sub-contract", "type": "Hindu Undivided Family"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','SEC. 194(H)-Hindu Undivided Family - Commission/Brokerage. @ 10%','SEC. 194(H)-Hindu Undivided Family - Commission/Brokerage. @ 10%','{"section": "SEC. 194(H)", "nature": "Commission / brokerage", "type": "Hindu Undivided Family"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','SEC. 194(I)-Hindu Undivided Family - Rent Plant & Machinery @ 2%','SEC. 194(I)-Hindu Undivided Family - Rent Plant & Machinery @ 2%','{"section": "SEC. 194(I)", "nature": "Rent of plant & machinery", "type": "Hindu Undivided Family"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(I)-Hindu Undivided Family - Rent @ 10%','Sec. 194(I)-Hindu Undivided Family - Rent @ 10%','{"section": "Sec. 194(I)", "nature": "Rent of land / building", "type": "Hindu Undivided Family"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(J)-Hindu Undivided Family - Prof. Fees @ 10%','Sec. 194(J)-Hindu Undivided Family - Prof. Fees @ 10%','{"section": "Sec. 194(J)", "nature": "Professional / technical fees", "type": "Hindu Undivided Family"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(C)-Other Persons - Contractors @ 2%','Sec. 194(C)-Other Persons - Contractors @ 2%','{"section": "Sec. 194(C)", "nature": "Contract work", "type": "Other Persons"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(C)-Other Persons - Advertising/Sub Cont @ 2%','Sec. 194(C)-Other Persons - Advertising/Sub Cont @ 2%','{"section": "Sec. 194(C)", "nature": "Advertising / sub-contract", "type": "Other Persons"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','SEC. 194(H)-Other Persons - Commission/Brokerage. @ 10%','SEC. 194(H)-Other Persons - Commission/Brokerage. @ 10%','{"section": "SEC. 194(H)", "nature": "Commission / brokerage", "type": "Other Persons"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','SEC. 194(I)-Other Persons - Rent Plant & Machinery @ 2%','SEC. 194(I)-Other Persons - Rent Plant & Machinery @ 2%','{"section": "SEC. 194(I)", "nature": "Rent of plant & machinery", "type": "Other Persons"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(I)-Other Persons - Rent @ 10%','Sec. 194(I)-Other Persons - Rent @ 10%','{"section": "Sec. 194(I)", "nature": "Rent of land / building", "type": "Other Persons"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(J)-Other Persons - Prof. Fees @ 10%','Sec. 194(J)-Other Persons - Prof. Fees @ 10%','{"section": "Sec. 194(J)", "nature": "Professional / technical fees", "type": "Other Persons"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(J)-Other Persons - Lower Rate - Prof Fees @ 1%','Sec. 194(J)-Other Persons - Lower Rate - Prof Fees @ 1%','{"section": "Sec. 194(J)", "nature": "Technical services (lower rate)", "type": "Other Persons"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(C)-No PAN - Contractors @ 20%','Sec. 194(C)-No PAN - Contractors @ 20%','{"section": "Sec. 194(C)", "nature": "No PAN: contract", "type": "No PAN"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','SEC. 194(H)-No PAN - Commission/Brokerage. @ 20%','SEC. 194(H)-No PAN - Commission/Brokerage. @ 20%','{"section": "SEC. 194(H)", "nature": "No PAN: commission", "type": "No PAN"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(I)-No PAN - Rent @ 20%','Sec. 194(I)-No PAN - Rent @ 20%','{"section": "Sec. 194(I)", "nature": "No PAN: rent", "type": "No PAN"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','Sec. 194(J)-No PAN - Prof. Fees @ 20%','Sec. 194(J)-No PAN - Prof. Fees @ 20%','{"section": "Sec. 194(J)", "nature": "No PAN: professional fees", "type": "No PAN"}','Prototype list until the first Oracle refresh (V18 / V20)'),
('ora_tds','SEC. 194(Q)','SEC. 194(Q)','{"section": "SEC. 194(Q)", "nature": "Purchase of goods (0.1% above Rs 50 lakh a year)", "type": "All"}','Prototype list until the first Oracle refresh (V18 / V20)')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------- sanction screening (D34 option A)
CREATE TABLE sanction_list (
  code        text PRIMARY KEY,
  name        text NOT NULL,
  source      text NOT NULL,
  url         text,
  manual      boolean NOT NULL DEFAULT false,      -- India MHA: kept by Finance from the MHA page
  entries     int NOT NULL DEFAULT 0,
  last_ok_at  timestamptz,                         -- date of the copy screening uses (last good copy)
  last_try_at timestamptz,
  status      text NOT NULL DEFAULT 'NEVER',       -- OK / FAILED / NEVER
  error       text,
  sort        int NOT NULL DEFAULT 0
);
INSERT INTO sanction_list(code, name, source, url, manual, sort) VALUES
 ('OFAC_SDN',  'OFAC SDN',                'US Treasury Sanctions List Service, CSV', 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV', false, 1),
 ('OFAC_CONS', 'OFAC non-SDN consolidated','US Treasury Sanctions List Service, CSV', 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_PRIM.CSV', false, 2),
 ('UN',        'UN Security Council',     'UN Security Council, XML', 'https://scsanctions.un.org/resources/xml/en/consolidated.xml', false, 3),
 ('EU',        'EU consolidated',         'EU Financial Sanctions Files, CSV', 'https://webgate.ec.europa.eu/fsd/fsf/public/files/csvFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw', false, 4),
 ('UK',        'UK sanctions list',       'FCDO UK Sanctions List, CSV', 'https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv', false, 5),
 ('MHA',       'India MHA (UAPA)',        'Finance-kept table from the MHA page', NULL, true, 6)
ON CONFLICT DO NOTHING;

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE TABLE sanction_entry (
  id        bigserial PRIMARY KEY,
  list_code text NOT NULL REFERENCES sanction_list(code),
  ref       text,
  name      text NOT NULL,
  norm      text NOT NULL,                  -- normalised (legal-form words removed), what is matched
  kind      text,                           -- Entity / Individual / Vessel ...
  program   text,
  country   text,
  added_by  bigint REFERENCES app_user(id), -- MHA rows: the Finance user who added it
  added_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sanction_entry_trgm ON sanction_entry USING gin (norm gin_trgm_ops);
CREATE INDEX sanction_entry_list ON sanction_entry(list_code);

CREATE TABLE sanction_hit (
  id          bigserial PRIMARY KEY,
  subject     text NOT NULL,          -- CASE:<id> (portal) or VENDOR:<vendor_id> (Oracle supplier without a portal case)
  name        text NOT NULL,          -- name screened
  country     text,
  context     text NOT NULL,          -- Onboarding S000012 / Weekly re-screen / ...
  list_code   text NOT NULL,
  entry_name  text NOT NULL,
  entry_ref   text,
  program     text,
  list_date   timestamptz,            -- date of the list copy used
  score       int NOT NULL,
  status      text NOT NULL DEFAULT 'POSSIBLE' CHECK (status IN ('POSSIBLE','AWAITING_CFO','FALSE_POSITIVE','TRUE_MATCH')),
  reason      text,
  decided_by  bigint REFERENCES app_user(id),
  decided_at  timestamptz,
  cfo_by      bigint REFERENCES app_user(id),
  cfo_at      timestamptz,
  cfo_note    text,
  hold_status text,                   -- Oracle site hold after a true match: HELD / FAILED / RELEASED
  hold_message text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subject, list_code, entry_name)
);
CREATE TABLE sanction_run (
  id bigserial PRIMARY KEY, kind text NOT NULL, started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
  screened int, hits int, detail text);

INSERT INTO setting(key, value, description) VALUES
 ('sanction_threshold', '85', 'Name match score (0-100) from which a supplier is a possible sanctions match (tuned in SIT on DK''s supplier list)'),
 ('sanction_download_hour', '3', 'Hour of the night the sanction lists are downloaded (daily)'),
 ('sanction_rescreen_day', '1', 'Weekday of the weekly re-screen of all active suppliers (0 Sunday … 6 Saturday)'),
 ('sanction_stale_days', '3', 'Days without a fresh list copy after which onboarding approvals wait (D34)')
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------- bank change requests (FSD A6, TC-OB-05)
CREATE TABLE bank_change (
  id             bigserial PRIMARY KEY,
  ref            text,                -- BC + 5 digits
  case_id        bigint NOT NULL REFERENCES supplier_case(id),
  requested_by   bigint NOT NULL REFERENCES app_user(id),
  requested_at   timestamptz NOT NULL DEFAULT now(),
  reason         text NOT NULL,
  ifsc           text NOT NULL,
  bank_name      text,
  branch_name    text,
  holder_name    text NOT NULL,
  account_type   text,
  account_last4  text NOT NULL,
  account_hash   text NOT NULL,
  account_enc    text NOT NULL,
  old_account    text,                -- masked
  letter_doc_id  bigint REFERENCES supplier_doc(id),
  checks         jsonb,
  penny_by       bigint REFERENCES app_user(id), penny_at timestamptz, penny_note text,
  callback_by    bigint REFERENCES app_user(id), callback_at timestamptz, callback_note text, callback_contact text,
  approved_by    bigint REFERENCES app_user(id), approved_at timestamptz,
  oracle_status  text NOT NULL DEFAULT 'PENDING',   -- PENDING / DONE / ERROR
  oracle_message text,
  hold_status    text NOT NULL DEFAULT 'NONE',      -- NONE / HELD / RELEASED
  released_by    bigint REFERENCES app_user(id), released_at timestamptz,
  status         text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE','REJECTED')),
  reject_reason  text
);
CREATE UNIQUE INDEX bank_change_open ON bank_change(case_id) WHERE status = 'OPEN';
