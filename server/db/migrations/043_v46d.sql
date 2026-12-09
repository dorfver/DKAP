-- v46d (Mitesh 30-Nov "finalized" for points 1-17; Decision Log 3.32)
-- Point 5: the HOD for escalations is set per OU + cost centre (the employee master's cost centre segment), with "All OUs"
-- (org_id NULL) for a cost centre whose HOD is the same everywhere. The old Department HOD master (by department name) stays
-- readable and is used only when no cost-centre row matches.
CREATE TABLE IF NOT EXISTS cost_centre_hod (
  id          serial PRIMARY KEY,
  org_id      int,                         -- NULL = all OUs
  cost_centre text NOT NULL,
  hod_login   text NOT NULL,               -- portal user (staff) e-mail
  hod_name    text,
  note        text,
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS cost_centre_hod_uk ON cost_centre_hod (COALESCE(org_id, 0), cost_centre) WHERE status = 'ACTIVE';
DROP TRIGGER IF EXISTS no_hard_delete ON cost_centre_hod;
CREATE TRIGGER no_hard_delete BEFORE DELETE ON cost_centre_hod FOR EACH ROW EXECUTE FUNCTION no_hard_delete();
DO $$ BEGIN
  IF to_regproc('row_change_log') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS row_change_log ON cost_centre_hod';
    EXECUTE $t$CREATE TRIGGER row_change_log AFTER INSERT OR UPDATE OR DELETE ON cost_centre_hod FOR EACH ROW EXECUTE FUNCTION row_change_log('id', '{updated_at}')$t$;
  END IF;
END $$;
-- Point 9: re-screen of all suppliers runs in the background; its start / end are kept for the page
-- Point 8: one sanction list can be downloaded again on its own (no schema change)
-- Point 13: the PO copy row shows when it was last tried, so the page can say when the next try is
ALTER TABLE po_copy ADD COLUMN IF NOT EXISTS tried_at timestamptz;
