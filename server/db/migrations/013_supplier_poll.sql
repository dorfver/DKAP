-- 013_supplier_poll.sql (v30, Mitesh 21-Nov): supplier creation in Oracle checks its next step every 30 seconds
-- (was one minute); each Oracle import finishes in about 10 seconds on EBS_TEST (S000002).
INSERT INTO setting(key, value, description) VALUES
  ('oracle_supplier_poll_seconds', '30', 'Seconds between checks while a supplier is being created in Oracle (10 to 300)')
ON CONFLICT (key) DO NOTHING;
