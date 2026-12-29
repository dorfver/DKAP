-- v48h (Decision Log 5.99zzzm, Mitesh 28-Dec 22:32 "Lets build v48h with finalized points"; scope answer "Row 55 + expenses stages 1-4").
--   Part A - tracker row 55: AR receipts from bank credit-alert e-mails (Kotak, ICICI; 5.99zzy - 5.99zzza).
--   Part B - employee expense reimbursement (replaces SAP Concur), stages 1 - 4 of claude/DK_AP_Expense_Build_Plan.md
--            (design claude/DK_AP_Expense_Reimbursement_Design.md, FINALIZED 28-Dec 22:21, 5.99zzzk; plan approved 22:28, 5.99zzzl).
-- Everything ships switched off: setting ar_alerts.enabled = false, expenses.enabled = false, until UAT and the Oracle objects
-- (package v4.2, views v1.45) are validated on EBS_TEST.

CREATE SEQUENCE IF NOT EXISTS ref_ba START 1;   -- BA + 8: bank credit alert
CREATE SEQUENCE IF NOT EXISTS ref_xc START 1;   -- XC + 8: expense claim
CREATE SEQUENCE IF NOT EXISTS ref_xt START 1;   -- XT + 8: travel request
CREATE SEQUENCE IF NOT EXISTS ref_xa START 1;   -- XA + 8: employee advance
CREATE SEQUENCE IF NOT EXISTS ref_xg START 1;   -- XG + 8: monthly GST credit list
CREATE SEQUENCE IF NOT EXISTS ref_xl START 1;   -- XL + 8: employee master load
CREATE SEQUENCE IF NOT EXISTS ref_xr START 1;   -- XR + 8: expense bill (receipt file)

