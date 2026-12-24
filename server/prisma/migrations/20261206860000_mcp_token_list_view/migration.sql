-- PR-13.S3a: what tools/list shows for an MCP token. Only the list: what a call may do does not change.
--   list_view      penuh (every tool the person may use, as before), ringkas (the search tools only),
--                  toolset (the search tools and the toolsets in list_toolsets);
--   list_toolsets  only filled for the view toolset.
-- Existing tokens get penuh, which is what they see today.
--
-- mcp_tokens comes from loose SQL (2026101200000_aira_mcp.sql), which runs after this folder: on a
-- fresh database it is not there yet, so the block checks information_schema and
-- 20261206860000_mcp_token_list_view_loose.sql repeats it after that file. Safe to run again.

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
