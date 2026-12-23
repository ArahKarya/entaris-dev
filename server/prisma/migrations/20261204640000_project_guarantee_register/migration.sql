-- E8-R8 (PR-10.J2): the project guarantee register.
--   guarantee_account_id  the account the deposit journal debited. Settlements and the register start
--                         from it and follow the reclass journals of later role moves; the column itself
--                         is never rewritten (services/ledger/roleAccountTrail.ts);
--   is_opening            a guarantee from before the cut-over date, already in the ledger: registered
--                         without a journal, so without a cash account either (account_id NULL);
--   opening_as_of         the first day such a guarantee counts in the register.
--
-- Backfill: guarantee_account_id from the debit line of the deposit journal, cancelled guarantees
-- included. A row without a deposit journal keeps NULL and shows as a difference in the health check.
--
-- project_guarantees comes from loose SQL (20260607_add_project_guarantees.sql), which runs after this
-- folder: on a fresh database it is not there yet, so the block checks information_schema and
-- 20261204640000_project_guarantee_register_loose.sql repeats the same block after the loose file that
-- creates it. No journal or ledger row changes. Safe to run again.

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
