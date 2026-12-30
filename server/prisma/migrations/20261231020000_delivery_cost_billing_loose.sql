-- The last block of 20261231020000_delivery_cost_billing/ again, for a fresh database, where sales_returns and
-- sales_return_items (loose SQL tables) do not exist yet when that folder runs. Re-running changes nothing.
-- Keep the block identical to the folder's (a test compares them).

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
