-- v48g (Decision Log 5.51 - 5.99zzi; tracker "Portal changes" rows 40 - 54 = AR receipt automation G1 - G15, rows 14 / 15 = bank
-- guarantees; Mitesh 25-Dec 13:08 "finalized" (AR scope), 15:02 "finalized - this goes in v48g. please build it." (bank guarantees)).
-- Design: AR receipt automation design note (signed off 25-Dec 12:48, 5.99zzb), claude/DK_AP_Bank_Guarantee_Design.md.
-- Everything ships switched off (setting ar_receipts.enabled = false; bg_control dates empty) until UAT and the Oracle objects
-- (package v4.1, views v1.41) are validated on EBS_TEST.

-- ---------------------------------------------------------------- roles
INSERT INTO role(code, name, description) VALUES
 ('AR_TEAM',     'AR team (preparer)', 'Receivables: confirms the customer of a bank credit, reads the advice, picks invoices and deductions, prepares receipts. Cannot approve own work or post to Oracle.'),
 ('AR_APPROVER', 'AR approver',        'Receivables: approves or returns prepared receipts and deductions within the approval limit of the currency. Cannot change what she approves.'),
 ('AR_HEAD',     'AR Head',            'Receivables: approves receipts and deductions above the AR approver''s limit; approves AR master changes.'),
 ('SALES_HOD',   'Sales HOD',          'Approves KPI / penalty deductions taken by customers before the AR team books them.'),
 ('SUPPLY_CHAIN','Supply Chain (LD)',  'Approves LD deductions taken by customers before the AR team books them.')
ON CONFLICT (code) DO NOTHING;

