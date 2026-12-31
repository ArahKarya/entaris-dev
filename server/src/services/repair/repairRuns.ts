// The audit rows that mark a repair run, and which runs have no end yet. Apart from repairApproval.ts, so that
// the asset register can read a decision (assets/settledDisposals.ts) without the whole repair framework, which
// reads the asset register itself.
import type { Prisma } from '@prisma/client';

/** Audit rows of a run (written by repairAudit.ts, PR-11.F1b): entityType, and entityId = run id. */
export const REPAIR_RUN_ENTITY = 'RepairRun';
export const REPAIR_RUN = 'REPAIR_RUN';
export const REPAIR_RUN_END = 'REPAIR_RUN_END';
export const REPAIR_UNDO = 'REPAIR_UNDO';

/** Runs of a script without an end, oldest first: one is active, or it stopped and waits for --resume, --undo or --close. */
export async function findUnfinishedRuns(db: Pick<Prisma.TransactionClient, '$queryRaw'>, script: string): Promise<string[]> {
  const rows = await db.$queryRaw<{ runId: string }[]>`
    SELECT run.entity_id AS "runId"
      FROM audit_trail run
     WHERE run.entity_type = ${REPAIR_RUN_ENTITY} AND run.action = ${REPAIR_RUN} AND run.via_meta->>'script' = ${script}
       AND NOT EXISTS (SELECT 1 FROM audit_trail fin
                        WHERE fin.entity_type = ${REPAIR_RUN_ENTITY} AND fin.entity_id = run.entity_id
                          AND fin.action IN (${REPAIR_RUN_END}, ${REPAIR_UNDO}))
     ORDER BY run.created_at`;
  return rows.map((r) => r.runId);
}