-- ================================================================ PART A: AR receipts from bank credit alerts (row 55)
ALTER TABLE ar_item ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'STATEMENT';
DO $$ BEGIN
  ALTER TABLE ar_item ADD CONSTRAINT ar_item_source_check CHECK (source IN ('STATEMENT','ALERT'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE ar_item ADD COLUMN IF NOT EXISTS alert_mode text;                       -- NEFT / RTGS / IMPS / UPI / IFT
ALTER TABLE ar_item ADD COLUMN IF NOT EXISTS credit_confirmed_by bigint REFERENCES app_user(id);   -- 5.99zzz: AR confirms from statement / online banking
ALTER TABLE ar_item ADD COLUMN IF NOT EXISTS credit_confirmed_at timestamptz;
ALTER TABLE ar_item ADD COLUMN IF NOT EXISTS credit_confirm_how text;               -- STATEMENT / NET_BANKING and what was seen
ALTER TABLE ar_item ADD COLUMN IF NOT EXISTS linked_at timestamptz;                 -- statement line found later (UTR + amount + account)
ALTER TABLE ar_item ADD COLUMN IF NOT EXISTS returned_note text;                    -- credit returned / not received
-- statuses: CANCELLED (alert item not posted, credit not received or returned) and REVERSAL (posted, credit returned: approver reverses)
ALTER TABLE ar_item DROP CONSTRAINT IF EXISTS ar_item_status_check;
ALTER TABLE ar_item ADD CONSTRAINT ar_item_status_check CHECK (status IN ('NEW','TO_PREPARE','PREPARED','RETURNED','APPROVED','POSTING','POSTED','RECONCILED','ERROR','HELD','NOT_RECEIPT','CANCELLED','REVERSAL'));

CREATE TABLE IF NOT EXISTS ar_alert (
  id            bigserial PRIMARY KEY,
  ref           text UNIQUE NOT NULL DEFAULT next_ref('BA'),
  message_id    text UNIQUE,                         -- Graph internetMessageId (or the file's sha for an upload)
  bank_code     text,                                -- KOTAK / ICICI
  sender        text,
  subject       text,
  received_at   timestamptz,
  account_mask  text,                                -- XX4945 as the alert shows it
  account_id    bigint REFERENCES brs_account(id),
  amount        numeric(16,2),
  currency      text NOT NULL DEFAULT 'INR',
  credit_date   date,
  credit_time   text,
  mode          text,
  utr           text,
  payer         text,
  payer_ifsc    text,
  auth_result   text,                                -- SPF / DKIM / DMARC from Authentication-Results (cutover item 75)
  status        text NOT NULL DEFAULT 'TAKEN' CHECK (status IN ('TAKEN','DUPLICATE','NOT_READ','SENDER_REFUSED','AUTH_FAILED','NO_ACCOUNT','NOT_CREDIT')),
  item_id       bigint REFERENCES ar_item(id),
  note          text,
  body_text     text,                                -- the alert text (bank data: stays in the portal database)
  channel       text NOT NULL DEFAULT 'MAILBOX' CHECK (channel IN ('MAILBOX','UPLOAD')),
  uploaded_by   bigint REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ar_alert_utr_uk ON ar_alert(bank_code, utr) WHERE utr IS NOT NULL AND status='TAKEN';
INSERT INTO setting(key, value, description) VALUES ('ar_alerts',
  '{"enabled": false, "mailbox": null, "folder": "Inbox", "doneFolder": "Credit alerts - read", "refusedFolder": "Credit alerts - not taken", "senders": {"KOTAK": ["bankalerts@kotak.bank.in"], "ICICI": ["alert@icici.bank.in"]}, "requireAuthPass": false, "statementDays": 2, "maxPerRun": 50}',
  'AR receipts from bank credit-alert e-mails (v48h, tracker row 55, Decision Log 5.99zzy - 5.99zzza): enabled = the alert mailbox is read every minute; mailbox = the alert mailbox (PROD: new mailbox the banks redirect to, cutover item 75; empty = the portal mailbox of .env); folder / doneFolder / refusedFolder = Outlook folders; senders = the only sender addresses taken per bank; requireAuthPass = refuse alerts whose SPF / DKIM / DMARC fail (switch on in PROD only after IT enables Enhanced Filtering for Connectors, item 75); statementDays = working days to wait for the statement line before the AR team is told (2); nothing is posted on an alert alone - the AR team confirms the credit from the statement or online banking.')
ON CONFLICT (key) DO NOTHING;
UPDATE setting SET value = value || '{"AR_ALERT_NOLINE": {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": null}, "AR_ALERT_RETURNED": {"days": 1, "esc1": null, "esc2": null}}'
 WHERE key = 'work_sla' AND NOT value ? 'AR_ALERT_NOLINE';

-- ================================================================ PART B: employee expenses
INSERT INTO role(code, name, description) VALUES
 ('EMPLOYEE',    'Employee (expenses)', 'Employee expense claims: uploads bills, submits the monthly claim, travel requests and advances; approves the claims of the people who report to them (reporting manager) and, as HOD, claims with exceptions. Never approves their own claim.'),
 ('TRAVEL_DESK', 'Travel Desk',         'Sees approved travel requests with the entitlement; records ticket / hotel bookings and their cost (used to stop a double claim).'),
 ('EXP_ADMIN',   'Expense masters (Finance)', 'Requests changes to the expense masters (grade map, limits, cities, mileage, expense types, special approvers) and loads the employee master file; a second person approves.')
ON CONFLICT (code) DO NOTHING;

-- ---------------------------------------------------------------- stage 1: employee master - grade, mobile, HR status (5d)
ALTER TABLE employee ADD COLUMN IF NOT EXISTS grade_code text;
ALTER TABLE employee ADD COLUMN IF NOT EXISTS mobile text;
ALTER TABLE employee ADD COLUMN IF NOT EXISTS hr_status text;          -- EmpStatus of the HR file (Existing, NewJoinee, FnF ...)
ALTER TABLE employee ADD COLUMN IF NOT EXISTS email_personal boolean NOT NULL DEFAULT false;   -- E3: sign-in code to the e-mail on record, company or personal
ALTER TABLE employee ADD COLUMN IF NOT EXISTS last_mobile_claim date;  -- mobile handset rule: once in 4 years (P13)
ALTER TABLE employee ADD COLUMN IF NOT EXISTS load_ref text;

CREATE TABLE IF NOT EXISTS exp_emp_load (              -- an HR file loaded by one person, applied after a second person approves
  id          bigserial PRIMARY KEY,
  ref         text UNIQUE NOT NULL DEFAULT next_ref('XL'),
  file_name   text NOT NULL,
  sha256      text NOT NULL,
  rows        jsonb NOT NULL DEFAULT '[]',            -- normalised rows
  report      jsonb NOT NULL DEFAULT '{}',            -- counts and problem lists (no e-mail, leavers, bad manager codes ...)
  status      text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  uploaded_by bigint REFERENCES app_user(id), uploaded_at timestamptz NOT NULL DEFAULT now(),
  decided_by  bigint REFERENCES app_user(id), decided_at timestamptz, decision_note text,
  applied     jsonb
);

-- ---------------------------------------------------------------- stage 1: Finance masters (maker-checker, valid-from dates)
CREATE TABLE IF NOT EXISTS exp_level (                 -- policy levels of Travel Policy v2.0 (DKC/HR/Policy/014)
  level            text PRIMARY KEY,
  label            text NOT NULL,
  travel_mode      text,
  local_conveyance text,
  limits           boolean NOT NULL DEFAULT true,       -- false: paid at actuals (T), no limit checks (E2)
  claims           boolean NOT NULL DEFAULT true,       -- false: no claims, no approval route (L0, E5)
  sort             int NOT NULL DEFAULT 100,
  status           text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note             text,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
INSERT INTO exp_level(level, label, travel_mode, local_conveyance, limits, claims, sort, note) VALUES
 ('L1VP',     'L1 VP and above', 'Air economy',                          'SUV',            true,  true,  10, 'Grades L1A, L1B, L1B1 (5.99zzzi)'),
 ('L1GM',     'L1 GM – AVP',     'Air economy',                          'Taxi / sedan',   true,  true,  20, 'Grades L1C, L1C1 (5.99zzzi / 5.99zzzj)'),
 ('L2',       'L2',              'Air economy',                          'Taxi / sedan',   true,  true,  30, NULL),
 ('L3',       'L3',              '2 tier AC',                            'Taxi',           true,  true,  40, NULL),
 ('L4',       'L4 / L4T',        '3 tier AC',                            'Auto / public',  true,  true,  50, NULL),
 ('L5',       'L5 / L5T',        'Chair car, sleeper, Volvo, AC bus',    'Auto / public',  true,  true,  60, NULL),
 ('ACTUALS',  'Trainee – at actuals', NULL,                              NULL,             false, true,  70, 'Grade T: no policy, paid on actual expense submission (E2)'),
 ('NO_CLAIMS','Top management – no claims', NULL,                        NULL,             false, false, 80, 'Grade L0: no claims and no approvers (E2 / E5)')
ON CONFLICT (level) DO NOTHING;

CREATE TABLE IF NOT EXISTS exp_grade_map (             -- grade code -> policy level (5d); pattern: exact code, or prefix ending in *
  id          bigserial PRIMARY KEY,
  grade       text NOT NULL,
  level       text NOT NULL REFERENCES exp_level(level),
  valid_from  date NOT NULL DEFAULT DATE '2026-06-01',
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS exp_grade_map_uk ON exp_grade_map(upper(grade), valid_from) WHERE status='ACTIVE';
INSERT INTO exp_grade_map(grade, level, note)
SELECT g, l, n FROM (VALUES ('L1A','L1VP','5.99zzzi'), ('L1B','L1VP','5.99zzzi'), ('L1B1','L1VP','5.99zzzi'), ('L1C','L1GM','5.99zzzj'), ('L1C1','L1GM','5.99zzzi'),
  ('L2*','L2','E1: L2* -> L2'), ('L3*','L3','E1'), ('L4*','L4','E1'), ('L5*','L5','E1'), ('T','ACTUALS','E2'), ('L0','NO_CLAIMS','E2 / E5')) v(g, l, n)
WHERE NOT EXISTS (SELECT 1 FROM exp_grade_map);

CREATE TABLE IF NOT EXISTS exp_limit (                 -- money limits per level and city class (domestic, Travel Policy v2.0 §3)
  id          bigserial PRIMARY KEY,
  level       text NOT NULL REFERENCES exp_level(level),
  kind        text NOT NULL CHECK (kind IN ('LODGING','FOOD_DAY','TRIP_ALLOWANCE','LAUNDRY_8_10','LAUNDRY_11_15','LAUNDRY_16')),
  city_class  text NOT NULL DEFAULT 'ANY' CHECK (city_class IN ('A','B','ANY')),
  amount      numeric(12,2),                         -- empty = at actuals (food for L1 / L2)
  valid_from  date NOT NULL DEFAULT DATE '2026-06-01',
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS exp_limit_uk ON exp_limit(level, kind, city_class, valid_from) WHERE status='ACTIVE';
INSERT INTO exp_limit(level, kind, city_class, amount, note)
SELECT l, k, c, a, 'Travel Policy v2.0' FROM (VALUES
 ('L1VP','LODGING','A',12000),('L1VP','LODGING','B',8000),('L1GM','LODGING','A',9000),('L1GM','LODGING','B',6000),
 ('L2','LODGING','A',7000),('L2','LODGING','B',5000),('L3','LODGING','A',5000),('L3','LODGING','B',4000),
 ('L4','LODGING','A',4000),('L4','LODGING','B',2500),('L5','LODGING','A',3000),('L5','LODGING','B',2500),
 ('L1VP','FOOD_DAY','ANY',NULL),('L1GM','FOOD_DAY','ANY',NULL),('L2','FOOD_DAY','ANY',NULL),
 ('L3','FOOD_DAY','A',1200),('L3','FOOD_DAY','B',1000),('L4','FOOD_DAY','A',1000),('L4','FOOD_DAY','B',800),('L5','FOOD_DAY','A',1000),('L5','FOOD_DAY','B',800),
 ('L1VP','TRIP_ALLOWANCE','A',1600),('L1VP','TRIP_ALLOWANCE','B',1400),('L1GM','TRIP_ALLOWANCE','A',1600),('L1GM','TRIP_ALLOWANCE','B',1400),
 ('L2','TRIP_ALLOWANCE','A',1200),('L2','TRIP_ALLOWANCE','B',1000),('L3','TRIP_ALLOWANCE','A',1000),('L3','TRIP_ALLOWANCE','B',800),
 ('L4','TRIP_ALLOWANCE','A',600),('L4','TRIP_ALLOWANCE','B',500),('L5','TRIP_ALLOWANCE','A',500),('L5','TRIP_ALLOWANCE','B',400),
 ('L1VP','LAUNDRY_8_10','ANY',1000),('L1VP','LAUNDRY_11_15','ANY',1500),('L1VP','LAUNDRY_16','ANY',2000),
 ('L1GM','LAUNDRY_8_10','ANY',750),('L1GM','LAUNDRY_11_15','ANY',1000),('L1GM','LAUNDRY_16','ANY',1500),
 ('L2','LAUNDRY_8_10','ANY',750),('L2','LAUNDRY_11_15','ANY',1000),('L2','LAUNDRY_16','ANY',1500),
 ('L3','LAUNDRY_8_10','ANY',500),('L3','LAUNDRY_11_15','ANY',800),('L3','LAUNDRY_16','ANY',1200),
 ('L4','LAUNDRY_8_10','ANY',500),('L4','LAUNDRY_11_15','ANY',800),('L4','LAUNDRY_16','ANY',1200),
 ('L5','LAUNDRY_8_10','ANY',350),('L5','LAUNDRY_11_15','ANY',600),('L5','LAUNDRY_16','ANY',900)) v(l, k, c, a)
WHERE NOT EXISTS (SELECT 1 FROM exp_limit);

CREATE TABLE IF NOT EXISTS exp_city (                  -- class A cities (all others class B); Delhi and NCR = Delhi, Noida, Gurugram (4.47)
  id          bigserial PRIMARY KEY,
  city        text NOT NULL,
  class       text NOT NULL DEFAULT 'A' CHECK (class IN ('A','B')),
  group_name  text,                                  -- e.g. Delhi and NCR
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS exp_city_uk ON exp_city(upper(city)) WHERE status='ACTIVE';
INSERT INTO exp_city(city, class, group_name)
SELECT c, 'A', g FROM (VALUES ('Mumbai',NULL),('Navi Mumbai','Mumbai'),('Thane','Mumbai'),('Pune',NULL),('Delhi','Delhi and NCR'),('New Delhi','Delhi and NCR'),('Noida','Delhi and NCR'),
  ('Gurugram','Delhi and NCR'),('Gurgaon','Delhi and NCR'),('Chennai',NULL),('Ahmedabad',NULL),('Kolkata',NULL),('Bangalore',NULL),('Bengaluru','Bangalore'),('Hyderabad',NULL)) v(c, g)
WHERE NOT EXISTS (SELECT 1 FROM exp_city);

CREATE TABLE IF NOT EXISTS exp_mileage (               -- own vehicle per km (policy; within city limits)
  id          bigserial PRIMARY KEY,
  vehicle     text NOT NULL CHECK (vehicle IN ('CAR_PETROL','CAR_DIESEL','CAR_EV_CNG','BIKE_PETROL','BIKE_EV_CNG')),
  rate        numeric(8,2) NOT NULL,
  valid_from  date NOT NULL DEFAULT DATE '2026-06-01',
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS exp_mileage_uk ON exp_mileage(vehicle, valid_from) WHERE status='ACTIVE';
INSERT INTO exp_mileage(vehicle, rate) SELECT v, r FROM (VALUES ('CAR_PETROL',12),('CAR_DIESEL',10),('CAR_EV_CNG',7),('BIKE_PETROL',4),('BIKE_EV_CNG',2)) x(v, r)
WHERE NOT EXISTS (SELECT 1 FROM exp_mileage);

CREATE TABLE IF NOT EXISTS exp_type (                  -- expense types -> GL natural account (Concur 3b, P11 "yes this is still used today also")
  code          text PRIMARY KEY,
  name          text NOT NULL,
  grp           text NOT NULL,                       -- Travel, Transportation, Meals, Entertainment, Office, Communications, Other, Foreign
  account       text NOT NULL,                       -- natural account; the other segments come from the employee
  limit_kind    text NOT NULL DEFAULT 'NONE' CHECK (limit_kind IN ('NONE','LODGING','FOOD','TRIP_ALLOWANCE','LAUNDRY','MILEAGE')),
  special       text CHECK (special IN ('MOBILE','GOODS_SHIFTING')),   -- needs its own claim and its own approvers (P10 / P13)
  bill_rule     text NOT NULL DEFAULT 'BILL' CHECK (bill_rule IN ('BILL','DECLARATION','SELF_DECLARED')),  -- DECLARATION: small items of P7 without a bill; SELF_DECLARED: toll, mileage
  rule          text NOT NULL DEFAULT 'OK' CHECK (rule IN ('OK','HOD','STOP')),   -- HOD: always an exception (alcohol, customer gifts); STOP: not allowed
  attendees     boolean NOT NULL DEFAULT false,      -- names mandatory (meals with guests, entertainment: at least 2)
  gst_possible  boolean NOT NULL DEFAULT false,      -- GST credit may apply (hotel, car rental, ...)
  sort          int NOT NULL DEFAULT 100,
  status        text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note          text,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
INSERT INTO exp_type(code, name, grp, account, limit_kind, special, bill_rule, rule, attendees, gst_possible, sort)
SELECT * FROM (VALUES
 ('HOTEL','Hotel','Travel','621401','LODGING',NULL,'BILL','OK',false,true,10),
 ('LAUNDRY','Laundry','Travel','621401','LAUNDRY',NULL,'BILL','OK',false,false,11),
 ('CAR_RENTAL','Car rental','Travel','621401','NONE',NULL,'BILL','OK',false,true,12),
 ('TRAIN','Train','Travel','621401','NONE',NULL,'BILL','OK',false,false,13),
 ('AIRLINE','Airline fees','Travel','621401','NONE',NULL,'BILL','OK',false,true,14),
 ('TRIP_ALLOWANCE','Trip allowance','Travel','621407','TRIP_ALLOWANCE',NULL,'SELF_DECLARED','OK',false,false,15),
 ('VISA','Passports / visa fees','Travel','621408','NONE',NULL,'BILL','OK',false,false,16),
 ('TAXI','Taxi','Transportation','621407','NONE',NULL,'BILL','OK',false,false,20),
 ('AUTO','Auto / public transport','Transportation','621407','NONE',NULL,'DECLARATION','OK',false,false,21),
 ('PARKING','Parking','Transportation','621407','NONE',NULL,'BILL','OK',false,false,22),
 ('TOLL','Tolls / road charges','Transportation','621407','NONE',NULL,'SELF_DECLARED','OK',false,false,23),
 ('MILEAGE_CAR','Personal car mileage','Transportation','621407','MILEAGE',NULL,'SELF_DECLARED','OK',false,false,24),
 ('MILEAGE_BIKE','Personal bike mileage','Transportation','621407','MILEAGE',NULL,'SELF_DECLARED','OK',false,false,25),
 ('FUEL','Fuel','Transportation','621407','NONE',NULL,'BILL','HOD',false,false,26),
 ('MEAL','Individual meals','Meals','623215','FOOD',NULL,'BILL','OK',false,false,30),
 ('SNACKS','Water, snacks, tea / coffee (no bill)','Meals','623215','FOOD',NULL,'DECLARATION','OK',false,false,31),
 ('BUSINESS_MEAL','Business meals (attendees)','Meals','623215','NONE',NULL,'BILL','OK',true,false,32),
 ('ALCOHOL','Alcohol','Meals','623215','NONE',NULL,'BILL','HOD',false,false,33),
 ('ENT_CLIENT','Entertainment – clients','Entertainment','624304','NONE',NULL,'BILL','OK',true,false,40),
 ('ENT_STAFF','Entertainment – staff','Entertainment','624304','NONE',NULL,'BILL','OK',true,false,41),
 ('GIFT_CUSTOMER','Customer gifts','Entertainment','624304','NONE',NULL,'BILL','HOD',false,false,42),
 ('PERSONAL','Personal items (cigarettes, movies, health club, tips, shopping)','Other','623215','NONE',NULL,'BILL','STOP',false,false,43),
 ('OFFICE_SUPPLIES','Office supplies, postage, printing','Office','622303','NONE',NULL,'BILL','OK',false,true,50),
 ('OFFICE_EQUIPMENT','Office equipment / hardware','Office','622309','NONE',NULL,'BILL','OK',false,true,51),
 ('COURIER','Courier','Office','622317','NONE',NULL,'BILL','OK',false,false,52),
 ('TELEPHONE','Telephone / fax','Communications','622101','NONE',NULL,'BILL','OK',false,true,60),
 ('MOBILE','Mobile handset (once in 4 years)','Communications','622102','NONE','MOBILE','BILL','OK',false,false,61),
 ('INTERNET','Internet / online fees','Communications','622103','NONE',NULL,'BILL','OK',false,true,62),
 ('SUBSCRIPTION','Professional subscriptions','Other','622301','NONE',NULL,'BILL','OK',false,false,70),
 ('MISC','Miscellaneous, newspapers, books, seminars','Other','622302','NONE',NULL,'BILL','OK',false,false,71),
 ('GUEST_HOUSE','Guest house expenses and rent, electricity','Other','622322','NONE',NULL,'BILL','OK',false,true,72),
 ('MEDICAL','Medical expenses','Other','623221','NONE',NULL,'BILL','OK',false,false,73),
 ('GOODS_SHIFTING','Household goods shifting','Other','623222','NONE','GOODS_SHIFTING','BILL','OK',false,false,74),
 ('LABOUR','Labour charges','Other','621303','NONE',NULL,'BILL','OK',false,false,75),
 ('TRAINING','Tuition and training','Other','621802','NONE',NULL,'BILL','OK',false,false,76),
 ('LAB','Lab consumables','Other','612620','NONE',NULL,'BILL','OK',false,true,77),
 ('STORES','Stores related','Other','612601','NONE',NULL,'BILL','OK',false,true,78),
 ('FREIGHT','Freight','Other','612200','NONE',NULL,'BILL','OK',false,false,79),
 ('CAR_MAINT','Car maintenance','Other','612404','NONE',NULL,'BILL','OK',false,false,80),
 ('NO_BILL','Payment without a bill (payee, reason, payment proof)','Other','622302','NONE',NULL,'DECLARATION','HOD',false,false,90),
 ('F_MEAL','Foreign – food / meals','Foreign','621404','NONE',NULL,'BILL','OK',false,false,100),
 ('F_LODGING','Foreign – lodging','Foreign','621404','NONE',NULL,'BILL','OK',false,false,101),
 ('F_FARE','Foreign – travelling fare','Foreign','621404','NONE',NULL,'BILL','OK',false,false,102),
 ('F_PHONE','Foreign – internet / telephone','Foreign','621404','NONE',NULL,'BILL','OK',false,false,103),
 ('F_MISC','Foreign – miscellaneous','Foreign','621404','NONE',NULL,'BILL','OK',false,false,104)) v(code, name, grp, account, limit_kind, special, bill_rule, rule, attendees, gst_possible, sort)
WHERE NOT EXISTS (SELECT 1 FROM exp_type);

CREATE TABLE IF NOT EXISTS exp_special_approver (      -- mobile and goods shifting (Concur step 4, confirmed 4.48 / P13)
  id          bigserial PRIMARY KEY,
  special     text NOT NULL CHECK (special IN ('MOBILE','GOODS_SHIFTING')),
  step        int NOT NULL CHECK (step IN (1,2)),
  login_id    text NOT NULL,
  full_name   text,
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS exp_special_approver_uk ON exp_special_approver(special, step) WHERE status='ACTIVE';
-- the people are named in the design (Krishna Deshpande, then Regit Gopi for mobile / Prashant Kale for goods shifting); their portal
-- logins are picked in Masters at UAT (maker-checker) - no e-mail address is guessed here.

INSERT INTO setting(key, value, description) VALUES ('expenses',
  '{"enabled": false, "dueDay": 10, "mobileMax": 10000, "mobileYears": 4, "intlDays": 15, "mileageDays": 30, "gstWaitMonths": 3, "maxFileMb": 20, "aiReading": true, "dupDays": 120, "loginsFor": "ACTIVE", "gstPrepareRole": "AP_FINANCE", "gstApproveRole": "GST_TAX", "advanceAccount": "436201", "gstJournalCategory": "DK EXPENSE PROVISION", "go_live": null}',
  'Employee expenses (v48h, design FINALIZED 28-Dec, 5.99zzzk): enabled = employees can sign in to Expenses and claims go to Oracle; dueDay = monthly claim due by this day of the next month (warning when late, P1); mobileMax / mobileYears = mobile handset ₹10,000 once in 4 years (P13); intlDays = international claim due days after return; mileageDays = own-vehicle claims within 30 days; gstWaitMonths = an expense line with our GSTIN not found in GSTR-2B after this many months stays cost (G4); maxFileMb = largest bill file; aiReading = bills read by AI (setting ai_reading must be on too); dupDays = window of the duplicate check; advanceAccount = natural account of employee advances (436201, P15); gstJournalCategory = GL journal category of the monthly GST credit journal (GL team to confirm at UAT); go_live = first month taken.')
ON CONFLICT (key) DO NOTHING;
INSERT INTO setting(key, value, description) VALUES ('expense_advance_account', '{"722": null, "102": null, "1193": null, "1499": null, "1801": null}',
  'Employee advances (v48h, P15): full 9-segment account of 436201 Advance to Employee per unit (ORG_ID), used as the PREPAYMENT line of an employee advance. Fill from the READ-ONLY pre-check (DK_AP_Expense_PreCheck_v1.0.sql X6: the combination used on recent employee prepayments) at UAT.')
ON CONFLICT (key) DO NOTHING;
UPDATE setting SET value = value || '{"EXP_APPROVE": {"days": 2, "esc1": null, "esc2": null}, "EXP_AUDIT": {"days": 2, "esc1": "REPORTING_MANAGER", "esc2": null}, "EXP_ERROR": {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": null}, "EXP_SUPPLIER": {"days": 2, "esc1": "REPORTING_MANAGER", "esc2": null}, "EXP_EMP_DATA": {"days": 3, "esc1": null, "esc2": null}, "EXP_TRAVEL": {"days": 1, "esc1": null, "esc2": null}, "EXP_TRAVEL_DESK": {"days": 1, "esc1": null, "esc2": null}, "EXP_ADVANCE": {"days": 1, "esc1": null, "esc2": null}, "EXP_GST": {"days": 3, "esc1": null, "esc2": null}, "EXP_LOAD": {"days": 1, "esc1": null, "esc2": null}, "EXP_LOGINS": {"days": 1, "esc1": null, "esc2": null}}'
 WHERE key = 'work_sla' AND NOT value ? 'EXP_APPROVE';

-- ---------------------------------------------------------------- stage 2: bills, claims, lines
CREATE TABLE IF NOT EXISTS exp_receipt (               -- a bill file (or part of one, after a split)
  id            bigserial PRIMARY KEY,
  ref           text UNIQUE NOT NULL DEFAULT next_ref('XR'),
  employee_code text NOT NULL,
  app_user_id   bigint REFERENCES app_user(id),
  file_name     text NOT NULL,
  mime          text NOT NULL,
  sha256        text NOT NULL,
  content       bytea,
  pages         int NOT NULL DEFAULT 1,
  parent_id     bigint REFERENCES exp_receipt(id),      -- split: the part points to the file it came from
  page_from     int, page_to int,
  read_status   text NOT NULL DEFAULT 'NEW' CHECK (read_status IN ('NEW','READ','NOT_READ','OFF')),
  read_result   jsonb,                                 -- bills found [{merchant, gstin, billNumber, date, amount, taxable, cgst, sgst, igst, dkGstin, city, type, items, page}]
  used          boolean NOT NULL DEFAULT false,
  uploaded_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS exp_receipt_emp ON exp_receipt(employee_code, uploaded_at);
CREATE INDEX IF NOT EXISTS exp_receipt_sha ON exp_receipt(sha256);

CREATE TABLE IF NOT EXISTS exp_travel (                -- travel request (P9); international: plan and budget approved before the trip
  id            bigserial PRIMARY KEY,
  ref           text UNIQUE NOT NULL DEFAULT next_ref('XT'),
  employee_code text NOT NULL,
  app_user_id   bigint REFERENCES app_user(id),
  kind          text NOT NULL DEFAULT 'DOMESTIC' CHECK (kind IN ('DOMESTIC','INTERNATIONAL')),
  from_date     date NOT NULL, to_date date NOT NULL,
  purpose       text NOT NULL,
  why_in_person text,
  from_city     text NOT NULL, to_city text NOT NULL,
  country       text,
  budget        numeric(14,2),
  currency      text NOT NULL DEFAULT 'INR',
  services      jsonb NOT NULL DEFAULT '[]',          -- FLIGHT, TRAIN, HOTEL, CAR
  status        text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','REJECTED','BOOKED','CLOSED','CANCELLED')),
  approver_id   bigint REFERENCES app_user(id),
  decided_by    bigint REFERENCES app_user(id), decided_at timestamptz, decision_note text,
  bookings      jsonb NOT NULL DEFAULT '[]',           -- Travel Desk: [{kind, reference, vendor, cost, date, by, at}]
  booked_by     bigint REFERENCES app_user(id), booked_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS exp_claim (
  id             bigserial PRIMARY KEY,
  ref            text UNIQUE NOT NULL DEFAULT next_ref('XC'),
  employee_code  text NOT NULL,
  app_user_id    bigint REFERENCES app_user(id),
  kind           text NOT NULL DEFAULT 'MONTHLY' CHECK (kind IN ('MONTHLY','INTERNATIONAL','MOBILE','GOODS_SHIFTING')),
  period         text,                                -- YYYY-MM (monthly claim, one per employee and month - P10)
  travel_id      bigint REFERENCES exp_travel(id),     -- international claim: one per trip
  org_id         int NOT NULL,
  level          text,
  title          text,
  status         text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','SUBMITTED','RETURNED','AUDIT','APPROVED','POSTING','IN_ORACLE','PAID','ERROR','REJECTED','CANCELLED')),
  chain          jsonb NOT NULL DEFAULT '[]',          -- [{step, label, userId, name, status, by, at, note, delegateOf}]
  total          numeric(14,2) NOT NULL DEFAULT 0,
  approved_total numeric(14,2),
  late_note      text,
  submitted_at   timestamptz,
  audited_by     bigint REFERENCES app_user(id), audited_at timestamptz,
  return_note    text,
  invoice_num    text,                                 -- Oracle invoice number = claim ref
  vendor_id      bigint, vendor_site_id bigint,
  oracle_step    text, oracle_req bigint, oracle_invoice_id bigint,
  oracle_log     jsonb NOT NULL DEFAULT '[]',
  error          text,
  paid_at        date, payment_ref text, utr text, paid_amount numeric(14,2),
  advance_hint   jsonb,                                -- open employee advances AP should apply in the Workbench (5.99zzzl)
  created_at     timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS exp_claim_month_uk ON exp_claim(employee_code, period) WHERE kind='MONTHLY' AND status <> 'CANCELLED';
CREATE UNIQUE INDEX IF NOT EXISTS exp_claim_trip_uk ON exp_claim(travel_id) WHERE travel_id IS NOT NULL AND status <> 'CANCELLED';
CREATE INDEX IF NOT EXISTS exp_claim_status ON exp_claim(status);

CREATE TABLE IF NOT EXISTS exp_line (
  id              bigserial PRIMARY KEY,
  claim_id        bigint NOT NULL REFERENCES exp_claim(id) ON DELETE CASCADE,
  line_no         int NOT NULL,
  type_code       text NOT NULL REFERENCES exp_type(code),
  expense_date    date NOT NULL,
  purpose         text,
  merchant        text,
  merchant_gstin  text,
  bill_number     text,
  city            text,
  city_class      text,
  amount          numeric(14,2) NOT NULL CHECK (amount >= 0),
  currency        text NOT NULL DEFAULT 'INR',
  fx_rate         numeric(14,6),
  amount_inr      numeric(14,2) NOT NULL,
  taxable         numeric(14,2), cgst numeric(14,2), sgst numeric(14,2), igst numeric(14,2),
  dk_gstin        text,                                -- our GSTIN printed on the bill (G3)
  nights          int, days int,
  km              numeric(10,1), vehicle text, from_place text, to_place text,
  attendees       jsonb NOT NULL DEFAULT '[]',
  no_bill         boolean NOT NULL DEFAULT false,
  declaration     text,                                -- small items without a bill (P7) / self-declared toll, mileage
  payee           text, payment_proof_receipt_id bigint REFERENCES exp_receipt(id),   -- payment without a bill (S1)
  receipt_id      bigint REFERENCES exp_receipt(id),
  personal        boolean NOT NULL DEFAULT false,
  checks          jsonb NOT NULL DEFAULT '[]',          -- [{code, level: STOP / HOD / WARN / INFO, message}]
  hod_needed      boolean NOT NULL DEFAULT false,
  limit_amount    numeric(14,2),
  allowed_amount  numeric(14,2),                        -- paid amount: full when no exception or HOD approved; cut to the limit if the HOD does not approve (P2)
  account         text,                                -- full account at the Oracle load
  split           jsonb NOT NULL DEFAULT '[]',          -- [{company, businessLine?, product, client, costCentre, location, pct}] up to 10 rows, total 100
  gst_status      text NOT NULL DEFAULT 'NA' CHECK (gst_status IN ('NA','WAITING','MATCHED','NO_ITC','COST','IN_LIST','JOURNALED')),
  gst_row_id      bigint, gst_amount numeric(14,2), gst_batch_id bigint,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (claim_id, line_no)
);
CREATE INDEX IF NOT EXISTS exp_line_bill ON exp_line(upper(merchant_gstin), upper(bill_number));
CREATE INDEX IF NOT EXISTS exp_line_gst ON exp_line(gst_status);

CREATE TABLE IF NOT EXISTS exp_log (                   -- audit of every step of a claim, travel request or advance
  id        bigserial PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  claim_id  bigint, travel_id bigint, advance_id bigint,
  actor_id  bigint REFERENCES app_user(id),
  step      text NOT NULL, status text NOT NULL, message text, detail jsonb
);
CREATE INDEX IF NOT EXISTS exp_log_claim ON exp_log(claim_id, at);

CREATE TABLE IF NOT EXISTS exp_advance (               -- employee advances on 436201 (P8 / P15): TRAVEL (applied by AP in Oracle) or ROTATING (kept open)
  id             bigserial PRIMARY KEY,
  ref            text UNIQUE NOT NULL DEFAULT next_ref('XA'),
  employee_code  text NOT NULL,
  app_user_id    bigint REFERENCES app_user(id),
  kind           text NOT NULL DEFAULT 'TRAVEL' CHECK (kind IN ('TRAVEL','ROTATING')),
  travel_id      bigint REFERENCES exp_travel(id),
  org_id         int NOT NULL,
  amount         numeric(14,2) NOT NULL CHECK (amount > 0),
  purpose        text NOT NULL,
  status         text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','HOD_APPROVED','POSTING','IN_ORACLE','PAID','REJECTED','ERROR','CANCELLED')),
  hod_id         bigint REFERENCES app_user(id),
  decided_by     bigint REFERENCES app_user(id), decided_at timestamptz, decision_note text,
  reviewed_by    bigint REFERENCES app_user(id), reviewed_at timestamptz,
  account        text,
  invoice_num    text, vendor_id bigint, vendor_site_id bigint,
  oracle_step    text, oracle_req bigint, oracle_invoice_id bigint, oracle_log jsonb NOT NULL DEFAULT '[]', error text,
  created_at     timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS exp_login_batch (           -- employee sign-ins created in one go after a second Admin approves
  id           bigserial PRIMARY KEY,
  codes        jsonb NOT NULL DEFAULT '[]',
  status       text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  requested_by bigint REFERENCES app_user(id), requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by   bigint REFERENCES app_user(id), decided_at timestamptz, decision_note text, result jsonb
);

-- ---------------------------------------------------------------- stage 4: GST credit list per month, journal per unit (G4)
CREATE TABLE IF NOT EXISTS exp_gst_batch (
  id           bigserial PRIMARY KEY,
  ref          text UNIQUE NOT NULL DEFAULT next_ref('XG'),
  period       text NOT NULL,                          -- YYYY-MM of the GSTR-3B the credit goes into
  status       text NOT NULL DEFAULT 'PREPARED' CHECK (status IN ('PREPARED','APPROVED','REJECTED','JOURNALING','JOURNALED','ERROR')),
  lines        int NOT NULL DEFAULT 0,
  total_gst    numeric(14,2) NOT NULL DEFAULT 0,
  journals     jsonb NOT NULL DEFAULT '[]',             -- per unit: {orgId, groupId, requestId, status, message, debit, credit}
  gl_date      date,
  prepared_by  bigint REFERENCES app_user(id), prepared_at timestamptz NOT NULL DEFAULT now(),
  approved_by  bigint REFERENCES app_user(id), approved_at timestamptz,
  decision_note text, error text
);
CREATE UNIQUE INDEX IF NOT EXISTS exp_gst_batch_uk ON exp_gst_batch(period) WHERE status NOT IN ('REJECTED');
CREATE TABLE IF NOT EXISTS exp_gst_account (           -- input GST accounts per unit for the journal (debit); filled from Oracle at UAT
  id          bigserial PRIMARY KEY,
  org_id      int NOT NULL,
  tax         text NOT NULL CHECK (tax IN ('CGST','SGST','IGST')),
  account     text NOT NULL,                          -- full 9-segment account
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  note        text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS exp_gst_account_uk ON exp_gst_account(org_id, tax) WHERE status='ACTIVE';
