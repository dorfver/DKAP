-- v47b (Mitesh 07-Dec 14:29 "finalized", Decision Log 3.64), after views v1.37 on EBS_TEST showed about 1,584 open prepayments
-- already more than 120 days old:
--  1. advances paid before the portal get no individual reminder or escalation mails (none to AP, none to the supplier);
--     one consolidated mail a week to each AP Manager lists every overdue old advance of the AP Manager's OUs (CSV attached).
--     advance_control.oldDigestWeekday: 0 Sunday ... 6 Saturday (IST), default 1 = Monday.
--  2. V56 open prepayments (read in full, 1 min 25 s on EBS_TEST) is read at most every oracle_open_prepay_minutes (60).
UPDATE setting
   SET value = value || '{"oldDigestWeekday": 1}'::jsonb,
       description = 'Advances (3.50 - 3.53, 3.64): oldAdvanceDays = expected invoice date of advances paid before the portal (prepayment date + days); '
                  || 'reminders this many days before the expected invoice date, on the date, then weekly; escalation to the AP Manager after escalateAfterDays overdue '
                  || '(advances raised on the portal only); oldDigestWeekday = day of the weekly consolidated mail of overdue old advances to the AP Managers (0 Sunday ... 6 Saturday, 1 = Monday)'
 WHERE key = 'advance_control' AND NOT (value ? 'oldDigestWeekday');

INSERT INTO setting(key, value, description) VALUES
 ('oracle_open_prepay_minutes', '60',
  'v47b (3.64): minutes between full reads of the open prepayments (view V56) from Oracle; open advances on a bill are at most this old')
ON CONFLICT (key) DO NOTHING;

COMMENT ON COLUMN advance_reminder.kind IS 'BEFORE / ON_DATE / WEEK:<n> / ESC30 / MONTHLY:<yyyy-mm> / OLDDIGEST:<date>:<AP Manager user id> (v47b)';
