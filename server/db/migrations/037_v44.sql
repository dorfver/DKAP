-- v44 (Mitesh 26-Nov, review Document1/2 "finalized" 14:48): controls, work owners / SLAs / escalation, usability, payments.

-- item 1: an invited supplier proves the mailbox with an e-mail code before the registration opens
ALTER TABLE auth_token DROP CONSTRAINT IF EXISTS auth_token_purpose_check;
ALTER TABLE auth_token ADD CONSTRAINT auth_token_purpose_check CHECK (purpose IN ('SETPW','OTP','INVITE_OTP'));

-- pending from v43n: factory -> origin port is Freight Outward 624208 (Mitesh 26-Nov 00:45)
UPDATE setting SET value = jsonb_set(value, '{Transportation from Factory to Origin Port}', '["FREIGHT-OUTWARD", "Freight Outward"]')
 WHERE key='lcm_matrix_map' AND value -> 'Transportation from Factory to Origin Port' = '["Freight Export"]'::jsonb;

-- item 13: charges above the agreement - warning now; mode BLOCK refuses more than blockAbovePct % above the agreed rate
INSERT INTO setting(key, value, description) VALUES
 ('agreement_variance', '{"mode": "WARN", "blockAbovePct": 5}', 'Bill charge above the agreed rate: mode WARN (warning only) or BLOCK (refuse submission when more than blockAbovePct % above). Mitesh 26-Nov: WARN for now, 5 %')
ON CONFLICT (key) DO NOTHING;

