-- v46h (Mitesh 01-Dec 20:48 / Document1 20:53, 20:57; Decision Log 3.36 v46h)
-- (1) POs older than po_months from the PO date are not shown on the portal, open or not (a PO with an open portal bill stays for that bill)
INSERT INTO setting(key, value, description) VALUES
 ('po_months', '24', 'POs older than this many months (PO date) are not shown on the portal, open or not, and leave the portal copy; a PO with an open portal bill stays available for that bill')
ON CONFLICT (key) DO NOTHING;
-- (2) (3) (5) reminders to buyers, suppliers and AP; all off until Admin switches them on at go-live
INSERT INTO setting(key, value, description) VALUES
 ('po_reminders', '{"hour":9,"ageNotice":{"enabled":false,"firstDays":30,"secondDays":15},"reapproval":{"enabled":false,"weekday":1,"minDays":7},"closure":{"enabled":false,"dayOfMonth":1,"noReceiptMonths":12}}',
  'E-mails from hour (IST): ageNotice = POs leaving the portal (firstDays and secondDays before; buyer, supplier, AP summary per OU); reapproval = weekday (1 = Monday) list per buyer of POs under revision for minDays or more (copy AP when a bill waits); closure = dayOfMonth list per buyer of open POs older than po_months or with no receipt for noReceiptMonths (views v1.36), summary to the AP manager. Switch enabled to true at go-live.')
ON CONFLICT (key) DO NOTHING;
CREATE TABLE IF NOT EXISTS po_notice (
  po_header_id bigint NOT NULL,
  org_id       int NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('AGE1','AGE2')),     -- first (30 days) / second (15 days) notice before the PO leaves the portal
  sent_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (po_header_id, kind));
CREATE TABLE IF NOT EXISTS po_reminder_run (
  kind    text NOT NULL,                                          -- AGE / REAPPROVAL / CLOSURE
  period  text NOT NULL,                                          -- the IST date it ran
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, period));
