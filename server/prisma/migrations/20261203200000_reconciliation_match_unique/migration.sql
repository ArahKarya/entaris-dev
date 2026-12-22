-- One match per ledger entry across every bank reconciliation (E2-R21, plan step 9 §2.8, PR-9.B1,
-- owner decision #8). routes/reconciliation.ts claims an entry through this index: a second match of
-- the same entry, also a racing one, fails on it and answers 409 RECON_ENTRY_ALREADY_MATCHED.
-- No data change. Completed reconciliations stay as they are.
--
-- Pre-check: an entry already matched on more than one statement line (audit 9.0, section
-- recon-duplicates) stops the migration with the list. The accountant chooses which match to undo
-- (decision #8) before deploying; this file never picks one.
DO $$
DECLARE
  dup_count INT;
  dup_list TEXT;
BEGIN
  SELECT COUNT(*), string_agg(format('%s (%s rows: %s)', d.ledger_entry_id, d.n, d.recons), '; ')
    INTO dup_count, dup_list
  FROM (
    SELECT bri."ledger_entry_id", COUNT(*) AS n,
           string_agg(DISTINCT bri."reconciliation_id", ', ') AS recons
    FROM "bank_reconciliation_items" bri
    WHERE bri."is_matched" AND bri."ledger_entry_id" IS NOT NULL
    GROUP BY bri."ledger_entry_id"
    HAVING COUNT(*) > 1
  ) d;
  IF dup_count > 0 THEN
    RAISE EXCEPTION 'reconciliation_match_unique: % ledger entries are matched on more than one statement line; undo the extra matches first (ledger_entry_id (rows: reconciliation ids)): %',
      dup_count, dup_list;
  END IF;
END $$;

CREATE UNIQUE INDEX "bank_reconciliation_items_matched_entry_key"
  ON "bank_reconciliation_items" ("ledger_entry_id")
  WHERE "is_matched" AND "ledger_entry_id" IS NOT NULL;