-- item 4: PAN / GSTIN / Udyam / bank verification by a paid service - once at registration submission, again only for an item
-- changed after a return, when AP runs it again, or on a bank change. Results kept with reference, time and who (screenshot 3).
CREATE TABLE kyc_verification (
  id            bigserial PRIMARY KEY,
  case_id       bigint NOT NULL REFERENCES supplier_case(id) ON DELETE CASCADE,
  check_type    text NOT NULL CHECK (check_type IN ('PAN','GSTIN','UDYAM','BANK')),
  subject       text NOT NULL,                 -- shown masked (PAN XXXXX1234X, account XXXXXX1234)
  subject_hash  text NOT NULL,                 -- the value checked: a change makes a new verification
  trigger       text NOT NULL CHECK (trigger IN ('SUBMIT','RESUBMIT','AP_RERUN','BANK_CHANGE','MANUAL')),
  status        text NOT NULL CHECK (status IN ('PASS','FAIL','ERROR','MANUAL','NOT_RUN')),
  message       text,
  reference     text,                          -- the service's request / transaction id
  result        jsonb,
  provider      text,
  requested_by  bigint REFERENCES app_user(id),
  requested_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kyc_verification_case ON kyc_verification(case_id, check_type, requested_at DESC);
INSERT INTO setting(key, value, description) VALUES
 ('kyc_provider', '{"enabled": false, "name": null, "maxCallsPerCheck": 3}', 'Verification service for PAN / GSTIN / Udyam / penny-drop (open item T6, Mitesh choosing). While disabled, each item is listed as "verify manually". maxCallsPerCheck = paid calls per check type and registration')
ON CONFLICT (key) DO NOTHING;

-- item 3: foreign suppliers are registered by the internal team in the portal (no invitation e-mail, no supplier login);
-- a second AP Finance user approves as for any supplier
ALTER TABLE supplier_case ADD COLUMN IF NOT EXISTS internal_entry boolean NOT NULL DEFAULT false;

-- ===================== work owners, SLAs and escalation (items 7, 8; Mitesh 26-Nov, DK_AP_SLA_Escalation_Proposal.xlsx) =====================
INSERT INTO role VALUES ('AP_MANAGER', 'AP Manager', 'Receives escalations, sees every overdue item of its units and can reassign an item to another user with the same role; acts on an item only with that role too')
ON CONFLICT DO NOTHING;

-- reporting manager by employee code and an e-mail per employee (Mitesh will load them); escalations e-mail that address
ALTER TABLE employee ADD COLUMN IF NOT EXISTS reporting_manager_code text;
ALTER TABLE employee ADD COLUMN IF NOT EXISTS email text;

-- Department HOD (level-2 escalations; "IT head" = HOD of the department)
CREATE TABLE IF NOT EXISTS department_hod (
  department  text PRIMARY KEY,
  hod_login   text NOT NULL,              -- portal user (staff) e-mail
  hod_name    text,
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- who owns which work: by location and bill kind, 1st owner and 2nd owner (when the 1st is away / inactive)
CREATE TABLE IF NOT EXISTS work_owner (
  id          serial PRIMARY KEY,
  work_type   text NOT NULL CHECK (work_type IN ('AP_REVIEW','INDEXING','DIRECT_TAX','MSME_UPDATE','BANK_CHANGE')),
  location    text,                        -- dashboard location (Dadra, Mundra, Malad HO …); NULL = any location / multi-location
  bill_kind   text NOT NULL DEFAULT 'ALL' CHECK (bill_kind IN ('ALL','PO','NONPO')),
  owner1_login text, owner1_name text,
  owner2_login text, owner2_name text,
  note        text,
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (work_type, location, bill_kind)
);
-- Mitesh 26-Nov 14:30 / 14:41 (names; the login is filled when the person is a portal user - the portal matches the name until then)
INSERT INTO work_owner(work_type, location, bill_kind, owner1_name, owner2_name, note) VALUES
 ('AP_REVIEW','Dadra','ALL','Vaibhav Patel','Harshvardhan Raval','Mitesh 26-Nov'),
 ('AP_REVIEW','Mundra','PO','Amarjeet Kumar','Sunil Chavda','Mitesh 26-Nov'),
 ('AP_REVIEW','Mundra','NONPO','Sunil Chavda','Amarjeet Kumar','Mitesh 26-Nov'),
 ('AP_REVIEW','Dahej','ALL','Dhaval Chauhan','Harshvardhan Raval','Mitesh 26-Nov'),
 ('AP_REVIEW','Lote','ALL','Manasi Yadav','Sameer Pawar','Mitesh 26-Nov'),
 ('AP_REVIEW','Taloja','ALL','Manasi Yadav','Sameer Pawar','Mitesh 26-Nov'),
 ('AP_REVIEW','Malad HO','ALL','Sandeep Sawant','Amar Varma','Mitesh 26-Nov: "Taloja HO"'),
 ('AP_REVIEW','Jamnagar','ALL','Manasi Yadav','Sameer Pawar','Mitesh 26-Nov'),
 ('INDEXING','Dadra','ALL','Vaibhav Patel','Harshvardhan Raval','Mitesh 26-Nov: same as AP'),
 ('INDEXING','Mundra','PO','Amarjeet Kumar','Sunil Chavda','Mitesh 26-Nov: same as AP'),
 ('INDEXING','Mundra','NONPO','Sunil Chavda','Amarjeet Kumar','Mitesh 26-Nov: same as AP'),
 ('INDEXING','Dahej','ALL','Dhaval Chauhan','Harshvardhan Raval','Mitesh 26-Nov: same as AP'),
 ('INDEXING','Lote','ALL','Manasi Yadav','Sameer Pawar','Mitesh 26-Nov: same as AP'),
 ('INDEXING','Taloja','ALL','Manasi Yadav','Sameer Pawar','Mitesh 26-Nov: same as AP'),
 ('INDEXING','Malad HO','ALL','Sandeep Sawant','Amar Varma','Mitesh 26-Nov: same as AP'),
 ('INDEXING','Jamnagar','ALL','Manasi Yadav','Sameer Pawar','Mitesh 26-Nov: same as AP'),
 ('DIRECT_TAX',NULL,'ALL',NULL,NULL,'Mitesh 26-Nov: two Direct Tax members, names to come'),
 ('MSME_UPDATE',NULL,'ALL','Amar Varma',NULL,'Mitesh 26-Nov'),
 ('BANK_CHANGE',NULL,'ALL','Sandeep Sawant','Amar Varma','Mitesh 26-Nov: multi-location supplier; one location = that location''s AP owners')
ON CONFLICT (work_type, location, bill_kind) DO NOTHING;

-- one row per piece of work that is waiting: owner, clock, reminder and escalations
CREATE TABLE IF NOT EXISTS work_item (
  id            bigserial PRIMARY KEY,
  work_type     text NOT NULL,
  entity        text NOT NULL,             -- invoice / supplier_case / bank_change / index_item / change_request / role_grant / sanction_hit / supplier_doc / msme_task
  entity_id     bigint NOT NULL,
  step          text NOT NULL DEFAULT '',  -- e.g. approval level
  org_id        int,
  location      text,
  title         text NOT NULL,
  owner_id      bigint REFERENCES app_user(id),
  owner_role    text,                      -- team item (no single owner): any user with this role
  assigned_by   text,                      -- rule that picked the owner
  started_at    timestamptz NOT NULL,
  sla_days      int,
  due_at        timestamptz,
  status        text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE')),
  reminded_at   timestamptz,
  esc1_at       timestamptz, esc1_to text, esc1_note text,
  esc2_at       timestamptz, esc2_to text, esc2_note text,
  closed_at     timestamptz,
  UNIQUE (work_type, entity, entity_id, step)
);
CREATE INDEX IF NOT EXISTS work_item_open ON work_item(status, owner_id);

-- MSME master update task (item 8): portal says Micro / Small, Oracle does not
CREATE TABLE IF NOT EXISTS msme_task (
  id          bigserial PRIMARY KEY,
  case_id     bigint NOT NULL REFERENCES supplier_case(id),
  invoice_id  bigint REFERENCES invoice(id),
  vendor_id   bigint,
  portal_msme text, oracle_msme text,
  status      text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz, done_by bigint REFERENCES app_user(id), note text
);
CREATE UNIQUE INDEX IF NOT EXISTS msme_task_open ON msme_task(case_id) WHERE status='OPEN';

-- SLA per work type (working days, Monday to Saturday; no holidays - Mitesh 26-Nov) and escalation receivers; level 2 two working days after level 1
INSERT INTO setting(key, value, description) VALUES
 ('work_sla', '{
   "INDEXING":            {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": "AP_MANAGER"},
   "APPROVAL":            {"days": 2, "esc1": "NEXT_APPROVER",     "esc2": "HOD"},
   "AP_REVIEW":           {"days": 2, "esc1": "REPORTING_MANAGER", "esc2": "AP_MANAGER"},
   "DIRECT_TAX":          {"days": 2, "esc1": "REPORTING_MANAGER", "esc2": "AP_MANAGER"},
   "ORACLE_ERROR":        {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": "AP_MANAGER"},
   "SUPPLIER_REPLY":      {"days": 3, "esc1": "SENDER",            "esc2": null},
   "MSME_UPDATE":         {"days": 5, "esc1": "REPORTING_MANAGER", "esc2": "HOD"},
   "REGISTRATION":        {"days": 2, "esc1": "REPORTING_MANAGER", "esc2": "HOD"},
   "ORACLE_SUPPLIER_ERROR":{"days": 1, "esc1": "REPORTING_MANAGER", "esc2": "HOD"},
   "BANK_CHANGE":         {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": "AP_MANAGER"},
   "SANCTION":            {"days": 1, "esc1": "AP_MANAGER",        "esc2": "CFO"},
   "DOC_EXPIRY":          {"days": 0, "esc1": "AP_MANAGER",        "esc2": null},
   "CHANGE_REQUEST":      {"days": 2, "esc1": "AP_MANAGER",        "esc2": null},
   "ROLE_GRANT":          {"days": 2, "esc1": "HOD",               "esc2": null}
 }', 'SLA in working days (Monday to Saturday) and escalation receivers per work type - REPORTING_MANAGER (of the owner, employee master), NEXT_APPROVER, HOD (Department HOD master), AP_MANAGER (role), CFO (role), SENDER (AP user who sent the item back). Level 2 two working days after level 1. Mitesh 26-Nov')
ON CONFLICT (key) DO NOTHING;
