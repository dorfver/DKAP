-- v48c (Decision Log 4.16, Mitesh 12-Dec-2026 12:18 "finalized"): portal e-mail sent through Microsoft Graph as the portal mailbox
-- (UAT aptestho@dorfketal.com) instead of the SMTP relay. Point 9: the same mailbox now receives replies to portal mails,
-- out-of-office answers and bounces; the intake moves them to the folder "Portal replies" and never to the Indexer queue.
ALTER TABLE mail_intake DROP CONSTRAINT IF EXISTS mail_intake_status_check;
ALTER TABLE mail_intake ADD CONSTRAINT mail_intake_status_check CHECK (status IN ('DONE','NOT_INVOICE','FAILED','CUSTOMS','PORTAL_REPLY'));
ALTER TABLE mail_intake ADD COLUMN IF NOT EXISTS reason text;   -- PORTAL_REPLY: why (bounce, automatic reply, the portal's own mail, reply to a portal mail)

-- folder for those mails (added to the existing setting, other values kept)
UPDATE setting SET value = value || '{"portalRepliesFolder":"Portal replies"}'::jsonb
 WHERE key = 'mail_intake' AND NOT (value ? 'portalRepliesFolder');
UPDATE setting SET description = description || ' v48c: replies to portal mails, automatic replies and bounces go to portalRepliesFolder, never to the Indexer.'
 WHERE key = 'mail_intake' AND description NOT LIKE '%portalRepliesFolder%';

-- replies are recognised by the subject of a portal mail of the last 180 days
CREATE INDEX IF NOT EXISTS mail_outbox_subject_idx ON mail_outbox ((lower(regexp_replace(subject, '\s+', ' ', 'g'))));
