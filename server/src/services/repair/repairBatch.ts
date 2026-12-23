// Runs the approved rows of a repair in short transactions (plan step 11 §2.2, §2.5).

import type { ApprovedRow } from './repairApproval';
import type { Tx } from './repairPlan';

/** The session lock that keeps a second run of the same script out. */
export interface RunLock {
  /** Throws when the connection holding the lock is gone. */
  assertHeld(): Promise<void>;
  release(): Promise<void>;
}

export interface RepairRunContext {
  script: string;
  version: number;
  runId: string;
  planHash: string;
  approvalHash: string;
  approvedBy: string;
  approvalRef: string;
  /** User id of --operator-user. */
  operatorId: string;
  /** application_name of this run's own connections (assertWriteFreeze). */
  applicationName: string;
  allowActiveSessions: boolean;
  batchSize: number;
  /** Start of the run; every date the run writes derives from it. */
  now: Date;
  lock: RunLock;
  /** One batch transaction: runBatchTx, or the rolled-back transaction of a test. */
  transaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
}

/** Journals a step touched or created, for the ledger postcondition. */
export interface StepResult {
  journalIds?: readonly string[];
}

export interface RepairStep {
  /** True when the step touches journals or ledger rows: the ledger postcondition runs on them. */
  ledger: boolean;
  /** Takes the row locks of the batch in the order of stockLocks.ts; no writes. */
  lock(tx: Tx, items: readonly ApprovedRow[]): Promise<void>;
  /** key -> fingerprint read again after the locks; a missing key is a row that is gone. */
  current(tx: Tx, items: readonly ApprovedRow[]): Promise<ReadonlyMap<string, string>>;
  /** Existing journals the row touches (their causes are compared before and after). */
  journalIds?(item: ApprovedRow): readonly string[];
  apply(tx: Tx, item: ApprovedRow, ctx: RepairRunContext): Promise<StepResult | void>;
  /** Once per batch after its rows, e.g. stored balances by delta. Throw to roll the batch back. */
  finish?(tx: Tx, applied: readonly ApprovedRow[], ctx: RepairRunContext): Promise<StepResult | void>;
}

export interface RowOutcome {
  key: string;
  status: 'applied' | 'changed-since-plan';
}

export declare function acquireRunLock(script: string): Promise<RunLock | null>;
export declare function assertWriteFreeze(tx: Tx, run: Pick<RepairRunContext, 'applicationName' | 'allowActiveSessions'>): Promise<void>;
export declare function runBatchTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
export declare function withRepairBatch(ctx: RepairRunContext, rows: readonly ApprovedRow[], step: RepairStep): Promise<RowOutcome[]>;
