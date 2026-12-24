-- PR-13.L1a: the last block of 20261206810000_mcp_oauth/ again, for a fresh database: `prisma migrate
-- deploy` runs before loose SQL, so mcp_tokens and its token_kind (20261206660000_mcp_token_limits_loose.sql)
-- do not exist yet when that folder runs. Safe to run again. Keep the block identical to the folder's.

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
