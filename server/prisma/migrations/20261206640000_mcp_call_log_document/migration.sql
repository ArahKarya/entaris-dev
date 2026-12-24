-- Step 13 PR-13.O4: what a successful agent write recorded, read from the answer of its route.
--   doc_id, doc_number  the document;
--   amount              its rupiah value; NULL = not known. 0 without a document = nothing was posted.
--
-- mcp_call_logs comes from loose SQL (2026101200000_aira_mcp.sql), which runs after this folder: on a
-- fresh database it is not there yet, so the block checks information_schema and 20261206640000_mcp_call_log_document_loose.sql
-- repeats it. No data: older rows stay NULL. Safe to run again.

DO $mcp_call_log_document$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_name = 'mcp_call_logs') THEN
    ALTER TABLE "mcp_call_logs"
      ADD COLUMN IF NOT EXISTS "doc_id" TEXT,
      ADD COLUMN IF NOT EXISTS "doc_number" TEXT,
      ADD COLUMN IF NOT EXISTS "amount" DECIMAL(20,2);
  END IF;
END
$mcp_call_log_document$;
