-- PR-13.N1b: agents on a schedule, with nobody in the chat.
--   users.is_service_account        the account "AIRA Otomatis": nobody logs in as it, and only an MCP token
--                                   of kind jadwal acts as it (mcp/tokenLimits.ts). Never on level Langsung.
--   approval_requests.scheduled_by  who made the schedule token a request came through, copied from the token
--                                   by the server (services/approvalOrigin.ts). That person does not approve
--                                   it. NULL = not from such a schedule. No foreign key, like mcp_token_id.
-- Nothing is filled in: the account is made with the first schedule token (services/serviceAccount.ts),
-- and existing people, tokens and requests stay as they are.

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "is_service_account" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "approval_requests" ADD COLUMN IF NOT EXISTS "scheduled_by" TEXT;

-- users.aira_tier comes from loose SQL (2026101200000_aira_mcp.sql), which runs after this folder: on a
-- fresh database it is not there yet, so the block checks information_schema and
-- 20261206850000_user_service_account_loose.sql repeats it after that file. Safe to run again.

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
