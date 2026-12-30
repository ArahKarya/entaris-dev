-- The part of 20261231090000_year_window_baseline_control/ on tables and columns that loose SQL creates:
-- fiscal_year_events, close_check_baselines and journal_entries.source_key. Re-running changes nothing.
DO $year_window_baseline_control$
DECLARE
  dup_list TEXT;
BEGIN
  -- Profit the year was closed with before it was reopened (rule 23).
  ALTER TABLE "fiscal_year_events" ADD COLUMN IF NOT EXISTS "previous_profit" DECIMAL(20,2);

  -- Who accepted a difference, why, and what it was at first (rule 30).
  ALTER TABLE "close_check_baselines"
    ADD COLUMN IF NOT EXISTS "initial_amount" DECIMAL(20,2),
    ADD COLUMN IF NOT EXISTS "reason" TEXT,
    ADD COLUMN IF NOT EXISTS "approved_by_id" TEXT,
    ADD COLUMN IF NOT EXISTS "memo_number" TEXT,
    ADD COLUMN IF NOT EXISTS "lowered_at" TIMESTAMPTZ(3);

  -- One active cost, accrual and close-VAT journal per key, whatever path posts it.
  SELECT string_agg(format('%s (%s)', d."source_key", d.entries), '; ' ORDER BY d."source_key") INTO dup_list
  FROM (
    SELECT je."source_key", string_agg(je."entry_number", ', ' ORDER BY je."entry_number") AS entries
    FROM "journal_entries" je
    WHERE je."status" <> 'Cancelled' AND je."source_key" ~ '^(DELIVERY_COST|DELIVERY_ACCRUAL|DELIVERY_ACCRUAL_BACK|DELIVERY_CLOSE_VAT|DELIVERY_CLOSE_VAT_BACK):'
    GROUP BY je."source_key"
    HAVING COUNT(*) > 1
  ) d;
  IF dup_list IS NOT NULL THEN
    RAISE EXCEPTION 'year_window_baseline_control: these keys are held by more than one active journal; cancel the extra journals first: %', dup_list;
  END IF;
  CREATE UNIQUE INDEX IF NOT EXISTS "journal_entries_delivery_source_key_key"
    ON "journal_entries" ("source_key")
    WHERE "status" <> 'Cancelled' AND "source_key" ~ '^(DELIVERY_COST|DELIVERY_ACCRUAL|DELIVERY_ACCRUAL_BACK|DELIVERY_CLOSE_VAT|DELIVERY_CLOSE_VAT_BACK):';
END
$year_window_baseline_control$;
