-- E5-R14 (PR-7.11a): the part of 20261130800000_purchase_landed_cost_allocations/ for a table that
-- loose SQL creates (goods_receipt_items, 20260517_add_po_stt_grbpb.sql). On an existing database the
-- folder's DO block already added this foreign key. `prisma migrate deploy` runs before loose SQL, so
-- on a fresh database goods_receipt_items does not exist yet when that folder runs and this file adds
-- the key right after the loose file that creates it. Re-running is harmless.
DO $$ BEGIN ALTER TABLE "purchase_landed_cost_allocations" ADD CONSTRAINT "purchase_landed_cost_allocations_goods_receipt_item_id_fkey" FOREIGN KEY ("goods_receipt_item_id") REFERENCES "goods_receipt_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
