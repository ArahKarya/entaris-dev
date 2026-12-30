// Audit rows of a repair run in audit_trail (plan step 11 §2.2, PR-11.F1b); there is no table of runs.
//
//   REPAIR_RUN       before the first batch, in its own transaction, with the rows the accountant skipped
//   one row per change (recordRepairItem) and per decision (repairDecisions.ts), inside the batch
//   REPAIR_RUN_END   `completed`, `failed` (earlier batches stay), or `interrupted` when --undo or --close ends it
//   REPAIR_UNDO      the run was taken back (repairUndo.ts)
//
// The run rows are found by entity (indexed). Rows of the changes belong to their own entity and are
// found by viaMeta.runId inside the time of the run, because only created_at is indexed for them.

import type { AuditLog, Prisma } from '@prisma/client';
import { REPAIR_RUN, REPAIR_RUN_END, REPAIR_RUN_ENTITY, REPAIR_UNDO, type RowMatch } from './repairApproval';
import type { RepairRunContext, RowOutcome } from './repairBatch';
import { writeRepairAudit, type AuditContext, type AuditPart } from './repairAuditRow';
import { decisionOf, recordRepairDecision } from './repairDecisions';
import type { RepairPlan, Tx } from './repairPlan';

export type RunStatus = 'completed' | 'failed' | 'interrupted';

/** What an undo does with a change; each script brings the handlers of the kinds it records (repairUndo.ts). */
export const UNDO_KINDS = [
  'restore-columns', 'reactivate-ale', 'cancel-ale', 'void-journal', 'reverse-movement', 'reverse-cogs-settle', 'release-credit',
  'cancel-deposit-application', 'merge-delivery-order', 'restore-disposal', 'cancel-guarantee', 'cancel-advance-opening',
  'unlink-request-journal', 'restore-baseline',
] as const;
export type UndoKind = (typeof UNDO_KINDS)[number];

/** The kind and whatever its handler needs besides `before` and `after`. */
export type UndoSpec = { kind: UndoKind } & Record<string, unknown>;

export interface RepairItemChange {
  /** Verb of the script, as in RepairPlanRow.action. */
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  /** The facts an undo reads again: when they differ by then, the row changed since the repair. */
  after: unknown;
  /** Null for a change that cannot be taken back (a void). */
  undo: UndoSpec | null;
}

/** A run as its audit rows tell it. */
export interface RunRecord {
  runId: string;
  script: string;
  planHash: string;
  approvalHash: string;
  approvedBy: string;
  approvalRef: string;
  startedAt: Date;
  /** Null while the run has no end: it is running, or it was interrupted. */
  endedAt: Date | null;
  undone: boolean;
}

export interface RepairItemRecord extends RepairItemChange {
  /** Plan row the change belongs to; null for one written by RepairStep.finish. */
  rowKey: string | null;
}

/** One change of the run, in the transaction that makes it. */
export function recordRepairItem(tx: Tx, ctx: AuditContext, change: RepairItemChange): Promise<void> {
  return writeRepairAudit(tx, ctx, { ...change, part: 'item' });
}

function countBy(values: readonly string[]): Record<string, number> {
  return values.reduce<Record<string, number>>((counts, v) => ({ ...counts, [v]: (counts[v] ?? 0) + 1 }), {});
}

/**
 * Writes REPAIR_RUN and the decisions that never reach a batch (`skip`), before the first batch. A
 * resumed run keeps the rows of its start. `claim` marks the approval used (requireRepairApproval) in the
 * same transaction, so an approval is used exactly when a run started with it.
 */
export async function startRun(
  ctx: RepairRunContext, plan: RepairPlan, matches: readonly RowMatch[], claim?: (tx: Tx) => Promise<unknown>,
): Promise<void> {
  await ctx.transaction(async (tx) => {
    if (await loadRun(tx, ctx.runId)) return;
    await claim?.(tx);
    await writeRepairAudit(tx, ctx, {
      action: REPAIR_RUN, entityType: REPAIR_RUN_ENTITY, entityId: ctx.runId,
      after: {
        script: ctx.script, version: ctx.version, planHash: ctx.planHash, approvalHash: ctx.approvalHash,
        classes: countBy(plan.rows.map((r) => r.cls)), rows: countBy(matches.map((m) => m.status)),
      },
    });
    for (const { row, status, decision, counter } of matches) {
      if (row && status === 'skipped-by-decision' && decision !== '') await recordRepairDecision(tx, ctx, decisionOf({ row, decision, counter }));
    }
  });
}

