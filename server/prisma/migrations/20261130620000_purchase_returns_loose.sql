-- E5-R15 (PR-7.12a1): the part of 20261130620000_purchase_returns/ for tables that loose SQL creates
-- (goods_receipts and goods_receipt_items, 20260517_add_po_stt_grbpb.sql). On an existing database
-- the folder's DO block already added these foreign keys. `prisma migrate deploy` runs before loose
-- SQL, so on a fresh database those tables do not exist yet when that folder runs and this file adds
-- the keys right after the loose file that creates them. Re-running is harmless.
DO $$ BEGIN ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_goods_receipt_id_fkey" FOREIGN KEY ("goods_receipt_id") REFERENCES "goods_receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE "purchase_return_items" ADD CONSTRAINT "purchase_return_items_goods_receipt_item_id_fkey" FOREIGN KEY ("goods_receipt_item_id") REFERENCES "goods_receipt_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
