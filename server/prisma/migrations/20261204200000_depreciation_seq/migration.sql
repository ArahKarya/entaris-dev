-- depreciation_entries.seq: the month number of a row within its asset's schedule (E8-R2, plan step 10
-- §2.10, PR-10.A2). period_date alone cannot order the rows: the old schedule skipped short months, so
-- an asset acquired on the 29th-31st can have two rows dated the same month. Un-posting
-- (services/fixedAssetDepreciationCancel.ts) and the posting order rule (PR-10.A1) go by seq.
-- Existing rows are numbered in their current order; dates, amounts and postings do not change
-- (moving the dates is the job of the repair script, PR-10.A8).
ALTER TABLE "depreciation_entries" ADD COLUMN "seq" INTEGER;

-- Backfill
UPDATE "depreciation_entries" de
   SET "seq" = n."seq"
  FROM (
    SELECT "id",
           ROW_NUMBER() OVER (PARTITION BY "fixed_asset_id" ORDER BY "period_date", "created_at", "id") AS "seq"
      FROM "depreciation_entries"
  ) n
 WHERE n."id" = de."id";

-- Constraints
ALTER TABLE "depreciation_entries" ALTER COLUMN "seq" SET NOT NULL;
CREATE UNIQUE INDEX "depreciation_entries_fixed_asset_id_seq_key" ON "depreciation_entries" ("fixed_asset_id", "seq");
