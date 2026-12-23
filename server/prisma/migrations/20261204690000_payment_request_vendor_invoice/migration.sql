-- E8-R10 (PR-10.P4): the Supplier's own invoice number on a payment request, and Finance's confirmation
-- that a request is not a second bill for a purchase invoice that is still open.
--   vendor_invoice_no       number on the Supplier's bill; one live request per Supplier and number,
--                           upper and lower case alike. A cancelled or rejected request frees it;
--   duplicate_ack_invoices  purchase invoice numbers Finance compared the request with, ', ' between;
--   duplicate_ack_reason / duplicate_ack_by / duplicate_ack_at  why, who and when.
-- The four duplicate_ack columns are set together (CHECK below).
--
-- payment_requests comes from loose SQL (2026100700000_payment_requests.sql), which runs after this
-- folder: on a fresh database it is not there yet, so the block checks information_schema and
-- 20261204690000_payment_request_vendor_invoice_loose.sql repeats it after the loose
-- file that creates the table. No data: the new columns start NULL. Safe to run again.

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
