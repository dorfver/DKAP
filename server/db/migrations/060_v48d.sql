-- v48d (Decision Log 4.18, 4.19, 4.21; finalized 12-Dec 23:56 and 14-Dec 18:21; build asked by Mitesh 14-Dec 18:23)

-- 4.21 point 3 (Mitesh 14-Dec 18:20 "change everywhere"): OU 722 is shown as "Taloja / Mumbai" (it includes HO transactions).
-- Display names only: ORG_ID, company segment, locations and every value sent to Oracle stay as they are.
UPDATE employee SET unit = 'Taloja / Mumbai' WHERE unit = 'Taloja';
UPDATE ou_location SET ou_name = regexp_replace(ou_name, '\mTaloja\M(?! /)', 'Taloja / Mumbai') WHERE org_id = 722 AND ou_name !~ 'Taloja / Mumbai';
UPDATE lov_value SET meaning = regexp_replace(meaning, '\mTaloja\M(?! /)', 'Taloja / Mumbai') WHERE set_code = 'ou' AND code = '722' AND meaning !~ 'Taloja / Mumbai';

-- 4.21 points 5 / 6: suppliers see nothing from Oracle dated before this day (invoices, advances, POs), even when still open
INSERT INTO setting(key, value, description) VALUES ('supplier_visible_from', '"2026-04-01"',
  'v48d (Decision Log 4.21 points 5 / 6): suppliers see no Oracle invoice, advance or PO dated before this day (YYYY-MM-DD), even when still open. A payment made on / after it lists every invoice it settled (point 5a). Dorf Ketal users see everything.')
ON CONFLICT (key) DO NOTHING;

-- 4.21 point 4: "Validate my details" before submitting – at most maxTries per submission round
ALTER TABLE supplier_case ADD COLUMN IF NOT EXISTS validate_count int NOT NULL DEFAULT 0;
ALTER TABLE supplier_case ADD COLUMN IF NOT EXISTS validated_at timestamptz;
ALTER TABLE kyc_verification DROP CONSTRAINT IF EXISTS kyc_verification_trigger_check;
ALTER TABLE kyc_verification ADD CONSTRAINT kyc_verification_trigger_check
  CHECK (trigger IN ('SUBMIT','RESUBMIT','AP_RERUN','BANK_CHANGE','MANUAL','SUPPLIER_VALIDATE'));
INSERT INTO setting(key, value, description) VALUES ('supplier_validate', '{"maxTries": 2}',
  'v48d (Decision Log 4.21 point 4): how many times a supplier may run "Validate my details" (online GSTIN / PAN / MSME / bank checks) before submitting; then only Submit is left. Runs only when kyc_provider is enabled.')
ON CONFLICT (key) DO NOTHING;

-- 4.21 point 7: reminders and escalations go out once a day per receiver and activity
CREATE TABLE IF NOT EXISTS work_digest (
  id           bigserial PRIMARY KEY,
  to_email     text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('DUE','ESC1','ESC2')),
  work_type    text NOT NULL,
  work_item_id bigint NOT NULL REFERENCES work_item(id),
  line         jsonb NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now(),
  sent_at      timestamptz
);
CREATE INDEX IF NOT EXISTS work_digest_unsent ON work_digest (to_email, work_type) WHERE sent_at IS NULL;
INSERT INTO setting(key, value, description) VALUES ('work_digest', '{"time": "10:00"}',
  'v48d (Decision Log 4.21 point 7, Mitesh 14-Dec "10am IST"): time (IST, HH:MM) of the one daily e-mail per person and activity with all due-today reminders and level 1 / level 2 escalations of My work.')
ON CONFLICT (key) DO NOTHING;

-- 4.19: the AP contact named in e-mails – one AP address per unit (ORG_ID); filled by AP Finance (Masters › Settings, maker-checker)
INSERT INTO setting(key, value, description) VALUES ('ap_unit_contacts', '{"722": "", "102": "", "1193": "", "1499": "", "1801": ""}',
  'v48d (Decision Log 4.19, Mitesh 12-Dec 23:54 "respective unit email. If it is multiple then no email just mention AP Team"): the AP e-mail address of each unit (ORG_ID), named in e-mails about that unit. A mail about several units, or a unit left empty here, says "the Dorf Ketal AP team" with no address.')
ON CONFLICT (key) DO NOTHING;

-- 4.19 E72: "Paid while not in GSTR-2B" goes once a day with all such invoices (mails sent before v48d count as sent)
ALTER TABLE gst_match ADD COLUMN IF NOT EXISTS paid_alert_mailed_at timestamptz;
UPDATE gst_match SET paid_alert_mailed_at = paid_alert_at WHERE paid_alert_at IS NOT NULL AND paid_alert_mailed_at IS NULL;
INSERT INTO setting(key, value, description) VALUES ('gst_paid_digest', '{"time": "19:00"}',
  'v48d (Decision Log 4.19 E72): time (IST, HH:MM) of the one daily mail with every bill paid in full in Oracle while not in GSTR-2B / GSTR-6A, to the AP user who handled it, the reporting manager and the AP Manager.')
ON CONFLICT (key) DO NOTHING;
