-- Goods of a Customer are their own item, a variant of a base item per owner (rule 21), so average cost,
-- warehouses, movements and counts keep them apart without a new stock key.
ALTER TABLE "inventory_items"
  ADD COLUMN "consignment_owner_id" TEXT,
  ADD COLUMN "base_item_id" TEXT,
  ADD CONSTRAINT "inventory_items_consignment_check" CHECK (num_nonnulls("consignment_owner_id", "base_item_id") IN (0, 2) AND "base_item_id" <> "id"),
  ADD CONSTRAINT "inventory_items_consignment_owner_id_fkey" FOREIGN KEY ("consignment_owner_id") REFERENCES "parties"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "inventory_items_base_item_id_fkey" FOREIGN KEY ("base_item_id") REFERENCES "inventory_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "inventory_items_base_item_id_consignment_owner_id_key" ON "inventory_items"("base_item_id", "consignment_owner_id");
CREATE INDEX "inventory_items_consignment_owner_id_idx" ON "inventory_items"("consignment_owner_id");

ALTER TABLE "production_runs"
  ADD COLUMN "consignment_owner_id" TEXT,
  ADD CONSTRAINT "production_runs_consignment_owner_id_fkey" FOREIGN KEY ("consignment_owner_id") REFERENCES "parties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The return note a processing-fee Invoice belongs to: a reference only, it bills nothing of that note.
ALTER TABLE "sales_invoices"
  ADD COLUMN "consignment_return_id" TEXT,
  ADD CONSTRAINT "sales_invoices_consignment_return_id_fkey" FOREIGN KEY ("consignment_return_id") REFERENCES "delivery_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "sales_invoices_consignment_return_id_idx" ON "sales_invoices"("consignment_return_id");
