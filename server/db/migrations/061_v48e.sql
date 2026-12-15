-- v48e (Decision Log 4.28 - 4.35, Mitesh 15-Dec 14:42 "finalized everything with v48e")

-- 4.32: new role AP Admin - changes and approves the business settings and the AP Admin masters (maker-checker: a second AP Admin)
INSERT INTO role(code, name, description) VALUES ('AP_ADMIN', 'AP Admin',
  'Changes and approves the portal''s business rules: settings (except the IT ones), My work SLAs, Work owners, Stores and QC contacts, Department HOD, cost centre HOD, OU and location master. A change by one AP Admin is approved by a second AP Admin.')
ON CONFLICT (code) DO NOTHING;

-- 4.29 point 3: QC 1st / 2nd owners per unit and location in the same master as Stores (team column)
ALTER TABLE stores_contact ADD COLUMN IF NOT EXISTS team text NOT NULL DEFAULT 'STORES';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stores_contact_team_ck') THEN
    ALTER TABLE stores_contact ADD CONSTRAINT stores_contact_team_ck CHECK (team IN ('STORES','QC'));
  END IF;
END $$;
DROP INDEX IF EXISTS stores_contact_uk;
CREATE UNIQUE INDEX IF NOT EXISTS stores_contact_uk ON stores_contact(org_id, lower(location), team) WHERE status='ACTIVE';

-- 4.29 point 4: unused keys removed (tax: no Tax team mail since v48d; oracleAlertDays: never read)
UPDATE setting SET value = value - 'tax' WHERE key = 'po_contacts' AND value ? 'tax';
UPDATE setting SET value = value - 'oracleAlertDays' WHERE key = 'po_match' AND value ? 'oracleAlertDays';
UPDATE setting SET description = 'Fallback contacts for Oracle fix requests on PO bills: stores and qc per unit (ORG_ID) when Masters › Stores and QC contacts has no row; buyerFallback when the PO has no buyer e-mail. With nothing found the request goes to the AP review owner of the unit to redirect (Decision Log 4.29).'
 WHERE key = 'po_contacts';

-- 4.31 point 1 (Mitesh 15-Dec 12:58): role grants / removals - every Admin reminded each day until decided, no escalation
UPDATE setting SET value = jsonb_set(value, '{ROLE_GRANT}', '{"days": 1, "esc1": null, "esc2": null, "daily": true}')
 WHERE key = 'work_sla';
-- 4.31 point 2: PO copy could not be printed - owned by Master Data, escalation to their reporting manager (kept if already set)
UPDATE setting SET value = value || '{"PO_COPY_FAILED": {"days": 1, "esc1": "REPORTING_MANAGER", "esc2": null}}'
 WHERE key = 'work_sla' AND NOT value ? 'PO_COPY_FAILED';

-- 4.33 (Mitesh 15-Dec 14:16 / 14:19): usual export ports, Info only, shipping bills only
UPDATE setting SET description = 'Customs master check E (Decision Log 4.33): the USUAL export ports of each unit (key = Oracle org id), e.g. {"1801": ["INAJM6"], "1193": ["INBHD6"], "722": ["INNSA1","INBOM4"]}. Ports are not restricted to a unit: a shipping bill from another port only shows an Info line on the bill (no reason needed, never stops). Bills of entry (import) are not checked for the port. Empty = no port line, dates only.'
 WHERE key = 'customs_unit_ports';
