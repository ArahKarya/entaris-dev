-- Correction window of a reopened year (rule 23) and the reason of a journal on a control account (rule 40).
-- The lock date does not move: only days inside the window pass it.
--
-- fiscal_year_events, close_check_baselines and journal_entries.source_key come from loose SQL and do not exist
-- yet at this point, also not when upgrading from v4.2.5: their part is only in
-- 20261231090000_year_window_baseline_control_loose.sql.
ALTER TABLE "fiscal_years"
  ADD COLUMN "reopened_from" DATE,
  ADD COLUMN "reopened_until_day" DATE,
  ADD COLUMN "reopen_deadline" DATE,
  ADD CONSTRAINT "fiscal_years_reopen_window_check" CHECK (num_nonnulls("reopened_from", "reopened_until_day", "reopen_deadline") IN (0, 3)
    AND "reopened_until_day" >= "reopened_from");

ALTER TABLE "journal_entries"
  ADD COLUMN "control_reason" TEXT,
  ADD COLUMN "origin_fiscal_year_id" TEXT,
  ADD CONSTRAINT "journal_entries_origin_fiscal_year_id_fkey" FOREIGN KEY ("origin_fiscal_year_id") REFERENCES "fiscal_years"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "journal_entries_origin_fiscal_year_id_idx" ON "journal_entries"("origin_fiscal_year_id");
