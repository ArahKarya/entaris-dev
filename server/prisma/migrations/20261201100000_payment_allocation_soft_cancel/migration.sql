-- E7-R14 allocation part (PR-8.P2, plan step 8 §2.7): payment_allocations keeps its history.
--   allocation_date   the accounting date of the row: the payment's date, or the refund's date for
--                     the negative rows a refund writes (§2.6). Backfilled from payments.date as a
--                     business day whatever APP_UTC_OFFSET the install runs (see the backfill).
--                     Rows a refund used to cut in place keep the payment's date (owner decision #16).
--   is_cancelled      a cancelled payment marks its rows instead of deleting them; every reader
--                     filters is_cancelled = false (guard: paymentAllocationReaders.test.ts).
--   cancelled_at / cancelled_by_id   who marked the row (plain user id, as payments.cancelled_by_id).
-- The trigger makes the table append-only: no DELETE, no change of payment_id, invoice_type,
-- invoice_id, allocated_amount or allocation_date, and is_cancelled only goes false -> true with its
-- cancel columns. A transaction that ran SELECT set_config('entaris.audit_purge', 'on', true) first
-- is exempt (the dummy-data delete, test cleanup). Row level only: the data reset and "Hapus data uji
-- coba" TRUNCATE the table, which a row trigger does not see (plan step 8 §1 item 16).
-- Safe to run again (IF NOT EXISTS, backfill of empty dates only, CREATE OR REPLACE, DROP TRIGGER IF
-- EXISTS): MIGRATION.md "Migrasi trigger alokasi pembayaran" re-runs it when a trigger went missing.

-- Defensive: the foreign key cascades, so no allocation can outlive its payment. A row that does
-- would get no allocation_date and the NOT NULL below would fail without saying why.
DO $$
DECLARE
  orphans INT;
BEGIN
  SELECT COUNT(*) INTO orphans
    FROM "payment_allocations" pa
   WHERE NOT EXISTS (SELECT 1 FROM "payments" p WHERE p."id" = pa."payment_id");
  IF orphans > 0 THEN
    RAISE EXCEPTION 'payment_allocations: % row(s) point at a payment that does not exist; resolve them before this migration', orphans;
  END IF;
END $$;

-- AlterTable
ALTER TABLE "payment_allocations"
  ADD COLUMN IF NOT EXISTS "allocation_date" DATE,
  ADD COLUMN IF NOT EXISTS "is_cancelled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "cancelled_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "cancelled_by_id" TEXT;

-- payments.date is a timestamp without zone holding UTC. A payment is stored at UTC midnight of its
-- day or at local midnight (the day before at 24:00 minus the offset: 17:00 for WIB +07:00, 16:00
-- WITA, 15:00 WIT). Both shapes land on their business day by adding 12 hours, for any offset from
-- +00:00 to +12:00, so the backfill does not depend on APP_UTC_OFFSET. Any other time of day is read
-- at entaris.app_utc_offset when the deploy set it (ALTER DATABASE ... SET, MIGRATION.md), else at
-- +07:00, the default of APP_UTC_OFFSET.
DO $$
DECLARE
  utc_offset TEXT := COALESCE(NULLIF(current_setting('entaris.app_utc_offset', true), ''), '+07:00');
BEGIN
  IF utc_offset !~ '^[+-](0[0-9]|1[0-4]):[0-5][0-9]$' THEN
    RAISE EXCEPTION 'entaris.app_utc_offset must be an offset such as +08:00, got %', utc_offset;
  END IF;
  UPDATE "payment_allocations" pa
     SET "allocation_date" = CASE
           WHEN p."date" = date_trunc('hour', p."date")
                AND (EXTRACT(HOUR FROM p."date") = 0 OR EXTRACT(HOUR FROM p."date") >= 12)
             THEN (p."date" + INTERVAL '12 hours')::date
           ELSE ((p."date" AT TIME ZONE 'UTC') AT TIME ZONE utc_offset::interval)::date
         END
    FROM "payments" p
   WHERE p."id" = pa."payment_id"
     AND pa."allocation_date" IS NULL;
END $$;

ALTER TABLE "payment_allocations" ALTER COLUMN "allocation_date" SET NOT NULL;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "payment_allocations_active_invoice_idx" ON "payment_allocations"("invoice_type", "invoice_id") WHERE "is_cancelled" = false;

CREATE OR REPLACE FUNCTION entaris_payment_allocations_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('entaris.audit_purge', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment_allocations is append-only: DELETE is not allowed'
      USING ERRCODE = 'insufficient_privilege',
            HINT = 'A cancelled payment marks its allocations is_cancelled; it never deletes them.';
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."payment_id" IS DISTINCT FROM OLD."payment_id"
     OR NEW."invoice_type" IS DISTINCT FROM OLD."invoice_type"
     OR NEW."invoice_id" IS DISTINCT FROM OLD."invoice_id"
     OR NEW."allocated_amount" IS DISTINCT FROM OLD."allocated_amount"
     OR NEW."allocation_date" IS DISTINCT FROM OLD."allocation_date" THEN
    RAISE EXCEPTION 'payment_allocations is append-only: an allocation is never changed'
      USING ERRCODE = 'insufficient_privilege',
            HINT = 'A refund adds a negative row of its own; a cancel marks the row is_cancelled.';
  END IF;
  -- Only the cancel mark may change, once: false -> true with its cancel columns.
  IF (OLD."is_cancelled" OR NOT NEW."is_cancelled")
     AND (NEW."is_cancelled" IS DISTINCT FROM OLD."is_cancelled"
          OR NEW."cancelled_at" IS DISTINCT FROM OLD."cancelled_at"
          OR NEW."cancelled_by_id" IS DISTINCT FROM OLD."cancelled_by_id") THEN
    RAISE EXCEPTION 'payment_allocations is append-only: only an active allocation can be marked cancelled'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS payment_allocations_append_only_update ON payment_allocations;
CREATE TRIGGER payment_allocations_append_only_update
  BEFORE UPDATE ON payment_allocations
  FOR EACH ROW EXECUTE FUNCTION entaris_payment_allocations_append_only();

DROP TRIGGER IF EXISTS payment_allocations_append_only_delete ON payment_allocations;
CREATE TRIGGER payment_allocations_append_only_delete
  BEFORE DELETE ON payment_allocations
  FOR EACH ROW EXECUTE FUNCTION entaris_payment_allocations_append_only();
