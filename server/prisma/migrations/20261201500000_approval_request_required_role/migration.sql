-- E7-R2 (PR-8.C1): the role that must decide an approval request, recorded when the request is made
-- (services/approvalAuthority.ts snapshotRequiredRoleInTx), so a rule changed later does not change
-- who decides a request already waiting. NULL = no rule matched when it was made; the decision then
-- looks the active rule up (services/approvalAuthority.ts assertCanDecide).
-- approval_requests comes from the folder 20260411_add_fixed_assets_and_approvals: no loose pair.

ALTER TABLE "approval_requests" ADD COLUMN IF NOT EXISTS "required_role" TEXT;

-- Open requests take the rule that matches them now: the active rule of their document type with the
-- highest minimum amount at or below the request amount (no amount counts as 0). Decided requests
-- keep NULL. Idempotent: only rows still NULL are filled.
DO $$
DECLARE
  missed INTEGER;
BEGIN
  UPDATE "approval_requests" ar
     SET "required_role" = (
           SELECT r."required_role" FROM "approval_rules" r
            WHERE r."document_type" = ar."document_type"
              AND r."is_active"
              AND r."min_amount" <= COALESCE(ar."amount", 0)
            ORDER BY r."min_amount" DESC, r."created_at" ASC, r."id" ASC
            LIMIT 1)
   WHERE ar."status" IN ('Pending', 'NeedsRevision')
     AND ar."required_role" IS NULL;

  SELECT COUNT(*) INTO missed
    FROM "approval_requests" ar
   WHERE ar."status" IN ('Pending', 'NeedsRevision')
     AND ar."required_role" IS NULL
     AND EXISTS (SELECT 1 FROM "approval_rules" r
                  WHERE r."document_type" = ar."document_type"
                    AND r."is_active"
                    AND r."min_amount" <= COALESCE(ar."amount", 0));
  IF missed > 0 THEN
    RAISE EXCEPTION 'approval_requests.required_role: % open request(s) match an active rule but were not filled', missed;
  END IF;
END $$;
