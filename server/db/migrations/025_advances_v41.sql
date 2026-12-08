-- v41 (Mitesh 23-Nov, "Purpose ... do we need this?"): advance request as in the prototype – against a PO or an agreement,
-- needed-by date, proforma / quotation attached, advance bank guarantee reference. The requester master no longer needs a purpose.
ALTER TABLE advance_requester ALTER COLUMN purpose DROP NOT NULL;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS against_kind text CHECK (against_kind IN ('PO','AGREEMENT'));
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS needed_by date;
ALTER TABLE invoice ADD COLUMN IF NOT EXISTS abg_ref text;
