-- 19-Nov (Mitesh's review of Release 1): lists of values, more user details, user administration by Admin.

-- Lists of values taken from Oracle (GL value sets, OUs, inventory orgs, locations, DK GSTINs) and portal lists.
-- Loaded now from the Oracle extracts; refreshed nightly from the XXDK_AP_PORTAL_*_V views once they exist (Release 2).
CREATE TABLE lov_value (
  set_code   text NOT NULL,
  code       text NOT NULL,
  meaning    text NOT NULL,
  parent     text,                       -- e.g. ORG_ID for an inventory org, inventory org for a location
  attrs      jsonb NOT NULL DEFAULT '{}',
  enabled    boolean NOT NULL DEFAULT true,
  source     text NOT NULL,
  loaded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (set_code, code)
);
CREATE INDEX lov_value_parent ON lov_value(set_code, parent);

-- More details when a DK staff user is created (Mitesh, 19-Nov)
ALTER TABLE app_user
  ADD COLUMN mobile       text,
  ADD COLUMN ou_access    int[] NOT NULL DEFAULT '{}',     -- ORG_IDs the user may work in
  ADD COLUMN valid_until  date,                              -- optional; the login ends after this date
  ADD COLUMN request_ref  text;                              -- who asked for the user and why (e-mail / ticket)
CREATE UNIQUE INDEX app_user_employee_code ON app_user(employee_code) WHERE employee_code IS NOT NULL AND status <> 'ENDED';

-- Default values for the fixed segments (Mitesh, 19-Nov)
ALTER TABLE employee ALTER COLUMN seg_intercompany SET DEFAULT '00';
ALTER TABLE employee ALTER COLUMN seg_future1 SET DEFAULT '0000';
ALTER TABLE employee ALTER COLUMN seg_future2 SET DEFAULT '000';
