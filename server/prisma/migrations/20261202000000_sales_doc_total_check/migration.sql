-- E4-R12 (PR-8.V2): the total of a sales document is never negative (owner decision #10). One CHECK
-- per document table: sales_invoices, quotations, sales_orders, proforma_invoices.
--
-- NOT VALID: rows already stored are not checked now, so the migration never fails on old data.
-- PostgreSQL still checks a NOT VALID constraint on every UPDATE of a row, old rows included, so the
-- `OR status = 'Cancelled'` clause is what lets an older negative document be cancelled (each of the
-- four status enums has Cancelled). Any other update of such a row (an edit, a payment) is refused;
-- the route answers 400 SALES_DOC_TOTAL_NEGATIVE (utils/errors.ts isSalesDocTotalViolation).
-- VALIDATE CONSTRAINT runs separately, after the accountant has reviewed the negative documents
-- that are still active (audit 8.0a `sales-totals`); the NOTICE below counts them.
--
-- sales_orders and proforma_invoices come from loose SQL (20260522_add_sales_order.sql,
-- 2026102100000_proforma_invoices.sql), which runs after this folder: on a fresh database they are
-- not there yet, so their steps check information_schema and
-- 20261202000000_sales_doc_total_check_loose.sql adds the same constraints after the loose files
-- that create the tables. The health check "Required Database Constraints"
-- (routes/health/schemaGuards.ts) reports a missing one. Safe to run again (each constraint is
-- dropped if it exists, then added), which is how MIGRATION.md restores one dropped by hand.

ALTER TABLE "sales_invoices" DROP CONSTRAINT IF EXISTS "sales_invoices_grand_total_nonneg_check";
ALTER TABLE "sales_invoices"
  ADD CONSTRAINT "sales_invoices_grand_total_nonneg_check"
  CHECK ("grand_total" >= 0 OR "status" = 'Cancelled') NOT VALID;

ALTER TABLE "quotations" DROP CONSTRAINT IF EXISTS "quotations_grand_total_nonneg_check";
ALTER TABLE "quotations"
  ADD CONSTRAINT "quotations_grand_total_nonneg_check"
  CHECK ("grand_total" >= 0 OR "status" = 'Cancelled') NOT VALID;

DO $sales_doc_total_check$
DECLARE
  t TEXT;
  active_negative BIGINT;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'sales_orders') THEN
    ALTER TABLE "sales_orders" DROP CONSTRAINT IF EXISTS "sales_orders_grand_total_nonneg_check";
    ALTER TABLE "sales_orders"
      ADD CONSTRAINT "sales_orders_grand_total_nonneg_check"
      CHECK ("grand_total" >= 0 OR "status" = 'Cancelled') NOT VALID;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'proforma_invoices') THEN
    ALTER TABLE "proforma_invoices" DROP CONSTRAINT IF EXISTS "proforma_invoices_grand_total_nonneg_check";
    ALTER TABLE "proforma_invoices"
      ADD CONSTRAINT "proforma_invoices_grand_total_nonneg_check"
      CHECK ("grand_total" >= 0 OR "status" = 'Cancelled') NOT VALID;
  END IF;

  -- Report, never fail: negative documents that are still active stay as they are until the
  -- accountant corrects them (merge condition of PR-8.V2); VALIDATE waits for that.
  FOREACH t IN ARRAY ARRAY['sales_invoices', 'quotations', 'sales_orders', 'proforma_invoices'] LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables
                WHERE table_schema = current_schema() AND table_name = t) THEN
      EXECUTE format('SELECT count(*) FROM %I WHERE grand_total < 0 AND status::text <> %L', t, 'Cancelled')
        INTO active_negative;
      IF active_negative > 0 THEN
        RAISE NOTICE 'sales_doc_total_check: % active row(s) of % have a negative grand_total', active_negative, t;
      END IF;
    END IF;
  END LOOP;
END
$sales_doc_total_check$;
