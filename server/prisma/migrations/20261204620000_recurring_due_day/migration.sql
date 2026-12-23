-- E8-R6 (plan step 10 §2.6, PR-10.R1a): a recurring template is due on a WIB business day, its journal
-- is dated on that day and each due day is posted at most once (services/recurringExecute.ts).
--
-- 1. Unique index: one active RECURRING journal per source_key (RECURRING:<template>:<day>). A
--    cancelled journal frees its due day. Pre-check: keys already held by more than one active journal
--    stop the migration with the list; the accountant chooses which journal to cancel, this file never
--    picks one.
--    source_type and source_key come from loose SQL (2026102700000_journal_entry_source.sql), which runs
--    after this folder: on a fresh database they are not there yet, so this block checks
--    information_schema and 20261204620000_recurring_due_day_loose.sql repeats it.
DO $recurring_due_day$
DECLARE
  dup_count INT;
  dup_list TEXT;
BEGIN
  IF (SELECT COUNT(*) FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'journal_entries'
         AND column_name IN ('source_type', 'source_key')) < 2 THEN
    RETURN;
  END IF;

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

-- 2. next_run_date becomes UTC midnight of its WIB day: the runs the scheduler advanced were stored at
--    02:00 WIB (19:00 UTC the day before). The WIB day itself does not change. Safe to run again.
UPDATE "recurring_templates"
SET "next_run_date" = (("next_run_date" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta')::date
WHERE "next_run_date" <> (("next_run_date" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta')::date;

-- 3. The anchor day of a month-based schedule: the day of the next run where none was stored. A yearly
--    template never read day_of_month (the form hides the field but could leave a value behind), so its
--    anchor is always the day of the next run.
UPDATE "recurring_templates"
SET "day_of_month" = EXTRACT(DAY FROM "next_run_date")::int
WHERE ("frequency" IN ('monthly', 'quarterly') AND "day_of_month" IS NULL)
   OR "frequency" = 'yearly';
