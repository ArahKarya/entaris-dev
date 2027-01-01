// Decisions of the accountant, kept as audit rows (plan step 11 §2.2, PR-11.F1b). A decision that changes
// no data still matters to a later script: 11.I2 needs the notes left as they are ('accept', 11.S3), the
// settlement journals without a value row (11.I1) and the skipped price revisions (11.S4).
//
// withRepairBatch records every row that waited for a decision, startRun the skipped ones, with the row's
// amount and detail. A step that has more to tell calls recordRepairDecision itself: the last one counts.

import { Prisma } from '@prisma/client';
import type { ApprovedRow } from './repairApproval';
import { writeRepairAudit, type AuditContext } from './repairAuditRow';
import type { Tx } from './repairPlan';
import { REPAIR_RUN_END, REPAIR_RUN_ENTITY, REPAIR_UNDO, findUnfinishedRuns } from './repairRuns';

export const REPAIR_DECISION = 'REPAIR_DECISION';
export const REPAIR_DECISION_ENTITY = 'RepairDecision';

export interface RepairDecisionRecord {
  /** RepairPlanRow.key; its format per script is in registry.ts and other scripts rely on it. */
  key: string;
  decision: string;
  amount: Prisma.Decimal | null;
  detail: Record<string, unknown>;
}

export interface LoadedRepairDecision extends RepairDecisionRecord {
  runId: string;
  decidedAt: Date;
}

/** Decision of a plan row with the facts its plan already holds; `counter` only when the accountant gave one. */
export function decisionOf({ row, decision, counter }: ApprovedRow): RepairDecisionRecord {
  const { cls, cause = null, fiscalYear, originFiscalYear, originClosed } = row;
  return {
    key: row.key, decision, amount: row.amount,
    detail: { cls, cause, fiscalYear, originFiscalYear, originClosed, ...row.detail, ...(counter ? { counter } : {}) },
  };
}

/**
 * `rowKey` is the plan row the decision belongs to: its own key, or for a fact a script keeps under a key of its
 * own (no plan row) the row being applied, so the count of handled rows stays the count of plan rows.
 */
export function recordRepairDecision(tx: Tx, ctx: AuditContext, { key, decision, amount, detail }: RepairDecisionRecord, rowKey: string = key): Promise<void> {
  return writeRepairAudit(tx, { ...ctx, rowKey }, {
    action: REPAIR_DECISION, entityType: REPAIR_DECISION_ENTITY, entityId: key, after: { decision, amount, detail }, part: 'decision',
  });
}

/**
 * The decision in force per key: the last one of a run that ended and was not undone. A failed run
 * counts, because its decisions were committed with their rows. Rows an undo had to leave in place
 * (irreversible) keep their decision.
 *
 * Throws while a run of the script has no end: its rows are committed but their decisions would be
 * missing here, so the caller would take them for undecided. `unfinished: 'ignore'` is for a script that
 * reads its own decisions, whose current run has no end yet.
 */
export async function loadRepairDecisions(
  db: Tx, script: string, { unfinished = 'refuse' }: { unfinished?: 'refuse' | 'ignore' } = {},
): Promise<Map<string, LoadedRepairDecision>> {
  const open = unfinished === 'refuse' ? await findUnfinishedRuns(db, script) : [];
  if (open.length > 0) throw new Error(`${script} has a run without an end; resume, undo or close it first: ${open.join(', ')}`);
  const rows = await db.$queryRaw<{ key: string; decision: string; amount: string | null; detail: Record<string, unknown>; runId: string; decidedAt: Date }[]>`
    SELECT DISTINCT ON (d.entity_id) d.entity_id AS key, d.new_values->>'decision' AS decision, d.new_values->>'amount' AS amount,
           d.new_values->'detail' AS detail, d.via_meta->>'runId' AS "runId", d.created_at AS "decidedAt"
      FROM audit_trail d
     WHERE d.entity_type = ${REPAIR_DECISION_ENTITY} AND d.via_meta->>'script' = ${script}
       AND EXISTS (SELECT 1 FROM audit_trail fin
                    WHERE fin.entity_type = ${REPAIR_RUN_ENTITY} AND fin.entity_id = d.via_meta->>'runId' AND fin.action = ${REPAIR_RUN_END})
       AND NOT EXISTS (SELECT 1 FROM audit_trail un
                        WHERE un.entity_type = ${REPAIR_RUN_ENTITY} AND un.entity_id = d.via_meta->>'runId' AND un.action = ${REPAIR_UNDO}
                          AND NOT jsonb_exists(un.new_values->'left', d.entity_id))
     ORDER BY d.entity_id, d.created_at DESC, (d.via_meta->>'seq')::int DESC`;
  return new Map(rows.map((r) => [r.key, { ...r, amount: r.amount === null ? null : new Prisma.Decimal(r.amount) }]));
}
