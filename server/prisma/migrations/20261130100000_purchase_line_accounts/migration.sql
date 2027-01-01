-- E5-R10 (PR-7.7a1): columns for the purchase invoice line account rule, and the data the next PR
-- (7.7a2) needs before it changes how a purchase invoice posts. No posting changes here.
--   purchase_invoice_items.is_landed_cost  a line without item and STT that is landed cost (spread
--                                          over the item lines) instead of posted to its own account;
--   purchase_invoice_items.landed_share    the landed cost an item line received when it was posted,
--                                          so a price revision recomputes from what was posted;
--   purchase_invoices.biaya_lain_account_id the account of biayaLain when it is not landed cost.
-- account_id of old lines is not changed (plan step 7 §2.11, owner decision #9).
--
-- The data part between the purchase-line-accounts-data markers is read by
-- purchaseLineAccountsMigration.integration.test.ts. Keep it a single DO block and safe to run
-- again: it only fills invoices none of whose item lines has a landed_share yet. A price-revised
-- invoice with landed cost (real data can hold one) is not filled: it gets a
-- row in purchase_upgrade_holds and keeps landed_share NULL, its journals untouched, until the
-- accountant's approved choice (e12-purchase-upgrade-holds). Any other condition it cannot meet
-- stops it with RAISE EXCEPTION, never a silent skip. purchase_invoice_items.goods_receipt_item_id
-- comes from loose SQL, which runs after this folder: on a fresh database it is not there yet and
-- there is no data either.

ALTER TABLE "purchase_invoice_items" ADD COLUMN "is_landed_cost" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "purchase_invoice_items" ADD COLUMN "landed_share" DECIMAL(15,2);
ALTER TABLE "purchase_invoices" ADD COLUMN "biaya_lain_account_id" TEXT;

ALTER TABLE "purchase_invoices" ADD CONSTRAINT "purchase_invoices_biaya_lain_account_id_fkey"
  FOREIGN KEY ("biaya_lain_account_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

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

-- purchase-line-accounts-data:begin
DO $purchase_line_accounts$
DECLARE
  bad text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'purchase_invoice_items' AND column_name = 'goods_receipt_item_id'
  ) THEN
    IF EXISTS (SELECT 1 FROM "purchase_invoice_items") THEN
      RAISE EXCEPTION 'purchase_line_accounts: purchase_invoice_items has rows but no goods_receipt_item_id column; apply the loose SQL (20260517_add_po_stt_grbpb.sql) first';
    END IF;
    RETURN;
  END IF;

  -- The invoices to fill: not cancelled, and no item line has a landed_share yet (a second run, or
  -- an invoice the 7.7a2 submit already wrote, is left as it is).
  CREATE TEMP TABLE "_pla_invoices" ON COMMIT DROP AS
  SELECT pi."id" AS invoice_id,
         pi."biaya_lain" + COALESCE(SUM(pii."amount") FILTER (WHERE pii."inventory_item_id" IS NULL), 0) AS pool,
         COALESCE(SUM(pii."amount") FILTER (WHERE pii."inventory_item_id" IS NOT NULL), 0) AS item_total,
         COUNT(*) FILTER (WHERE pii."inventory_item_id" IS NOT NULL) AS item_lines
    FROM "purchase_invoices" pi
    JOIN "purchase_invoice_items" pii ON pii."purchase_invoice_id" = pi."id"
   WHERE pi."status"::text <> 'Cancelled'
   GROUP BY pi."id", pi."biaya_lain"
  HAVING NOT bool_or(pii."inventory_item_id" IS NOT NULL AND pii."landed_share" IS NOT NULL);

  -- The old submit spread the pool (amount of every line without an item, plus biaya_lain) over the
  -- item lines only when it had an item line, their amounts summed above 0 and the pool was not 0
  -- (canDistribute in services/purchaseInvoiceSubmit.ts before 7.7a2).
  CREATE TEMP TABLE "_pla_distributed" ON COMMIT DROP AS
  SELECT * FROM "_pla_invoices" WHERE item_lines > 0 AND item_total > 0 AND pool <> 0;

  -- The old price revision (services/purchaseInvoiceRevise.ts before 7.10b) rewrote a line's amount
  -- in place and never spread the pool again, so the shares of a revised invoice with item lines and
  -- a pool (or a line without item, whose amount a revision may have taken to or from 0) cannot be
  -- read back from the amounts now stored. A revision journal carries the invoice in its source_key,
  -- or in its narration before source keys (reviseJournalNarration). Those invoices are held for the
  -- accountant (purchase_upgrade_holds) and left out here, instead of being filled with shares the JV
  -- never posted: landed_share stays NULL, is_landed_cost false, no journal is touched.
  INSERT INTO "purchase_upgrade_holds" ("purchase_invoice_id", "source", "reason", "facts")
  SELECT i.invoice_id, 'purchase_line_accounts', 'price-revised-landed-cost',
         jsonb_build_object('pool', i.pool, 'item_total', i.item_total, 'item_lines', i.item_lines)
    FROM "_pla_invoices" i
    JOIN "purchase_invoices" pi ON pi."id" = i.invoice_id
   WHERE i.item_lines > 0
     AND (i.pool <> 0 OR EXISTS (SELECT 1 FROM "purchase_invoice_items" n
                                  WHERE n."purchase_invoice_id" = i.invoice_id AND n."inventory_item_id" IS NULL))
     AND EXISTS (SELECT 1 FROM "journal_entries" je
                  WHERE starts_with(je."source_key", 'PURCHASE_REVISION:' || pi."id" || ':')
                     OR starts_with(je."narration", 'Revisi harga ' || pi."invoice_number" || ' ('))
  ON CONFLICT ("purchase_invoice_id", "source") DO NOTHING;
  DELETE FROM "_pla_invoices" i
   USING "purchase_upgrade_holds" h
   WHERE h."purchase_invoice_id" = i.invoice_id AND h."source" = 'purchase_line_accounts' AND h."decided_at" IS NULL;
  DELETE FROM "_pla_distributed" d WHERE NOT EXISTS (SELECT 1 FROM "_pla_invoices" i WHERE i.invoice_id = d.invoice_id);

  -- (1) The lines without item and STT of those invoices were landed cost.
  UPDATE "purchase_invoice_items" pii
     SET "is_landed_cost" = true
    FROM "_pla_distributed" d
   WHERE pii."purchase_invoice_id" = d.invoice_id
     AND pii."inventory_item_id" IS NULL AND pii."goods_receipt_item_id" IS NULL;

  -- (2) Each item line got pool x amount / item_total rounded to 2 places (half away from zero, as
  -- Decimal.ROUND_HALF_UP), and the last item line the rest. "Last" is the order the submit read
  -- the lines back in, which is their insertion order (ctid). A revised invoice no longer gets here
  -- (above); a line some other UPDATE rewrote may sit elsewhere, which only moves a rounding cent.
  WITH ranked AS (
    SELECT pii."id", d.invoice_id, d.pool,
           CASE WHEN ROW_NUMBER() OVER (PARTITION BY d.invoice_id ORDER BY pii.ctid DESC) = 1 THEN NULL
                ELSE ROUND(d.pool * pii."amount" / d.item_total, 2) END AS part
      FROM "purchase_invoice_items" pii
      JOIN "_pla_distributed" d ON d.invoice_id = pii."purchase_invoice_id"
     WHERE pii."inventory_item_id" IS NOT NULL
  ), shares AS (
    SELECT "id", COALESCE(part, pool - SUM(COALESCE(part, 0)) OVER (PARTITION BY invoice_id)) AS share
      FROM ranked
  )
  UPDATE "purchase_invoice_items" pii
     SET "landed_share" = s.share
    FROM shares s
   WHERE pii."id" = s."id";

  -- (3) The item lines of the other invoices got no landed cost.
  UPDATE "purchase_invoice_items" pii
     SET "landed_share" = 0
    FROM "_pla_invoices" i
   WHERE pii."purchase_invoice_id" = i.invoice_id
     AND pii."inventory_item_id" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "_pla_distributed" d WHERE d.invoice_id = i.invoice_id);

  -- (4) Self-check: the shares of each filled invoice add up to its pool (0 when nothing was spread),
  -- and every item line of it has one.
  SELECT string_agg(format('%s (pool %s, shares %s)', pi."invoice_number", x.expected, x.total), ', ' ORDER BY pi."invoice_number")
    INTO bad
    FROM (
      SELECT i.invoice_id,
             CASE WHEN d.invoice_id IS NULL THEN 0 ELSE i.pool END AS expected,
             COALESCE(SUM(pii."landed_share"), 0) AS total,
             bool_or(pii."landed_share" IS NULL) AS missing
        FROM "_pla_invoices" i
        LEFT JOIN "_pla_distributed" d ON d.invoice_id = i.invoice_id
        JOIN "purchase_invoice_items" pii ON pii."purchase_invoice_id" = i.invoice_id AND pii."inventory_item_id" IS NOT NULL
       GROUP BY i.invoice_id, d.invoice_id, i.pool
    ) x
    JOIN "purchase_invoices" pi ON pi."id" = x.invoice_id
   WHERE x.total <> x.expected OR x.missing;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'purchase_line_accounts: landed_share does not add up to the landed-cost pool: %', bad;
  END IF;

  DROP TABLE "_pla_distributed";
  DROP TABLE "_pla_invoices";
END
$purchase_line_accounts$;
-- purchase-line-accounts-data:end
