-- E8-R10 (PR-10.P5b): the block of 20261204740000_payment_request_pay_invoice/ again, for a fresh
-- database: `prisma migrate deploy` runs before loose SQL, so payment_requests (a loose SQL table) does
-- not exist yet when that folder runs. On an existing database the folder already did this and
-- re-running changes nothing. Keep the block identical to the folder's (a test compares them).

DO $payment_request_pay_invoice$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'payment_requests') THEN
    ALTER TABLE "payment_requests"
      ADD COLUMN IF NOT EXISTS "purchase_invoice_id" TEXT,
      ADD COLUMN IF NOT EXISTS "payment_id" TEXT;
    BEGIN
      ALTER TABLE "payment_requests" ADD CONSTRAINT "payment_requests_purchase_invoice_id_fkey"
        FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER TABLE "payment_requests" ADD CONSTRAINT "payment_requests_payment_id_fkey"
        FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER TABLE "payment_requests" ADD CONSTRAINT "payment_requests_pay_invoice_check"
        CHECK ("payment_id" IS NULL OR ("purchase_invoice_id" IS NOT NULL AND "journal_entry_id" IS NULL));
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    CREATE UNIQUE INDEX IF NOT EXISTS "payment_requests_payment_id_key" ON "payment_requests" ("payment_id");
    CREATE INDEX IF NOT EXISTS "payment_requests_purchase_invoice_id_idx" ON "payment_requests" ("purchase_invoice_id");
  END IF;
END
$payment_request_pay_invoice$;
