-- v46h1 (Mitesh 01-Dec 21:13 "finalized"): nothing is ever sent about POs older than po_months; the closure reminder lists only open POs
-- of the last po_months with no receipt for noReceiptMonths (views v1.36a).
UPDATE setting SET description = 'E-mails from hour (IST): ageNotice = POs leaving the portal (firstDays and secondDays before; buyer, supplier, AP summary per OU); reapproval = weekday (1 = Monday) list per buyer of POs under revision for minDays or more (copy AP when a bill waits); closure = dayOfMonth list per buyer of open POs of the last po_months older than noReceiptMonths with no receipt for noReceiptMonths (views v1.36a), summary to the AP manager. Nothing is sent about POs older than po_months. Switch enabled to true at go-live.'
 WHERE key = 'po_reminders';
