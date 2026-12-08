-- 009_site_defaults.sql  New supplier site defaults per OU from pre-check S4 (SUP_PRECHECK.xlsx, 20-Nov):
-- the most used domestic values of the last 12 months in every OU. Finance can change them in Masters › Settings.
-- MSME Micro / Small: 45 days from the invoice date (decided 13-Nov). Accounts as decided 13-Nov (unchanged).
UPDATE setting SET value = (
  SELECT jsonb_object_agg(k, v || '{"payGroup":"OTHERS","terms":"30 Days Credit from Invoice Date","msmeTerms":"45 days credit from Date of Invoice","paymentMethod":"DK_ELEC_METHOD"}'::jsonb)
  FROM jsonb_each(value) AS e(k, v)), updated_at = now()
WHERE key = 'supplier_site_defaults' AND NOT (value->'722' ? 'payGroup');
