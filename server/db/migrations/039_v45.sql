-- ======================================================================================================================
-- v45 (Mitesh 27-Nov, Decision Log 3.22 + ITGC brief A1-A4, B1)
-- 1. Every record gets a unique reference: 2-letter prefix + 8 digits, own series per type; existing records renumbered,
--    the old number kept in former_ref (Oracle still knows the old one: DKAP-<ref>, REFERENCE_KEY1, descriptions).
-- 2. Audit trail locked: no UPDATE / DELETE / TRUNCATE; every row sealed into a SHA-256 hash chain (seal_no order).
-- 3. Field-level change log (old -> new, user, IP) on the financial tables, written by database triggers.
-- 4. No hard deletes of financial records.
-- 5. Database roles dkap_app (runtime) and dkap_readonly (reports / auditor extracts); migrations run as the owner.
-- ======================================================================================================================

-- ---------------------------------------------------------------- 1. references
CREATE OR REPLACE FUNCTION next_ref(p text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  RETURN p || lpad(nextval('ref_' || lower(p))::text, 8, '0');
END $$;

DO $$
DECLARE p text;
BEGIN
  FOREACH p IN ARRAY ARRAY['IN','SP','BC','EM','AG','PV','MC','AR','SN','MT','QA','DC','RB','OO','KV'] LOOP
    EXECUTE format('CREATE SEQUENCE IF NOT EXISTS ref_%s START 1', lower(p));
  END LOOP;
END $$;

-- renumber a table's reference column in id order and continue the series after it
CREATE OR REPLACE FUNCTION v45_renumber(t text, col text, prefix text, keep_former boolean, ord text DEFAULT 'id') RETURNS void LANGUAGE plpgsql AS $$
DECLARE n bigint;
BEGIN
  IF keep_former THEN
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS former_ref text', t);
    EXECUTE format('UPDATE %I SET former_ref = %I WHERE former_ref IS NULL AND %I IS NOT NULL AND %I NOT LIKE %L', t, col, col, col, prefix || '%');
  ELSE
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS %I text', t, col);
  END IF;
  EXECUTE format('UPDATE %I x SET %I = %L || lpad(o.rn::text, 8, ''0'') FROM (SELECT id, row_number() OVER (ORDER BY %s) AS rn FROM %I) o WHERE o.id = x.id',
                 t, col, prefix, ord, t);
  EXECUTE format('SELECT count(*) FROM %I', t) INTO n;
  IF n > 0 THEN PERFORM setval('ref_' || lower(prefix), n); END IF;
  EXECUTE format('ALTER TABLE %I ALTER COLUMN %I SET DEFAULT next_ref(%L)', t, col, prefix);
END $$;

-- existing references (renumbered, former kept for Oracle)
ALTER TABLE invoice DROP CONSTRAINT IF EXISTS invoice_portal_ref_key;
SELECT v45_renumber('invoice', 'portal_ref', 'IN', true);
ALTER TABLE invoice ADD CONSTRAINT invoice_portal_ref_key UNIQUE (portal_ref);
SELECT v45_renumber('supplier_case', 'portal_ref', 'SP', true);
SELECT v45_renumber('bank_change', 'ref', 'BC', true);
SELECT v45_renumber('index_item', 'ref', 'EM', true);
-- new references
SELECT v45_renumber('provision_run', 'ref', 'PV', false);
SELECT v45_renumber('change_request', 'ref', 'MC', false);
SELECT v45_renumber('access_request', 'ref', 'AR', false);
SELECT v45_renumber('sanction_hit', 'ref', 'SN', false);
SELECT v45_renumber('msme_task', 'ref', 'MT', false);
SELECT v45_renumber('invoice_query', 'ref', 'QA', false);
SELECT v45_renumber('recurring_schedule', 'ref', 'RB', false);
SELECT v45_renumber('delegation', 'ref', 'OO', false);
SELECT v45_renumber('kyc_verification', 'ref', 'KV', false);

-- documents: one DC series over invoice files, supplier files and the files read by the AI (agreements, e-mailed bills)
ALTER TABLE invoice_doc ADD COLUMN IF NOT EXISTS ref text;
ALTER TABLE supplier_doc ADD COLUMN IF NOT EXISTS ref text;
ALTER TABLE doc_reading ADD COLUMN IF NOT EXISTS ref text;
UPDATE invoice_doc x SET ref = n.ref FROM (SELECT t, id, 'DC' || lpad((row_number() OVER (ORDER BY at, t, id))::text, 8, '0') AS ref FROM (
  SELECT 'I' AS t, id, uploaded_at AS at FROM invoice_doc UNION ALL SELECT 'S', id, uploaded_at FROM supplier_doc UNION ALL SELECT 'R', id, created_at FROM doc_reading) d) n
  WHERE n.t = 'I' AND n.id = x.id;
UPDATE supplier_doc x SET ref = n.ref FROM (SELECT t, id, 'DC' || lpad((row_number() OVER (ORDER BY at, t, id))::text, 8, '0') AS ref FROM (
  SELECT 'I' AS t, id, uploaded_at AS at FROM invoice_doc UNION ALL SELECT 'S', id, uploaded_at FROM supplier_doc UNION ALL SELECT 'R', id, created_at FROM doc_reading) d) n
  WHERE n.t = 'S' AND n.id = x.id;
UPDATE doc_reading x SET ref = n.ref FROM (SELECT t, id, 'DC' || lpad((row_number() OVER (ORDER BY at, t, id))::text, 8, '0') AS ref FROM (
  SELECT 'I' AS t, id, uploaded_at AS at FROM invoice_doc UNION ALL SELECT 'S', id, uploaded_at FROM supplier_doc UNION ALL SELECT 'R', id, created_at FROM doc_reading) d) n
  WHERE n.t = 'R' AND n.id = x.id;
SELECT setval('ref_dc', GREATEST(1, (SELECT count(*) FROM invoice_doc) + (SELECT count(*) FROM supplier_doc) + (SELECT count(*) FROM doc_reading)),
              (SELECT count(*) FROM invoice_doc) + (SELECT count(*) FROM supplier_doc) + (SELECT count(*) FROM doc_reading) > 0);
ALTER TABLE invoice_doc ALTER COLUMN ref SET DEFAULT next_ref('DC');
ALTER TABLE supplier_doc ALTER COLUMN ref SET DEFAULT next_ref('DC');
ALTER TABLE doc_reading ALTER COLUMN ref SET DEFAULT next_ref('DC');

-- agreements: one AG reference per agreement, kept by every version (AG00000012 v2)
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS ref text;
WITH RECURSIVE r AS (
  SELECT id, id AS root FROM agreement WHERE previous_id IS NULL
  UNION ALL SELECT a.id, r.root FROM agreement a JOIN r ON a.previous_id = r.id
), roots AS (SELECT root, 'AG' || lpad((dense_rank() OVER (ORDER BY root))::text, 8, '0') AS ref FROM (SELECT DISTINCT root FROM r) x)
UPDATE agreement a SET ref = roots.ref FROM r JOIN roots ON roots.root = r.root WHERE r.id = a.id;
SELECT setval('ref_ag', GREATEST(1, (SELECT count(*) FROM agreement WHERE previous_id IS NULL)), (SELECT count(*) FROM agreement WHERE previous_id IS NULL) > 0);
CREATE OR REPLACE FUNCTION agreement_ref() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ref IS NULL THEN
    IF NEW.previous_id IS NOT NULL THEN SELECT ref INTO NEW.ref FROM agreement WHERE id = NEW.previous_id; END IF;
    IF NEW.ref IS NULL THEN NEW.ref := next_ref('AG'); END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS agreement_ref ON agreement;
CREATE TRIGGER agreement_ref BEFORE INSERT ON agreement FOR EACH ROW EXECUTE FUNCTION agreement_ref();

DO $$
DECLARE t text[];
BEGIN
  FOREACH t SLICE 1 IN ARRAY ARRAY[['supplier_case','portal_ref'],['bank_change','ref'],['index_item','ref'],['provision_run','ref'],
      ['change_request','ref'],['access_request','ref'],['sanction_hit','ref'],['msme_task','ref'],['invoice_query','ref'],['recurring_schedule','ref'],
      ['delegation','ref'],['kyc_verification','ref'],['invoice_doc','ref'],['supplier_doc','ref'],['doc_reading','ref']] LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN %I SET NOT NULL', t[1], t[2]);
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON %I(%I)', t[1] || '_ref_uq', t[1], t[2]);
  END LOOP;
END $$;
ALTER TABLE agreement ALTER COLUMN ref SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS agreement_ref_version_uq ON agreement(ref, version_no);
CREATE INDEX IF NOT EXISTS invoice_former_ref ON invoice(former_ref);
CREATE INDEX IF NOT EXISTS supplier_case_former_ref ON supplier_case(former_ref);
DROP FUNCTION v45_renumber(text, text, text, boolean, text);

-- ---------------------------------------------------------------- 2. locked audit trail (A1)
ALTER TABLE audit_event ADD COLUMN IF NOT EXISTS seal_no  bigint;
ALTER TABLE audit_event ADD COLUMN IF NOT EXISTS prev_hash text;
ALTER TABLE audit_event ADD COLUMN IF NOT EXISTS row_hash  text;
ALTER TABLE audit_event ADD COLUMN IF NOT EXISTS sealed_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS audit_event_seal ON audit_event(seal_no);
CREATE INDEX IF NOT EXISTS audit_event_unsealed ON audit_event(id) WHERE seal_no IS NULL;

-- the text a row's hash is taken over (content + the previous row's hash)
CREATE OR REPLACE FUNCTION audit_canon(a audit_event, prev text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT concat_ws('|', a.id::text, to_char(a.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), coalesce(a.actor_id::text, ''), a.action,
                   coalesce(a.entity, ''), coalesce(a.entity_key, ''), coalesce(a.old_value::text, ''), coalesce(a.new_value::text, ''),
                   coalesce(a.ip, ''), a.seal_no::text, coalesce(prev, ''))
$$;

-- nothing in an audit row can change or go away; the only update allowed is the one-time seal by seal_audit()
CREATE OR REPLACE FUNCTION audit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_setting('dkap.sealing', true) = 'on' AND OLD.seal_no IS NULL
     AND NEW.id = OLD.id AND NEW.at = OLD.at AND NEW.actor_id IS NOT DISTINCT FROM OLD.actor_id AND NEW.action = OLD.action
     AND NEW.entity IS NOT DISTINCT FROM OLD.entity AND NEW.entity_key IS NOT DISTINCT FROM OLD.entity_key
     AND NEW.old_value IS NOT DISTINCT FROM OLD.old_value AND NEW.new_value IS NOT DISTINCT FROM OLD.new_value AND NEW.ip IS NOT DISTINCT FROM OLD.ip THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'The audit trail cannot be changed or deleted (%)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;
DROP TRIGGER IF EXISTS audit_guard ON audit_event;
CREATE TRIGGER audit_guard BEFORE UPDATE OR DELETE ON audit_event FOR EACH ROW EXECUTE FUNCTION audit_guard();
CREATE OR REPLACE FUNCTION audit_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'The audit trail cannot be truncated' USING ERRCODE = 'insufficient_privilege'; END $$;
DROP TRIGGER IF EXISTS audit_no_truncate ON audit_event;
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit_event FOR EACH STATEMENT EXECUTE FUNCTION audit_no_truncate();

-- seals every committed, unsealed row in id order onto the chain (one sealer at a time). Rows of a transaction that
-- commits late are simply sealed later; the chain order is seal_no, not id.
CREATE OR REPLACE FUNCTION seal_audit(max_rows int DEFAULT 5000) RETURNS int LANGUAGE plpgsql AS $$
DECLARE r audit_event; prev text; n bigint; k int := 0;
BEGIN
  IF NOT pg_try_advisory_xact_lock(7310145) THEN RETURN 0; END IF;
  PERFORM set_config('dkap.sealing', 'on', true);
  SELECT row_hash, seal_no INTO prev, n FROM audit_event WHERE seal_no IS NOT NULL ORDER BY seal_no DESC LIMIT 1;
  n := coalesce(n, 0);
  FOR r IN SELECT * FROM audit_event WHERE seal_no IS NULL ORDER BY id LIMIT max_rows LOOP
    n := n + 1; r.seal_no := n;
    UPDATE audit_event SET seal_no = n, prev_hash = prev, sealed_at = now(),
           row_hash = encode(sha256(convert_to(audit_canon(r, prev), 'UTF8')), 'hex')
     WHERE id = r.id;
    SELECT row_hash INTO prev FROM audit_event WHERE id = r.id;
    k := k + 1;
  END LOOP;
  PERFORM set_config('dkap.sealing', 'off', true);
  RETURN k;
END $$;

-- walks the whole chain; returns the breaks (empty = intact)
CREATE OR REPLACE FUNCTION verify_audit() RETURNS TABLE(seal_no bigint, audit_id bigint, problem text) LANGUAGE sql STABLE AS $$
  WITH c AS (
    SELECT a AS rec, a.seal_no AS no, a.id AS aid, a.prev_hash AS ph, a.row_hash AS rh,
           lag(a.row_hash) OVER (ORDER BY a.seal_no) AS prev_actual, lag(a.seal_no) OVER (ORDER BY a.seal_no) AS prev_no
      FROM audit_event a WHERE a.seal_no IS NOT NULL
  )
  SELECT c.no, c.aid, CASE
           WHEN c.prev_no IS NOT NULL AND c.no <> c.prev_no + 1 THEN 'gap in the chain before this row'
           WHEN c.ph IS DISTINCT FROM c.prev_actual THEN 'previous hash does not match'
           ELSE 'row content does not match its hash' END
    FROM c
   WHERE (c.prev_no IS NOT NULL AND c.no <> c.prev_no + 1)
      OR c.ph IS DISTINCT FROM c.prev_actual
      OR c.rh IS DISTINCT FROM encode(sha256(convert_to(audit_canon(c.rec, c.ph), 'UTF8')), 'hex')
$$;

-- chain start: earlier rows are kept and sealed from here on
INSERT INTO audit_event(actor_id, action, entity, entity_key, new_value)
VALUES (NULL, 'AUDIT_CHAIN_START', 'audit_event', 'v45',
        jsonb_build_object('note', 'Hash chain started by migration 039 (v45); rows before this one are sealed in id order on the first run',
                           'rowsBefore', (SELECT count(*) FROM audit_event)));
SELECT seal_audit(1000000);

-- ---------------------------------------------------------------- 3. field-level change log (A2)
-- who: set per transaction by the portal (dkap.actor / dkap.ip); background jobs leave it empty = "system"
CREATE OR REPLACE FUNCTION row_change_log() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE o jsonb; n jsonb; d_old jsonb := '{}'; d_new jsonb := '{}'; k text; skip text[] := TG_ARGV[1]::text[];
        keycol text := TG_ARGV[0]; keyval text; actor bigint; act text;
BEGIN
  IF TG_OP IN ('UPDATE','DELETE') THEN o := to_jsonb(OLD) - skip; END IF;
  IF TG_OP IN ('UPDATE','INSERT') THEN n := to_jsonb(NEW) - skip; END IF;
  IF TG_OP = 'UPDATE' THEN
    FOR k IN SELECT jsonb_object_keys(n) LOOP
      IF (o -> k) IS DISTINCT FROM (n -> k) THEN
        -- objects (e.g. supplier_case.data): only the keys that changed
        IF jsonb_typeof(o -> k) = 'object' AND jsonb_typeof(n -> k) = 'object' THEN
          d_old := d_old || jsonb_build_object(k, (SELECT coalesce(jsonb_object_agg(e.key, (o -> k) -> e.key), '{}') FROM jsonb_each(o -> k) e
                                                    WHERE ((o -> k) -> e.key) IS DISTINCT FROM ((n -> k) -> e.key)));
          d_new := d_new || jsonb_build_object(k, (SELECT coalesce(jsonb_object_agg(e.key, (n -> k) -> e.key), '{}') FROM jsonb_each(n -> k) e
                                                    WHERE ((o -> k) -> e.key) IS DISTINCT FROM ((n -> k) -> e.key)));
        ELSE
          d_old := d_old || jsonb_build_object(k, o -> k);
          d_new := d_new || jsonb_build_object(k, n -> k);
        END IF;
      END IF;
    END LOOP;
    IF d_new = '{}' THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'INSERT' THEN d_new := n;
  ELSE d_old := o;
  END IF;
  keyval := coalesce((coalesce(n, o)) ->> keycol, '');
  actor := nullif(current_setting('dkap.actor', true), '')::bigint;
  act := 'ROW_' || TG_OP;
  INSERT INTO audit_event(actor_id, action, entity, entity_key, old_value, new_value, ip)
  VALUES (actor, act, TG_TABLE_NAME, keyval, CASE WHEN d_old = '{}' THEN NULL ELSE d_old END, CASE WHEN d_new = '{}' THEN NULL ELSE d_new END,
          nullif(current_setting('dkap.ip', true), ''));
  RETURN coalesce(NEW, OLD);
END $$;

DO $$
DECLARE t text[]; common text := '{updated_at,content,password_hash,account_enc,secret_hash,checks,oracle_log,last_seen_at,synced_at}';
BEGIN
  -- table, key column shown in the trail, extra columns left out (bulky / secret / recomputed)
  FOREACH t SLICE 1 IN ARRAY ARRAY[
    ['invoice','portal_ref','{}'], ['invoice_line','invoice_id','{}'], ['invoice_line_dist','line_id','{}'], ['invoice_doc','ref','{}'],
    ['supplier_case','portal_ref','{checks_at,dup}'], ['supplier_site','case_id','{}'], ['supplier_bank','case_id','{}'],
    ['supplier_oracle_site','case_id','{}'], ['supplier_doc','ref','{}'], ['bank_change','ref','{}'],
    ['agreement','ref','{}'], ['agreement_charge','agreement_id','{}'], ['agreement_rate','agreement_id','{}'],
    ['provision_run','ref','{log}'], ['provision_line','run_id','{}'], ['approval_matrix','id','{}'], ['employee','code','{}'],
    ['ou_location','id','{}'], ['setting','key','{}'], ['app_user','login_id','{last_login_at,failed_logins}'], ['role_grant','id','{}'],
    ['work_owner','id','{}'], ['department_hod','department','{}'], ['tds_section_map','id','{}'], ['recurring_schedule','ref','{}'],
    ['advance_requester','id','{}'], ['business_line_map','business_line','{}'], ['ineligible_hsn','code','{}'], ['expense_group','id','{}'],
    ['doc_checklist','id','{}'], ['index_item','ref','{}'], ['msme_task','ref','{}'], ['delegation','ref','{}'], ['invoice_query','ref','{}'],
    ['kyc_verification','ref','{result}'], ['work_item','id','{reminded_at,title}']] LOOP
    IF to_regclass(t[1]) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS row_change_log ON %I', t[1]);
    EXECUTE format('CREATE TRIGGER row_change_log AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION row_change_log(%L, %L)',
                   t[1], t[2], (common::text[] || t[3]::text[])::text);
  END LOOP;
END $$;

-- ---------------------------------------------------------------- 4. no hard deletes (A4)
CREATE OR REPLACE FUNCTION no_hard_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% records are never deleted; cancel, end-date or inactivate instead', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['invoice','supplier_case','bank_change','agreement','provision_run','app_user','role_grant','approval_matrix','employee',
                           'ou_location','setting','change_request','access_request','work_owner','tds_section_map','recurring_schedule',
                           'advance_requester','msme_task','kyc_verification','sanction_run','invoice_query','expense_group','doc_checklist'] LOOP
    IF to_regclass(t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS no_hard_delete ON %I', t);
    EXECUTE format('CREATE TRIGGER no_hard_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION no_hard_delete()', t);
  END LOOP;
END $$;
-- lines, documents and sites of a record that is NOT yet in Oracle may still be replaced while it is being edited (the old row is
-- kept in the change log above); once the bill is in Oracle they are frozen
CREATE OR REPLACE FUNCTION no_delete_after_oracle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE inv bigint; st text;
BEGIN
  inv := CASE TG_TABLE_NAME WHEN 'invoice_line_dist' THEN (SELECT invoice_id FROM invoice_line WHERE id = (to_jsonb(OLD) ->> 'line_id')::bigint)
                            ELSE (to_jsonb(OLD) ->> 'invoice_id')::bigint END;
  SELECT status INTO st FROM invoice WHERE id = inv;
  IF st IN ('POSTING','IN_ORACLE','ORACLE_ERROR') THEN
    RAISE EXCEPTION 'Bill % is in Oracle; its % cannot be deleted', inv, TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['invoice_line','invoice_line_dist','invoice_doc'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS no_delete_after_oracle ON %I', t);
    EXECUTE format('CREATE TRIGGER no_delete_after_oracle BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION no_delete_after_oracle()', t);
  END LOOP;
END $$;
-- Department HOD: ended instead of deleted
ALTER TABLE department_hod ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED'));
DROP TRIGGER IF EXISTS no_hard_delete ON department_hod;
CREATE TRIGGER no_hard_delete BEFORE DELETE ON department_hod FOR EACH ROW EXECUTE FUNCTION no_hard_delete();

-- ---------------------------------------------------------------- 5. database roles (B1); grants are re-applied after every migration run
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dkap_app') THEN CREATE ROLE dkap_app NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dkap_readonly') THEN CREATE ROLE dkap_readonly NOLOGIN; END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'roles dkap_app / dkap_readonly not created (the migration user may not create roles) - IT creates them, see INSTALL.md';
END $$;

CREATE OR REPLACE FUNCTION dkap_apply_grants() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dkap_app') THEN RETURN; END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO dkap_app, dkap_readonly', current_database());
  GRANT USAGE ON SCHEMA public TO dkap_app, dkap_readonly;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dkap_app;
  REVOKE UPDATE, DELETE, TRUNCATE ON audit_event FROM dkap_app;
  GRANT UPDATE (seal_no, prev_hash, row_hash, sealed_at) ON audit_event TO dkap_app;
  REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM dkap_app;
  REVOKE ALL ON schema_migration FROM dkap_app;
  GRANT SELECT ON schema_migration TO dkap_app;
  GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO dkap_app;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO dkap_app;
  GRANT SELECT ON ALL TABLES IN SCHEMA public TO dkap_readonly;
  REVOKE SELECT ON auth_token, user_session, password_history FROM dkap_readonly;
END $$;
SELECT dkap_apply_grants();
