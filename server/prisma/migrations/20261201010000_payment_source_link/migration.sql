-- E5-R6 / E4-R10 (PR-8.F1): payments.source_payment_id, the one parent link of a Payment (plan step 8
-- §2.6). It reads by payment_type:
--   VendorDepositRefund / CustomerDepositRefund -> the deposit it pays back (PR-8.D3a);
--   VendorRefund / CustomerRefund               -> the payment it refunds (PR-8.P2, PR-8.P5);
--   VendorDeposit / CustomerDeposit             -> the Pay / Receive whose overpayment it holds (PR-8.P4).
-- The foreign key keeps the default NO ACTION: a parent cannot be deleted while a child points at it,
-- and deleting both in one statement passes (the check runs at the end of the statement).
-- The CHECK makes a deposit refund name its deposit. A VendorRefund / CustomerRefund must name its
-- source only in code (PR-8.P5): older refunds have none and are not backfilled (owner decision #13).

-- Defensive: the enum values come from 20261201000000_payment_type_deposit_refund.
DO $$
DECLARE
  missing INT;
BEGIN
  SELECT 2 - COUNT(*) INTO missing
    FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
   WHERE t.typname = 'PaymentType' AND e.enumlabel IN ('VendorDepositRefund', 'CustomerDepositRefund');
  IF missing <> 0 THEN
    RAISE EXCEPTION 'PaymentType lacks VendorDepositRefund/CustomerDepositRefund; run 20261201000000_payment_type_deposit_refund first';
  END IF;
END $$;

-- AlterTable
ALTER TABLE "payments" ADD COLUMN "source_payment_id" TEXT;

-- CreateIndex
CREATE INDEX "payments_source_payment_id_idx" ON "payments"("source_payment_id");

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_source_payment_id_fkey" FOREIGN KEY ("source_payment_id") REFERENCES "payments"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- A deposit refund always names its deposit.
ALTER TABLE "payments" ADD CONSTRAINT "payments_deposit_refund_source_check"
  CHECK ("payment_type" NOT IN ('VendorDepositRefund', 'CustomerDepositRefund') OR "source_payment_id" IS NOT NULL);
