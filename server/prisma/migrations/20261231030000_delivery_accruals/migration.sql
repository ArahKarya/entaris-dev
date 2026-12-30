-- Month-end revenue accrual per delivery note (rule 13) and the closing of what will not be billed (rule 28).
--   delivery_accruals       one pair of journals (accrual, reversal) per note, month and seq; seq > 1 is a delta
--                           pair of a reopened year;
--   delivery_accrual_lines  net and VAT per note line, with a copy of item, name and unit: an edit may delete
--                           the note line and the row must stay readable;
--   delivery_rest_closures  dated rows, because the accrual of an earlier month must see the rest as it was then.
-- The partial index is one Prisma cannot describe: do not let `migrate diff` drop it.

CREATE TABLE "delivery_accruals" (
    "id" TEXT NOT NULL,
    "delivery_order_id" TEXT NOT NULL,
    "month" DATE NOT NULL,
    "seq" INTEGER NOT NULL DEFAULT 1,
    "party_id" TEXT NOT NULL,
    "net" DECIMAL(15,2) NOT NULL,
    "vat" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "accrual_journal_id" TEXT NOT NULL,
    "reversal_journal_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Active',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMP(3),

    CONSTRAINT "delivery_accruals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "delivery_accruals_month_check" CHECK (EXTRACT(DAY FROM "month") = 1),
    CONSTRAINT "delivery_accruals_seq_check" CHECK ("seq" >= 1),
    CONSTRAINT "delivery_accruals_status_check" CHECK ("status" IN ('Active', 'Voided')),
    CONSTRAINT "delivery_accruals_delivery_order_id_fkey" FOREIGN KEY ("delivery_order_id") REFERENCES "delivery_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "delivery_accruals_party_id_fkey" FOREIGN KEY ("party_id") REFERENCES "parties"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "delivery_accruals_accrual_journal_id_fkey" FOREIGN KEY ("accrual_journal_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "delivery_accruals_reversal_journal_id_fkey" FOREIGN KEY ("reversal_journal_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "delivery_accruals_active_key" ON "delivery_accruals"("delivery_order_id", "month", "seq") WHERE "status" = 'Active';
CREATE UNIQUE INDEX "delivery_accruals_accrual_journal_id_key" ON "delivery_accruals"("accrual_journal_id");
CREATE UNIQUE INDEX "delivery_accruals_reversal_journal_id_key" ON "delivery_accruals"("reversal_journal_id");
CREATE INDEX "delivery_accruals_delivery_order_id_idx" ON "delivery_accruals"("delivery_order_id");
CREATE INDEX "delivery_accruals_month_idx" ON "delivery_accruals"("month");

CREATE TABLE "delivery_accrual_lines" (
    "id" TEXT NOT NULL,
    "accrual_id" TEXT NOT NULL,
    "delivery_order_item_id" TEXT,
    "inventory_item_id" TEXT,
    "item_name" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "quantity" DECIMAL(15,3) NOT NULL,
    "price" DECIMAL(15,2) NOT NULL,
    "price_source" TEXT NOT NULL,
    "net_amount" DECIMAL(15,2) NOT NULL,
    "vat_base" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "vat_pct" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "vat_amount" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "vat_status" "VatStatus",
    "revenue_account_id" TEXT NOT NULL,

    CONSTRAINT "delivery_accrual_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "delivery_accrual_lines_price_source_check" CHECK ("price_source" IN ('SALES_ORDER', 'NOTE')),
    CONSTRAINT "delivery_accrual_lines_accrual_id_fkey" FOREIGN KEY ("accrual_id") REFERENCES "delivery_accruals"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "delivery_accrual_lines_delivery_order_item_id_fkey" FOREIGN KEY ("delivery_order_item_id") REFERENCES "delivery_order_items"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "delivery_accrual_lines_inventory_item_id_fkey" FOREIGN KEY ("inventory_item_id") REFERENCES "inventory_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "delivery_accrual_lines_revenue_account_id_fkey" FOREIGN KEY ("revenue_account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "delivery_accrual_lines_accrual_id_idx" ON "delivery_accrual_lines"("accrual_id");
CREATE INDEX "delivery_accrual_lines_delivery_order_item_id_idx" ON "delivery_accrual_lines"("delivery_order_item_id");
CREATE INDEX "delivery_accrual_lines_inventory_item_id_idx" ON "delivery_accrual_lines"("inventory_item_id");

CREATE TABLE "delivery_rest_closures" (
    "id" TEXT NOT NULL,
    "delivery_order_id" TEXT NOT NULL,
    "no" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "closed_day" DATE NOT NULL,
    "closed_by" TEXT NOT NULL,
    "vat_journal_id" TEXT,
    "reopened_day" DATE,
    "reopened_by" TEXT,
    "reopen_reason" TEXT,
    "reopen_vat_journal_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delivery_rest_closures_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "delivery_rest_closures_no_check" CHECK ("no" >= 1),
    CONSTRAINT "delivery_rest_closures_kind_check" CHECK ("kind" IN ('SHORT', 'NOT_CHARGED')),
    CONSTRAINT "delivery_rest_closures_reopen_check" CHECK (num_nonnulls("reopened_day", "reopened_by", "reopen_reason") IN (0, 3)
      AND ("reopened_day" IS NULL OR "reopened_day" >= "closed_day")
      AND ("reopen_vat_journal_id" IS NULL OR "reopened_day" IS NOT NULL)),
    CONSTRAINT "delivery_rest_closures_delivery_order_id_fkey" FOREIGN KEY ("delivery_order_id") REFERENCES "delivery_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "delivery_rest_closures_vat_journal_id_fkey" FOREIGN KEY ("vat_journal_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "delivery_rest_closures_reopen_vat_journal_id_fkey" FOREIGN KEY ("reopen_vat_journal_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "delivery_rest_closures_delivery_order_id_no_key" ON "delivery_rest_closures"("delivery_order_id", "no");
CREATE UNIQUE INDEX "delivery_rest_closures_vat_journal_id_key" ON "delivery_rest_closures"("vat_journal_id");
CREATE UNIQUE INDEX "delivery_rest_closures_reopen_vat_journal_id_key" ON "delivery_rest_closures"("reopen_vat_journal_id");

CREATE TABLE "delivery_rest_closure_lines" (
    "id" TEXT NOT NULL,
    "closure_id" TEXT NOT NULL,
    "delivery_order_item_id" TEXT NOT NULL,
    "quantity" DECIMAL(15,3) NOT NULL,

    CONSTRAINT "delivery_rest_closure_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "delivery_rest_closure_lines_quantity_check" CHECK ("quantity" > 0),
    CONSTRAINT "delivery_rest_closure_lines_closure_id_fkey" FOREIGN KEY ("closure_id") REFERENCES "delivery_rest_closures"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "delivery_rest_closure_lines_delivery_order_item_id_fkey" FOREIGN KEY ("delivery_order_item_id") REFERENCES "delivery_order_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "delivery_rest_closure_lines_closure_id_delivery_order_item__key" ON "delivery_rest_closure_lines"("closure_id", "delivery_order_item_id");
CREATE INDEX "delivery_rest_closure_lines_delivery_order_item_id_idx" ON "delivery_rest_closure_lines"("delivery_order_item_id");
