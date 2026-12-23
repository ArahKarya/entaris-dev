-- E8-R11 (PR-10.E1): the employee of a Buku Kas advance row (uang_muka / terima_kasbon).
--   cash_book_draft_rows.employee_id         the user who took or returned the advance; posting an
--                                            advance row requires it, a draft may still leave it empty;
--   cash_book_draft_rows.payment_request_id  the advance request the row belongs to, if any.
-- No data: rows posted before this change keep NULL until someone assigns their employee
-- (PATCH /cash-book-drafts/rows/:id/employee, or the step 11 repair).
--
-- cash_book_draft_rows and payment_requests come from loose SQL, which runs after this folder: on a
-- fresh database they are not there yet, so this block checks information_schema and
-- 20261204670000_cash_book_employee_loose.sql repeats it after the loose files that create them. Safe to
-- run again. Keep both blocks identical.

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
