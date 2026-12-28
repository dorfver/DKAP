-- v48f (Decision Log 4.55 / 4.56 - 4.60 / 4.76 / 5.09 / 5.59 / BRS 4.69 - 5.55zg; tracker "Portal changes" rows 5 - 39,
-- Mitesh 18-Dec "finalized v48f", 22-Dec 19:43 - 20:26 "finalized", 23-Dec 11:31 "lets build v48f today including BRS")

-- ---------------------------------------------------------------- roles
-- row 36 / BRS: EXIM Team (advances with duty drawback claimed by Dorf Ketal; import payments, bank charges in BRS)
INSERT INTO role(code, name, description) VALUES ('EXIM_TEAM', 'EXIM Team',
  'Reviews advances whose PO has duty drawback claimed by Dorf Ketal (instead of AP Finance; paid from foreign currency inward) and owns the import / export bank items of the bank reconciliation. Under the AP Manager.')
ON CONFLICT (code) DO NOTHING;

-- ---------------------------------------------------------------- advances (rows 5, 6, 13, 36)
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS review_team text NOT NULL DEFAULT 'AP';   -- AP | EXIM
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS dbk jsonb;                                -- DBK fields of the PO at request time
INSERT INTO setting(key, value, description) VALUES ('advance_terms_pct', '{}',
  'Advance % allowed by PO payment terms whose text does not say it (tracker row 13). Key = Oracle terms name exactly, value = % of the PO basic value without GST (0 = no advance). Terms like "20% advance, 80% ..." are read from the text and need no row.')
ON CONFLICT (key) DO NOTHING;
UPDATE setting SET value = value || '{"ADVANCE_APM": {"days": 1, "esc1": null, "esc2": null}, "EXIM_REVIEW": {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": null}}'
 WHERE key = 'work_sla' AND NOT value ? 'ADVANCE_APM';

-- ---------------------------------------------------------------- PO copies (rows 18, 19, 21, 25)
ALTER TABLE po_copy ADD COLUMN IF NOT EXISTS approved_at timestamptz;          -- Oracle approved date of the revision (row 25: e-mail only from go-live)
ALTER TABLE po_copy ADD COLUMN IF NOT EXISTS checked_at timestamptz;           -- row 21: last look by the collector
ALTER TABLE po_copy ADD COLUMN IF NOT EXISTS reapproval_seen_at timestamptz;   -- row 19: PO not approved yet, wait quietly
ALTER TABLE po_copy ADD COLUMN IF NOT EXISTS waiting_note text;
ALTER TABLE po_copy DROP CONSTRAINT IF EXISTS po_copy_status_check;
ALTER TABLE po_copy ADD CONSTRAINT po_copy_status_check CHECK (status IN ('TO_PRINT','REQUESTED','DONE','FAILED','SKIPPED'));
-- row 25: the open-PO backlog of pre-loaded suppliers is not printed in bulk; such copies are printed with the PO copy button
UPDATE po_copy SET status='SKIPPED', last_error='Not printed in bulk (v48f, tracker row 25): press the PO copy button on the PO to print it'
 WHERE status='TO_PRINT' AND reason='ACTIVATION';
-- row 19: a copy that failed only because the PO was in reapproval is printed again once the PO is approved (quietly)
UPDATE po_copy SET status='TO_PRINT', attempts=0, last_error=NULL WHERE status='FAILED' AND last_error ~* 'reapproval|requires reapproval|not approved';
UPDATE setting SET value = value || '{"collectPerRun": 200, "collectTimeoutHours": 24}' WHERE key='po_copy' AND NOT value ? 'collectPerRun';

-- ---------------------------------------------------------------- agreement expiry notices (row 37)
CREATE TABLE IF NOT EXISTS agreement_notice (
  agreement_id bigint NOT NULL REFERENCES agreement(id),
  stage        int NOT NULL,                 -- the alert days, 30 or 7
  sent_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agreement_id, stage)
);
UPDATE setting SET value = value || '{"AGREEMENT_EXPIRY": {"days": 7, "esc1": null, "esc2": null}}' WHERE key = 'work_sla' AND NOT value ? 'AGREEMENT_EXPIRY';

-- ---------------------------------------------------------------- two TDS sections on one bill (row 33)
ALTER TABLE invoice_line ADD COLUMN IF NOT EXISTS tds_section text;     -- set by AP in AP review when the bill has two sections
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS split_of bigint REFERENCES invoice(id);
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS split_part text;           -- A, B ... (Oracle invoice number suffix)

