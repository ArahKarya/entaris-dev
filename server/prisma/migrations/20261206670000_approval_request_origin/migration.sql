-- PR-13.C1b: where an approval request comes from. The server fills these from the session that made
-- or resubmitted it (services/approvalOrigin.ts), never from the request body.
--   via           mcp = an agent through AIRA, demo = the demo generator; NULL = a person on the screen,
--                 or a row older than these columns.
--   mcp_token_id  no foreign key: a request outlives its token.
--   mcp_tool      the tool the agent called, so a tool switched off since can be told to the approver.
--   channel, ref  chat channel and reference from the signed identity of the call.
-- Existing rows stay NULL and can be decided as before.
-- approval_requests comes from the folder 20260411_add_fixed_assets_and_approvals: no loose pair.

ALTER TABLE "approval_requests"
  ADD COLUMN IF NOT EXISTS "via" TEXT,
  ADD COLUMN IF NOT EXISTS "mcp_token_id" TEXT,
  ADD COLUMN IF NOT EXISTS "mcp_tool" TEXT,
  ADD COLUMN IF NOT EXISTS "channel" TEXT,
  ADD COLUMN IF NOT EXISTS "ref" TEXT;

ALTER TABLE "approval_requests" DROP CONSTRAINT IF EXISTS "approval_requests_via_check";
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_via_check" CHECK ("via" IN ('mcp', 'demo'));
