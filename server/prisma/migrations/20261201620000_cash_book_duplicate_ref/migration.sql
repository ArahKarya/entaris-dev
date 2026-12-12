-- E7-R8 (PR-8.C8): a Draft Buku Kas row that may already be in the general ledger (a journal or a
-- Payment on the same cash account, same business day, same amount and side) must be confirmed
-- before it can be posted (owner decision #30: exact day and amount).
--   cash_book_draft_rows.duplicate_ref     the JV / Payment numbers the row matched, NULL when none;
--   cash_book_draft_rows.duplicate_ack_by  who confirmed the row is a different transaction;
--   cash_book_draft_rows.duplicate_ack_at  when.
-- An acknowledgement always goes with a ref and both ack columns are set together (CHECK below).
--
-- cash_book_draft_rows comes from loose SQL (2026101300000_cash_book_drafts.sql), which runs after
-- this folder: on a fresh database the table is not there yet, so this block checks
-- information_schema and 20261201620000_cash_book_duplicate_ref_loose.sql repeats it right after the
-- loose file that creates the table. No data: the new columns start NULL. Safe to run again.

DO $cash_book_duplicate_ref$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'cash_book_draft_rows') THEN
    ALTER TABLE "cash_book_draft_rows"
      ADD COLUMN IF NOT EXISTS "duplicate_ref" TEXT,
      ADD COLUMN IF NOT EXISTS "duplicate_ack_by" TEXT,
      ADD COLUMN IF NOT EXISTS "duplicate_ack_at" TIMESTAMPTZ(6);
    BEGIN
      ALTER TABLE "cash_book_draft_rows" ADD CONSTRAINT "cash_book_draft_rows_duplicate_ack_by_fkey"
        FOREIGN KEY ("duplicate_ack_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER TABLE "cash_book_draft_rows" ADD CONSTRAINT "cash_book_draft_rows_duplicate_ack_check"
        CHECK (("duplicate_ack_by" IS NULL AND "duplicate_ack_at" IS NULL)
            OR ("duplicate_ack_by" IS NOT NULL AND "duplicate_ack_at" IS NOT NULL AND "duplicate_ref" IS NOT NULL));
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    IF (SELECT count(*) FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'cash_book_draft_rows'
           AND column_name IN ('duplicate_ref', 'duplicate_ack_by', 'duplicate_ack_at')) <> 3 THEN
      RAISE EXCEPTION 'cash_book_duplicate_ref: cash_book_draft_rows is missing a duplicate column';
    END IF;
  END IF;
END
$cash_book_duplicate_ref$;
