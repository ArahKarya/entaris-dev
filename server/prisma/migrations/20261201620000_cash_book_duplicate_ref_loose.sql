-- E7-R8 (PR-8.C8): the part of 20261201620000_cash_book_duplicate_ref/ for cash_book_draft_rows, a
-- table that loose SQL creates (2026101300000_cash_book_drafts.sql). On an existing database the
-- folder's DO block already did this. `prisma migrate deploy` runs before loose SQL, so on a fresh
-- database the table does not exist yet when that folder runs and this file adds the columns, the
-- foreign key and the check right after the loose file that creates it. Re-running is harmless.
ALTER TABLE "cash_book_draft_rows"
  ADD COLUMN IF NOT EXISTS "duplicate_ref" TEXT,
  ADD COLUMN IF NOT EXISTS "duplicate_ack_by" TEXT,
  ADD COLUMN IF NOT EXISTS "duplicate_ack_at" TIMESTAMPTZ(6);

DO $$ BEGIN ALTER TABLE "cash_book_draft_rows" ADD CONSTRAINT "cash_book_draft_rows_duplicate_ack_by_fkey" FOREIGN KEY ("duplicate_ack_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "cash_book_draft_rows" ADD CONSTRAINT "cash_book_draft_rows_duplicate_ack_check" CHECK (("duplicate_ack_by" IS NULL AND "duplicate_ack_at" IS NULL) OR ("duplicate_ack_by" IS NOT NULL AND "duplicate_ack_at" IS NOT NULL AND "duplicate_ref" IS NOT NULL)); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