const metaOf = (row: Pick<AuditLog, 'viaMeta'>): Record<string, unknown> => (row.viaMeta ?? {}) as Record<string, unknown>;

/** The run with this id, or null. */
export async function loadRun(db: Tx, runId: string): Promise<RunRecord | null> {
  const rows = await db.auditLog.findMany({ where: { entityType: REPAIR_RUN_ENTITY, entityId: runId }, orderBy: { createdAt: 'asc' } });
  const start = rows.find((r) => r.action === REPAIR_RUN);
  if (!start) return null;
  const text = (name: string): string => String(metaOf(start)[name] ?? '');
  return {
    runId, script: text('script'), planHash: text('planHash'), approvalHash: text('approvalHash'), approvedBy: text('approvedBy'),
    approvalRef: text('approvalRef'), startedAt: start.createdAt, endedAt: rows.find((r) => r.action === REPAIR_RUN_END)?.createdAt ?? null,
    undone: rows.some((r) => r.action === REPAIR_UNDO),
  };
}

/** Room around the time of the run for a clock that was set back; viaMeta.runId decides, the window only serves the index. */
export const WINDOW_MARGIN_MS = 3_600_000;

function rowsOf(run: RunRecord, part: AuditPart): Prisma.AuditLogWhereInput {
  const from = new Date(run.startedAt.getTime() - WINDOW_MARGIN_MS);
  const to = run.endedAt ? new Date(run.endedAt.getTime() + WINDOW_MARGIN_MS) : undefined;
  return {
    createdAt: { gte: from, lte: to }, via: 'repair',
    AND: [{ viaMeta: { path: ['runId'], equals: run.runId } }, { viaMeta: { path: ['part'], equals: part } }],
  };
}

/** The changes of a run in the order they were made. */
export async function loadRunItems(db: Tx, run: RunRecord): Promise<RepairItemRecord[]> {
  const rows = await db.auditLog.findMany({ where: rowsOf(run, 'item') });
  const seq = (r: AuditLog): number => Number(metaOf(r).seq);
  return [...rows]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || seq(a) - seq(b))
    .map((r) => ({
      action: r.action, entityType: r.entityType, entityId: r.entityId, before: r.oldValues, after: r.newValues,
      rowKey: (metaOf(r).rowKey as string | undefined) ?? null, undo: (metaOf(r).undo as UndoSpec | undefined) ?? null,
    }));
}

/** Plan rows the run has applied so far, by the changes and the decisions their batches committed. */
async function appliedKeys(db: Tx, run: RunRecord): Promise<string[]> {
  const items = await db.auditLog.findMany({ where: rowsOf(run, 'item'), select: { viaMeta: true } });
  const decisions = await db.auditLog.findMany({ where: rowsOf(run, 'decision'), select: { viaMeta: true, newValues: true } });
  // startRun records the skipped rows; no batch handled them.
  const handled = decisions.filter((r) => (r.newValues as { decision?: string } | null)?.decision !== 'skip');
  return [...items, ...handled].flatMap((r) => (metaOf(r).rowKey as string | undefined) ?? []);
}

/** Keys of the plan rows a run to resume has applied already; none for a new run (`runId` null). */
export async function loadAppliedKeys(db: Tx, runId: string | null): Promise<Set<string>> {
  const run = runId === null ? null : await loadRun(db, runId);
  return new Set(run ? await appliedKeys(db, run) : []);
}

/**
 * Writes REPAIR_RUN_END. `applied` counts the whole run, the batches before an interruption included;
 * `changed-since-plan` only the rows the last process found changed. Returns `applied`.
 */
export async function writeRunEnd(tx: Tx, ctx: AuditContext, status: RunStatus, outcomes: readonly RowOutcome[] = []): Promise<number> {
  const run = await loadRun(tx, ctx.runId);
  const now = outcomes.filter((o) => o.status === 'applied').map((o) => o.key);
  const applied = new Set([...(run ? await appliedKeys(tx, run) : []), ...now]).size;
  const rows = { ...countBy(outcomes.map((o) => o.status)), ...(applied > 0 ? { applied } : {}) };
  await writeRepairAudit(tx, ctx, { action: REPAIR_RUN_END, entityType: REPAIR_RUN_ENTITY, entityId: ctx.runId, after: { status, rows } });
  return applied;
}

/** Ends the run in its own transaction; `outcomes` are the rows this process handled. */
export async function endRun(ctx: RepairRunContext, status: Exclude<RunStatus, 'interrupted'>, outcomes: readonly RowOutcome[]): Promise<void> {
  await ctx.transaction((tx) => writeRunEnd(tx, ctx, status, outcomes));
}
