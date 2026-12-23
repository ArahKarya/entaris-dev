-- E8-R11 (PR-10.E2b), data: every advance type (CASH_ADVANCE, TRAVEL) requires a settlement. Once the
-- employee advance account is closed to free journals, an advance paid without one could not be cleared.
-- Requests that were already paid keep their settlement status (the step 11 repair opens the old ones).
--
-- payment_request_types comes from loose SQL, which runs after this folder: on a fresh database it is
-- not there yet, and the types it and the seed create already require a settlement. Safe to run again.

DO $advance_types_settlement$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'payment_request_types') THEN
    UPDATE "payment_request_types"
       SET "requires_settlement" = true, "updated_at" = CURRENT_TIMESTAMP
     WHERE "kind" IN ('CASH_ADVANCE', 'TRAVEL') AND "requires_settlement" = false;
  END IF;
END
$advance_types_settlement$;
