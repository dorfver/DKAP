-- v48l (tracker rows 63 - 65, Decision Log 5.99zzzz5 / 5.99zzzz13 / 5.99zzzz14, Mitesh 31-Dec "finalized", build 21:13)

-- ================================================================ row 63: BRS-only roles
INSERT INTO role(code, name, description) VALUES
 ('BRS_PREPARER', 'BRS Preparer', 'Bank reconciliation only: daily statements (upload, retry), the BRS work queue, charge rules, drawback scrolls and preparing the monthly BRS; can be a BRS owner. Nothing else in AP. Never also BRS Reviewer.'),
 ('BRS_REVIEWER', 'BRS Reviewer', 'Bank reconciliation only: reviews and signs (or returns) the monthly BRS (T21), may stop / start automatic posting of an account, sees the other BRS pages. Never also BRS Preparer.')
ON CONFLICT (code) DO NOTHING;
-- open BRS items keep their owner; the role that may act on them moves to the BRS roles (AP Finance / AP Manager now view only)
UPDATE brs_queue SET owner_role = 'BRS_PREPARER' WHERE status = 'OPEN' AND owner_role = 'AP_FINANCE';
UPDATE brs_queue SET owner_role = 'BRS_REVIEWER' WHERE status = 'OPEN' AND owner_role = 'AP_MANAGER';

-- ================================================================ row 64: set-up review of 31-Dec (Document1 / Document2)
-- BRS activities: own page (Masters › Bank Reconciliation › BRS Activities); the receipt method of an account only in
-- Masters › AR Receipt Methods, so the per-account methods kept in this setting are dropped
UPDATE setting SET value = COALESCE((SELECT jsonb_object_agg(k, CASE WHEN jsonb_typeof(v) = 'object' THEN v - 'methods' ELSE v END)
                                       FROM jsonb_each(value) AS e(k, v)), '{}'::jsonb),
       description = 'Per unit: the Oracle Receivables activity (miscellaneous cash) of each bank charge kind – bank, bank guarantee, export, import, GST, drawback. Picked from Oracle (views v1.46). The receipt method of a bank account is in Masters › AR Receipt Methods. Page: Masters › Bank Reconciliation › BRS Activities.'
 WHERE key = 'brs_activities' AND jsonb_typeof(value) = 'object';
-- advance %: terms text, then the PO's Note to Vendor, then this list
UPDATE setting SET description = 'Advance % of Oracle PO payment terms, used only when neither the terms text ("20% advance …") nor the PO''s Note to Vendor ("30% advance …") says it. Terms are picked from Oracle''s payment terms list. May stay empty.'
 WHERE key = 'advance_terms_pct';
-- AR deduction activities: the activity's GL account shown next to it (view only, filled from Oracle)
ALTER TABLE ar_activity_map ADD COLUMN IF NOT EXISTS account text;
UPDATE ar_activity_map m SET account = l.attrs->>'account'
  FROM lov_value l WHERE l.set_code = 'ora_ar_activity' AND l.code = m.receivables_trx_id::text AND m.account IS NULL;

-- AR sales persons: no Oracle salesperson any more. A person of the employee master, or a Dorf Ketal e-mail of someone not in the
-- India employee master; the master's e-mail can be replaced by a @dorfketal.com address (the request's reason says why).
ALTER TABLE ar_sales_person ADD COLUMN IF NOT EXISTS email_given text;
ALTER TABLE ar_sales_person ADD COLUMN IF NOT EXISTS region text;
COMMENT ON COLUMN ar_sales_person.salesrep IS 'v48l: the sales person''s name (from the employee master, or typed with email_given); no longer the Oracle salesperson';

-- AR sales person rules (Mitesh's rule file): which sales person(s) and region an outstanding invoice belongs to
CREATE TABLE IF NOT EXISTS ar_sales_rule (
  id                bigserial PRIMARY KEY,
  priority          int NOT NULL DEFAULT 100,        -- lower = tried first; the load sets it from how specific the rule is
  customer_number   text,                            -- Oracle customer (account) number; empty = any customer
  customer_name     text,                            -- as in the file, for people only
  org_id            int,                             -- empty = any unit
  location_contains text,                            -- bill-to / ship-to city or site name contains one of these (comma separated)
  product_contains  text,                            -- an invoice line description contains one of these (comma separated)
  product_excludes  text,                            -- and no line contains any of these
  doc_type          text,                            -- the transaction type contains this (SCRAP)
  warehouse_code    text,                            -- a line warehouse code or a site name contains this
  no_statement      boolean NOT NULL DEFAULT false,  -- FPS, Intercompany, Scrap: no statement e-mail (Mitesh 31-Dec 20:32)
  sales_person_ids  bigint[] NOT NULL DEFAULT '{}',  -- one or two sales persons; both get the statement
  region            text,
  note              text,                            -- the rule file's "Logic - description"
  status            text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ar_sales_rule_cust ON ar_sales_rule(customer_number) WHERE status = 'ACTIVE';

-- one Excel load of the rules = one batch, applied only after a second AR approver / AR Head approves (maker-checker)
CREATE TABLE IF NOT EXISTS ar_sales_rule_load (
  id           bigserial PRIMARY KEY,
  file_name    text,
  rows         jsonb NOT NULL,                       -- the rules as read, with the sales persons to add
  report       jsonb NOT NULL DEFAULT '[]',          -- warnings per row
  status       text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  uploaded_by  bigint REFERENCES app_user(id),
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  decided_by   bigint REFERENCES app_user(id),
  decided_at   timestamptz,
  note         text
);

-- an invoice whose rules disagree (two rules, different persons) or that no rule covers: the AR preparer confirms
CREATE TABLE IF NOT EXISTS ar_invoice_sales (
  customer_trx_id  bigint PRIMARY KEY,
  org_id           int,
  trx_number       text,
  sales_person_ids bigint[] NOT NULL DEFAULT '{}',
  no_statement     boolean NOT NULL DEFAULT false,
  region           text,
  rule_id          bigint,
  confirmed_by     bigint REFERENCES app_user(id),
  confirmed_at     timestamptz NOT NULL DEFAULT now(),
  note             text
);
ALTER TABLE ar_statement ADD COLUMN IF NOT EXISTS skipped jsonb;   -- invoices left out of the statement run (no person, to confirm)
