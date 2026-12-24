-- PR-13.N1b: the level limit of the service account, for a database where users.aira_tier did not exist
-- yet when 20261206850000_user_service_account ran. Same block as there; safe to run again.

DO $user_service_account$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'aira_tier') THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_service_account_level_check"
      CHECK (NOT "is_service_account" OR "aira_tier" IN ('read', 'standard'));
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END
$user_service_account$;
