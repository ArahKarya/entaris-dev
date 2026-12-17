-- E4-R5 (PR-8.R1): net values per sales return line (plan step 8 §2.10). Columns and the data of
-- returns posted so far; the posting itself changes in PR-8.R2.
--   sales_return_items.adjustment_share  the line's share of the invoice's biaya lain − potongan;
--   sales_return_items.net_amount        amount + adjustment_share (DPP neto, DR Retur Penjualan);
--   sales_return_items.tax_amount        the line's share of the return's PPN;
--   sales_return_items.pph_amount        the line's share of the PPh the return mirrors (1.5.4);
--   sales_returns.pph_amount             Σ pph_amount of its lines.
--
-- sales_returns and sales_return_items come from loose SQL (20260602b_add_sales_return.sql), which
-- runs after this folder: on a fresh database the tables are not there yet, so the steps check
-- information_schema and 20261201930000_sales_return_net_values_loose.sql repeats the columns right
-- after the loose file that creates the tables. A fresh database has no returns, so no data.
--
-- The data part between the sales-return-net-values-data markers is read by
-- salesReturnNetMigration.integration.test.ts. Keep it a single DO block and safe to run again: it
-- only fills returns whose lines are all still 0 in the new columns.

DO $sales_return_net_values_ddl$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'sales_return_items') THEN
    ALTER TABLE "sales_return_items"
      ADD COLUMN IF NOT EXISTS "adjustment_share" NUMERIC(15,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "net_amount" NUMERIC(15,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "tax_amount" NUMERIC(15,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "pph_amount" NUMERIC(15,2) NOT NULL DEFAULT 0;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'sales_returns') THEN
    ALTER TABLE "sales_returns"
      ADD COLUMN IF NOT EXISTS "pph_amount" NUMERIC(15,2) NOT NULL DEFAULT 0;
  END IF;
END
$sales_return_net_values_ddl$;

-- sales-return-net-values-data:begin
DO $sales_return_net_values$
DECLARE
  bad text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = current_schema() AND table_name = 'sales_return_items' AND column_name = 'net_amount') THEN
    RETURN;
  END IF;

  -- (1) The returns still to fill: every line is 0 in all four new columns (a second run, or a
  -- return the submit already filled, is left alone).
  DROP TABLE IF EXISTS pg_temp.sales_return_net_todo;
  CREATE TEMP TABLE sales_return_net_todo ON COMMIT DROP AS
    SELECT sr."id", sr."return_number", sr."status", sr."subtotal", sr."tax_amount"
      FROM "sales_returns" sr
     WHERE NOT EXISTS (
       SELECT 1 FROM "sales_return_items" i
        WHERE i."sales_return_id" = sr."id"
          AND (i."net_amount" <> 0 OR i."tax_amount" <> 0 OR i."adjustment_share" <> 0 OR i."pph_amount" <> 0));

  -- (2) The returns posted so far took no header discount, other charges or PPh: net_amount is
  -- the line amount (DR Retur Penjualan = subtotal = Σ amount). Their PPN was rounded once in the
  -- header (sales_returns.tax_amount), so it is split over the lines by amount × tax_pct with the
  -- largest remainder (allocateLargestRemainder in services/salesInvoiceMath.ts; ties: larger
  -- weight, then line id) and the lines add up to the header exactly.
  UPDATE "sales_return_items" x
     SET "net_amount" = x."amount",
         "adjustment_share" = 0,
         "pph_amount" = 0,
         "tax_amount" = s.floor_share + CASE WHEN s.rn <= s.missing_cents THEN 0.01 ELSE 0 END
    FROM (
      -- PPN over lines without tax_pct cannot be split: no cent is handed out, the self-check stops.
      SELECT f.*,
             CASE WHEN f.total_weight = 0 THEN 0
                  ELSE ROUND((f.header - SUM(f.floor_share) OVER (PARTITION BY f.sales_return_id)) * 100) END AS missing_cents,
             ROW_NUMBER() OVER (PARTITION BY f.sales_return_id ORDER BY f.exact - f.floor_share DESC, f.weight DESC, f.id) AS rn
        FROM (
          SELECT e.*, TRUNC(e.exact, 2) AS floor_share
            FROM (
              SELECT w.*,
                     CASE WHEN w.total_weight = 0 THEN 0 ELSE w.header * w.weight / w.total_weight END AS exact
                FROM (
                  SELECT i."id", i."sales_return_id", t."tax_amount" AS header,
                         i."amount" * i."tax_pct" AS weight,
                         SUM(i."amount" * i."tax_pct") OVER (PARTITION BY i."sales_return_id") AS total_weight
                    FROM "sales_return_items" i
                    JOIN sales_return_net_todo t ON t."id" = i."sales_return_id"
                ) w
            ) e
        ) f
    ) s
   WHERE s."id" = x."id";

  UPDATE "sales_returns" sr SET "pph_amount" = 0
    FROM sales_return_net_todo t WHERE t."id" = sr."id" AND sr."pph_amount" <> 0;

  -- (3) Self-check against the header the journal was posted from (not a recomputation): Σ
  -- net_amount = subtotal and Σ tax_amount = tax_amount. A return that differs stops the
  -- migration: the accountant settles it.
  SELECT string_agg(format('%s (subtotal %s, lines %s; PPN %s, lines %s)', t."return_number", t."subtotal", s.net,
                           t."tax_amount", s.tax), ', ' ORDER BY t."return_number")
    INTO bad
    FROM sales_return_net_todo t
    JOIN (
      SELECT i."sales_return_id", SUM(i."net_amount") AS net, SUM(i."tax_amount") AS tax
        FROM "sales_return_items" i GROUP BY i."sales_return_id"
    ) s ON s."sales_return_id" = t."id"
   WHERE s.net <> t."subtotal" OR s.tax <> t."tax_amount";
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'sales_return_net_values: sales return lines do not add up to the header: %', bad;
  END IF;

  -- (4) An active return whose journal (JV-<return number>) is cancelled or missing is reported,
  -- not stopped on: its columns are filled like the others (the 8.0a audit lists it too).
  SELECT string_agg(t."return_number", ', ' ORDER BY t."return_number")
    INTO bad
    FROM sales_return_net_todo t
   WHERE t."status" <> 'Cancelled'
     AND NOT EXISTS (SELECT 1 FROM "journal_entries" je
                      WHERE je."entry_number" = 'JV-' || t."return_number" AND je."status"::text <> 'Cancelled');
  IF bad IS NOT NULL THEN
    RAISE NOTICE 'sales_return_net_values: active sales return(s) without an active journal: %', bad;
  END IF;
END
$sales_return_net_values$;
-- sales-return-net-values-data:end
