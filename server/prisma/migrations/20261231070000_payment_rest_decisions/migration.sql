-- What was decided for the part of a payment above its bills (rules 27, 29). A decision may be split, the parts
-- add up to the rest. target_invoice_id is a sales or a purchase invoice by target_invoice_type, and
-- decided_by and repair_run_id are plain ids: the row must outlive them.
CREATE TABLE "payment_rest_decisions" (
    "id" TEXT NOT NULL,
    "payment_id" TEXT NOT NULL,
    "decision" TEXT NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "target_invoice_type" TEXT,
    "target_invoice_id" TEXT,
    "result_payment_id" TEXT,
    "bank_mutation_date" DATE,
    "bank_reference" TEXT,
    "reason" TEXT,
    "decided_by" TEXT NOT NULL,
    "decided_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "repair_run_id" TEXT,
    "cancelled_at" TIMESTAMP(3),

    CONSTRAINT "payment_rest_decisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payment_rest_decisions_decision_check" CHECK ("decision" IN ('deposit', 'refund', 'move', 'correct', 'leave')),
    CONSTRAINT "payment_rest_decisions_amount_check" CHECK ("amount" > 0),
    CONSTRAINT "payment_rest_decisions_target_check" CHECK (num_nonnulls("target_invoice_type", "target_invoice_id") IN (0, 2)
      AND ("target_invoice_type" IS NULL OR "target_invoice_type" IN ('SalesInvoice', 'PurchaseInvoice'))
      AND (("decision" = 'move') = ("target_invoice_id" IS NOT NULL))),
    CONSTRAINT "payment_rest_decisions_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "payment_rest_decisions_result_payment_id_fkey" FOREIGN KEY ("result_payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "payment_rest_decisions_payment_id_idx" ON "payment_rest_decisions"("payment_id");
CREATE INDEX "payment_rest_decisions_result_payment_id_idx" ON "payment_rest_decisions"("result_payment_id");
