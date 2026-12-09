-- v47f (Mitesh 07-Dec 19:50 "finalized", Decision Log 3.69)
-- 1. GSTR-2B: the Tax team can link a bill to a 2B row by hand (with the reason) when the portal could not pair them; "Match again"
--    keeps the link; Unlink takes it off. A 2B row is linked to one bill at most.
ALTER TABLE gst_match
  ADD COLUMN IF NOT EXISTS manual_row  boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS linked_by   bigint REFERENCES app_user(id),
  ADD COLUMN IF NOT EXISTS linked_at   timestamptz,
  ADD COLUMN IF NOT EXISTS link_note   text;
-- 4. the AI reading's own values are kept with each reading, so a later rule (two sources agree) needs no new reading;
--    readings done before v47e of items still to index are read again once (reread_note)
ALTER TABLE doc_reading
  ADD COLUMN IF NOT EXISTS ai_result   jsonb,
  ADD COLUMN IF NOT EXISTS reread_note text;

-- v47f (3.69 point 4): queue items still to index that were read before v47e (no "PDF text + AI" mark) are read once more,
-- so the two-source "Verified" can show. Only items still waiting; only readings that used the AI.
UPDATE doc_reading r SET status='QUEUED', retries=0, next_try_at=now(), error=NULL, reread_note='v47f install'
  FROM index_item i WHERE i.reading_id=r.id AND i.status='TO_INDEX' AND r.purpose='INVOICE' AND r.status='DONE' AND r.ai_result IS NULL AND r.model IS NOT NULL AND r.reread_note IS NULL;
UPDATE index_item i SET status='READING' FROM doc_reading r WHERE r.id=i.reading_id AND i.status='TO_INDEX' AND r.reread_note='v47f install' AND r.status='QUEUED';
