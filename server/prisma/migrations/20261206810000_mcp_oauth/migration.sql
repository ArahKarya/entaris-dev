-- PR-13.L1a: OAuth for AI clients in the cloud (feature cloud_oauth, off). One migration for 13.L1a-L1c.
--   mcp_oauth_clients  who registered. approved_at NULL = waiting for a super-admin, and no permission
--                      can be given to it; privileged_user_ids = high-right people it may act for;
--   mcp_oauth_codes    one-time authorization codes, hash only; grant_id = the connection it became;
--   mcp_oauth_grants   one connection of one person; mcp_token_id = its row in mcp_tokens;
--   mcp_oauth_tokens   access and refresh tokens, hash only.
-- No foreign keys: a data reset empties users, mcp_tokens (loose SQL) does not exist yet when this runs
-- on a fresh database, and the code treats a row whose client or connection is gone as refused.
-- Writes no row and no switch.

CREATE TABLE IF NOT EXISTS "mcp_oauth_clients" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "redirect_uris" TEXT[] NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approved_by" TEXT,
    "approved_at" TIMESTAMP(3),
    "privileged_user_ids" TEXT[] NOT NULL DEFAULT '{}',
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "mcp_oauth_clients_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_oauth_clients_client_id_key" ON "mcp_oauth_clients"("client_id");

CREATE TABLE IF NOT EXISTS "mcp_oauth_codes" (
    "code_hash" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "redirect_uri" TEXT NOT NULL,
    "code_challenge" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "grant_id" TEXT,

    CONSTRAINT "mcp_oauth_codes_pkey" PRIMARY KEY ("code_hash")
);
CREATE INDEX IF NOT EXISTS "mcp_oauth_codes_expires_at_idx" ON "mcp_oauth_codes"("expires_at");

CREATE TABLE IF NOT EXISTS "mcp_oauth_grants" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "mcp_token_id" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "revoked_reason" TEXT,

    CONSTRAINT "mcp_oauth_grants_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_oauth_grants_mcp_token_id_key" ON "mcp_oauth_grants"("mcp_token_id");
CREATE INDEX IF NOT EXISTS "mcp_oauth_grants_user_id_idx" ON "mcp_oauth_grants"("user_id");
CREATE INDEX IF NOT EXISTS "mcp_oauth_grants_client_id_idx" ON "mcp_oauth_grants"("client_id");

CREATE TABLE IF NOT EXISTS "mcp_oauth_tokens" (
    "token_hash" TEXT NOT NULL,
    "grant_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "rotated_at" TIMESTAMP(3),

    CONSTRAINT "mcp_oauth_tokens_pkey" PRIMARY KEY ("token_hash"),
    CONSTRAINT "mcp_oauth_tokens_kind_check" CHECK ("kind" IN ('access', 'refresh'))
);
CREATE INDEX IF NOT EXISTS "mcp_oauth_tokens_grant_id_idx" ON "mcp_oauth_tokens"("grant_id");
CREATE INDEX IF NOT EXISTS "mcp_oauth_tokens_expires_at_idx" ON "mcp_oauth_tokens"("expires_at");

-- mcp_tokens.token_kind accepts oauth. On a fresh database mcp_tokens is not there yet:
-- 20261206810000_mcp_oauth_loose.sql repeats this block after the loose SQL that creates it.

DO $mcp_oauth$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'mcp_tokens' AND column_name = 'token_kind')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint
              WHERE conname = 'mcp_tokens_token_kind_check' AND conrelid = to_regclass('mcp_tokens')
                AND pg_get_constraintdef(oid) LIKE '%oauth%') THEN
    ALTER TABLE "mcp_tokens" DROP CONSTRAINT IF EXISTS "mcp_tokens_token_kind_check";
    ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_token_kind_check"
      CHECK ("token_kind" IN ('banyak_orang', 'satu_orang', 'jadwal', 'oauth'));
  END IF;
END
$mcp_oauth$;
