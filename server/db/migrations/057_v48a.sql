-- v48a (Decision Log 3.96 - 4.08, Mitesh 09-Dec 23:07 "Finalized")

-- Point 10: removing a role waits for a second Admin. The role stays ACTIVE (it still works) and carries the request that asks to remove it.
ALTER TABLE role_grant ADD COLUMN IF NOT EXISTS remove_request_id   bigint;
ALTER TABLE role_grant ADD COLUMN IF NOT EXISTS remove_requested_by int;
ALTER TABLE role_grant ADD COLUMN IF NOT EXISTS remove_requested_at timestamptz;
CREATE INDEX IF NOT EXISTS role_grant_remove_ix ON role_grant (remove_request_id) WHERE remove_request_id IS NOT NULL;

-- Point 12: Department <-> cost centre master (kept by AP Finance, maker-checker); the employee master offers only these cost centres
CREATE TABLE IF NOT EXISTS department_cost_centre (
  id               serial PRIMARY KEY,
  department       text NOT NULL,
  cost_centre      text NOT NULL,
  cost_centre_name text,
  note             text,
  status           text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS department_cost_centre_uk ON department_cost_centre (department, cost_centre) WHERE status = 'ACTIVE';
DROP TRIGGER IF EXISTS no_hard_delete ON department_cost_centre;
CREATE TRIGGER no_hard_delete BEFORE DELETE ON department_cost_centre FOR EACH ROW EXECUTE FUNCTION no_hard_delete();
DO $$ BEGIN
  IF to_regproc('row_change_log') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS row_change_log ON department_cost_centre';
    EXECUTE $t$CREATE TRIGGER row_change_log AFTER INSERT OR UPDATE OR DELETE ON department_cost_centre FOR EACH ROW EXECUTE FUNCTION row_change_log('id', '{updated_at}')$t$;
  END IF;
END $$;

-- Point 25 (Decision Log 4.05 - 4.08): Supplier pre-load › Pre-loaded suppliers tab. Each reference record remembers its pre-load
-- (records loaded before v48a are matched to their pre-load by supplier number), and an hourly snapshot keeps the minimum Oracle data:
-- name, PAN, GSTINs, units / active sites, Oracle status (portal copy of Oracle) and the last transaction date (latest AP invoice date,
-- read from Oracle, READ-ONLY).
ALTER TABLE supplier_case ADD COLUMN IF NOT EXISTS preload_id int;
UPDATE supplier_case c SET preload_id = p.id
  FROM supplier_preload p
 WHERE c.ref_source = 'PRELOAD' AND c.preload_id IS NULL AND p.status = 'LOADED'
   AND c.supplier_number IN (SELECT jsonb_array_elements_text(p.plan->'load'));
CREATE TABLE IF NOT EXISTS preload_snapshot (
  case_id          int PRIMARY KEY,
  vendor_name      text,
  pan              text,
  gstins           text[] NOT NULL DEFAULT '{}',
  units            text,
  active_sites     int,
  oracle_status    text,
  last_txn_date    date,
  last_txn_read_at timestamptz,
  refreshed_at     timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE preload_snapshot IS 'v48a (4.08): pre-loaded suppliers, minimum Oracle data refreshed every hour (25a); last transaction = latest AP invoice date (25c)';
-- Point 25b: a site end-dated in Oracle is marked ENDED_IN_ORACLE on a reference record (no schema change; oracle_status is text)
