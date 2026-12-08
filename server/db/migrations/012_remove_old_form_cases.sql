-- 012_remove_old_form_cases.sql  (v26, Mitesh 21-Nov)
-- The registration form was rebuilt in v22 (prototype field names). A request submitted on the older form
-- (v17-v21) has no data->>'legalName', so the review page showed it as "not submitted".
-- 1. Test request S000001 (DK PORTAL TEST OB09, submitted 20-Nov 15:30 on v21) is removed at Mitesh's request;
--    its supplier login is ended and its e-mail freed so the supplier can be invited again.
--    The audit trail keeps every earlier entry; this removal is written to the audit trail too.
-- 2. Any other request still on the old form and not yet in Oracle goes back to the supplier to check and resubmit.

DO $$
DECLARE k record;
BEGIN
  FOR k IN SELECT id, portal_ref, legal_name, app_user_id, status FROM supplier_case
            WHERE portal_ref = 'S000001' AND legal_name = 'DK PORTAL TEST OB09'
              AND status NOT IN ('CREATING', 'ACTIVE') AND vendor_id IS NULL LOOP
    DELETE FROM sanction_hit WHERE subject = 'CASE:' || k.id;
    DELETE FROM bank_change WHERE case_id = k.id;
    DELETE FROM supplier_case WHERE id = k.id;            -- sites, banks, documents, Oracle site plan: ON DELETE CASCADE
    IF k.app_user_id IS NOT NULL THEN
      UPDATE role_grant SET status = 'REVOKED' WHERE app_user_id = k.app_user_id AND status IN ('PENDING', 'ACTIVE');
      DELETE FROM user_session WHERE app_user_id = k.app_user_id;
      DELETE FROM auth_token WHERE app_user_id = k.app_user_id;
      UPDATE app_user SET status = 'ENDED', end_date = CURRENT_DATE,
                          login_id = login_id || '#removed-' || k.portal_ref
       WHERE id = k.app_user_id AND login_id NOT LIKE '%#removed-%';
    END IF;
    INSERT INTO audit_event(actor_id, action, entity, entity_key, old_value, new_value)
    VALUES (NULL, 'SUPPLIER_CASE_REMOVED', 'supplier_case', k.portal_ref,
            jsonb_build_object('legalName', k.legal_name, 'status', k.status),
            jsonb_build_object('reason', 'Test request on the pre-v22 form, removed at Mitesh''s request (21-Nov-2026); supplier login ended'));
  END LOOP;
END $$;

UPDATE supplier_case
   SET status = 'RETURNED', updated_at = now(),
       review_note = 'The registration form has changed. Please open your registration, check every step and submit again.'
 WHERE status IN ('SUBMITTED', 'APPROVED') AND vendor_id IS NULL
   AND data IS NOT NULL AND data <> '{}'::jsonb AND NOT (data ? 'legalName');
