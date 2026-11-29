-- E5-R12 (PR-7.9a): the part of 20261130500000_purchase_partial_billing/ for tables and columns that
-- loose SQL creates (goods_receipts, goods_receipt_items and purchase_invoice_items.goods_receipt_item_id,
-- 20260517_add_po_stt_grbpb.sql). On an existing database the folder's DO block already did this.
-- `prisma migrate deploy` runs before loose SQL, so on a fresh database these tables do not exist
-- yet when that folder runs and this file adds the columns and drops the unique constraint that
-- 20260517 has just added. No data: a fresh database has none. Re-running is harmless.
ALTER TABLE "goods_receipt_items"
  ADD COLUMN IF NOT EXISTS "qty_invoiced" DECIMAL(15,3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "qty_returned_unbilled" DECIMAL(15,3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "accrual_returned" DECIMAL(15,2) NOT NULL DEFAULT 0;

ALTER TABLE "goods_receipts"
  ADD COLUMN IF NOT EXISTS "billing_status" "GoodsReceiptBillingStatus" NOT NULL DEFAULT 'Unbilled';

ALTER TABLE "purchase_invoice_items" DROP CONSTRAINT IF EXISTS "purchase_invoice_items_goods_receipt_item_id_key";
DROP INDEX IF EXISTS "purchase_invoice_items_goods_receipt_item_id_key";
CREATE INDEX IF NOT EXISTS "purchase_invoice_items_goods_receipt_item_id_idx" ON "purchase_invoice_items"("goods_receipt_item_id");
