-- E8-R10 (PR-10.P4): the block of 20261204690000_payment_request_vendor_invoice/ again, for a fresh
-- database: `prisma migrate deploy` runs before loose SQL, so payment_requests (a loose SQL table) does
-- not exist yet when that folder runs. On an existing database the folder already did this and
-- re-running changes nothing. Keep the block identical to the folder's (a test compares them).

DO $payment_request_vendor_invoice$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'payment_requests') THEN
    ALTER TABLE "payment_requests"
      ADD COLUMN IF NOT EXISTS "vendor_invoice_no" TEXT,
      ADD COLUMN IF NOT EXISTS "duplicate_ack_invoices" TEXT,
      ADD COLUMN IF NOT EXISTS "duplicate_ack_reason" TEXT,
      ADD COLUMN IF NOT EXISTS "duplicate_ack_by" TEXT,
      ADD COLUMN IF NOT EXISTS "duplicate_ack_at" TIMESTAMPTZ(6);
    BEGIN
      ALTER TABLE "payment_requests" ADD CONSTRAINT "payment_requests_duplicate_ack_by_fkey"
        FOREIGN KEY ("duplicate_ack_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER TABLE "payment_requests" ADD CONSTRAINT "payment_requests_duplicate_ack_check"
        CHECK (num_nonnulls("duplicate_ack_invoices", "duplicate_ack_reason", "duplicate_ack_by", "duplicate_ack_at") IN (0, 4));
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    CREATE UNIQUE INDEX IF NOT EXISTS "payment_requests_party_id_vendor_invoice_no_key"
      ON "payment_requests" ("party_id", lower("vendor_invoice_no"))
      WHERE "vendor_invoice_no" IS NOT NULL AND "status" NOT IN ('CANCELLED', 'REJECTED');
  END IF;
END
$payment_request_vendor_invoice$;
