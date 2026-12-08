-- 011_sanction_details.sql  What the source list says about a listed party (address, birth date, remarks,
-- regulation ...), shown beside a possible match so Finance does not block the wrong supplier (Mitesh 20-Nov).
-- Filled by the next list download (Sanction screening › Download now, or the nightly job).
CREATE TABLE IF NOT EXISTS sanction_party (
  list_code text NOT NULL REFERENCES sanction_list(code),
  ref       text NOT NULL,
  details   jsonb NOT NULL,
  PRIMARY KEY (list_code, ref)
);
