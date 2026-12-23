-- E8-R8 (PR-10.J2): the block of 20261204640000_project_guarantee_register/ again, for a fresh database:
-- `prisma migrate deploy` runs before loose SQL, so project_guarantees (a loose SQL table) does not
-- exist yet when that folder runs and this file adds the columns right after the loose file that
-- creates it. On an existing database the folder already did this and re-running changes nothing. Keep
-- the block identical to the folder's (a test compares them).

DO $project_guarantee_register$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'project_guarantees') THEN
    ALTER TABLE "project_guarantees" ADD COLUMN IF NOT EXISTS "guarantee_account_id" TEXT;
    ALTER TABLE "project_guarantees" ADD COLUMN IF NOT EXISTS "is_opening" BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE "project_guarantees" ADD COLUMN IF NOT EXISTS "opening_as_of" DATE;
    ALTER TABLE "project_guarantees" ALTER COLUMN "account_id" DROP NOT NULL;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'project_guarantees'::regclass AND conname = 'project_guarantees_account_id_check') THEN
      ALTER TABLE "project_guarantees" ADD CONSTRAINT "project_guarantees_account_id_check"
        CHECK ("account_id" IS NOT NULL OR "is_opening");
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'project_guarantees'::regclass AND conname = 'project_guarantees_opening_as_of_check') THEN
      ALTER TABLE "project_guarantees" ADD CONSTRAINT "project_guarantees_opening_as_of_check"
        CHECK (NOT "is_opening" OR "opening_as_of" IS NOT NULL);
    END IF;

    UPDATE "project_guarantees" pg
       SET "guarantee_account_id" = (
             SELECT ji.account_id FROM "journal_entry_accounts" ji
              WHERE ji.journal_entry_id = pg.journal_entry_id AND ji.debit > 0
              ORDER BY ji.debit DESC, ji.id LIMIT 1)
     WHERE pg.guarantee_account_id IS NULL AND pg.journal_entry_id IS NOT NULL;
  END IF;
END
$project_guarantee_register$;
