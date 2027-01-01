-- E5-R12 (PR-7.9a): partial billing of STT lines (plan step 7 §2.4). Schema and the data the next
-- PR (7.9b) needs before an STT line can be billed by more than one invoice. No posting changes
-- here: the submit still refuses a second invoice line on an STT line.
--   purchase_invoice_items.is_final_billing     the line closed what was left of its STT line;
--   purchase_invoice_items.receipt_qty_covered  the physical STT quantity the line closes;
--   purchase_invoice_items.accrual_reversed     the ACCRUED_PAYABLE (2.2.3) amount the line reversed;
--   goods_receipt_items.qty_invoiced            Σ receipt_qty_covered of its active invoice lines;
--   goods_receipt_items.qty_returned_unbilled   quantity returned straight from the STT, unbilled;
--   goods_receipt_items.accrual_returned        the 2.2.3 amount that return took back;
--   goods_receipts.billing_status               Unbilled / Partial / Billed, from its lines.
-- The two return columns stay 0 until the purchase return (PR-7.12a2) writes them. The unique
-- constraint on purchase_invoice_items.goods_receipt_item_id becomes a plain index (1 STT line : N
-- invoice lines).
--
-- goods_receipts, goods_receipt_items and purchase_invoice_items.goods_receipt_item_id (with its
-- unique constraint, 20260517_add_po_stt_grbpb.sql) come from loose SQL, which runs after this
-- folder: on a fresh database they are not there yet, so their steps check information_schema and
-- 20261130500000_purchase_partial_billing_loose.sql repeats them right after the loose file that
-- creates them (it drops the unique constraint that file just added).
--
-- The data part between the purchase-partial-billing-data markers is read by
-- purchaseBillingMigration.integration.test.ts. Keep it a single DO block and safe to run again: it
-- only fills invoice lines without receipt_qty_covered and recomputes the STT columns from the
-- lines. An invoice whose 2.2.3 debit matches neither basis (real data can hold such
-- found two) gets a row in purchase_upgrade_holds: its lines are filled as final with the STT
-- quantity, accrual_reversed stays NULL and no journal is touched, until the accountant's approved
-- choice (e12-purchase-upgrade-holds). Any other condition it cannot meet stops it with RAISE
-- EXCEPTION, never a silent skip.

CREATE TYPE "GoodsReceiptBillingStatus" AS ENUM ('Unbilled', 'Partial', 'Billed');

ALTER TABLE "purchase_invoice_items" ADD COLUMN "is_final_billing" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "purchase_invoice_items" ADD COLUMN "receipt_qty_covered" DECIMAL(15,3);
ALTER TABLE "purchase_invoice_items" ADD COLUMN "accrual_reversed" DECIMAL(15,2);

DO $purchase_partial_billing_ddl$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'goods_receipt_items') THEN
    ALTER TABLE "goods_receipt_items"
      ADD COLUMN IF NOT EXISTS "qty_invoiced" DECIMAL(15,3) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "qty_returned_unbilled" DECIMAL(15,3) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "accrual_returned" DECIMAL(15,2) NOT NULL DEFAULT 0;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'goods_receipts') THEN
    ALTER TABLE "goods_receipts"
      ADD COLUMN IF NOT EXISTS "billing_status" "GoodsReceiptBillingStatus" NOT NULL DEFAULT 'Unbilled';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'purchase_invoice_items'
                AND column_name = 'goods_receipt_item_id') THEN
    -- A constraint (contype u), so DROP INDEX alone is refused; the index goes with it. The DROP
    -- INDEX covers a database where it was made a bare unique index.
    ALTER TABLE "purchase_invoice_items" DROP CONSTRAINT IF EXISTS "purchase_invoice_items_goods_receipt_item_id_key";
    DROP INDEX IF EXISTS "purchase_invoice_items_goods_receipt_item_id_key";
    CREATE INDEX IF NOT EXISTS "purchase_invoice_items_goods_receipt_item_id_idx" ON "purchase_invoice_items"("goods_receipt_item_id");
  END IF;
END
$purchase_partial_billing_ddl$;

