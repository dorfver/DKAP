-- v47g (Decision Log 3.70 - 3.72, Mitesh 08-Dec 14:40 "finalized. also include GSTR-6A")
-- reference prefixes of the new records: IS intake supplier task, PL supplier pre-load
DO $$
DECLARE p text;
BEGIN
  FOREACH p IN ARRAY ARRAY['IS','PL'] LOOP
    EXECUTE format('CREATE SEQUENCE IF NOT EXISTS ref_%s START 1', lower(p));
  END LOOP;
END $$;

-- 9b: a reconciliation exception the AP Manager has explained (with the reason) is no longer listed or mailed
CREATE TABLE IF NOT EXISTS recon_explained (
  key          text PRIMARY KEY,          -- kind|invoice id|oracle invoice id
  kind         text NOT NULL,
  org_id       bigint,
  invoice_id   bigint,
  oracle_invoice_id bigint,
  reason       text NOT NULL,
  explained_by bigint NOT NULL REFERENCES app_user(id),
  explained_at timestamptz NOT NULL DEFAULT now()
);

-- 6: e-mail intake from suppliers not on the portal (D30; 3.70 - 3.72)
-- an Oracle reference record can be made by the portal itself (no person): invited_by may be empty
ALTER TABLE supplier_case ALTER COLUMN invited_by DROP NOT NULL;
ALTER TABLE supplier_case ADD COLUMN IF NOT EXISTS ref_source text;          -- INTAKE / PRELOAD / ADVANCE: why the reference record was made
ALTER TABLE supplier_case ADD COLUMN IF NOT EXISTS oracle_inactive boolean NOT NULL DEFAULT false;
ALTER TABLE index_item ADD COLUMN IF NOT EXISTS supplier_wait text;           -- SUPPLIER / SITE: waiting for the creation AP Finance started
-- a missing supplier or GST site: AP Finance adds the details (pre-filled from the invoice) and starts the creation (Mitesh 08-Dec)
CREATE TABLE IF NOT EXISTS intake_supplier_task (
  id            bigserial PRIMARY KEY,
  ref           text UNIQUE NOT NULL DEFAULT next_ref('IS'),
  item_id       bigint NOT NULL REFERENCES index_item(id),
  kind          text NOT NULL CHECK (kind IN ('NEW_SUPPLIER','NEW_SITE')),
  status        text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','STARTED','DONE','CANCELLED')),
  org_id        bigint,
  gstin         text, pan text, name text, address text, state text, pin text, email text,
  vendor_id     bigint, supplier_number text,
  case_id       bigint REFERENCES supplier_case(id),
  started_by    bigint REFERENCES app_user(id), started_at timestamptz,
  done_at       timestamptz, note text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS intake_supplier_task_open ON intake_supplier_task(item_id) WHERE status IN ('OPEN','STARTED');
-- MSME: the Udyam number read on an invoice also raises the MSME master update task (Mitesh 08-Dec "yes")
ALTER TABLE msme_task ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'PORTAL';
-- 12-month pre-load (3.72): the exclusions, and each load with its maker-checker approval
INSERT INTO setting(key, description, value) VALUES ('supplier_preload', 'Suppliers left out of the Oracle pre-load and e-mail intake look-up (types and supplier numbers), Decision Log 3.72', '{"excludeTypes":["INDIA TAX AUTHORITY","INDIA TDS AUTHORITY","INDIA CUSTOMS AUTHORITY","EMPLOYEE"],"excludeSuppliers":["20045","30025","10666","17182","23304","10745","10667","20233","14144","30001","31871","31649","20956","20164","10743","29006","10775","21667","14037","21114","10001","18763","17561"],"note":"Mitesh 08-Dec 14:38, RECENT_SUPPLIERS_TYPES.xlsx: yellow not required, EMPLOYEE (orange) in phase 2"}')
  ON CONFLICT (key) DO NOTHING;
CREATE TABLE IF NOT EXISTS supplier_preload (
  id           bigserial PRIMARY KEY,
  ref          text UNIQUE NOT NULL DEFAULT next_ref('PL'),
  status       text NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED','APPROVED','LOADED','REJECTED')),
  file_name    text NOT NULL,
  numbers      text[] NOT NULL,                 -- supplier numbers in the file
  plan         jsonb NOT NULL,                  -- what will be loaded / left out, with counts
  requested_by bigint NOT NULL REFERENCES app_user(id), requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by   bigint REFERENCES app_user(id), decided_at timestamptz, decision_note text,
  loaded       int, loaded_at timestamptz
);
ALTER TABLE index_item ADD COLUMN IF NOT EXISTS oracle_checked_at timestamptz;   -- last Oracle look-up for an item without a supplier

-- GSTR-6A for the ISD GSTIN (Mitesh 08-Dec "also include GSTR-6A"; sample Consolidated_GSTR_6A_042026050055.csv): kept beside the 2B rows
ALTER TABLE gstr2b_row ADD COLUMN IF NOT EXISTS return_type text NOT NULL DEFAULT '2B';
ALTER TABLE gstr2b_upload ADD COLUMN IF NOT EXISTS return_type text NOT NULL DEFAULT '2B';
ALTER TABLE gstr2b_upload DROP CONSTRAINT IF EXISTS gstr2b_upload_layout_check;
ALTER TABLE gstr2b_upload ADD CONSTRAINT gstr2b_upload_layout_check CHECK (layout IN ('GST_PORTAL','CONSOLIDATED','GSTR6A'));
ALTER TABLE index_item DROP CONSTRAINT IF EXISTS index_item_supplier_by_check;
ALTER TABLE index_item ADD CONSTRAINT index_item_supplier_by_check CHECK (supplier_by IN ('AUTO_GSTIN','AUTO_ORACLE','INDEXER'));
