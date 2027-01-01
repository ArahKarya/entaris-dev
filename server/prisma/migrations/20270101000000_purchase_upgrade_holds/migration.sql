-- purchase_upgrade_holds for a database that ran 20261130100000 and 20261130500000 before they made it (the same
-- statements as there). New databases have it from those folders already.
CREATE TABLE IF NOT EXISTS "purchase_upgrade_holds" (
  "id" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "purchase_invoice_id" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "facts" JSONB NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decided_at" TIMESTAMP(3),
  "decision" TEXT,
  "run_id" TEXT,
  CONSTRAINT "purchase_upgrade_holds_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "purchase_upgrade_holds_purchase_invoice_id_fkey" FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_upgrade_holds_source_check" CHECK ("source" IN ('purchase_line_accounts', 'purchase_partial_billing')),
  CONSTRAINT "purchase_upgrade_holds_decided_check" CHECK (("decided_at" IS NULL) = ("decision" IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS "purchase_upgrade_holds_purchase_invoice_id_source_key" ON "purchase_upgrade_holds"("purchase_invoice_id", "source");
