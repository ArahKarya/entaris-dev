// The one command line of the step-11 repair scripts (plan step 11 §2.2). Dry run by default.

import type { ApprovedRow, RowMatch } from '../../../services/repair/repairApproval';
import type { RepairRunContext, RepairStep, RowOutcome } from '../../../services/repair/repairBatch';
import type { EffectiveLine } from '../../../services/repair/repairManifest';
import type { RepairPlan, RepairPlanRow, Tx } from '../../../services/repair/repairPlan';

export interface RepairArgs {
  mode: 'dry-run' | 'apply' | 'undo';
  out: string | null;
  decisions: string | null;
  approvedPlan: string | null;
  approvedHash: string | null;
  approvedBy: string | null;
  approvalRef: string | null;
  operatorUser: string | null;
  undoRunId: string | null;
  resumeRunId: string | null;
  batchSize: number;
  timeoutMs: number;
  allowActiveSessions: boolean;
  /** Values of the script's own flags (RepairScript.flags), by name without '--'. */
  options: Record<string, string>;
}

export interface PlanInput {
  now: Date;
  options: Readonly<Record<string, string>>;
}

export interface RepairScript {
  /** File name without extension; segments of a sourceKey, so [a-z0-9-] only. */
  name: string;
  /** Raise when the plan or the apply changes meaning: older manifests are then refused. */
  version: number;
  /** Value flags of this script only, e.g. ['phase']. */
  flags?: readonly string[];
  plan(tx: Tx, input: PlanInput): Promise<RepairPlanRow[]>;
  /** Journal lines the row would post under its decision, for the effective CSV. */
  preview?(tx: Tx, item: ApprovedRow, input: PlanInput): Promise<EffectiveLine[]>;
  step: RepairStep;
}

/** Audit of a run (repairAudit.ts and repairUndo.ts, PR-11.F1b). Without it the CLI refuses --apply and --undo. */
export interface RepairRunAudit {
  /** Own transaction, before the first batch. */
  startRun(ctx: RepairRunContext, plan: RepairPlan, matches: readonly RowMatch[]): Promise<void>;
  endRun(ctx: RepairRunContext, status: 'completed' | 'failed', outcomes: readonly RowOutcome[]): Promise<void>;
}

export interface RepairCliDeps {
  audit?: RepairRunAudit;
  now?: () => Date;
  log?: (line: string) => void;
}

export declare function parseRepairArgs(argv: readonly string[], flags?: readonly string[]): RepairArgs;
/** Exit code: 0 done, 1 done with rows left for review or skipped, 2 error, 3 every approved row changed since the plan. */
export declare function runRepairCli(script: RepairScript, argv: readonly string[], deps?: RepairCliDeps): Promise<number>;
