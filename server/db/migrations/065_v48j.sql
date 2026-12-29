-- v48j (Decision Log 5.99zzzv, Mitesh 29-Dec 17:17 "finalized. ok go ahead."): UAT test mailbox.
-- Outside PROD, mail to an address not on mail_allow_to is not sent; with setting mail_test_mailbox.enabled it is kept in full
-- (login codes and set-password links too) and shown to Admins on Administration › Test mailbox (UAT), so testers can sign in
-- as test employees. Codes / links are wiped after keepDays or when the setting is switched off. Ignored in PROD.
ALTER TABLE mail_outbox ADD COLUMN IF NOT EXISTS test_held boolean NOT NULL DEFAULT false;
ALTER TABLE mail_outbox ADD COLUMN IF NOT EXISTS test_sensitive boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS mail_outbox_test_held ON mail_outbox(id DESC) WHERE test_held;
INSERT INTO setting(key, value, description) VALUES ('mail_test_mailbox', '{"enabled": false, "keepDays": 7}',
  'UAT / TEST only, ignored in PROD (v48j, Decision Log 5.99zzzv): enabled = mail to addresses not on mail_allow_to is kept in full in the portal and shown to Admins on Administration › Test mailbox (UAT) instead of only being BLOCKED – nothing is sent out; keepDays = login codes and set-password links are wiped after these days (and at once when switched off). An IT setting: a second Admin approves the change.')
ON CONFLICT (key) DO NOTHING;
