-- Approval & GL matrix (D33, prototype "Approval & GL matrix"): key = supplier + type of expense per OU.
-- Loaded from Mitesh's Approval Matrix.xlsx (Taloja, Mundra, Dadra, Filtra-Lote, Ambernath, Filtra Thane, Dahej,
-- Jamnagar sheets) and Detention-Wowtruck.xlsx (value bands, up to 5 levels). A supplier can only be coded to the
-- accounts in its rows (Decision 12). Every add / change is a change request a second AP Finance user approves.
CREATE TABLE approval_matrix (
  id               serial PRIMARY KEY,
  org_id           integer NOT NULL,
  supplier_number  text NOT NULL,
  supplier_name    text,
  expense_type     text NOT NULL,
  natural_account  text NOT NULL,                 -- GL account segment (6 digits)
  product          text,                          -- 4-digit product, or BY_PRODUCT (freight / detention: product sold)
  client           text NOT NULL DEFAULT '1201',
  cost_centre      text,                          -- blank = the approver's cost centre (employee master)
  location         text,                          -- GL location segment; blank = the Dorf Ketal GSTIN's location
  approver1_name text, approver1_email text NOT NULL,
  approver2_name text, approver2_email text,
  approver3_name text, approver3_email text,
  approver4_name text, approver4_email text,
  approver5_name text, approver5_email text,
  value_from       numeric(14,2),                 -- band on the taxable value: above this ...
  value_to         numeric(14,2),                 -- ... up to this (Detention-Wowtruck bands)
  default_tds      text,
  source           text,
  status           text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approval_matrix_key ON approval_matrix(org_id, supplier_number) WHERE status = 'ACTIVE';

-- invoice routing: the matrix row and the approval chain (level by level)
ALTER TABLE invoice ADD COLUMN matrix_id integer REFERENCES approval_matrix(id);
ALTER TABLE invoice ADD COLUMN matrix_options integer[] NOT NULL DEFAULT '{}';   -- rows the first approver chooses from
ALTER TABLE invoice ADD COLUMN approval_chain jsonb NOT NULL DEFAULT '[]';       -- [{level,name,email,userId,status,by,at,note}]
ALTER TABLE invoice ADD COLUMN approval_level integer NOT NULL DEFAULT 1;
-- approvers of the current level may act (requester_id stays the person the supplier named)
ALTER TABLE invoice ADD COLUMN current_approver_id bigint REFERENCES app_user(id);
UPDATE invoice SET current_approver_id = requester_id,
  approval_chain = jsonb_build_array(jsonb_build_object('level',1,'name',(SELECT full_name FROM app_user WHERE id=requester_id),'userId',requester_id,
                     'status', CASE WHEN status='PENDING_APPROVAL' THEN 'PENDING' WHEN approved_by IS NOT NULL THEN 'APPROVED' ELSE 'PENDING' END))
 WHERE requester_id IS NOT NULL;