-- ---------------------------------------------------------------- G1: UTR rules per bank, account switched on after its load test
CREATE SEQUENCE IF NOT EXISTS ref_rc START 1;   -- RC + 8 digits: receipt item
CREATE SEQUENCE IF NOT EXISTS ref_rm START 1;   -- RM + 8 digits: advance moved to invoices
CREATE SEQUENCE IF NOT EXISTS ref_ss START 1;   -- SS + 8 digits: outstanding statement to a sales person
CREATE SEQUENCE IF NOT EXISTS ref_bg START 1;   -- BG + 8 digits: bank guarantee
ALTER TABLE brs_account ADD COLUMN IF NOT EXISTS ar_on boolean NOT NULL DEFAULT false;      -- UTR written on customer credits (after the account's EBS_TEST load test)
ALTER TABLE brs_account ADD COLUMN IF NOT EXISTS ar_tested text;                           -- evidence of the load test (date, workbook)
CREATE TABLE IF NOT EXISTS ar_utr_rule (
  id          bigserial PRIMARY KEY,
  bank_code   text NOT NULL,                       -- KOTAK, CITI, JPM, HSBC, SMBC, HDFC, ICICI, DBS, BOB, SBI or ANY
  name        text NOT NULL,
  source      text NOT NULL DEFAULT 'TEXT' CHECK (source IN ('TEXT','UTR','BANK_REF','BANK_NUMBER','CUSTOMER_REF')),
  pattern     text NOT NULL,                       -- regular expression (JavaScript, case ignored); the first group is the reference
  strip_zeros boolean NOT NULL DEFAULT false,      -- Citi export bill reference: leading zeros dropped (5.99f)
  priority    int NOT NULL DEFAULT 100,
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ar_utr_rule(bank_code, name, source, pattern, strip_zeros, priority, note) VALUES
 ('ANY',   'UTR read by the statement reader',     'UTR',          '^([A-Z0-9]{10,30})$',                    false, 10,  'The reader''s UTR field (NEFT / RTGS / IMPS)'),
 ('ANY',   'NEFT / RTGS UTR in the text',          'TEXT',         '\b([A-Z]{4}[RHN0-9][0-9A-Z]{10,21})\b',  false, 20,  'IFSC-style UTR: 4 letters + R/H/N or digit + 10 - 21 characters (5.69)'),
 ('ANY',   'IMPS reference (12 digits)',           'TEXT',         'IMPS[^0-9]{0,6}([0-9]{12})',             false, 30,  'IMPS RRN'),
 ('CITI',  'Citi export collection bill number',   'CUSTOMER_REF', '^0*([A-Z]?[0-9A-Z]{6,20})$',             true,  15,  'Export bill reference from CUSTOMER_TEXT, leading zeros dropped (5.99f)'),
 ('ANY',   'Bank''s own reference (FCM / cheque / batch)', 'BANK_REF', '^([A-Z0-9/-]{6,30})$',                false, 90,  'Lines without a UTR use their own reference (design note, receipt number)')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------- G12: masters (maker-checker through Masters, AR Head / AR approver)
CREATE TABLE IF NOT EXISTS ar_receipt_method (       -- receipt method per bank account and unit (5.85)
  id                bigserial PRIMARY KEY,
  account_num       text NOT NULL,                 -- as Masters › Bank accounts (BRS)
  org_id            int NOT NULL,
  receipt_method_id bigint NOT NULL,
  method_name       text,
  status            text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note              text,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ar_receipt_method_uk ON ar_receipt_method(account_num, org_id) WHERE status='ACTIVE';
CREATE TABLE IF NOT EXISTS ar_deduction_code (       -- reason codes (design note §5)
  code         text PRIMARY KEY,
  label        text NOT NULL,
  owner        text NOT NULL DEFAULT 'AR' CHECK (owner IN ('AR','KPI','LD')),   -- KPI: Sales HOD first; LD: Supply Chain first
  account_rule text NOT NULL DEFAULT 'ACTIVITY' CHECK (account_rule IN ('ACTIVITY','SLA_CC')),
  cost_centre  text,                               -- SLA_CC: cost centre of the built account (KPI 101, LD 214)
  by_year      boolean NOT NULL DEFAULT false,     -- TDS: one activity per financial year
  sort         int NOT NULL DEFAULT 100,
  status       text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note         text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ar_deduction_code(code, label, owner, account_rule, cost_centre, by_year, sort, note) VALUES
 ('TDS',          'TDS (income tax)',  'AR',  'ACTIVITY', NULL,  true,  10, '<Unit> Customer TDS FY yyyy-yy, 437557 (one GL per financial year)'),
 ('IGST_TDS',     'IGST TDS',          'AR',  'ACTIVITY', NULL,  false, 20, '<Unit> Customer IGST TDS, 437117'),
 ('CGST_TDS',     'CGST TDS',          'AR',  'ACTIVITY', NULL,  false, 30, '<Unit> Customer CGST TDS, 437118 - Taloja and Lote only'),
 ('SGST_TDS',     'SGST TDS',          'AR',  'ACTIVITY', NULL,  false, 40, '<Unit> Customer SGST TDS, 437119 - Taloja and Lote only'),
 ('BANK_CHARGES', 'Bank charges',      'AR',  'ACTIVITY', NULL,  false, 50, '<Unit> Customer Bank Charges, the unit''s bank charges GL (Mundra 21.632106); also the FC short credit (5.99n)'),
 ('ROUNDING',     'Rounding',          'AR',  'ACTIVITY', NULL,  false, 60, '<Unit> Rounding, 622319'),
 ('KPI',          'KPI / penalty',     'KPI', 'SLA_CC',   '101', false, 70, '<Unit> KPI Deduction, 624320; product / client from the invoice (SLA), cost centre 101 (5.99zza / 5.99zzb)'),
 ('LD',           'LD',                'LD',  'SLA_CC',   '214', false, 80, '<Unit> LD Deduction, 624311; product / client from the invoice (SLA), cost centre 214 (5.99zzb)')
ON CONFLICT (code) DO NOTHING;
CREATE TABLE IF NOT EXISTS ar_activity_map (         -- reason code -> Receivables activity per unit (and financial year for TDS), PROD ids at cutover (item 71)
  id                 bigserial PRIMARY KEY,
  code               text NOT NULL REFERENCES ar_deduction_code(code),
  org_id             int NOT NULL,
  fy                 text,                         -- 2026-27 (TDS only)
  receivables_trx_id bigint NOT NULL,
  activity_name      text,
  status             text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note               text,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ar_activity_map_uk ON ar_activity_map(code, org_id, COALESCE(fy, '-')) WHERE status='ACTIVE';
CREATE TABLE IF NOT EXISTS ar_approval_limit (       -- per approver and currency (design note, approval limits)
  id          bigserial PRIMARY KEY,
  login_id    text NOT NULL,
  full_name   text,
  currency    text NOT NULL DEFAULT 'INR',
  max_amount  numeric(16,2) NOT NULL,              -- deductions of one receipt (sum) the approver may approve
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ar_approval_limit_uk ON ar_approval_limit(lower(login_id), currency) WHERE status='ACTIVE';
CREATE TABLE IF NOT EXISTS ar_misc_rule (            -- Water Division and other miscellaneous credits (5.82)
  id           bigserial PRIMARY KEY,
  name         text NOT NULL,
  kind         text NOT NULL DEFAULT 'OTHER' CHECK (kind IN ('WATER','OTHER')),
  words        text,                               -- words in the bank text (all must appear), optional
  invoice_prefix text,                             -- advice invoice numbers starting with it (2627 = Water Division, SAP)
  org_id       int NOT NULL,
  activity_id  bigint NOT NULL,                    -- Receivables activity (misc receipt)
  ccid         bigint,                             -- distribution account (one line, 100 %)
  account      text,                               -- the account in words
  status       text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note         text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ar_misc_rule(name, kind, invoice_prefix, org_id, activity_id, ccid, account, note)
SELECT 'Water Division (SAP unit)', 'WATER', '2627', 722, 12003, 5805057, '11.436128 (Water Division inter-unit)',
       'Decision Log 5.82 / 5.85: misc receipt in Taloja, activity 12003, one distribution 100 % to CCID 5805057, receipt number = UTR. Activity / CCID are the EBS_TEST ids - check the PROD ids at cutover (item 71).'
WHERE NOT EXISTS (SELECT 1 FROM ar_misc_rule WHERE kind='WATER');
CREATE TABLE IF NOT EXISTS ar_sales_person (         -- G15: outstanding statements go to sales persons, not customers
  id          bigserial PRIMARY KEY,
  salesrep    text NOT NULL,                       -- Oracle salesperson name as on the invoice
  email       text NOT NULL,
  org_id      int,                                 -- empty = all units
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ar_sales_person_uk ON ar_sales_person(lower(salesrep), COALESCE(org_id, 0)) WHERE status='ACTIVE';

-- ---------------------------------------------------------------- G2 - G11: receipt items
CREATE TABLE IF NOT EXISTS ar_item (
  id             bigserial PRIMARY KEY,
  ref            text UNIQUE NOT NULL DEFAULT next_ref('RC'),
  line_id        bigint UNIQUE REFERENCES brs_line(id),     -- the bank credit (BRS T22)
  account_id     bigint NOT NULL REFERENCES brs_account(id),
  trx_date       date NOT NULL,
  amount         numeric(16,2) NOT NULL,                     -- credited by the bank, account currency (never grossed up, 5.99n)
  currency       text NOT NULL DEFAULT 'INR',                -- account currency
  bank_text      text,
  receipt_number text,                                       -- UTR / bank reference written on the line (G1)
  payer_text     text,
  kind           text NOT NULL DEFAULT 'CUSTOMER' CHECK (kind IN ('CUSTOMER','ADVANCE','WATER','MISC')),
  status         text NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','TO_PREPARE','PREPARED','RETURNED','APPROVED','POSTING','POSTED','RECONCILED','ERROR','HELD','NOT_RECEIPT')),
  customer_id    bigint, customer_number text, customer_name text, site_use_id bigint,
  intercompany   boolean NOT NULL DEFAULT false,
  suggestion     jsonb NOT NULL DEFAULT '[]',                -- G3: possible customers with the reason
  misc_rule_id   bigint REFERENCES ar_misc_rule(id),
  receipt_currency text,                                     -- G9: receipt in the invoice currency (FC) or the account currency (cross currency)
  receipt_amount numeric(16,2),
  rate_type      text, rate numeric(18,8), rate_date date,
  firc_ref       text,                                       -- G14: FIRC / e-BRC reference
  gl_date        date,
  approver_level text CHECK (approver_level IN ('APPROVER','HEAD')),
  prepared_by    bigint REFERENCES app_user(id), prepared_at timestamptz,
  approved_by    bigint REFERENCES app_user(id), approved_at timestamptz,
  return_note    text,
  posted_at      timestamptz,
  error          text,
  tries          int NOT NULL DEFAULT 0,
  last_try_at    timestamptz,
  note           text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ar_item_status ON ar_item(status);
CREATE UNIQUE INDEX IF NOT EXISTS ar_item_receipt_uk ON ar_item(account_id, receipt_number) WHERE receipt_number IS NOT NULL;
CREATE TABLE IF NOT EXISTS ar_advice (                -- G4: remittance advice uploaded by hand and read
  id          bigserial PRIMARY KEY,
  item_id     bigint REFERENCES ar_item(id),
  file_name   text NOT NULL,
  mime        text NOT NULL,
  sha256      text NOT NULL UNIQUE,
  content     bytea NOT NULL,
  read_status text NOT NULL DEFAULT 'NEW' CHECK (read_status IN ('NEW','READ','PARTIAL','NOT_READ')),
  read_by     text,                                  -- TEXT (PDF / Excel text rules) or AI
  result      jsonb,                                 -- payer, utr, date, amount, currency, lines [{invoice, amount, deductions [{code, amount}]}]
  error       text,
  uploaded_by bigint REFERENCES app_user(id),
  uploaded_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ar_line (                  -- what the receipt pays: invoices (G5) or On Account (G8)
  id                  bigserial PRIMARY KEY,
  item_id             bigint NOT NULL REFERENCES ar_item(id) ON DELETE CASCADE,
  org_id              int NOT NULL,
  kind                text NOT NULL DEFAULT 'INVOICE' CHECK (kind IN ('INVOICE','ON_ACCOUNT')),
  customer_trx_id     bigint, payment_schedule_id bigint, trx_number text, trx_date date,
  customer_id         bigint, site_use_id bigint,
  invoice_currency    text NOT NULL DEFAULT 'INR',
  balance_before      numeric(16,2),                 -- open balance when prepared (invoice currency)
  amount_applied      numeric(16,2) NOT NULL DEFAULT 0, -- invoice currency
  amount_applied_from numeric(16,2),                 -- receipt currency (cross currency only)
  bl_date             date,
  source              text NOT NULL DEFAULT 'USER' CHECK (source IN ('ADVICE','USER')),
  receivable_application_id bigint,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ar_line_item ON ar_line(item_id);
CREATE TABLE IF NOT EXISTS ar_deduction (             -- G11: deduction register
  id               bigserial PRIMARY KEY,
  item_id          bigint NOT NULL REFERENCES ar_item(id) ON DELETE CASCADE,
  line_id          bigint NOT NULL REFERENCES ar_line(id) ON DELETE CASCADE,
  code             text NOT NULL REFERENCES ar_deduction_code(code),
  amount           numeric(16,2) NOT NULL CHECK (amount > 0),   -- invoice currency, what the customer kept
  fy               text,
  note             text,
  owner_status     text NOT NULL DEFAULT 'NOT_NEEDED' CHECK (owner_status IN ('NOT_NEEDED','PENDING','APPROVED','REJECTED')),
  owner_by         bigint REFERENCES app_user(id), owner_at timestamptz, owner_note text,
  adj_type         text CHECK (adj_type IN ('LINE','INVOICE')),
  activity_id      bigint, account text, ccid bigint,
  adjustment_id    bigint, adjustment_number text,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ar_deduction_item ON ar_deduction(item_id);
CREATE TABLE IF NOT EXISTS ar_receipt (               -- one per unit (G10: several units on one bank line)
  id              bigserial PRIMARY KEY,
  item_id         bigint NOT NULL REFERENCES ar_item(id) ON DELETE CASCADE,
  org_id          int NOT NULL,
  amount          numeric(16,2) NOT NULL,            -- receipt currency
  currency        text NOT NULL,
  receipt_number  text NOT NULL,
  cash_receipt_id bigint,
  status          text NOT NULL DEFAULT 'TO_POST' CHECK (status IN ('TO_POST','POSTED','REVERSED')),
  result          jsonb,
  posted_at       timestamptz,
  UNIQUE (item_id, org_id)
);
CREATE TABLE IF NOT EXISTS ar_move (                  -- G8: advance (On Account) moved to invoices later
  id              bigserial PRIMARY KEY,
  ref             text UNIQUE NOT NULL DEFAULT next_ref('RM'),
  item_id         bigint REFERENCES ar_item(id),
  org_id          int NOT NULL,
  cash_receipt_id bigint NOT NULL,
  receipt_number  text,
  customer_name   text,
  on_account      numeric(16,2),
  currency        text NOT NULL DEFAULT 'INR',
  lines           jsonb NOT NULL DEFAULT '[]',       -- [{customerTrxId, paymentScheduleId, trxNumber, amount}]
  status          text NOT NULL DEFAULT 'PREPARED' CHECK (status IN ('PREPARED','RETURNED','APPROVED','POSTED','ERROR')),
  prepared_by     bigint REFERENCES app_user(id), prepared_at timestamptz NOT NULL DEFAULT now(),
  approved_by     bigint REFERENCES app_user(id), approved_at timestamptz,
  error           text, result jsonb
);
CREATE TABLE IF NOT EXISTS ar_payer_map (             -- G3: payer text confirmed by the AR team -> customer (learned)
  payer_key       text NOT NULL,
  customer_id     bigint NOT NULL,
  customer_number text, customer_name text, org_id int,
  hits            int NOT NULL DEFAULT 1,
  last_at         timestamptz NOT NULL DEFAULT now(),
  last_by         bigint REFERENCES app_user(id),
  PRIMARY KEY (payer_key, customer_id)
);
CREATE TABLE IF NOT EXISTS ar_log (                   -- audit of every Oracle step (ids returned, messages)
  id       bigserial PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  item_id  bigint, move_id bigint,
  step     text NOT NULL, status text NOT NULL, message text, detail jsonb
);
CREATE INDEX IF NOT EXISTS ar_log_item ON ar_log(item_id, at);
CREATE TABLE IF NOT EXISTS ar_statement (             -- G15: outstanding statement per sales person
  id            bigserial PRIMARY KEY,
  ref           text UNIQUE NOT NULL DEFAULT next_ref('SS'),
  sales_person_id bigint NOT NULL REFERENCES ar_sales_person(id),
  as_of         date NOT NULL,
  rows          jsonb NOT NULL DEFAULT '[]',
  remarks       jsonb NOT NULL DEFAULT '{}',          -- remark / comment per invoice, typed by the AR team
  status        text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SENT','CANCELLED')),
  created_by    bigint REFERENCES app_user(id), created_at timestamptz NOT NULL DEFAULT now(),
  sent_by       bigint REFERENCES app_user(id), sent_at timestamptz
);
CREATE TABLE IF NOT EXISTS ar_report_run (            -- G14 monthly realisation report to EXIM, G15 month-start statements
  id         bigserial PRIMARY KEY,
  kind       text NOT NULL,                          -- REALISATION / STATEMENTS
  period     text NOT NULL,                          -- YYYY-MM
  rows       int NOT NULL DEFAULT 0,
  detail     jsonb,
  run_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, period)
);
INSERT INTO setting(key, value, description) VALUES ('ar_receipts',
  '{"enabled": false, "retryMinutes": 60, "respName": "DKCIPL AR User", "fcRateType": "1001", "waterPrefix": "2627", "realisationMonths": 9, "eximMailDay": 1, "statementDay": 1, "autoReconcile": true, "aiAdvice": true, "go_live": null}',
  'AR receipt automation (v48g, design note signed off 25-Dec, 5.99zzb): enabled = customer credits (BRS T22) become receipt items and approved receipts are posted to Oracle; retryMinutes = how often a T22 line without a customer is tried again (60, 5.99zg); respName = Receivables responsibility of DK_AP_PORTAL (5.55p); fcRateType = rate type of FC receipts into FC accounts (1001 Sales DK); waterPrefix = Water Division invoice numbers (SAP); realisationMonths = export invoices not realised this long after the BL date go to the EXIM Team (5.99d); eximMailDay / statementDay = day of the month for the realisation report and the outstanding statements; autoReconcile = AutoReconciliation submitted after posting; aiAdvice = advices the text rules cannot read are read by AI; go_live = bank credits before this date are not taken.')
ON CONFLICT (key) DO NOTHING;
UPDATE setting SET value = value || '{"AR_PREPARE": {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": null}, "AR_APPROVE": {"days": 1, "esc1": null, "esc2": null}, "AR_DEDUCTION": {"days": 2, "esc1": "REPORTING_MANAGER", "esc2": null}, "AR_ERROR": {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": null}, "AR_MOVE": {"days": 1, "esc1": null, "esc2": null}}'
 WHERE key = 'work_sla' AND NOT value ? 'AR_PREPARE';

-- ================================================================ BANK GUARANTEES (rows 14 / 15)
CREATE TABLE IF NOT EXISTS bg_requirement (           -- AP confirms per PO what its Note to Vendor asks (4.61 Q1 / Q2)
  id           bigserial PRIMARY KEY,
  org_id       int NOT NULL,
  po_number    text NOT NULL,
  pbg_required boolean NOT NULL DEFAULT false,
  pbg_amount   numeric(16,2),                          -- usually 10 % of the PO basic value
  abg_required boolean NOT NULL DEFAULT false,
  note         text,
  decided_by   bigint REFERENCES app_user(id),
  decided_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, po_number)
);
CREATE TABLE IF NOT EXISTS bg_upload (                -- existing guarantees from the Excel template, approved by a second AP user
  id          bigserial PRIMARY KEY,
  file_name   text NOT NULL,
  sha256      text NOT NULL UNIQUE,
  rows        jsonb NOT NULL DEFAULT '[]',
  problems    jsonb NOT NULL DEFAULT '[]',
  status      text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  uploaded_by bigint REFERENCES app_user(id), uploaded_at timestamptz NOT NULL DEFAULT now(),
  decided_by  bigint REFERENCES app_user(id), decided_at timestamptz, decision_note text
);
CREATE TABLE IF NOT EXISTS bank_guarantee (
  id              bigserial PRIMARY KEY,
  ref             text UNIQUE NOT NULL DEFAULT next_ref('BG'),
  kind            text NOT NULL CHECK (kind IN ('PBG','ABG')),
  org_id          int NOT NULL,
  plant           text,
  vendor_id       bigint, supplier_number text, supplier_name text NOT NULL,
  po_number       text NOT NULL,
  bg_number       text NOT NULL,
  bank_name       text, bank_branch text,
  amount          numeric(16,2) NOT NULL CHECK (amount > 0),
  currency        text NOT NULL DEFAULT 'INR',
  issue_date      date,
  expiry_date     date NOT NULL,
  claim_date      date,
  electronic      boolean NOT NULL DEFAULT false,
  received_from   text, received_date date,
  handover_to     text, handover_date date,
  bank_confirmed_by text, bank_confirmed_at date,
  status          text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXPIRED','RETURNED','INVOKED','REPLACED')),
  replaced_by     bigint REFERENCES bank_guarantee(id),   -- extension = a new record; the old one REPLACED
  remarks         text,
  source          text NOT NULL DEFAULT 'ENTRY' CHECK (source IN ('ENTRY','UPLOAD')),
  upload_id       bigint REFERENCES bg_upload(id),
  -- return record (sheet "BG Returned")
  returned_to     text, returned_address text, returned_mobile text,
  letter_ref      text UNIQUE, returned_date date, courier text, pod text,
  invoke_ref      text, invoked_date date,
  created_by      bigint REFERENCES app_user(id), created_at timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bank_guarantee_po ON bank_guarantee(org_id, po_number);
CREATE UNIQUE INDEX IF NOT EXISTS bank_guarantee_uk ON bank_guarantee(bg_number, po_number) WHERE status <> 'REPLACED';
CREATE TABLE IF NOT EXISTS bg_action (                -- release (return) and invocation: buyer + AP Manager (4.61 Q10)
  id             bigserial PRIMARY KEY,
  bg_id          bigint NOT NULL REFERENCES bank_guarantee(id),
  kind           text NOT NULL CHECK (kind IN ('RETURN','INVOKE')),
  buyer_name     text NOT NULL,
  buyer_confirmed_at date NOT NULL,
  evidence_name  text, evidence bytea,                 -- the buyer's mail (until buyers have logins, 4.62 c)
  reason         text NOT NULL,
  status         text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','DONE')),
  requested_by   bigint REFERENCES app_user(id), requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by     bigint REFERENCES app_user(id), decided_at timestamptz, decision_note text
);
CREATE TABLE IF NOT EXISTS bg_hold (                  -- PBG retention (§4) and "Payment on hold - BG expired" (§5), applied by AP in the Workbench
  id            bigserial PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('PBG_RETENTION','BG_EXPIRED')),
  invoice_id    bigint NOT NULL REFERENCES invoice(id),
  org_id        int NOT NULL,
  po_number     text NOT NULL,
  bg_id         bigint REFERENCES bank_guarantee(id),
  amount        numeric(16,2) NOT NULL,
  state         text NOT NULL DEFAULT 'TO_HOLD' CHECK (state IN ('TO_HOLD','HELD','TO_RELEASE','RELEASED')),
  held_by       bigint REFERENCES app_user(id), held_at timestamptz,
  released_by   bigint REFERENCES app_user(id), released_at timestamptz,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, invoice_id)
);
CREATE TABLE IF NOT EXISTS bg_notice (                -- reminders 15 days before expiry, once per guarantee and stage
  bg_id   bigint NOT NULL REFERENCES bank_guarantee(id),
  stage   text NOT NULL,                             -- BEFORE / EXPIRED
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bg_id, stage)
);
INSERT INTO setting(key, value, description) VALUES ('bg_control',
  '{"reminderDays": 15, "pbgDefaultPct": 10, "abgForAdvanceFrom": null, "holdFrom": null, "letterPrefix": "DKCL/RTN/BG", "letterNext": null, "supplierReminder": true}',
  'Bank guarantees (v48g, tracker rows 14 / 15, design note claude/DK_AP_Bank_Guarantee_Design.md): reminderDays before expiry to supplier, buyer and AP (15); pbgDefaultPct of the PO basic value (10); abgForAdvanceFrom = from this date a PO advance needs its ABG recorded as received (empty = off); holdFrom = from this date PBG retention and "Payment on hold - BG expired" tasks are raised (empty = off); return letters numbered letterPrefix + letterNext (set letterNext to the next number of the AP tracker before the first return).')
ON CONFLICT (key) DO NOTHING;
UPDATE setting SET value = value || '{"BG_RECORD": {"days": 2, "esc1": "REPORTING_MANAGER", "esc2": null}, "BG_HOLD": {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": null}, "BG_EXPIRY": {"days": 7, "esc1": null, "esc2": null}, "BG_ACTION": {"days": 1, "esc1": null, "esc2": null}, "BG_UPLOAD": {"days": 1, "esc1": null, "esc2": null}}'
 WHERE key = 'work_sla' AND NOT value ? 'BG_RECORD';
