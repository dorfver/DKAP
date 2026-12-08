-- v43g (Mitesh review 24-Nov, Document2)
-- 2: each agreed charge has its own account (defaults from the agreement's account)
ALTER TABLE agreement_charge ADD COLUMN IF NOT EXISTS gl_account text;

-- 5/6: one access request per user creation or access change (Mitesh 24-Nov: "it should be only one as it is one single request");
-- the roles asked for in it (one role_grant per role and OU) are approved or rejected together by a second Admin
CREATE TABLE IF NOT EXISTS access_request (
  id            bigserial PRIMARY KEY,
  app_user_id   bigint NOT NULL REFERENCES app_user(id),
  kind          text NOT NULL CHECK (kind IN ('NEW_USER','CHANGE')),
  reason        text,
  removed       jsonb NOT NULL DEFAULT '[]',     -- roles removed in the same change (applied at once: they only reduce access)
  ou_before     int[],
  ou_after      int[],
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
  requested_by  bigint NOT NULL REFERENCES app_user(id),
  requested_at  timestamptz NOT NULL DEFAULT now(),
  decided_by    bigint REFERENCES app_user(id),
  decided_at    timestamptz,
  decision_note text
);
ALTER TABLE role_grant ADD COLUMN IF NOT EXISTS request_id bigint REFERENCES access_request(id);
-- pending grants from before v43g: one request per user, requester and reason
DO $$
DECLARE r record; rid bigint;
BEGIN
  FOR r IN SELECT app_user_id, requested_by, reason, min(requested_at) AS at FROM role_grant WHERE status='PENDING' AND request_id IS NULL GROUP BY 1,2,3 LOOP
    INSERT INTO access_request(app_user_id, kind, reason, requested_by, requested_at) VALUES (r.app_user_id, 'CHANGE', r.reason, r.requested_by, r.at) RETURNING id INTO rid;
    UPDATE role_grant SET request_id=rid WHERE status='PENDING' AND request_id IS NULL AND app_user_id=r.app_user_id AND requested_by=r.requested_by AND reason IS NOT DISTINCT FROM r.reason;
  END LOOP;
END $$;

-- 11: advances to any Oracle supplier (Mitesh 24-Nov: "only two suppliers are showing"): a supplier not on the portal gets a
-- reference record built from Oracle (V11 sites), with no portal user; inviting it later turns it into a normal invitation
ALTER TABLE supplier_case ADD COLUMN IF NOT EXISTS oracle_only boolean NOT NULL DEFAULT false;
-- 12: advance against a PO, an agreement or neither (Non-PO, with the PI if there is one)
ALTER TABLE invoice DROP CONSTRAINT IF EXISTS invoice_against_kind_check;
ALTER TABLE invoice ADD CONSTRAINT invoice_against_kind_check CHECK (against_kind IN ('PO','AGREEMENT','NONPO'));

-- 22: debit note / bill in Oracle shows the voucher number (document sequence) and GL date instead of the Oracle invoice id
ALTER TABLE ora_invoice ADD COLUMN IF NOT EXISTS doc_sequence_value text;

-- 20/24: "Save" on every new transaction (Mitesh 24-Nov): a form saved part-filled is kept per user and listed under its menu
CREATE TABLE IF NOT EXISTS form_draft (
  id          bigserial PRIMARY KEY,
  app_user_id bigint NOT NULL REFERENCES app_user(id),
  form        text NOT NULL,                 -- e.g. debit_note, advance, master:recurring_schedule, invite, user
  title       text NOT NULL,
  data        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS form_draft_user ON form_draft(app_user_id, form);

-- C5 / decision 10o (for Direct Tax team review, not final): foreign-supplier invoices go to a Direct Tax review as soon as they
-- are submitted; Direct Tax confirms section, rate and treaty (TRC / Form 10F); Form 15CA / 15CB is recorded before payment.
INSERT INTO role VALUES ('DIRECT_TAX', 'Direct Tax', 'Reviews TDS on foreign-supplier invoices (Sec 195 / 393), treaty and Form 15CA / 15CB; cannot approve bills') ON CONFLICT DO NOTHING;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS dt_status   text CHECK (dt_status IN ('PENDING','CONFIRMED','QUERY'));
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS dt_review   jsonb;          -- section, rate, treaty, trc, form10f, note
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS dt_by       bigint REFERENCES app_user(id);
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS dt_at       timestamptz;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS form15      jsonb;          -- {kind:'15CA'|'15CB'|'BOTH'|'NOT_NEEDED', ackNo, date, by, at}
-- C4 / decision 10n: RCM on import of services as flagged on the supplier's Oracle site (V30), for Tax team review
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS rcm_source  text;           -- ORACLE_SITE when applied from the site flag

-- P5 company document expiry alerts (Mitesh 24-Nov "do it now"): documents with a validity (lower deduction certificate, TRC,
-- Form 10F, quality / ISO certificate, MSME declaration for the year) carry their valid-to date; alerts 30 days before and on expiry
ALTER TABLE supplier_doc ADD COLUMN IF NOT EXISTS valid_to date;
ALTER TABLE supplier_doc ADD COLUMN IF NOT EXISTS alerted text;      -- last alert sent: SOON / EXPIRED
INSERT INTO setting(key, value, description) VALUES
  ('doc_expiry_alert_days', '30', 'Days before a supplier document expires that the supplier and AP Finance are alerted (P5)'),
  ('doc_expiry_kinds', '["LDC","TRC","FORM10F","QUALITY","MSME_DECL","UDYAM"]', 'Supplier document kinds that have a valid-to date (P5)')
ON CONFLICT (key) DO NOTHING;
