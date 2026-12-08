-- 006_supplier.sql  Release 2 part 2: supplier onboarding (FSD Module A, A1-A4)
-- A case = one invite. NEW: a new supplier registers; EXISTING: an Oracle supplier gets portal access.
-- Nothing is written to Oracle from here. Until the Oracle load (XXDK_AP_PORTAL_PKG, Oracle team review)
-- exists, Master Data creates the approved supplier in Oracle and the portal links and checks it (V11).

CREATE TABLE supplier_case (
  id                bigserial PRIMARY KEY,
  kind              text NOT NULL CHECK (kind IN ('NEW','EXISTING')),
  status            text NOT NULL CHECK (status IN ('PENDING_INVITE','INVITED','DRAFT','SUBMITTED','RETURNED','REVIEWED',
                                                    'APPROVED','ACTIVE','REJECTED','CANCELLED')),
  legal_name        text NOT NULL,
  contact_email     text NOT NULL,
  ou_ids            int[] NOT NULL,
  purpose           text NOT NULL,
  sponsor           text NOT NULL,                 -- sponsoring buyer / department
  justification     text NOT NULL,
  cc_emails         text[] NOT NULL DEFAULT '{}',
  app_user_id       bigint REFERENCES app_user(id),
  vendor_id         bigint,                        -- Oracle supplier (EXISTING at invite; NEW once linked)
  supplier_number   text,
  pan               text,                          -- kept for duplicate checks; shown masked
  data              jsonb NOT NULL DEFAULT '{}',   -- registration form (company, tax, msme, contacts, declaration)
  checks            jsonb,                         -- last check run: [{check, result, message, owner}]
  checks_at         timestamptz,
  invite_expires_at timestamptz,
  invited_by        bigint NOT NULL REFERENCES app_user(id),
  invited_at        timestamptz NOT NULL DEFAULT now(),
  submitted_at      timestamptz,
  reviewed_by       bigint REFERENCES app_user(id),
  reviewed_at       timestamptz,
  review_note       text,
  approved_by       bigint REFERENCES app_user(id),
  approved_at       timestamptz,
  linked_by         bigint REFERENCES app_user(id),
  linked_at         timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX supplier_case_pan ON supplier_case(pan);
CREATE UNIQUE INDEX supplier_case_user ON supplier_case(app_user_id) WHERE app_user_id IS NOT NULL;

-- one site per OU + GST registration (one site per state registration, FSD A2)
CREATE TABLE supplier_site (
  id             bigserial PRIMARY KEY,
  case_id        bigint NOT NULL REFERENCES supplier_case(id) ON DELETE CASCADE,
  org_id         int NOT NULL,
  gst_registered boolean NOT NULL DEFAULT true,
  gstin          text,
  state_code     text NOT NULL,
  address_line1  text NOT NULL,
  address_line2  text,
  city           text NOT NULL,
  pin            text NOT NULL,
  bank_id        bigint,                         -- supplier_bank row used for this site
  tds_section    text,                           -- set by AP Finance at review (D15: site default section)
  vendor_site_id bigint                          -- Oracle site once linked
);
CREATE INDEX supplier_site_gstin ON supplier_site(gstin);

-- bank accounts: the full number is kept encrypted (AES-256-GCM, key DATA_KEY in .env) for the Oracle
-- load; screens and logs only ever see the last 4 digits. account_hash = same SHA-256 as view V12.
CREATE TABLE supplier_bank (
  id             bigserial PRIMARY KEY,
  case_id        bigint NOT NULL REFERENCES supplier_case(id) ON DELETE CASCADE,
  ifsc           text NOT NULL,
  bank_name      text,
  branch_name    text,
  holder_name    text NOT NULL,
  account_type   text NOT NULL,
  account_last4  text NOT NULL,
  account_hash   text NOT NULL,
  account_enc    text NOT NULL
);
CREATE INDEX supplier_bank_hash ON supplier_bank(account_hash);

-- documents (PAN card, GST certificate, cancelled cheque, Udyam, lower-deduction certificate, ...)
CREATE TABLE supplier_doc (
  id           bigserial PRIMARY KEY,
  case_id      bigint NOT NULL REFERENCES supplier_case(id) ON DELETE CASCADE,
  kind         text NOT NULL,
  ref_id       bigint,                           -- site or bank the document belongs to
  file_name    text NOT NULL,
  mime         text NOT NULL,
  size_bytes   int NOT NULL,
  sha256       text NOT NULL,
  content      bytea NOT NULL,
  uploaded_by  bigint NOT NULL REFERENCES app_user(id),
  uploaded_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO setting(key, value, description) VALUES
  ('supplier_invite_days', '7', 'Days a supplier invitation link stays valid (FSD A1)'),
  ('supplier_doc_max_mb', '3', 'Largest document a supplier may upload, in MB (PDF, JPG or PNG)')
ON CONFLICT (key) DO NOTHING;
