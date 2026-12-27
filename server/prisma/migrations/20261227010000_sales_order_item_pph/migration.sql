-- PPh per line of a Sales Order, as on a quotation, proforma and Invoice: an order made from a quotation
-- with PPh keeps it, and hands it to the Invoice of its delivery notes.
--
-- Older lines get 0 and their orders keep the total they were stored with; no other data is touched.
--
-- sales_order_items comes from loose SQL (20260522_add_sales_order.sql), which runs after this folder: on a
-- fresh database it is not there yet, so the block checks information_schema and
-- 20261227010000_sales_order_item_pph_loose.sql repeats it. Safe to run again.

DO $sales_order_item_pph$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'sales_order_items') THEN
    ALTER TABLE "sales_order_items"
      ADD COLUMN IF NOT EXISTS "pph_pct" DECIMAL(5,2) NOT NULL DEFAULT 0;
  END IF;
END
$sales_order_item_pph$;
