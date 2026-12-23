-- E8-R10 (PR-10.P5b): a payment request that pays a purchase invoice instead of booking an expense.
--   purchase_invoice_id  the invoice; such a request has no expense lines;
--   payment_id           the Payment (type Pay, allocated to that invoice) made when Finance paid it, one
--                        request each. NULL again once that payment is cancelled. Its journal belongs to
--                        the Payment, so journal_entry_id stays NULL (CHECK below).
--
-- payment_requests comes from loose SQL (2026100700000_payment_requests.sql), which runs after this
-- folder: on a fresh database it is not there yet, so the block checks information_schema and
-- 20261204740000_payment_request_pay_invoice_loose.sql repeats it after the loose file that
-- creates the table. No data: the new columns start NULL. Safe to run again.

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