-- ---------------------------------------------------------------- one-time vendor (row 9, design note 4.56 - 4.60)
ALTER TABLE index_item ADD COLUMN IF NOT EXISTS otv boolean NOT NULL DEFAULT false;      -- "One Time Vendor" in the mail body, or marked by the Indexer
ALTER TABLE index_item ADD COLUMN IF NOT EXISTS otv_by text;                             -- MAIL / INDEXER
ALTER TABLE index_item ADD COLUMN IF NOT EXISTS mail_body text;                          -- text of the mail (approval read from the chain)
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS otv jsonb;                                  -- payee, IFSC, last 4, method, approval evidence, bank check
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS otv_acct_enc text;                          -- bank account, encrypted (DATA_KEY)
CREATE INDEX IF NOT EXISTS invoice_otv_payee ON invoice((otv->>'payeeKey')) WHERE otv IS NOT NULL;
INSERT INTO setting(key, value, description) VALUES ('one_time_vendor',
  '{"limit": 50000, "maxPerPayee": 3, "supplierNumber": "10649", "sites": {"102": "DADRA", "722": "TALOJA", "1193": "DAHEJ", "1499": "FILTRA", "1801": "MUNDRA"}, "elecMethod": "DK_ELEC_METHOD", "onlineMethod": "DK_CHECK_METHOD", "dffContext": "One Time Supplier"}',
  'One-time vendor payments (design note, Decision Log 4.56 - 4.60): limit per payment (a change is approved by the AVP / VP Finance), payments allowed per payee (bank account + IFSC; online payments by name) before a vendor code is needed, Oracle supplier 10649 and its site per unit, payment methods (bank transfer / online), invoice DFF context. No TDS, no GST (tax team to note).')
ON CONFLICT (key) DO NOTHING;
UPDATE setting SET value = value || '{"ONE_TIME_VENDOR": {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": null}}' WHERE key = 'work_sla' AND NOT value ? 'ONE_TIME_VENDOR';

-- ---------------------------------------------------------------- Help page (row 26, Decision Log 4.76)
CREATE TABLE IF NOT EXISTS help_doc (
  id          bigserial PRIMARY KEY,
  role_code   text NOT NULL,                 -- role whose users see it; SUPPLIER for suppliers; ALL for everyone
  title       text NOT NULL,
  version     text NOT NULL DEFAULT '1.0',
  file_name   text NOT NULL,
  content     bytea NOT NULL,
  sha256      text NOT NULL,
  size_bytes  int NOT NULL,
  source      text NOT NULL DEFAULT 'UPLOAD' CHECK (source IN ('RELEASE','UPLOAD')),
  active      boolean NOT NULL DEFAULT true,
  uploaded_by bigint REFERENCES app_user(id),
  uploaded_at timestamptz NOT NULL DEFAULT now()
);

