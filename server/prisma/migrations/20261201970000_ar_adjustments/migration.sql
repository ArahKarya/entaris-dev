-- E4-R15 (PR-8.P8): receivable adjustments (Penyesuaian Piutang, ARJ-YYYYMM-NNNN), plan step 8
-- §2.14 and owner decision #15. Additive, no data: the table is new.
--   ar_adjustments                   one adjustment of one sales invoice. kind SmallBalance closes a
--                                    small remainder (outstanding at or below the limit below) with
--                                    DR ROUNDING_ACCOUNT / CR AR (party), journal_entry_id its
--                                    SYSTEM_DOC journal. WriteOff and Recovery are reserved for the
--                                    payable side and later kinds (plan §9); no code writes them yet.
--   company_settings.small_balance_limit
--                                    the largest remainder one SmallBalance adjustment may close
--                                    (default Rp 10.000, owner decision #15).
-- The table is classified DATA (services/demoData/tables.ts): "Hapus data uji coba" truncates it.

-- CreateTable
CREATE TABLE "ar_adjustments" (
    "id" TEXT NOT NULL,
    "adjustment_number" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'SmallBalance',
    "date" TIMESTAMP(3) NOT NULL,
    "sales_invoice_id" TEXT NOT NULL,
    "party_id" TEXT NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "account_id" TEXT NOT NULL,
    "reason" TEXT,
    "journal_entry_id" TEXT NOT NULL,
    "status" "DocumentStatus" NOT NULL DEFAULT 'Submitted',
    "fiscal_year_id" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "cancelled_at" TIMESTAMP(3),
    "cancelled_by_id" TEXT,
    "cancel_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ar_adjustments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ar_adjustments_kind_check" CHECK ("kind" IN ('SmallBalance', 'WriteOff', 'Recovery')),
    CONSTRAINT "ar_adjustments_amount_check" CHECK ("amount" > 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "ar_adjustments_adjustment_number_key" ON "ar_adjustments"("adjustment_number");
CREATE UNIQUE INDEX "ar_adjustments_journal_entry_id_key" ON "ar_adjustments"("journal_entry_id");
CREATE INDEX "ar_adjustments_sales_invoice_id_idx" ON "ar_adjustments"("sales_invoice_id");
CREATE INDEX "ar_adjustments_party_id_idx" ON "ar_adjustments"("party_id");
CREATE INDEX "ar_adjustments_status_idx" ON "ar_adjustments"("status");
CREATE INDEX "ar_adjustments_date_idx" ON "ar_adjustments"("date");
CREATE INDEX "ar_adjustments_fiscal_year_id_idx" ON "ar_adjustments"("fiscal_year_id");

-- AddForeignKey
ALTER TABLE "ar_adjustments" ADD CONSTRAINT "ar_adjustments_sales_invoice_id_fkey" FOREIGN KEY ("sales_invoice_id") REFERENCES "sales_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ar_adjustments" ADD CONSTRAINT "ar_adjustments_party_id_fkey" FOREIGN KEY ("party_id") REFERENCES "parties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ar_adjustments" ADD CONSTRAINT "ar_adjustments_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ar_adjustments" ADD CONSTRAINT "ar_adjustments_journal_entry_id_fkey" FOREIGN KEY ("journal_entry_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ar_adjustments" ADD CONSTRAINT "ar_adjustments_fiscal_year_id_fkey" FOREIGN KEY ("fiscal_year_id") REFERENCES "fiscal_years"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ar_adjustments" ADD CONSTRAINT "ar_adjustments_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "company_settings" ADD COLUMN "small_balance_limit" DECIMAL(15,2) NOT NULL DEFAULT 10000;
ALTER TABLE "company_settings" ADD CONSTRAINT "company_settings_small_balance_limit_check" CHECK ("small_balance_limit" >= 0);
