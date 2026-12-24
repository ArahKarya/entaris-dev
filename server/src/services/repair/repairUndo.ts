// Takes a repair run back (plan step 11 §2.2, question #14, PR-11.F1b). This file only dispatches: the
// handlers that know how to restore a row come from the script that changed it, so a handler that writes
// ledger rows sits next to its script and counts in the ledger writers' allowlist there.
//
// The undo is one transaction. A run half taken back would no longer be the run its decisions describe,
// so one changed row or closed period refuses it whole. Rows without an undo (voids) stay as they are;
// they are named in REPAIR_UNDO.left and keep their decision.

import type { PeriodRef } from '../../utils/periodGuard';
import { REPAIR_RUN, REPAIR_RUN_END, REPAIR_RUN_ENTITY, REPAIR_UNDO } from './repairApproval';
import { loadRun, loadRunItems, writeRunEnd, type RepairItemRecord, type RunRecord, type UndoKind } from './repairAudit';
import { toJson, writeRepairAudit, type AuditContext } from './repairAuditRow';
import { runLimitedTx, type RunLock, type RepairRunContext } from './repairBatch';
import { assertRepairPeriodsOpen, canonicalJson, type Tx } from './repairPlan';

/** How a script takes back the changes it recorded under one undo kind. */
export interface UndoHandler {
  /**
   * Dates and stored fiscal years the undo touches, the ledger rows it reactivates included; [] when it
   * touches no dated document. A closed or locked one refuses the undo.
   */
  periods(tx: Tx, item: RepairItemRecord): Promise<readonly PeriodRef[]>;
  /**
   * Row locks of all items of this kind. Handlers lock in the order they are listed: follow stockLocks.ts.
   * `all` are the items of every kind, for kinds that share a lock step.
   */
  lock?(tx: Tx, items: readonly RepairItemRecord[], all: readonly RepairItemRecord[]): Promise<void>;
  /** The facts of `item.after` as they are now, in the same shape; null when the row is gone. */
  current(tx: Tx, item: RepairItemRecord): Promise<unknown>;
  undo(tx: Tx, item: RepairItemRecord, ctx: UndoContext): Promise<void>;
  /** What the run changed and `undo` leaves so on purpose, for the operator; null when nothing. Asked after `undo`. */
  kept?(tx: Tx, item: RepairItemRecord): Promise<string | null>;
}

export type UndoHandlers = Partial<Record<UndoKind, UndoHandler>>;

/** The undone run, with the approver and the operator of the undo. */
export interface UndoContext extends AuditContext {
  now: Date;
}

export interface UndoRequest extends Pick<RepairRunContext, 'script' | 'approvedBy' | 'approvalRef' | 'operatorId' | 'now' | 'transaction'> {
  /** Run lock of the script (acquireRunLock), so no run of it is active. */
  lock: RunLock;
  /** Scripts whose later run builds on this one (registry.ts undoBlockedBy). */
  blockedBy: readonly string[];
}

export interface UndoResult {
  undone: readonly RepairItemRecord[];
  /** Rows that stay repaired because their change cannot be taken back. */
  left: readonly string[];
  /** UndoHandler.kept of the rows taken back. */
  kept: readonly string[];
}

const refuse = (reason: string): never => { throw new Error(`Undo refused: ${reason}`); };
const refuseClose = (reason: string): never => { throw new Error(`Close refused: ${reason}`); };

/** A plan row is undone whole or not at all; a change outside a plan row stands for itself. */
const rowOf = (item: RepairItemRecord): string => item.rowKey ?? `${item.entityType} ${item.entityId}`;

const labels = (items: readonly RepairItemRecord[]): string => [...new Set(items.map(rowOf))].join(', ');

async function loadOwnRun(tx: Tx, runId: string, script: string, no: (reason: string) => never): Promise<RunRecord> {
  const run = await loadRun(tx, runId);
  if (!run) return no(`there is no run ${runId}`);
  return run.script === script ? run : no(`run ${runId} is of ${run.script}, not ${script}`);
}

/** The run with the approver and the operator of the request, for the audit rows that end it. */
function endingContext(run: RunRecord, { script, approvedBy, approvalRef, operatorId, now }: Omit<UndoRequest, 'blockedBy'>): UndoContext {
  return { script, runId: run.runId, planHash: run.planHash, approvalHash: run.approvalHash, approvedBy, approvalRef, operatorId, now };
}

function assertUndoable(run: RunRecord, request: UndoRequest): RunRecord {
  const { runId } = run;
  if (run.undone) return refuse(`run ${runId} was already undone`);
  if (run.approvalRef === request.approvalRef) return refuse(`${request.approvalRef} approved the run itself; the undo needs an approval of its own`);
  return run;
}

/**
 * Refuses while a run of `blockedBy` that did not end before this one began is in force. The lock of the
 * blocking script is taken as well, so such a run cannot start until the undo is through.
 */
