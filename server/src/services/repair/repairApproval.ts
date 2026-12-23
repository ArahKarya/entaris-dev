// Approval of a repair (plan step 11 §2.2, question #1): the accountant's memo names the first 12
// characters of approvalHash, which covers the plan and every decision. The apply recomputes it.

import type { Prisma } from '@prisma/client';
import type { InstanceIdentity, RepairManifest } from './repairManifest';
import type { RepairPlan, RepairPlanRow } from './repairPlan';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** Audit rows of a run (written by repairAudit.ts, PR-11.F1b): entityType, and entityId = run id. */
export const REPAIR_RUN_ENTITY = 'RepairRun';
export const REPAIR_RUN = 'REPAIR_RUN';
export const REPAIR_RUN_END = 'REPAIR_RUN_END';
export const REPAIR_UNDO = 'REPAIR_UNDO';

export const APPROVED_HASH_LENGTH = 12;

/** One decided line of the decisions CSV: `decision` as in RepairPlanRow.choices, 'apply' or 'skip'. */
export interface RepairDecision {
  key: string;
  decision: string;
  /** Optional column `counter`: another counter account for the row. */
  counter: string;
}

/** A row that may be written, with the decision in force. */
export interface ApprovedRow {
  row: RepairPlanRow;
  decision: string;
  counter: string;
}

export type RowStatus = 'apply' | 'changed-since-plan' | 'not-in-plan' | 'skipped-by-decision';

export interface RowMatch {
  key: string;
  status: RowStatus;
  /** Null when the planned row is gone. */
  row: RepairPlanRow | null;
  decision: string;
  counter: string;
}

/** A run found under an approvalHash. `ended`: it has an end or undo row, so it cannot be resumed. */
export interface ApprovedRun {
  runId: string;
  script: string | null;
  ended: boolean;
}

export declare function parseDecisionsCsv(text: string): RepairDecision[];
export declare function approvalHashOf(planHash: string, decisions: readonly RepairDecision[]): string;
export declare function decisionProblems(plan: RepairPlan, decisions: readonly RepairDecision[]): string[];
export declare function approvalProblems(manifest: RepairManifest, run: {
  script: string; version: number; instance: InstanceIdentity; options: Record<string, string>;
  decisions: readonly RepairDecision[]; approvedHash: string; now: Date;
}): string[];
export declare function matchApproval(plan: RepairPlan, manifest: Pick<RepairManifest, 'rows'>, decisions: readonly RepairDecision[]): RowMatch[];
export declare function findApprovedRuns(db: Db, approvalHash: string): Promise<ApprovedRun[]>;
export declare function reuseProblem(runs: readonly ApprovedRun[], resumeRunId: string | null): string | null;
