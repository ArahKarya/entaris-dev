-- Step 13 PR-13.O2: the block of 20261206880000_mcp_call_log_monitoring/ again, for a fresh database, where
-- mcp_call_logs (a loose SQL table) does not exist yet when that folder runs. Re-running changes
-- nothing. Keep the block identical to the folder's (a test compares them).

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
