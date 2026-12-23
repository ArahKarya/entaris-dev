-- PR-13.T1: what an MCP token may do, on top of the rights of the person it acts for.
--   token_kind        NULL = made before these limits; banyak_orang (every call signed), satu_orang
--                     (one person, no signature), jadwal (schedules);
--   all_users / allow_privileged / allowed_user_ids  whom it may act for: everybody with AIRA access,
--                     high-right people included or not, or the people named;
--   confirmed_user_ids  those of allowed_user_ids the token may serve while they are a super-admin;
--   max_tier          highest AIRA level, NULL = the person's own;
--   allowed_toolsets  empty = every toolset.
-- Existing tokens keep what they could do: the two flags start true, the rest NULL or empty, and
-- expiry and default actor are not touched. The defaults stay that way, so a token written by code
-- that does not know these columns counts as an old one; mcp/tokenLimits.ts always writes them.
--
-- mcp_tokens comes from loose SQL (2026101200000_aira_mcp.sql), which runs after this folder: on a
-- fresh database it is not there yet, so the block checks information_schema and
-- 20261206660000_mcp_token_limits_loose.sql repeats it after that file. Safe to run again.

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
