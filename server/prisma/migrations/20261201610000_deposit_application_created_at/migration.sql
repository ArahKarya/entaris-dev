-- E4-R8 / E5-R7 (PR-8.D1b, owner decision #19): applied_at of a deposit application is its accounting
-- date (the date of its journal), so the moment the row was entered gets its own column, created_at,
-- on both application tables. Rows from before only have applied_at (until now the entry moment), so
-- created_at takes it; applied_at itself is not changed. Both tables come from folder migrations
-- (20260327192133_add_vendor_deposit, 20260329090420_add_customer_deposit), so no loose SQL pair.

-- AlterTable
ALTER TABLE "vendor_deposit_applications" ADD COLUMN "created_at" TIMESTAMP(3);
ALTER TABLE "customer_deposit_applications" ADD COLUMN "created_at" TIMESTAMP(3);

-- Data: the rows already there were entered at their applied_at.
UPDATE "vendor_deposit_applications" SET "created_at" = "applied_at" WHERE "created_at" IS NULL;
UPDATE "customer_deposit_applications" SET "created_at" = "applied_at" WHERE "created_at" IS NULL;

-- Defensive: every row must carry its applied_at before the column becomes NOT NULL.
DO $$
DECLARE
  vendor_off INT;
  customer_off INT;
BEGIN
  SELECT COUNT(*) INTO vendor_off FROM "vendor_deposit_applications" WHERE "created_at" IS DISTINCT FROM "applied_at";
  SELECT COUNT(*) INTO customer_off FROM "customer_deposit_applications" WHERE "created_at" IS DISTINCT FROM "applied_at";
  IF vendor_off <> 0 OR customer_off <> 0 THEN
    RAISE EXCEPTION 'deposit application created_at backfill left % Supplier and % Customer rows without applied_at', vendor_off, customer_off;
  END IF;
END $$;

ALTER TABLE "vendor_deposit_applications"
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "created_at" SET NOT NULL;
ALTER TABLE "customer_deposit_applications"
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "created_at" SET NOT NULL;
