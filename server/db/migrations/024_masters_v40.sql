-- v40 (Mitesh 23-Nov review): masters as in the prototype, every value from a list.
-- 1) Expense groups (D35): a group is defined by its GL natural accounts (single accounts or ranges); a bill's account decides
--    its group, and the group's documents are required (M) or warned (W). Loaded from the prototype "Supporting-document checklist".
CREATE TABLE IF NOT EXISTS expense_group (
  id          serial PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  accounts    text NOT NULL,                 -- e.g. '612208, 624208' or '612201-612206'
  note        text,
  active      boolean NOT NULL DEFAULT true,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE doc_checklist ADD COLUMN IF NOT EXISTS expense_group_id integer REFERENCES expense_group(id);
ALTER TABLE doc_checklist ALTER COLUMN account_prefix DROP NOT NULL;
ALTER TABLE doc_checklist DROP CONSTRAINT IF EXISTS doc_checklist_account_prefix_document_key;
DELETE FROM doc_checklist;
INSERT INTO expense_group(name, accounts) VALUES
 ('Freight inward / outward / local', '612208, 624208, 624207'),
 ('Import freight, C&F, THC, detention', '612201-612206'),
 ('Storage, warehousing, tank rental', '612506, 612502, 612503'),
 ('Contract labour, manpower, housekeeping', '612101, 612607'),
 ('Travel, conveyance, hotel', '621401-621409'),
 ('Professional, consultancy, legal', '621503, 621501, 622201'),
 ('Office supplies, printing, stores (non-PO)', '622302, 622303, 612601'),
 ('Repairs and maintenance, AMC', '612401-612404'),
 ('Utilities and telecom', '621301, 612301, 622101')
ON CONFLICT (name) DO NOTHING;
INSERT INTO doc_checklist(expense_group_id, expense_group, document, level)
SELECT g.id, g.name, d.document, d.level FROM expense_group g JOIN (VALUES
 ('Freight inward / outward / local', 'Lorry receipt (LR) / consignment note', 'M'),
 ('Freight inward / outward / local', 'Proof of delivery', 'M'),
 ('Freight inward / outward / local', 'E-way bill number', 'W'),
 ('Import freight, C&F, THC, detention', 'Bill of Entry or BL/AWB number', 'M'),
 ('Import freight, C&F, THC, detention', 'Third-party bills recharged (pass-through)', 'M'),
 ('Import freight, C&F, THC, detention', 'Detention statement (if detention lines)', 'M'),
 ('Storage, warehousing, tank rental', 'Storage / movement log for the period', 'M'),
 ('Contract labour, manpower, housekeeping', 'Attendance muster (Form II)', 'M'),
 ('Contract labour, manpower, housekeeping', 'PF and ESIC challans with ECR (warning; blocks next invoice)', 'M'),
 ('Contract labour, manpower, housekeeping', 'Wage register', 'W'),
 ('Travel, conveyance, hotel', 'Booking / trip details per traveller', 'M'),
 ('Travel, conveyance, hotel', 'Hotel bill (hotel lines)', 'M'),
 ('Professional, consultancy, legal', 'Engagement letter / agreement / approved quotation', 'M'),
 ('Professional, consultancy, legal', 'Completion note from user department', 'W'),
 ('Office supplies, printing, stores (non-PO)', 'Delivery challan signed by receiver', 'M'),
 ('Repairs and maintenance, AMC', 'Service / job completion report', 'M'),
 ('Utilities and telecom', 'Provider''s bill (no further document)', 'M')
) AS d(grp, document, level) ON d.grp = g.name;
CREATE UNIQUE INDEX IF NOT EXISTS doc_checklist_group_doc ON doc_checklist(expense_group_id, document);

-- 2) Agreements as in the prototype page: type / billing basis and value cap (booked to date and invoices are counted from the bills)
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS contract_type text;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS billing_basis text;
ALTER TABLE agreement ADD COLUMN IF NOT EXISTS value_cap numeric(16,2);
