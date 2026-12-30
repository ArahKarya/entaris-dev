-- The last block of 20261231040000_document_vat/ again, for a fresh database, where these four loose SQL tables
-- do not exist yet when that folder runs. Re-running changes nothing. Keep the block identical to the folder's
-- (a test compares them).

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
