-- E4-R12 (PR-8.V2): the part of 20261202000000_sales_doc_total_check/ for the tables that loose SQL
-- creates (sales_orders, 20260522_add_sales_order.sql; proforma_invoices,
-- 2026102100000_proforma_invoices.sql). On an existing database the folder already added these
-- constraints; `prisma migrate deploy` runs before loose SQL, so on a fresh database the tables are
-- not there yet when the folder runs and this file adds them. Re-running is harmless: an existing
-- constraint is kept (duplicate_object).
DO $sales_doc_total_check_loose$
BEGIN
  BEGIN
    ALTER TABLE "sales_orders"
      ADD CONSTRAINT "sales_orders_grand_total_nonneg_check"
      CHECK ("grand_total" >= 0 OR "status" = 'Cancelled') NOT VALID;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    ALTER TABLE "proforma_invoices"
      ADD CONSTRAINT "proforma_invoices_grand_total_nonneg_check"
      CHECK ("grand_total" >= 0 OR "status" = 'Cancelled') NOT VALID;
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
END
$sales_doc_total_check_loose$;
