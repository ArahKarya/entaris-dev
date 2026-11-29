-- E5-R15 (PR-7.12a1): purchase returns (Retur Pembelian, RB-YYYYMM-NNNN), plan step 7 §2.8. Tables
-- only, no posting yet: the submit (PR-7.12a2) and the cancel (PR-7.12b) write them.
--   purchase_returns         one return, from exactly one source: a purchase invoice OR an STT
--                            (owner decision #18). ap_reduced_amount + credit_created_amount is the
--                            payable side, accrual_reduced_amount the unbilled STT side (2.2.3),
--                            inventory_credit Σ out_value, variance_amount (signed) what goes to
--                            PURCHASE_PRICE_VARIANCE; vendor_deposit_id the VendorDeposit Payment
--                            holding the Supplier credit (services/vendorCredit.ts).
--   purchase_return_items    one returned line: its invoice line and/or STT line, the item and
--                            warehouse it leaves, the quantity in the stock unit, the payable value
--                            per unit and in total, the Out movement and the value it took out.
-- The STT return columns (goods_receipt_items.qty_returned_unbilled, accrual_returned) already come
-- from 20261130500000_purchase_partial_billing.
--
-- goods_receipts and goods_receipt_items come from loose SQL (20260517_add_po_stt_grbpb.sql), which
-- runs after this folder: on a fresh database they are not there yet, so the two foreign keys to
-- them check information_schema and 20261130620000_purchase_returns_loose.sql adds them right after
-- the loose file that creates those tables. No data: the tables are new.

-- CreateTable
CREATE TABLE "purchase_returns" (
    "id" TEXT NOT NULL,
    "return_number" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "party_id" TEXT NOT NULL,
    "purchase_invoice_id" TEXT,
    "goods_receipt_id" TEXT,
    "status" "DocumentStatus" NOT NULL DEFAULT 'Submitted',
    "ap_reduced_amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "accrual_reduced_amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "credit_created_amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "inventory_credit" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "variance_amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "vendor_deposit_id" TEXT,
    "reason" TEXT,
    "notes" TEXT,
    "fiscal_year_id" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "submitted_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "cancelled_by_id" TEXT,
    "cancel_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "purchase_returns_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "purchase_returns_one_source_check"
      CHECK (("purchase_invoice_id" IS NULL) <> ("goods_receipt_id" IS NULL)),
    CONSTRAINT "purchase_returns_amounts_check"
      CHECK ("ap_reduced_amount" >= 0 AND "accrual_reduced_amount" >= 0
             AND "credit_created_amount" >= 0 AND "inventory_credit" >= 0)
);

-- CreateTable
CREATE TABLE "purchase_return_items" (
    "id" TEXT NOT NULL,
    "purchase_return_id" TEXT NOT NULL,
    "purchase_invoice_item_id" TEXT,
    "goods_receipt_item_id" TEXT,
    "inventory_item_id" TEXT NOT NULL,
    "warehouse_id" TEXT NOT NULL,
    "item_name" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "quantity" DECIMAL(15,3) NOT NULL,
    "ap_unit_value" DECIMAL(20,6) NOT NULL DEFAULT 0,
    "ap_amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "stock_movement_id" TEXT,
    "out_value" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_return_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "purchase_return_items_source_check"
      CHECK ("purchase_invoice_item_id" IS NOT NULL OR "goods_receipt_item_id" IS NOT NULL),
    CONSTRAINT "purchase_return_items_amounts_check"
      CHECK ("quantity" > 0 AND "ap_unit_value" >= 0 AND "ap_amount" >= 0 AND "out_value" >= 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "purchase_returns_return_number_key" ON "purchase_returns"("return_number");
CREATE UNIQUE INDEX "purchase_returns_vendor_deposit_id_key" ON "purchase_returns"("vendor_deposit_id");
CREATE INDEX "purchase_returns_party_id_idx" ON "purchase_returns"("party_id");
CREATE INDEX "purchase_returns_purchase_invoice_id_idx" ON "purchase_returns"("purchase_invoice_id");
CREATE INDEX "purchase_returns_goods_receipt_id_idx" ON "purchase_returns"("goods_receipt_id");
CREATE INDEX "purchase_returns_status_idx" ON "purchase_returns"("status");
CREATE INDEX "purchase_returns_date_idx" ON "purchase_returns"("date");
CREATE INDEX "purchase_returns_fiscal_year_id_idx" ON "purchase_returns"("fiscal_year_id");

CREATE UNIQUE INDEX "purchase_return_items_stock_movement_id_key" ON "purchase_return_items"("stock_movement_id");
CREATE INDEX "purchase_return_items_purchase_return_id_idx" ON "purchase_return_items"("purchase_return_id");
CREATE INDEX "purchase_return_items_purchase_invoice_item_id_idx" ON "purchase_return_items"("purchase_invoice_item_id");
CREATE INDEX "purchase_return_items_goods_receipt_item_id_idx" ON "purchase_return_items"("goods_receipt_item_id");
CREATE INDEX "purchase_return_items_inventory_item_id_idx" ON "purchase_return_items"("inventory_item_id");

-- AddForeignKey
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_party_id_fkey" FOREIGN KEY ("party_id") REFERENCES "parties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_purchase_invoice_id_fkey" FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_vendor_deposit_id_fkey" FOREIGN KEY ("vendor_deposit_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_fiscal_year_id_fkey" FOREIGN KEY ("fiscal_year_id") REFERENCES "fiscal_years"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "purchase_return_items" ADD CONSTRAINT "purchase_return_items_purchase_return_id_fkey" FOREIGN KEY ("purchase_return_id") REFERENCES "purchase_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "purchase_return_items" ADD CONSTRAINT "purchase_return_items_purchase_invoice_item_id_fkey" FOREIGN KEY ("purchase_invoice_item_id") REFERENCES "purchase_invoice_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_return_items" ADD CONSTRAINT "purchase_return_items_inventory_item_id_fkey" FOREIGN KEY ("inventory_item_id") REFERENCES "inventory_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_return_items" ADD CONSTRAINT "purchase_return_items_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_return_items" ADD CONSTRAINT "purchase_return_items_stock_movement_id_fkey" FOREIGN KEY ("stock_movement_id") REFERENCES "stock_movements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey to the loose-SQL tables (repeated in 20261130620000_purchase_returns_loose.sql)
DO $purchase_returns_stt_fk$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'goods_receipts') THEN
    ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_goods_receipt_id_fkey" FOREIGN KEY ("goods_receipt_id") REFERENCES "goods_receipts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'goods_receipt_items') THEN
    ALTER TABLE "purchase_return_items" ADD CONSTRAINT "purchase_return_items_goods_receipt_item_id_fkey" FOREIGN KEY ("goods_receipt_item_id") REFERENCES "goods_receipt_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END
$purchase_returns_stt_fk$;
