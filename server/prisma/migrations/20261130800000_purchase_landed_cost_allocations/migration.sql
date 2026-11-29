-- E5-R14 (PR-7.11a): purchase_landed_cost_allocations, where each landed-cost amount of a purchase
-- invoice went (plan step 7 §2.7). One row per (landed-cost source, STT line it was spread to,
-- revision): the source is a landed-cost invoice line (purchase_invoice_item_id) or, when that is
-- NULL, the invoice's biayaLain without own account; the target is an STT line; revision_id is NULL
-- for what the submit spread and names the price revision for what a revision spread on top (the
-- change only, so earlier rows are never rewritten). amount is the landed cost the row moved,
-- basis/basis_value the weight it was spread by (DPP of the target line; QTY is for the
-- cross-Supplier voucher of PR-7.11b), stock_movement_id the Revaluation that carried it into the
-- target batch (NULL when stock took none of it, the whole amount went to 5.11). Cancelling the
-- invoice marks its rows is_cancelled; an STT with an active row cannot be cancelled.
-- No backfill: older invoices keep their spread in purchase_invoice_items.landed_share.
--
-- goods_receipt_items comes from loose SQL (20260517_add_po_stt_grbpb.sql), which runs after this
-- folder: on a fresh database it is not there yet, so its foreign key checks information_schema and
-- 20261130800000_purchase_landed_cost_allocations_loose.sql adds it right after that loose file.

-- CreateTable
CREATE TABLE "purchase_landed_cost_allocations" (
    "id" TEXT NOT NULL,
    "purchase_invoice_id" TEXT NOT NULL,
    "purchase_invoice_item_id" TEXT,
    "goods_receipt_item_id" TEXT NOT NULL,
    "revision_id" TEXT,
    "stock_movement_id" TEXT,
    "basis" TEXT NOT NULL,
    "basis_value" DECIMAL(20,6) NOT NULL,
    "amount" DECIMAL(20,2) NOT NULL,
    "is_cancelled" BOOLEAN NOT NULL DEFAULT false,
    "cancelled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_landed_cost_allocations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "purchase_landed_cost_allocations_basis_check" CHECK ("basis" IN ('DPP', 'QTY'))
);

-- CreateIndex
CREATE INDEX "purchase_landed_cost_allocations_purchase_invoice_id_idx" ON "purchase_landed_cost_allocations"("purchase_invoice_id");

-- CreateIndex
CREATE INDEX "purchase_landed_cost_allocations_goods_receipt_item_id_idx" ON "purchase_landed_cost_allocations"("goods_receipt_item_id");

-- CreateIndex: one row per (source line, target, revision) ...
CREATE UNIQUE INDEX "purchase_landed_cost_allocations_line_target_revision_key" ON "purchase_landed_cost_allocations"("purchase_invoice_item_id", "goods_receipt_item_id", "revision_id");

-- ... and per (source line, target) for the submit, where revision_id is NULL (NULLs never collide
-- in the index above).
CREATE UNIQUE INDEX "purchase_landed_cost_allocations_line_target_submit_key" ON "purchase_landed_cost_allocations"("purchase_invoice_item_id", "goods_receipt_item_id") WHERE "revision_id" IS NULL;

-- biayaLain (no source line) is spread once per target at submit; a revision never changes it.
CREATE UNIQUE INDEX "purchase_landed_cost_allocations_other_cost_target_key" ON "purchase_landed_cost_allocations"("purchase_invoice_id", "goods_receipt_item_id") WHERE "purchase_invoice_item_id" IS NULL AND "revision_id" IS NULL;

-- AddForeignKey
ALTER TABLE "purchase_landed_cost_allocations" ADD CONSTRAINT "purchase_landed_cost_allocations_purchase_invoice_id_fkey" FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_landed_cost_allocations" ADD CONSTRAINT "purchase_landed_cost_allocations_purchase_invoice_item_id_fkey" FOREIGN KEY ("purchase_invoice_item_id") REFERENCES "purchase_invoice_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_landed_cost_allocations" ADD CONSTRAINT "purchase_landed_cost_allocations_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "purchase_invoice_revisions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_landed_cost_allocations" ADD CONSTRAINT "purchase_landed_cost_allocations_stock_movement_id_fkey" FOREIGN KEY ("stock_movement_id") REFERENCES "stock_movements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey (goods_receipt_items is created by loose SQL; see the header)
DO $purchase_landed_cost_allocations_stt_fk$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'goods_receipt_items') THEN
    ALTER TABLE "purchase_landed_cost_allocations" ADD CONSTRAINT "purchase_landed_cost_allocations_goods_receipt_item_id_fkey" FOREIGN KEY ("goods_receipt_item_id") REFERENCES "goods_receipt_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END
$purchase_landed_cost_allocations_stt_fk$;