-- ================================================================ BANK RECONCILIATION (row 27; design 12b, B1 - B15, T1 - T22)
-- Bank accounts in the portal load (Mitesh's review 22-Dec, 32 accounts; Bank Account List v1.0). Phase 1 = Citi CC and Kotak CC.
CREATE SEQUENCE IF NOT EXISTS ref_bs START 1;   -- BS + 8 digits: statement
CREATE SEQUENCE IF NOT EXISTS ref_bq START 1;   -- BQ + 8 digits: reconciliation queue item
CREATE TABLE IF NOT EXISTS brs_account (
  id              bigserial PRIMARY KEY,
  bank_account_id bigint UNIQUE,                    -- Oracle CE_BANK_ACCOUNTS.BANK_ACCOUNT_ID
  bank_branch_id  bigint,
  bank_name       text NOT NULL,
  branch_name     text,
  account_num     text NOT NULL UNIQUE,             -- as in the bank file and CE (BANK_ACCOUNT_NUM)
  file_account    text,                             -- account as the file writes it, when different (SMBC 8817-CA-INR-1-10118401)
  currency        text NOT NULL DEFAULT 'INR',
  org_id          int,                              -- unit that owns the account (receipt method / activity lookups default)
  format          text NOT NULL CHECK (format IN ('BAI2','MT940','ICICI_CSV','TABLE','TYPED')),
  bank_code       text NOT NULL DEFAULT 'OTHER',    -- KOTAK, CITI, JPM, HSBC, SMBC, HDFC, ICICI, DBS, BOB, SBI
  channel         text NOT NULL CHECK (channel IN ('H2H','EMAIL','UPLOAD')),
  phase           int NOT NULL DEFAULT 1,
  load_to_oracle  boolean NOT NULL DEFAULT false,   -- the portal writes the statement into Oracle's interface (5.53)
  auto_post       boolean NOT NULL DEFAULT true,    -- stop switch (B13): false = read, check and queue only
  debit_code      text,                             -- Oracle transaction code for debits / credits when the bank gives none (Kotak MSCD / MSCC)
  credit_code     text,
  charge_code     text NOT NULL DEFAULT 'DKPC',     -- misc payment, matching against Misc, Create = N (5.05 / 5.55h)
  return_code     text NOT NULL DEFAULT 'DKRT',     -- returns (5.17)
  file_due_time   text NOT NULL DEFAULT '10:00',    -- IST; no statement of the previous working day by then -> T1
  active          boolean NOT NULL DEFAULT true,
  note            text,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS brs_file (
  id          bigserial PRIMARY KEY,
  channel     text NOT NULL CHECK (channel IN ('H2H','EMAIL','UPLOAD')),
  file_name   text NOT NULL,
  sha256      text NOT NULL UNIQUE,                 -- a file is read once (one source per account, never two)
  content     bytea NOT NULL,
  mail_from   text,
  uploaded_by bigint REFERENCES app_user(id),
  status      text NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','READ','NOT_READ','IGNORED')),
  error       text,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS brs_statement (
  id               bigserial PRIMARY KEY,
  ref              text UNIQUE NOT NULL DEFAULT next_ref('BS'),
  file_id          bigint REFERENCES brs_file(id),
  account_id       bigint NOT NULL REFERENCES brs_account(id),
  statement_number text NOT NULL,                  -- Oracle STATEMENT_NUMBER (Kotak ":20: - DD-MON-YY", Citi YYMMDD, others YYMMDD)
  statement_date   date NOT NULL,
  opening          numeric(16,2), closing numeric(16,2),
  total_dr         numeric(16,2), total_cr numeric(16,2), dr_count int, cr_count int,
  status           text NOT NULL DEFAULT 'READ' CHECK (status IN ('READ','CHECK_FAILED','PREPARED','LOADED','IMPORTING','IMPORTED','RECONCILED','ERROR','HELD')),
  checks           jsonb NOT NULL DEFAULT '[]',
  oracle_header_id bigint,
  import_req       bigint, recon_req bigint,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, statement_number)
);
CREATE INDEX IF NOT EXISTS brs_statement_acct_date ON brs_statement(account_id, statement_date);
CREATE TABLE IF NOT EXISTS brs_line (
  id               bigserial PRIMARY KEY,
  statement_id     bigint NOT NULL REFERENCES brs_statement(id),
  line_no          int NOT NULL,
  trx_date         date NOT NULL, value_date date,
  dc               text NOT NULL CHECK (dc IN ('D','C')),
  amount           numeric(16,2) NOT NULL,
  bank_code        text, text text, bank_ref text, bank_number text, customer_ref text, utr text,
  item_type        text,                            -- T2 ... T22 (null = closed by a rule)
  rule             text,                            -- rule that identified the line (audit trail)
  trx_code         text,                            -- code written on the interface / statement line
  number_written   text,                            -- BANK_TRX_NUMBER written by the portal
  org_id           int,                             -- unit (charges, drawback)
  activity_id      bigint, receipt_method_id bigint,
  receipt_number   text, receipt_id bigint,         -- AR misc receipt made by the portal
  oracle_line_id   bigint,                          -- CE_STATEMENT_LINES.STATEMENT_LINE_ID after import
  oracle_status    text,                            -- UNRECONCILED / RECONCILED / ERROR (read back)
  matched_to       text,                            -- what Oracle matched it to (payment / receipt / cashflow)
  status           text NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','NUMBERED','CHARGE','QUEUE','WAITING','RECONCILED','EXTERNAL')),
  note             text,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (statement_id, line_no)
);
CREATE INDEX IF NOT EXISTS brs_line_open ON brs_line(status) WHERE status IN ('QUEUE','WAITING','NUMBERED','CHARGE');
-- charge rules (B4): words in the bank text -> charge kind; unit source per kind (B5 - B10); one person decides a new rule (5.15)
CREATE TABLE IF NOT EXISTS brs_charge_rule (
  id          bigserial PRIMARY KEY,
  bank_code   text NOT NULL,                        -- KOTAK, CITI ... or ANY
  words       text NOT NULL,                        -- words that must all be in the text (case ignored), e.g. "GUARANTEE COMMISSION"
  kind        text NOT NULL CHECK (kind IN ('BANK','BG','EXPORT','IMPORT','GST')),
  unit_source text NOT NULL CHECK (unit_source IN ('PAYMENT_REF','RECEIPT_REF','BG_REGISTER','FIXED','CHARGE_OF_LINE')),
  fixed_org_id int,
  limit_inr   numeric(14,2) NOT NULL DEFAULT 50000, -- above: T6 (B13)
  active      boolean NOT NULL DEFAULT true,
  decided_by  bigint REFERENCES app_user(id),
  decided_at  timestamptz NOT NULL DEFAULT now(),
  note        text
);
-- bank reference -> unit, kept once a person picks it (6a source 2)
CREATE TABLE IF NOT EXISTS brs_ref_unit (
  bank_ref   text PRIMARY KEY,
  org_id     int NOT NULL,
  set_by     bigint REFERENCES app_user(id),
  set_at     timestamptz NOT NULL DEFAULT now(),
  note       text
);
-- owners per item type and bank account (5.36): 1st and 2nd owner, set by AP Admin with maker-checker (Masters > BRS owners)
CREATE TABLE IF NOT EXISTS brs_owner (
  id          bigserial PRIMARY KEY,
  item_type   text NOT NULL,                        -- T1 ... T22
  account_id  bigint REFERENCES brs_account(id),    -- null = every account
  owner1_id   bigint REFERENCES app_user(id),
  owner2_id   bigint REFERENCES app_user(id),
  status      text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACTIVE','ENDED','REJECTED')),
  requested_by bigint REFERENCES app_user(id),
  decided_by  bigint REFERENCES app_user(id),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS brs_owner_uk ON brs_owner(item_type, COALESCE(account_id, 0)) WHERE status='ACTIVE';
-- work queue (exceptions only)
CREATE TABLE IF NOT EXISTS brs_queue (
  id          bigserial PRIMARY KEY,
  ref         text UNIQUE NOT NULL DEFAULT next_ref('BQ'),
  account_id  bigint REFERENCES brs_account(id),
  line_id     bigint REFERENCES brs_line(id),
  statement_id bigint REFERENCES brs_statement(id),
  item_type   text NOT NULL,
  title       text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}',          -- candidates, amounts, texts
  owner_id    bigint REFERENCES app_user(id),
  owner_role  text,
  status      text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE','CANCELLED')),
  resolution  jsonb,
  decided_by  bigint REFERENCES app_user(id),
  decided_at  timestamptz,
  tries       int NOT NULL DEFAULT 0,
  last_try_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS brs_queue_open ON brs_queue(status, item_type);
CREATE UNIQUE INDEX IF NOT EXISTS brs_queue_line_open ON brs_queue(line_id) WHERE status='OPEN' AND line_id IS NOT NULL;
-- customs duty drawback scrolls (B15): uploaded by the EXIM Team from ICEGATE
CREATE TABLE IF NOT EXISTS brs_scroll (
  id          bigserial PRIMARY KEY,
  sb_number   text NOT NULL, sb_date date,
  scroll_no   text NOT NULL, scroll_date date NOT NULL,
  amount      numeric(14,2) NOT NULL,
  port        text,
  org_id      int,                                  -- from the shipping bill in the customs master
  line_id     bigint REFERENCES brs_line(id),       -- bank line it was matched to
  uploaded_by bigint REFERENCES app_user(id),
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sb_number, scroll_no)
);
-- monthly BRS (B14): prepared and reviewed by two different people
CREATE TABLE IF NOT EXISTS brs_month (
  id           bigserial PRIMARY KEY,
  account_id   bigint NOT NULL REFERENCES brs_account(id),
  month        text NOT NULL,                       -- YYYY-MM
  bank_balance numeric(16,2), book_balance numeric(16,2),
  items        jsonb NOT NULL DEFAULT '[]',         -- open items with age at month end
  status       text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PREPARED','REVIEWED','RETURNED')),
  prepared_by  bigint REFERENCES app_user(id), prepared_at timestamptz,
  reviewed_by  bigint REFERENCES app_user(id), reviewed_at timestamptz,
  note         text,
  UNIQUE (account_id, month)
);
-- every Oracle step of the module (audit trail: what was written, old and new value, request ids)
CREATE TABLE IF NOT EXISTS brs_log (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  statement_id bigint, line_id bigint, queue_id bigint,
  step       text NOT NULL, status text NOT NULL, message text, request_id bigint, detail jsonb
);
CREATE INDEX IF NOT EXISTS brs_log_stmt ON brs_log(statement_id, at);

INSERT INTO setting(key, value, description) VALUES ('brs',
  '{"enabled": false, "inboxDir": "/data/brs-inbox", "mailFolder": "Bank statements", "chargeLimit": 50000, "fixedUnit": 722, "laterMatchDays": 10, "importRateTolerancePct": 2.5, "importDueWindowDays": 7, "drawbackWindowDays": 20, "cmRespKey": null, "arRespKeys": {}}',
  'Bank reconciliation (BRS, Decision Log 5.20 / 5.53): enabled = the portal reads, checks and loads statements and runs the rules; inboxDir = H2H drop folder on the portal server; mailFolder = Outlook folder of the portal mailbox for redirected statement mails (never the Indexer); chargeLimit = B13 limit per charge; fixedUnit = unit of DD / cheque charges (B9, Taloja 722); laterMatchDays = window for B12 / T17 entries; import bill rate tolerance and due-date window (B7); drawback window after the scroll date (B15); optional Cash Management / Receivables responsibility keys of DK_AP_PORTAL (empty = found by unit).')
ON CONFLICT (key) DO NOTHING;
INSERT INTO setting(key, value, description) VALUES ('brs_activities', '{}',
  'Receivables activities and receipt methods for portal-made bank charge receipts, per unit and charge kind: {"1801": {"BANK": 38026, "BG": ..., "EXPORT": 38034, "IMPORT": ..., "methods": {"35013": 101015, "63011": 49011}}}. Filled from the Oracle set-up (design 6a: activities exist in all 5 units).')
ON CONFLICT (key) DO NOTHING;
UPDATE setting SET value = value || '{"BRS_ITEM": {"days": 2, "esc1": "REPORTING_MANAGER", "esc2": null}}' WHERE key = 'work_sla' AND NOT value ? 'BRS_ITEM';

-- phase 1 accounts (tested on EBS_TEST: Kotak 5.44, Citi 5.47 / 5.55n). Others are added in Masters > Bank accounts (BRS).
INSERT INTO brs_account(bank_account_id, bank_branch_id, bank_name, branch_name, account_num, currency, format, bank_code, channel, phase, load_to_oracle, debit_code, credit_code, note)
VALUES (63011, 965919, 'KOTAK MAHINDRA BANK', 'MUMBAI-ANDHERI EAST', '8411794945', 'INR', 'MT940', 'KOTAK', 'H2H', 1, true, 'MSCD', 'MSCC', 'Kotak CC (phase 1)'),
       (35013, 36393, 'Citibank N.A.', 'MUMBAI', '344808015', 'INR', 'BAI2', 'CITI', 'H2H', 1, true, NULL, NULL, 'Citi CC (phase 1)')
ON CONFLICT DO NOTHING;
-- first charge rules from the October history (214 right, 0 wrong); Finance checks them in Masters > BRS charge rules (B4)
INSERT INTO brs_charge_rule(bank_code, words, kind, unit_source, fixed_org_id, note) VALUES
 ('KOTAK','GUARANTEE COMMISSION','BG','BG_REGISTER',NULL,'B5: unit from the sales document of the guarantee'),
 ('KOTAK','BG COMMISSION','BG','BG_REGISTER',NULL,'B5'),
 ('KOTAK','IMPORT BILL','IMPORT','PAYMENT_REF',NULL,'B6: unit of the supplier payment of the bill'),
 ('KOTAK','SWIFT CHARGES','IMPORT','PAYMENT_REF',NULL,'B6'),
 ('KOTAK','REMITTANCE CHARGES','IMPORT','PAYMENT_REF',NULL,'B6'),
 ('KOTAK','DD ISSUE','BANK','FIXED',722,'B9: fixed unit Taloja 722'),
 ('KOTAK','CHEQUE','BANK','FIXED',722,'B9'),
 ('KOTAK','GOODS AND SERVICES TAX','GST','CHARGE_OF_LINE',NULL,'B10: activity and unit of its charge'),
 ('CITI','EXPORT BILL','EXPORT','RECEIPT_REF',NULL,'B8: unit from the receipt of the bill (C0126...)'),
 ('CITI','COMMISSION','EXPORT','RECEIPT_REF',NULL,'B8'),
 ('ANY','GST','GST','CHARGE_OF_LINE',NULL,'B10')
ON CONFLICT DO NOTHING;
INSERT INTO brs_charge_rule(bank_code, words, kind, unit_source, note) VALUES ('CITI','CODE:698','EXPORT','RECEIPT_REF','B8: Citi charge code 698 (5.55n: 34 of 34)') ON CONFLICT DO NOTHING;
