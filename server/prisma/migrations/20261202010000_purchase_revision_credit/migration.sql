-- PR-8.P9 (plan step 8 §2.4): a price revision that lowers a purchase invoice by more than its
-- outstanding turns the rest into a Supplier credit, a VendorDeposit Payment without a journal of its
-- own (services/depositCredit.ts). The revision owns that credit through credit_payment_id, as a
-- purchase return owns its credit through purchase_returns.vendor_deposit_id. Additive: NULL for
-- every existing revision (a decrease beyond the outstanding was refused before).

ALTER TABLE "purchase_invoice_revisions" ADD COLUMN "credit_payment_id" TEXT;

CREATE UNIQUE INDEX "purchase_invoice_revisions_credit_payment_id_key" ON "purchase_invoice_revisions"("credit_payment_id");

ALTER TABLE "purchase_invoice_revisions" ADD CONSTRAINT "purchase_invoice_revisions_credit_payment_id_fkey"
  FOREIGN KEY ("credit_payment_id") REFERENCES "payments"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
