-- Approval of a data repair list (rule 22): one row per list and action, tied to its exact rows and
-- decisions by the two hashes, used once. No user foreign keys, like journal_entries.cancelled_by_id:
-- the row must outlive its people. Depends on no other table.
CREATE TABLE "repair_approvals" (
    "id" TEXT NOT NULL,
    "memo_number" TEXT,
    "script" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "plan_hash" TEXT NOT NULL,
    "approval_hash" TEXT NOT NULL,
    "row_count" INTEGER NOT NULL DEFAULT 0,
    "total_amount" DECIMAL(20,2),
    "summary" TEXT,
    "manifest" JSONB,
    "status" TEXT NOT NULL DEFAULT 'Pending',
    "source" TEXT NOT NULL DEFAULT 'screen',
    "requested_by" TEXT NOT NULL,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approved_by" TEXT,
    "approved_at" TIMESTAMP(3),
    "note" TEXT,
    "expires_at" TIMESTAMP(3),
    "run_id" TEXT,
    "used_at" TIMESTAMP(3),

    CONSTRAINT "repair_approvals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "repair_approvals_action_check" CHECK ("action" IN ('run', 'undo', 'close')),
    CONSTRAINT "repair_approvals_status_check" CHECK ("status" IN ('Pending', 'Approved', 'Rejected', 'Used', 'Expired', 'Revoked')),
    CONSTRAINT "repair_approvals_source_check" CHECK ("source" IN ('screen', 'upgrade')),
    CONSTRAINT "repair_approvals_approved_check" CHECK ("status" NOT IN ('Approved', 'Used')
      OR ("approved_by" IS NOT NULL AND "approved_at" IS NOT NULL AND btrim(COALESCE("memo_number", '')) <> '')),
    CONSTRAINT "repair_approvals_used_check" CHECK ("status" <> 'Used' OR ("run_id" IS NOT NULL AND "used_at" IS NOT NULL))
);

-- Partial: Prisma cannot describe it, do not let `migrate diff` drop it.
CREATE UNIQUE INDEX "repair_approvals_open_key" ON "repair_approvals"("approval_hash", "action") WHERE "status" IN ('Pending', 'Approved');
CREATE UNIQUE INDEX "repair_approvals_run_id_key" ON "repair_approvals"("run_id");
CREATE INDEX "repair_approvals_status_idx" ON "repair_approvals"("status");
