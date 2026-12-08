-- 001_core.sql  DK AP Portal, Release 1: users, roles, approvals, audit, settings, masters
-- PostgreSQL 16. All times are stored in UTC (timestamptz).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------- users
CREATE TABLE app_user (
  id                 bigserial PRIMARY KEY,
  login_id           text NOT NULL UNIQUE,              -- e-mail address, lower case
  full_name          text NOT NULL,
  user_type          text NOT NULL CHECK (user_type IN ('STAFF','SUPPLIER')),
  employee_code      text,                              -- DK staff: employee master code
  supplier_ref       text,                              -- suppliers: portal / Oracle supplier ref (later releases)
  password_hash      text,
  password_set_at    timestamptz,
  status             text NOT NULL DEFAULT 'INVITED'
                     CHECK (status IN ('INVITED','ACTIVE','LOCKED','DISABLED','ENDED')),
  failed_attempts    int  NOT NULL DEFAULT 0,
  locked_until       timestamptz,
  last_login_at      timestamptz,
  end_date           date,
  disabled_reason    text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  created_by         bigint REFERENCES app_user(id)
);

CREATE TABLE password_history (
  id            bigserial PRIMARY KEY,
  app_user_id   bigint NOT NULL REFERENCES app_user(id),
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- one-time tokens: set-password links (SETPW) and login codes (OTP)
CREATE TABLE auth_token (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_user_id   bigint NOT NULL REFERENCES app_user(id),
  purpose       text NOT NULL CHECK (purpose IN ('SETPW','OTP')),
  secret_hash   text NOT NULL,
  expires_at    timestamptz NOT NULL,
  attempts      int NOT NULL DEFAULT 0,
  consumed_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_session (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    text NOT NULL UNIQUE,
  app_user_id   bigint NOT NULL REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  ended_at      timestamptz,
  ip            text
);

-- ---------------------------------------------------------------- roles (D36)
CREATE TABLE role (
  code        text PRIMARY KEY,
  name        text NOT NULL,
  description text NOT NULL
);
INSERT INTO role VALUES
 ('SUPPLIER',    'Supplier',      'Supplier contact: own bills, POs, payments, documents'),
 ('REQUESTER',   'DK Requester',  'Raises advance requests and answers internal queries'),
 ('APPROVER',    'Approver',      'Approves or sends back bills and advances'),
 ('AP_FINANCE',  'AP Finance',    'AP review, Oracle posting, masters, approvals of changes'),
 ('MASTER_DATA', 'Master Data',   'Supplier master checks and Oracle supplier creation'),
 ('ADMIN',       'Admin',         'Users, settings and jobs; cannot approve bills or suppliers');

CREATE TABLE role_grant (
  id            bigserial PRIMARY KEY,
  app_user_id   bigint NOT NULL REFERENCES app_user(id),
  role_code     text NOT NULL REFERENCES role(code),
  org_id        int,                                   -- NULL = all OUs in scope
  status        text NOT NULL CHECK (status IN ('PENDING','ACTIVE','REJECTED','REVOKED')),
  reason        text,
  requested_by  bigint NOT NULL REFERENCES app_user(id),
  requested_at  timestamptz NOT NULL DEFAULT now(),
  decided_by    bigint REFERENCES app_user(id),
  decided_at    timestamptz,
  decision_note text,
  revoked_by    bigint REFERENCES app_user(id),
  revoked_at    timestamptz
);
CREATE INDEX role_grant_user ON role_grant(app_user_id) WHERE status = 'ACTIVE';

-- ---------------------------------------------------------------- change requests (maker / checker)
CREATE TABLE change_request (
  id            bigserial PRIMARY KEY,
  entity        text NOT NULL,          -- e.g. employee, business_line_map, setting
  entity_key    text NOT NULL,          -- primary key of the row affected
  action        text NOT NULL CHECK (action IN ('CREATE','UPDATE','END')),
  payload       jsonb NOT NULL,         -- new values
  before_value  jsonb,                  -- values when requested
  reason        text,
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
  requested_by  bigint NOT NULL REFERENCES app_user(id),
  requested_at  timestamptz NOT NULL DEFAULT now(),
  decided_by    bigint REFERENCES app_user(id),
  decided_at    timestamptz,
  decision_note text
);
CREATE INDEX change_request_pending ON change_request(status, entity);

-- ---------------------------------------------------------------- audit trail (read-only for everyone)
CREATE TABLE audit_event (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor_id    bigint REFERENCES app_user(id),
  action      text NOT NULL,
  entity      text,
  entity_key  text,
  old_value   jsonb,
  new_value   jsonb,
  ip          text
);
CREATE INDEX audit_entity ON audit_event(entity, entity_key);
-- the application user has no UPDATE/DELETE on audit_event (see deploy/db_grants.sql)

-- ---------------------------------------------------------------- outgoing mail log (login codes, links, alerts)
CREATE TABLE mail_outbox (
  id          bigserial PRIMARY KEY,
  to_address  text NOT NULL,
  subject     text NOT NULL,
  body        text NOT NULL,
  status      text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','SENT','FAILED','LOGGED')),
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);

-- ---------------------------------------------------------------- settings (changed through change_request)
CREATE TABLE setting (
  key          text PRIMARY KEY,
  value        jsonb NOT NULL,
  description  text NOT NULL,
  updated_by   bigint REFERENCES app_user(id),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
INSERT INTO setting(key, value, description) VALUES
 ('otp_valid_minutes',        '10',   'Login code validity in minutes'),
 ('otp_max_attempts',         '5',    'Wrong login code tries before the code is void'),
 ('login_max_attempts',       '5',    'Wrong password tries before the account locks'),
 ('lock_minutes',             '15',   'Lock time after too many wrong tries'),
 ('idle_minutes',             '30',   'Session ends after this many idle minutes'),
 ('password_min_length',      '12',   'Minimum password length'),
 ('password_max_age_days',    '90',   'Password must be changed after this many days'),
 ('password_history',         '5',    'Last passwords that cannot be reused'),
 ('inactive_disable_days',    '90',   'Accounts unused this long are disabled'),
 ('setpw_link_hours',         '24',   'Validity of a set-password link'),
 ('invite_link_days',         '7',    'Validity of a supplier invite link (FSD A1)'),
 ('late_gst_cutoff_fy2025_26','"2026-09-30"', 'Late GST documents: cut-off date for FY 2025-26 documents (D12, 17-Nov)'),
 ('late_gst_reply_days',      '2',    'Days a supplier has to accept a late GST document without GST (D12)'),
 ('ai_monthly_cap_inr',       '0',    'AI reading monthly spend cap in INR (0 = AI off)');

-- ---------------------------------------------------------------- masters
-- OU / location master (DK_EBS_OU_Org_Location_GST_Master, location map TSD / FSD s.8)
CREATE TABLE ou_location (
  id                 serial PRIMARY KEY,
  org_id             int  NOT NULL,
  ou_name            text NOT NULL,
  company_segment    text NOT NULL,
  inv_org_id         int  NOT NULL,
  location_id        int  NOT NULL,
  location_code      text NOT NULL,
  dashboard_location text NOT NULL,     -- Taloja, Malad HO, Dadra, Dahej, Lote, Mundra, Jamnagar
  dk_gstin           text NOT NULL,
  state_code         text NOT NULL,
  location_segment   text NOT NULL,     -- GL segment 6
  sez                boolean NOT NULL DEFAULT false,
  isd                boolean NOT NULL DEFAULT false,
  active             boolean NOT NULL DEFAULT true,
  note               text,
  UNIQUE (org_id, inv_org_id, location_id)
);

CREATE TABLE employee (
  code             text PRIMARY KEY,
  name             text NOT NULL,
  unit             text,
  location         text,
  department       text,
  business_line    text,
  seg_company      text,
  seg_product      text,
  seg_client       text,
  seg_cost_centre  text,
  seg_location     text,
  seg_intercompany text,
  seg_future1      text,
  seg_future2      text,
  reporting_manager text,
  status           text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  end_date         date,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE business_line_map (
  business_line  text PRIMARY KEY,
  product_code   text,              -- NULL = not mapped (not sold / mixed)
  note           text,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ineligible_hsn (
  code        text PRIMARY KEY,     -- full code or 4/6-digit start
  kind        text NOT NULL CHECK (kind IN ('HSN','SAC')),
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE advance_requester (
  id               serial PRIMARY KEY,
  employee_code    text NOT NULL REFERENCES employee(code),
  org_id           int NOT NULL,
  location         text,
  purpose          text NOT NULL,
  approver_code    text NOT NULL REFERENCES employee(code),
  value_limit_inr  numeric(15,2),
  valid_from       date NOT NULL,
  valid_to         date,
  CHECK (employee_code <> approver_code)
);

-- portal reference: plain 7-digit running number, one series for all OUs and years (FSD B4)
CREATE SEQUENCE portal_ref_seq START WITH 1000001 MINVALUE 1000001 MAXVALUE 9999999;
