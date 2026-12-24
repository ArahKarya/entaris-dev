-- PR-13.S3a: the block of 20261206860000_mcp_token_list_view/ again, for a fresh database: `prisma
-- migrate deploy` runs before loose SQL, so mcp_tokens (a loose SQL table) does not exist yet when that
-- folder runs. On an existing database the folder already did this and re-running changes nothing. Keep
-- the block identical to the folder's (a test compares them).

DO $mcp_token_list_view$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'mcp_tokens') THEN
    ALTER TABLE "mcp_tokens"
      ADD COLUMN IF NOT EXISTS "list_view" TEXT NOT NULL DEFAULT 'penuh',
      ADD COLUMN IF NOT EXISTS "list_toolsets" TEXT[] NOT NULL DEFAULT '{}';
    BEGIN
      ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_list_view_check"
        CHECK ("list_view" IN ('penuh', 'ringkas', 'toolset'));
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END
$mcp_token_list_view$;
