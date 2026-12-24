-- PR-13.A1a: what the approver of an AIRA request (ai_tool:*) knows about its value, and a fingerprint
-- of content it only points at. mcp/requestSummary.ts fills both when the request is queued.
--   amount_state  rupiah = amount holds the value; tanpa_nilai = no value of its own (delivery note,
--                 master data); tidak_diketahui = unknown, so Telegram offers no buttons.
--                 NULL = another kind of request, or a row older than this column.
--   content_hash  SHA-256 of the draft, payment request or borrowed receipt price as summarised; approving
--                 a request whose content changed since runs nothing. NULL = everything is in the arguments,
--                 or an older row.
-- Existing rows stay NULL and can be decided as before.
-- approval_requests comes from the folder 20260411_add_fixed_assets_and_approvals: no loose pair.

ALTER TABLE "approval_requests"
  ADD COLUMN IF NOT EXISTS "amount_state" TEXT,
  ADD COLUMN IF NOT EXISTS "content_hash" TEXT;

ALTER TABLE "approval_requests" DROP CONSTRAINT IF EXISTS "approval_requests_amount_state_check";
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_amount_state_check"
  CHECK ("amount_state" IN ('rupiah', 'tanpa_nilai', 'tidak_diketahui'));