-- Invoices the data part cannot fill are held here for the accountant (e12-purchase-upgrade-holds), instead of
-- stopping the upgrade. The same statements are in 20261130500000_purchase_partial_billing and
-- 20270101000000_purchase_upgrade_holds, for a database that ran this folder before they were added.
CREATE TABLE IF NOT EXISTS "purchase_upgrade_holds" (
  "id" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "purchase_invoice_id" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "facts" JSONB NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decided_at" TIMESTAMP(3),
  "decision" TEXT,
  "run_id" TEXT,
  CONSTRAINT "purchase_upgrade_holds_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "purchase_upgrade_holds_purchase_invoice_id_fkey" FOREIGN KEY ("purchase_invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_upgrade_holds_source_check" CHECK ("source" IN ('purchase_line_accounts', 'purchase_partial_billing')),
  CONSTRAINT "purchase_upgrade_holds_decided_check" CHECK (("decided_at" IS NULL) = ("decision" IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS "purchase_upgrade_holds_purchase_invoice_id_source_key" ON "purchase_upgrade_holds"("purchase_invoice_id", "source");

-- purchase-partial-billing-data:begin
DO $purchase_partial_billing$
DECLARE
  bad text;
BEGIN
  IF NOT (
    EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'purchase_invoice_items' AND column_name = 'goods_receipt_item_id')
    AND EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'goods_receipt_items' AND column_name = 'qty_invoiced')
    AND EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'goods_receipts' AND column_name = 'billing_status')
  ) THEN
    IF EXISTS (SELECT 1 FROM "purchase_invoice_items") THEN
      RAISE EXCEPTION 'purchase_partial_billing: purchase_invoice_items has rows but the STT tables or goods_receipt_item_id are missing; apply the loose SQL (20260517_add_po_stt_grbpb.sql) first';
    END IF;
    RETURN;
  END IF;

  -- (1) Pre-check: until now an STT line had at most one invoice line (the unique constraint; a
  -- cancel cleared the link). One with two lines on invoices that are not cancelled cannot be
  -- told apart into covered quantities: the accountant settles it, never this migration. Lines
  -- already filled (a second run, or a 7.9b partial billing) are not that case.
  SELECT string_agg(format('%s line %s (%s)', gr."stt_number", gri."item_name", x.numbers), ', ' ORDER BY gr."stt_number", gri."item_name")
    INTO bad
    FROM (
      SELECT pii."goods_receipt_item_id" AS gri_id, string_agg(pi."invoice_number", ' / ' ORDER BY pi."invoice_number") AS numbers
        FROM "purchase_invoice_items" pii
        JOIN "purchase_invoices" pi ON pi."id" = pii."purchase_invoice_id" AND pi."status"::text <> 'Cancelled'
       WHERE pii."goods_receipt_item_id" IS NOT NULL
       GROUP BY pii."goods_receipt_item_id"
      HAVING COUNT(*) > 1 AND bool_or(pii."receipt_qty_covered" IS NULL)
    ) x
    JOIN "goods_receipt_items" gri ON gri."id" = x.gri_id
    JOIN "goods_receipts" gr ON gr."id" = gri."goods_receipt_id";
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'purchase_partial_billing: STT line(s) on more than one active purchase invoice: %', bad;
  END IF;

  -- (2) Each invoice line of an active invoice on an STT line billed it whole, so it covers the STT
  -- quantity and is final. accrual_reversed is what its journal (JV-<invoice number>) actually
  -- debited on 2.2.3, which three generations of the submit wrote differently:
  --   - since d8cacfc4 (2026-05-22): STT quantity x locked cost, rounded to 2 places (refaksi included);
  --   - 844f9c6d to d8cacfc4: invoice line quantity (after refaksi) x locked cost; the refaksi part
  --     of the accrual stayed on 2.2.3;
  --   - legacy invoices (is_legacy_stock_flow, their STT made by backfill-stt-from-pi with
  --     is_legacy_backfill): DR Persediaan / CR Hutang Usaha, nothing on 2.2.3, so 0.
  -- Per invoice, the basis whose total equals the 2.2.3 debit of its journal is taken (2.2.3 = the
  -- accounts mapped to ACCRUED_PAYABLE now or moved off it). An invoice that matches neither is held
  -- for the accountant: its accrual_reversed stays NULL.
  DROP TABLE IF EXISTS pg_temp.purchase_partial_billing_lines;
  CREATE TEMP TABLE purchase_partial_billing_lines ON COMMIT DROP AS
    SELECT pii."id", pi."id" AS pi_id, pi."invoice_number", gri."quantity" AS stt_qty,
           CASE WHEN gr."is_legacy_backfill" OR pi."is_legacy_stock_flow" THEN 0
                ELSE ROUND(gri."quantity" * gri."locked_unit_cost", 2) END AS by_stt,
           CASE WHEN gr."is_legacy_backfill" OR pi."is_legacy_stock_flow" THEN 0
                ELSE ROUND(pii."quantity" * gri."locked_unit_cost", 2) END AS by_invoice,
           NULL::text AS basis, NULL::numeric AS posted
      FROM "purchase_invoice_items" pii
      JOIN "purchase_invoices" pi ON pi."id" = pii."purchase_invoice_id" AND pi."status"::text <> 'Cancelled'
      JOIN "goods_receipt_items" gri ON gri."id" = pii."goods_receipt_item_id"
      JOIN "goods_receipts" gr ON gr."id" = gri."goods_receipt_id"
     WHERE pii."receipt_qty_covered" IS NULL;

  UPDATE purchase_partial_billing_lines l
     SET basis = c.basis, posted = c.posted
    FROM (
      SELECT t.pi_id, COALESCE(p.amount, 0) AS posted,
             CASE WHEN COALESCE(p.amount, 0) = SUM(t.by_stt) THEN 'stt'
                  WHEN COALESCE(p.amount, 0) = SUM(t.by_invoice) THEN 'invoice' END AS basis
        FROM purchase_partial_billing_lines t
        LEFT JOIN (
          SELECT je."entry_number", SUM(ja."debit" - ja."credit") AS amount
            FROM "journal_entries" je
            JOIN "journal_entry_accounts" ja ON ja."journal_entry_id" = je."id"
           WHERE je."status"::text <> 'Cancelled'
             AND ja."account_id" IN (SELECT "account_id" FROM "system_account_mappings" WHERE "role" = 'ACCRUED_PAYABLE'
                                     UNION SELECT "from_account_id" FROM "system_account_role_moves" WHERE "role" = 'ACCRUED_PAYABLE')
           GROUP BY je."entry_number"
        ) p ON p."entry_number" = 'JV-' || t."invoice_number"
       GROUP BY t.pi_id, p.amount
    ) c
   WHERE c.pi_id = l.pi_id;

  INSERT INTO "purchase_upgrade_holds" ("purchase_invoice_id", "source", "reason", "facts")
  SELECT pi_id, 'purchase_partial_billing', 'accrual-debit-matches-no-basis',
         jsonb_build_object('posted', MIN(posted), 'by_stt', SUM(by_stt), 'by_invoice', SUM(by_invoice))
    FROM purchase_partial_billing_lines
   WHERE basis IS NULL
   GROUP BY pi_id
  ON CONFLICT ("purchase_invoice_id", "source") DO NOTHING;

  UPDATE "purchase_invoice_items" pii
     SET "is_final_billing" = true,
         "receipt_qty_covered" = l.stt_qty,
         "accrual_reversed" = CASE l.basis WHEN 'stt' THEN l.by_stt WHEN 'invoice' THEN l.by_invoice END
    FROM purchase_partial_billing_lines l
   WHERE l."id" = pii."id";

  -- (3) qty_invoiced = Σ receipt_qty_covered of the active invoice lines of each STT line.
  UPDATE "goods_receipt_items" gri
     SET "qty_invoiced" = s.qty
    FROM (
      SELECT g."id",
             COALESCE(SUM(pii."receipt_qty_covered") FILTER (WHERE pi."status"::text <> 'Cancelled'), 0) AS qty
        FROM "goods_receipt_items" g
        LEFT JOIN "purchase_invoice_items" pii ON pii."goods_receipt_item_id" = g."id"
        LEFT JOIN "purchase_invoices" pi ON pi."id" = pii."purchase_invoice_id"
       GROUP BY g."id"
    ) s
   WHERE s."id" = gri."id" AND gri."qty_invoiced" IS DISTINCT FROM s.qty;

  -- (4) billing_status of each STT from its lines (receiptBillingStatus in
  -- services/purchaseBilling.ts): Billed when no line has a remainder (quantity − qty_invoiced −
  -- qty_returned_unbilled), invoiced or not, Unbilled when no line is invoiced, Partial otherwise.
  UPDATE "goods_receipts" gr
     SET "billing_status" = s.status::"GoodsReceiptBillingStatus"
    FROM (
      SELECT g."goods_receipt_id" AS id,
             CASE WHEN bool_and(g."quantity" - g."qty_invoiced" - g."qty_returned_unbilled" <= 0) THEN 'Billed'
                  WHEN bool_and(g."qty_invoiced" <= 0) THEN 'Unbilled'
                  ELSE 'Partial' END AS status
        FROM "goods_receipt_items" g
       GROUP BY g."goods_receipt_id"
    ) s
   WHERE s.id = gr."id" AND gr."billing_status"::text <> s.status;

  -- (5) Self-check: no STT line is invoiced (and returned) past its quantity.
  SELECT string_agg(format('%s line %s (quantity %s, invoiced %s, returned %s)', gr."stt_number", g."item_name",
                           g."quantity", g."qty_invoiced", g."qty_returned_unbilled"), ', ' ORDER BY gr."stt_number", g."item_name")
    INTO bad
    FROM "goods_receipt_items" g
    JOIN "goods_receipts" gr ON gr."id" = g."goods_receipt_id"
   WHERE g."qty_invoiced" + g."qty_returned_unbilled" > g."quantity";
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'purchase_partial_billing: STT line(s) invoiced past their quantity: %', bad;
  END IF;
END
$purchase_partial_billing$;
-- purchase-partial-billing-data:end
