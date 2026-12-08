-- LD debit memo account (Mitesh 23-Nov): <company>.611214.9951.1201.211.<location>.00.0000.000
-- company = OU's company, location = the Dorf Ketal location the LD relates to (Taloja Plant 103, Malad HO 101, Jamnagar 110,
-- Dadra 104, Dahej 111, Lote 151, Mundra 105). Replaces ld_account_natural.
DELETE FROM setting WHERE key = 'ld_account_natural';
INSERT INTO setting(key, value, description) VALUES
 ('ld_account_pattern', '"{company}.611214.9951.1201.211.{location}.00.0000.000"',
  'LD debit memo account (Mitesh 23-Nov): {company} = OU company, {location} = location segment of the Dorf Ketal location picked on the memo')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, description = EXCLUDED.description;
