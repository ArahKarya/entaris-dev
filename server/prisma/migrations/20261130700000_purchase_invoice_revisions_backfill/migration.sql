-- E5-R13 (PR-7.10b): records the price revision journals the old revision code posted between the
-- deploy of 20261130300000_purchase_invoice_revisions and this one. From PR-7.10b on the revision
-- writes its own purchase_invoice_revisions row, so only journals not recorded yet are added. The
-- block below is the data step of 20261130300000_purchase_invoice_revisions unchanged (idempotent,
-- defensive RAISE); purchaseRevisionBackfill.integration.test.ts checks that both stay identical.
-- No DDL.

DO $$
DECLARE
  bad TEXT;
BEGIN
  IF (SELECT COUNT(*) FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'journal_entries'
         AND column_name IN ('source_key', 'cancelled_at', 'reversed_by_id')) < 3 THEN
    IF EXISTS (SELECT 1 FROM "journal_entries" WHERE starts_with("narration", 'Revisi harga ')) THEN
      RAISE EXCEPTION 'purchase_invoice_revisions: price revision journals exist but journal_entries lacks source_key, cancelled_at or reversed_by_id; run the loose SQL first';
    END IF;
    RETURN;
  END IF;

  DROP TABLE IF EXISTS pg_temp."pir_found";
  CREATE TEMP TABLE "pir_found" ON COMMIT DROP AS
  SELECT je."id" AS journal_entry_id, je."entry_number", je."date", je."narration", je."created_by", je."created_at",
         pi."id" AS purchase_invoice_id, pi."party_id",
         'Revisi harga ' || pi."invoice_number" || ' (' || p."name" || '): ' AS reason_after_paren,
         'Revisi harga ' || pi."invoice_number" || ' — ' || p."name" || ': ' AS reason_after_dash,
         (je."status"::text = 'Cancelled' OR je."reversed_by_id" IS NOT NULL) AS cancelled,
         COALESCE(je."cancelled_at", je."updated_at") AS cancelled_at,
         je."source_key" IS NULL AS is_legacy,
         (SELECT SUM(ji."credit" - ji."debit") FROM "journal_entry_accounts" ji
           WHERE ji."journal_entry_id" = je."id" AND ji."party_id" = pi."party_id") AS total_delta
    FROM "journal_entries" je
    JOIN "purchase_invoices" pi
      ON starts_with(je."narration", 'Revisi harga ' || pi."invoice_number" || ' (')
      OR starts_with(je."narration", 'Revisi harga ' || pi."invoice_number" || ' —')
    LEFT JOIN "parties" p ON p."id" = pi."party_id"
   WHERE starts_with(je."narration", 'Revisi harga ')
     AND je."status"::text <> 'Draft'
     AND NOT EXISTS (SELECT 1 FROM "purchase_invoice_revisions" r WHERE r."journal_entry_id" = je."id");

  SELECT string_agg(entry_number, ', ' ORDER BY entry_number) INTO bad
    FROM (SELECT entry_number FROM "pir_found" GROUP BY journal_entry_id, entry_number HAVING COUNT(*) > 1) x;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'purchase_invoice_revisions: journal(s) % name more than one purchase invoice', bad;
  END IF;

  SELECT string_agg(entry_number, ', ' ORDER BY entry_number) INTO bad FROM "pir_found" WHERE total_delta IS NULL;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'purchase_invoice_revisions: journal(s) % have no line for the invoice''s Supplier, so the payable change is unknown', bad;
  END IF;

  INSERT INTO "purchase_invoice_revisions"
    ("id", "purchase_invoice_id", "seq", "journal_entry_id", "reason", "total_delta", "lines",
     "status", "is_legacy", "cancelled_at", "created_by", "created_at")
  SELECT gen_random_uuid()::text, f.purchase_invoice_id,
         COALESCE((SELECT MAX(r."seq") FROM "purchase_invoice_revisions" r WHERE r."purchase_invoice_id" = f.purchase_invoice_id), 0)
           + ROW_NUMBER() OVER (PARTITION BY f.purchase_invoice_id ORDER BY f."date", f.entry_number),
         f.journal_entry_id,
         COALESCE(NULLIF(CASE
           WHEN starts_with(f.narration, f.reason_after_paren) THEN substr(f.narration, length(f.reason_after_paren) + 1)
           WHEN starts_with(f.narration, f.reason_after_dash) THEN substr(f.narration, length(f.reason_after_dash) + 1)
         END, ''), f.narration),
         f.total_delta, '[]'::jsonb,
         (CASE WHEN f.cancelled THEN 'Cancelled' ELSE 'Active' END)::"PurchaseInvoiceRevisionStatus",
         f.is_legacy, CASE WHEN f.cancelled THEN f.cancelled_at END,
         f.created_by, f.created_at
    FROM "pir_found" f;

  DROP TABLE "pir_found";
END $$;
