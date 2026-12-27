-- The block of 20261227010000_sales_order_item_pph/ again, for a fresh database, where sales_order_items
-- (a loose SQL table) does not exist yet when that folder runs. Re-running changes nothing. Keep the
-- block identical to the folder's (a test compares them).

DO $sales_order_item_pph$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'sales_order_items') THEN
    ALTER TABLE "sales_order_items"
      ADD COLUMN IF NOT EXISTS "pph_pct" DECIMAL(5,2) NOT NULL DEFAULT 0;
  END IF;
END
$sales_order_item_pph$;
