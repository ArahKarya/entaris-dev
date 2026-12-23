-- E8-R6 (PR-10.R1a): the part of 20261204620000_recurring_due_day/ that needs source_type and source_key
-- on journal_entries, columns that loose SQL adds (2026102700000_journal_entry_source.sql). On an
-- existing database the folder's DO block already did this; on a fresh one the columns do not exist yet
-- when that folder runs, so this file creates the index. Same pre-check. Re-running is harmless.
DO $recurring_due_day$
DECLARE
  dup_count INT;
  dup_list TEXT;
BEGIN
  SELECT COUNT(*), string_agg(format('%s (%s)', d."source_key", d.entries), '; ' ORDER BY d."source_key")
    INTO dup_count, dup_list
  FROM (
    SELECT je."source_key", string_agg(je."entry_number", ', ' ORDER BY je."entry_number") AS entries
    FROM "journal_entries" je
    WHERE je."source_type" = 'RECURRING' AND je."source_key" IS NOT NULL AND je."status" <> 'Cancelled'
    GROUP BY je."source_key"
    HAVING COUNT(*) > 1
  ) d;
  IF dup_count > 0 THEN
    RAISE EXCEPTION 'recurring_due_day: % recurring source keys are held by more than one active journal; cancel the extra journals first (source_key (journals)): %',
      dup_count, dup_list;
  END IF;

  CREATE UNIQUE INDEX IF NOT EXISTS "journal_entries_recurring_source_key_key"
    ON "journal_entries" ("source_key")
    WHERE "source_type" = 'RECURRING' AND "status" <> 'Cancelled';
END
$recurring_due_day$;
