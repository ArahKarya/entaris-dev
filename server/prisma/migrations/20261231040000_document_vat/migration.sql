-- VAT per line on the sales and purchase documents (rules 1, 2, 7).
--   vat_status      copy of the item's status when the line was written;
--   vat_treatment, vat_share_pct, vat_amount, vat_credited: what happens to input VAT. `amount` keeps its
--                   meaning (what is owed); cost = amount - vat_credited.
-- Old lines keep NULL and 0: their VAT is in cost and stays there.
--
-- sales_order_items, proforma_invoice_items, purchase_order_items and sales_returns come from loose SQL, so the
-- last block checks information_schema and 20261231040000_document_vat_loose.sql repeats it.

ALTER TABLE "sales_invoice_items" ADD COLUMN "vat_status" "VatStatus";
ALTER TABLE "quotation_items" ADD COLUMN "vat_status" "VatStatus";

ALTER TABLE "purchase_invoice_items"
  ADD COLUMN "vat_treatment" "VatTreatment",
  ADD COLUMN "vat_share_pct" DECIMAL(5,2),
  ADD COLUMN "vat_amount" DECIMAL(15,2),
  ADD COLUMN "vat_credited" DECIMAL(15,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT "purchase_invoice_items_vat_share_pct_check" CHECK ("vat_share_pct" BETWEEN 0 AND 100),
  ADD CONSTRAINT "purchase_invoice_items_vat_credited_check" CHECK ("vat_credited" >= 0 AND "vat_credited" <= COALESCE("vat_amount", 0));

ALTER TABLE "purchase_invoice_revisions" ADD COLUMN "vat_credited_delta" DECIMAL(15,2) NOT NULL DEFAULT 0;

ALTER TABLE "purchase_returns"
  ADD COLUMN "vat_credited" DECIMAL(15,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT "purchase_returns_vat_credited_check" CHECK ("vat_credited" >= 0);
ALTER TABLE "purchase_return_items"
  ADD COLUMN "vat_credited" DECIMAL(15,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT "purchase_return_items_vat_credited_check" CHECK ("vat_credited" >= 0);

DO $document_vat$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'sales_order_items') THEN
    ALTER TABLE "sales_order_items"
      ADD COLUMN IF NOT EXISTS "tax_pct" DECIMAL(5,2),
      ADD COLUMN IF NOT EXISTS "vat_status" "VatStatus",
      DROP CONSTRAINT IF EXISTS "sales_order_items_tax_pct_check";
    ALTER TABLE "sales_order_items"
      ADD CONSTRAINT "sales_order_items_tax_pct_check" CHECK ("tax_pct" BETWEEN 0 AND 100);
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'proforma_invoice_items') THEN
    ALTER TABLE "proforma_invoice_items" ADD COLUMN IF NOT EXISTS "vat_status" "VatStatus";
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'purchase_order_items') THEN
    ALTER TABLE "purchase_order_items"
      ADD COLUMN IF NOT EXISTS "vat_treatment" "VatTreatment",
      ADD COLUMN IF NOT EXISTS "vat_share_pct" DECIMAL(5,2),
      DROP CONSTRAINT IF EXISTS "purchase_order_items_vat_share_pct_check";
    ALTER TABLE "purchase_order_items"
      ADD CONSTRAINT "purchase_order_items_vat_share_pct_check" CHECK ("vat_share_pct" BETWEEN 0 AND 100);
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'sales_returns') THEN
    ALTER TABLE "sales_returns" ADD COLUMN IF NOT EXISTS "buyer_note_number" TEXT;
  END IF;
END
$document_vat$;
