-- PR-13.C2a: a request that the person it was made for runs with one press in Entaris (plan step 13 §2.2).
--   confirm_mode  self = only its requester runs it; NULL = decided by somebody else, as before.
--   expires_at    after this it can no longer be run; NULL = never.
-- Set by the server when an agent's call waits (mcp/queue.ts), never from the request body.
-- Existing rows stay NULL. approval_requests comes from a migration folder: no loose pair.

ALTER TABLE "approval_requests"
  ADD COLUMN IF NOT EXISTS "confirm_mode" TEXT,
  ADD COLUMN IF NOT EXISTS "expires_at" TIMESTAMP(3);

ALTER TABLE "approval_requests" DROP CONSTRAINT IF EXISTS "approval_requests_confirm_mode_check";
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_confirm_mode_check"
  CHECK ("confirm_mode" IS NULL OR ("confirm_mode" = 'self' AND "expires_at" IS NOT NULL));
