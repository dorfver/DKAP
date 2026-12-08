-- UTR read once a day, after the morning bank statement load and reconciliation in Oracle (Mitesh, 19-Nov)
INSERT INTO setting(key, value, description) VALUES
  ('oracle_utr_hour', '12', 'Hour of the day (0-23, server time) when UTRs are read from Oracle for payments of the last 60 days without one; bank statements are reconciled every morning')
ON CONFLICT (key) DO NOTHING;
UPDATE setting SET description = 'Minutes between reads of invoice, hold and payment status from Oracle (TSD s.7); the UTR is read once a day (oracle_utr_hour)'
 WHERE key = 'oracle_status_minutes';