async function assertNotBuiltUpon(tx: Tx, run: RunRecord, blockedBy: readonly string[]): Promise<void> {
  for (const script of [...blockedBy].sort()) {
    const [{ free }] = await tx.$queryRaw<{ free: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtextextended(${`repair:${script}`}, 0)) AS free`;
    if (!free) refuse(`a run of ${script} is active`);
    const later = await tx.$queryRaw<{ runId: string }[]>`
      SELECT r.entity_id AS "runId"
        FROM audit_trail r
        JOIN audit_trail own ON own.entity_type = ${REPAIR_RUN_ENTITY} AND own.entity_id = ${run.runId} AND own.action = ${REPAIR_RUN}
       WHERE r.entity_type = ${REPAIR_RUN_ENTITY} AND r.action = ${REPAIR_RUN} AND r.via_meta->>'script' = ${script}
         AND NOT EXISTS (SELECT 1 FROM audit_trail e
                          WHERE e.entity_type = ${REPAIR_RUN_ENTITY} AND e.entity_id = r.entity_id
                            AND (e.action = ${REPAIR_UNDO} OR (e.action = ${REPAIR_RUN_END} AND e.created_at < own.created_at)))
       ORDER BY r.created_at`;
    if (later.length > 0) refuse(`undo the later run of ${script} first: ${later.map((r) => r.runId).join(', ')}`);
  }
}

/** Splits the changes by plan row: a row with one change that cannot be taken back stays whole. */
function splitItems(items: readonly RepairItemRecord[]): { undoable: RepairItemRecord[]; left: string[] } {
  const left = [...new Set(items.filter((i) => i.undo === null).map(rowOf))];
  return { undoable: items.filter((i) => !left.includes(rowOf(i))), left };
}

async function undoItems(tx: Tx, items: readonly RepairItemRecord[], handlers: UndoHandlers, ctx: UndoContext): Promise<string[]> {
  const handlerOf = (item: RepairItemRecord): UndoHandler =>
    (item.undo && handlers[item.undo.kind]) ?? refuse(`${ctx.script} has no undo for "${item.undo?.kind}"`);
  const periods: PeriodRef[] = [];
  for (const item of items) periods.push(...(await handlerOf(item).periods(tx, item)));
  // Before the row locks: a year close holds its year first and the accounts after it.
  if (periods.length > 0) await assertRepairPeriodsOpen(tx, periods);
  for (const [kind, handler] of Object.entries(handlers)) {
    const own = items.filter((i) => i.undo?.kind === kind);
    if (own.length > 0) await handler.lock?.(tx, own, items);
  }
  const changed: RepairItemRecord[] = [];
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const entity = `${item.entityType} ${item.entityId}`;
    // After the first changed row nothing is written any more, so an older change of an entity cannot be compared.
    if (changed.length > 0 && seen.has(entity)) continue;
    seen.add(entity);
    const now = toJson(await handlerOf(item).current(tx, item));
    if (canonicalJson(now ?? null) !== canonicalJson(item.after ?? null)) changed.push(item);
    if (changed.length > 0) continue;
    await handlerOf(item).undo(tx, item, ctx);
    const stays = await handlerOf(item).kept?.(tx, item);
    if (stays) kept.push(`${rowOf(item)}: ${stays}`);
    await writeRepairAudit(tx, { ...ctx, rowKey: item.rowKey ?? undefined }, {
      action: `${item.action}-undo`, entityType: item.entityType, entityId: item.entityId, before: item.after, after: item.before, part: 'undo-item',
    });
  }
  if (changed.length > 0) refuse(`changed-since-repair: ${labels(changed)}`);
  return kept;
}

/**
 * Undoes a run, its last change first, and records REPAIR_UNDO in the same transaction. A run without an
 * end is closed as `interrupted` first, so it cannot be resumed afterwards. The approval of the run stays
 * used: repairing its rows again takes a new dry run and a new memo.
 */
export async function undoRun(runId: string, handlers: UndoHandlers, request: UndoRequest): Promise<UndoResult> {
  return runLimitedTx(request, async (tx) => {
    const run = assertUndoable(await loadOwnRun(tx, runId, request.script, refuse), request);
    await assertNotBuiltUpon(tx, run, request.blockedBy);
    const items = (await loadRunItems(tx, run)).reverse();
    const { undoable, left } = splitItems(items);
    if (items.length > 0 && undoable.length === 0) {
      refuse(`every change of run ${runId} is irreversible: ${left.join(', ')}${run.endedAt ? '' : '; the run has no end, end it with --close'}`);
    }
    // A change of RepairStep.finish may hold the share of a row that stays repaired.
    const shared = undoable.filter((i) => i.rowKey === null);
    if (left.length > 0 && shared.length > 0) refuse(`${labels(shared)} was changed for the whole batch, and ${left.join(', ')} cannot be taken back`);
    const ctx = endingContext(run, request);
    if (!run.endedAt) await writeRunEnd(tx, ctx, 'interrupted');
    const kept = await undoItems(tx, undoable, handlers, ctx);
    await writeRepairAudit(tx, ctx, {
      action: REPAIR_UNDO, entityType: REPAIR_RUN_ENTITY, entityId: runId, after: { items: undoable.length, left, ...(kept.length > 0 ? { kept } : {}) },
    });
    return { undone: undoable, left, kept };
  });
}

/**
 * Ends a run that stopped without an end and leaves its rows as they are: for a run that can be neither
 * resumed (its manifest expired) nor undone. It writes REPAIR_RUN_END only; from then on the decisions of
 * the committed rows count, and the run can still be undone. Returns the rows it had committed.
 */
export async function closeRun(runId: string, request: Omit<UndoRequest, 'blockedBy'>): Promise<number> {
  return runLimitedTx(request, async (tx) => {
    const run = await loadOwnRun(tx, runId, request.script, refuseClose);
    if (run.endedAt) refuseClose(`run ${runId} has already ended`);
    return writeRunEnd(tx, endingContext(run, request), 'interrupted');
  });
}
