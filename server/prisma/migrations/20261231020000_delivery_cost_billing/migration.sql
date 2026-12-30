-- Cost, type, price and billed quantities on the delivery note (rules 10, 13, 28), and a sales return that
-- names a note instead of an Invoice. Columns only: 20261231110000_delivery_cost_backfill fills the derived
-- ones, no journal is posted.
--
-- sales_returns and sales_return_items come from loose SQL, which runs after this folder: on a fresh database
-- they are not there yet, so the last block checks information_schema and
-- 20261231020000_delivery_cost_billing_loose.sql repeats it. Safe to run again.

ALTER TABLE "delivery_orders"
  ADD COLUMN "note_type" TEXT NOT NULL DEFAULT 'SALES',
  ADD COLUMN "cogs_journal_id" TEXT,
  ADD COLUMN "cost_posted_by" TEXT,
  ADD COLUMN "billing_status" TEXT NOT NULL DEFAULT 'Unbilled',
  ADD CONSTRAINT "delivery_orders_note_type_check" CHECK ("note_type" IN ('SALES', 'SAMPLE', 'DONATION', 'REPLACEMENT', 'CONSIGNMENT_RETURN')),
  ADD CONSTRAINT "delivery_orders_cost_posted_by_check" CHECK ("cost_posted_by" IN ('NOTE', 'TRANSITION', 'BILLING', 'INVOICE', 'ZERO')),
  -- INVOICE may carry one as well: the accepted rest of a partly billed old note.
  ADD CONSTRAINT "delivery_orders_cogs_journal_check" CHECK ("cost_posted_by" IS NULL
    OR "cost_posted_by" NOT IN ('NOTE', 'TRANSITION', 'BILLING') OR "cogs_journal_id" IS NOT NULL),
  ADD CONSTRAINT "delivery_orders_billing_status_check" CHECK ("billing_status" IN ('Unbilled', 'Partial', 'Billed', 'Closed', 'NotBillable')),
  ADD CONSTRAINT "delivery_orders_cogs_journal_id_fkey"
    FOREIGN KEY ("cogs_journal_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "delivery_orders_cogs_journal_id_key" ON "delivery_orders"("cogs_journal_id");
CREATE INDEX "delivery_orders_billing_status_idx" ON "delivery_orders"("billing_status");

ALTER TABLE "delivery_order_items"
  ADD COLUMN "qty_invoiced" DECIMAL(15,3) NOT NULL DEFAULT 0,
  ADD COLUMN "qty_returned_unbilled" DECIMAL(15,3) NOT NULL DEFAULT 0,
  ADD COLUMN "qty_closed" DECIMAL(15,3) NOT NULL DEFAULT 0,
  ADD COLUMN "price" DECIMAL(15,2),
  ADD COLUMN "price_discount" DECIMAL(5,2),
  ADD COLUMN "price_tax_pct" DECIMAL(5,2),
  ADD COLUMN "price_set_by" TEXT,
  ADD COLUMN "price_set_at" TIMESTAMP(3),
  ADD COLUMN "vat_status" "VatStatus",
  ADD COLUMN "vat_base" DECIMAL(15,2),
  ADD COLUMN "vat_pct" DECIMAL(5,2),
  ADD COLUMN "vat_amount" DECIMAL(15,2),
  ADD CONSTRAINT "delivery_order_items_billing_check" CHECK ("qty_invoiced" >= 0 AND "qty_returned_unbilled" >= 0 AND "qty_closed" >= 0
    AND "qty_invoiced" + "qty_returned_unbilled" + "qty_closed" <= "quantity"),
  ADD CONSTRAINT "delivery_order_items_price_check" CHECK ("price" >= 0 AND "price_discount" BETWEEN 0 AND 100 AND "price_tax_pct" BETWEEN 0 AND 100),
  ADD CONSTRAINT "delivery_order_items_vat_check" CHECK ("vat_base" >= 0 AND "vat_pct" BETWEEN 0 AND 100 AND "vat_amount" >= 0);

-- A note line may be on several Invoices, once per Invoice.
DROP INDEX "sales_invoice_items_delivery_order_item_id_key";
CREATE INDEX "sales_invoice_items_delivery_order_item_id_idx" ON "sales_invoice_items"("delivery_order_item_id");
CREATE UNIQUE INDEX "sales_invoice_items_sales_invoice_id_delivery_order_item_id_key"
  ON "sales_invoice_items"("sales_invoice_id", "delivery_order_item_id");

DO $delivery_cost_billing$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'sales_returns') THEN
    ALTER TABLE "sales_returns"
      ADD COLUMN IF NOT EXISTS "delivery_order_id" TEXT,
      ALTER COLUMN "sales_invoice_id" DROP NOT NULL,
      DROP CONSTRAINT IF EXISTS "sales_returns_delivery_order_id_fkey",
      DROP CONSTRAINT IF EXISTS "sales_returns_source_check";
    ALTER TABLE "sales_returns"
      ADD CONSTRAINT "sales_returns_delivery_order_id_fkey"
        FOREIGN KEY ("delivery_order_id") REFERENCES "delivery_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
      ADD CONSTRAINT "sales_returns_source_check" CHECK (num_nonnulls("sales_invoice_id", "delivery_order_id") = 1);
    CREATE INDEX IF NOT EXISTS "sales_returns_delivery_order_id_idx" ON "sales_returns"("delivery_order_id");
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'sales_return_items') THEN
    ALTER TABLE "sales_return_items"
      ADD COLUMN IF NOT EXISTS "delivery_order_item_id" TEXT,
      ALTER COLUMN "sales_invoice_item_id" DROP NOT NULL,
      DROP CONSTRAINT IF EXISTS "sales_return_items_delivery_order_item_id_fkey",
      DROP CONSTRAINT IF EXISTS "sales_return_items_source_check";
    ALTER TABLE "sales_return_items"
      ADD CONSTRAINT "sales_return_items_delivery_order_item_id_fkey"
        FOREIGN KEY ("delivery_order_item_id") REFERENCES "delivery_order_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
      ADD CONSTRAINT "sales_return_items_source_check" CHECK (num_nonnulls("sales_invoice_item_id", "delivery_order_item_id") = 1);
    CREATE INDEX IF NOT EXISTS "sales_return_items_delivery_order_item_id_idx" ON "sales_return_items"("delivery_order_item_id");
  END IF;
END
$delivery_cost_billing$;
