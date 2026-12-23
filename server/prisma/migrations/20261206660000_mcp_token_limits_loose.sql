-- PR-13.T1: the block of 20261206660000_mcp_token_limits/ again, for a fresh database: `prisma migrate
-- deploy` runs before loose SQL, so mcp_tokens (a loose SQL table) does not exist yet when that folder
-- runs. On an existing database the folder already did this and re-running changes nothing. Keep the
-- block identical to the folder's (a test compares them).

DO $mcp_token_limits$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'mcp_tokens') THEN
    ALTER TABLE "mcp_tokens"
      ADD COLUMN IF NOT EXISTS "token_kind" TEXT,
      ADD COLUMN IF NOT EXISTS "all_users" BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS "allow_privileged" BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS "allowed_user_ids" TEXT[] NOT NULL DEFAULT '{}',
      ADD COLUMN IF NOT EXISTS "confirmed_user_ids" TEXT[] NOT NULL DEFAULT '{}',
      ADD COLUMN IF NOT EXISTS "max_tier" TEXT,
      ADD COLUMN IF NOT EXISTS "allowed_toolsets" TEXT[] NOT NULL DEFAULT '{}';
    BEGIN
      ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_token_kind_check"
        CHECK ("token_kind" IN ('banyak_orang', 'satu_orang', 'jadwal'));
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_max_tier_check"
        CHECK ("max_tier" IN ('read', 'standard', 'confirm'));
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END
$mcp_token_limits$;
