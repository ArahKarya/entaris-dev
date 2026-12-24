-- Step 13 PR-13.O2: where an agent call came from and how much it read.
--   client_ip   address of the MCP client;
--   row_count   rows a read tool handed to the agent; NULL = its answer was not a list, or not known.
--
-- mcp_call_logs comes from loose SQL (2026101200000_aira_mcp.sql), which runs after this folder: on a
-- fresh database it is not there yet, so the block checks information_schema and 20261206880000_mcp_call_log_monitoring_loose.sql
-- repeats it. No data: older rows stay NULL. Safe to run again.

DO $mcp_call_log_monitoring$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'mcp_call_logs') THEN
    ALTER TABLE "mcp_call_logs"
      ADD COLUMN IF NOT EXISTS "client_ip" TEXT,
      ADD COLUMN IF NOT EXISTS "row_count" INTEGER;
  END IF;
END
$mcp_call_log_monitoring$;
