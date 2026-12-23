-- E8-R11 (PR-10.E1): the block of 20261204670000_cash_book_employee/ again, for a fresh database:
-- `prisma migrate deploy` runs before loose SQL, so cash_book_draft_rows and payment_requests do not
-- exist yet when that folder runs and this file adds the columns, the index and the foreign keys right
-- after the loose files that create them. On an existing database the folder already did this and
-- re-running changes nothing. Keep the block identical to the folder's.

DO $cash_book_employee$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'cash_book_draft_rows') THEN
    ALTER TABLE "cash_book_draft_rows"
      ADD COLUMN IF NOT EXISTS "employee_id" TEXT,
      ADD COLUMN IF NOT EXISTS "payment_request_id" TEXT;
    CREATE INDEX IF NOT EXISTS "cash_book_draft_rows_employee_id_idx" ON "cash_book_draft_rows"("employee_id");
    BEGIN
      ALTER TABLE "cash_book_draft_rows" ADD CONSTRAINT "cash_book_draft_rows_employee_id_fkey"
        FOREIGN KEY ("employee_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    IF EXISTS (SELECT 1 FROM information_schema.tables
                WHERE table_schema = current_schema() AND table_name = 'payment_requests') THEN
      BEGIN
        ALTER TABLE "cash_book_draft_rows" ADD CONSTRAINT "cash_book_draft_rows_payment_request_id_fkey"
          FOREIGN KEY ("payment_request_id") REFERENCES "payment_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;
      EXCEPTION WHEN duplicate_object THEN NULL;
      END;
    END IF;
  END IF;
END
$cash_book_employee$;
