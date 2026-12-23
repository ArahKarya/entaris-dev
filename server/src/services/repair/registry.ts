// The repair scripts of plan step 11: where each runs in the data runbook (plan §8), what it locks, which
// check shows its findings, and what others may rely on. The PR of a script adds its line; a script
// that is not listed can be dry-run but neither applied nor undone (repairCli.ts).

/** Data runbook stages in which a step-11 script writes, in runbook order. */
export const RUNBOOK_STAGES = ['R2', 'R3', 'R5', 'R6a', 'R6', 'R6b', 'R7', 'R8', 'R9'] as const;
export type RunbookStage = (typeof RUNBOOK_STAGES)[number];

export interface RepairRegistryEntry {
  /** RepairScript.name = file name in scripts/repair/ without extension. */
  script: string;
  /** Stages it runs in; `order` counts all scripts of the stage, the older ones included. */
  runbook: readonly { stage: RunbookStage; order: number }[];
  /** Steps of the lock order in services/inventory/stockLocks.ts the batches take, ascending. */
  lockSteps: readonly (0 | 1 | 2 | 3 | 4)[];
  /** Health check or audit section that is clean when the script is done. */
  detection: readonly string[];
  /** RepairPlanRow.key of the rows with a decision, e.g. 'DO-<deliveryOrderId>'; other scripts read decisions by it. */
  decisionKey: string | null;
  /** `partial`: some of its actions are irreversible. */
  undo: 'full' | 'partial' | 'none';
  /** Scripts whose later run builds on a run of this one, so that one has to be undone first. */
  undoBlockedBy: readonly string[];
}

/** Aligns the inventory ledger with what the earlier inventory repairs left; they cannot be undone beneath it. */
export const INVENTORY_ALIGN_SCRIPT = 'e11-inventory-gl-align';

/** One line per script, in runbook order. */
export const REPAIR_REGISTRY: readonly RepairRegistryEntry[] = [
  {
    // --phase party in R6a, --phase rest in R7 and R8.
    script: 'e11-correction-journals', runbook: [{ stage: 'R6a', order: 2 }, { stage: 'R7', order: 1 }, { stage: 'R8', order: 5 }], lockSteps: [1, 3, 4],
    detection: ['AR vs Subledger', 'AP vs Subledger', 'Customer Deposit vs Subledger', 'the source named in the finding column'],
    decisionKey: '<key-of-corrections.csv>', undo: 'full', undoBlockedBy: [],
  },
];

export function registryEntry(script: string, registry: readonly RepairRegistryEntry[] = REPAIR_REGISTRY): RepairRegistryEntry | null {
  return registry.find((e) => e.script === script) ?? null;
}
