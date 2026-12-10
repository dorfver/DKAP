-- v48 (Decision Log 3.83 - 3.90, Mitesh 08-Dec 23:47 "finalized")
--  1. PO page Revisions tab: every approved revision of a PO and what changed in it, from Oracle's PO archive
--     (views v1.38: V57 header, V58 lines, V59 shipments). Read for ONE PO when the tab opens (by po_header_id;
--     a scan by date took 1 min 32 s in PO_REVHIST_PRECHECK RH4) and kept here until the PO's approved revision changes.
--  2. Supplier creation: ONE Supplier Sites and ONE Supplier Contacts import for all OUs of a supplier, through the
--     all-OU Payables responsibility of DK_AP_PORTAL (package v3.9; DKCIPL Payables Approver, MO profile 22064 -
--     ALLOU_RESP_CHECK.xlsx, 3.87). Invoice imports keep the per-OU responsibilities.
CREATE TABLE IF NOT EXISTS po_rev_cache (
  po_header_id      bigint PRIMARY KEY,
  org_id            bigint NOT NULL,
  approved_revision integer NOT NULL,       -- the PO's latest approved revision when read; a newer one reads Oracle again
  data              jsonb NOT NULL,         -- the archive rows as read (V57 / V58 / V59)
  read_at           timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE po_rev_cache IS 'v48 (3.89): PO archive rows of one PO (views V57 - V59), kept until the PO''s approved revision changes';

INSERT INTO setting(key, value, description) VALUES
 ('oracle_all_ou_resp', '{"enabled": true, "respKey": "DKCIPL_PAYABLES_MANAGER"}',
  'v48 (3.84 - 3.88): the Payables responsibility of DK_AP_PORTAL whose MO security profile holds every portal OU (key). '
  || 'When enabled and package v3.9 is in Oracle, a new supplier''s Sites and Contacts imports run for all OUs in one request each; '
  || 'otherwise one request per OU as before. Before go-live: a dedicated portal responsibility (PROD checklist item 55).')
ON CONFLICT (key) DO NOTHING;
