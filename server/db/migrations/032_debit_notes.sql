-- 032 (v43, 24-Nov-2026): "Debit note on supplier" for every deduction Dorf Ketal makes (decisions 10e-10i, coverage 4b D1-D7).
-- One process for LD, price / rate difference, quantity difference (short supply), quality and other; manual debit notes in Oracle stop.
-- All carry GST at the original invoice's type and rate (reversing that credit), except LD (no GST). Maker-checker as the LD memo.
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS dn_reason text CHECK (dn_reason IN ('LD','PRICE','QTY','QUALITY','OTHER'));
UPDATE invoice SET dn_reason = 'LD' WHERE kind = 'LD' AND dn_reason IS NULL;
INSERT INTO setting(key, value, description) VALUES
 ('dn_accounts', '{"PRICE": "611201", "QTY": "612605"}',
  'Debit note on an invoice booked against a GRN (Mitesh 24-Nov 10:28 / 10:37): natural account per reason; default combination <company>.<account>.9951.1201.211.<original location>.00.0000.000, which the user can change')
ON CONFLICT (key) DO NOTHING;
