-- PR-13.N1b: the level limit of the service account and production_run_drafts.scheduled_by, for a
-- database where users.aira_tier and that table did not exist yet when 20261206850000_user_service_account
-- ran. Same block as there; safe to run again.

DO $user_service_account$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'production_run_drafts') THEN
    ALTER TABLE "production_run_drafts" ADD COLUMN IF NOT EXISTS "scheduled_by" TEXT;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'aira_tier') THEN
    -- A block of its own: the exception undoes everything in its block, the column above too.
    BEGIN
      ALTER TABLE "users" ADD CONSTRAINT "users_service_account_level_check"
        CHECK (NOT "is_service_account" OR "aira_tier" IN ('read', 'standard'));
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END
$user_service_account$;
