// The one writer of audit_trail rows of a repair run (plan step 11 §2.2, PR-11.F1b); used by repairAudit.ts,
// repairDecisions.ts and repairUndo.ts.

import type { Prisma } from '@prisma/client';
import type { RepairRunContext } from './repairBatch';
import type { Tx } from './repairPlan';

/** What the audit rows take from a run. */
export type AuditContext = Pick<
  RepairRunContext, 'script' | 'runId' | 'planHash' | 'approvalHash' | 'approvedBy' | 'approvalRef' | 'operatorId' | 'rowKey'
>;

/** viaMeta.part of the rows that belong to a run but are not about the run itself. */
export type AuditPart = 'item' | 'decision' | 'undo-item';

/** JSON of a value as it is read back: Decimals and dates in their text form, undefined fields left out. */
export function toJson(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined || value === null) return undefined;
  return JSON.parse(JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))) as Prisma.InputJsonValue;
}

/** Order of the rows of one process: a batch writes several within one millisecond. */
let sequence = 0;

/** Writes one audit row of the run; empty fields are left out. */
export async function writeRepairAudit(tx: Tx, ctx: AuditContext, row: {
  action: string; entityType: string; entityId: string; before?: unknown; after?: unknown; part?: AuditPart; undo?: unknown;
}): Promise<void> {
  sequence += 1;
  const { script, runId, planHash, approvalHash, approvedBy, approvalRef, rowKey } = ctx;
  await tx.auditLog.create({
    data: {
      userId: ctx.operatorId, action: row.action, entityType: row.entityType, entityId: row.entityId,
      oldValues: toJson(row.before), newValues: toJson(row.after), via: 'repair',
      viaMeta: toJson({
        script, runId, planHash, approvalHash, approvedBy, approvalRef, rowKey, part: row.part, seq: sequence, undo: row.undo,
      }),
    },
  });
}
