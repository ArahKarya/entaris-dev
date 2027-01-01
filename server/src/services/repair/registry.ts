// The repair scripts of plan steps 11 and 12: where each runs in the data runbook (plan §8), what it locks, which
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

/** Posts the cost of old notes in the year of their delivery; the split and the settled queue cannot be undone beneath it. */
export const DELIVERY_COST_TRANSITION_SCRIPT = 'e12-delivery-cost-transition';

/**
 * One line per script, in runbook order. R6 orders 3 to 7 only while a row skipped as impact-worse or
 * party-worse is left: its opposite error is repaired by then (oppositeErrors.ts).
 */
export const REPAIR_REGISTRY: readonly RepairRegistryEntry[] = [
  {
    script: 'e11-ale-stale-void', runbook: [{ stage: 'R2', order: 3 }, { stage: 'R6', order: 3 }], lockSteps: [4],
    detection: ['ALE vs JournalItem Sync', 'e2-ledger-audit --section aleGroups'], decisionKey: 'JE-<journalId>', undo: 'full',
    undoBlockedBy: [INVENTORY_ALIGN_SCRIPT],
  },
  {
    script: 'e11-ale-resync', runbook: [{ stage: 'R2', order: 4 }, { stage: 'R3', order: 2 }, { stage: 'R6', order: 4 }], lockSteps: [4],
    detection: ['ALE vs JournalItem Sync', 'e2-ledger-audit --gate trigger'], decisionKey: 'JE-<journalId>', undo: 'full',
    undoBlockedBy: [INVENTORY_ALIGN_SCRIPT],
  },
  {
    // No step of stockLocks.ts: it locks fiscal years, journals and ledger rows, and no balance moves.
    script: 'e11-fiscal-year-retag', runbook: [{ stage: 'R3', order: 1 }], lockSteps: [],
    detection: ['ALE vs Fiscal Year', 'e2-ledger-audit --section aleGroups'], decisionKey: 'JE-<journalId>', undo: 'full', undoBlockedBy: [],
  },
  {
    // Columns only, no balance: the held Invoices of the upgrade (purchase_upgrade_holds) get the accountant's choice.
    script: 'e12-purchase-upgrade-holds', runbook: [{ stage: 'R5', order: 1 }], lockSteps: [], detection: ['purchase-upgrade-hold'],
    decisionKey: 'PI-<purchaseInvoiceId>-LANDED|PI-<purchaseInvoiceId>-ACCRUAL', undo: 'full', undoBlockedBy: [],
  },
  {
    // Columns only: owner-named items become a Customer's consignment item, their Rp 0 notes consignment returns.
    script: 'e12-consignment-conversion', runbook: [{ stage: 'R5', order: 2 }], lockSteps: [1, 2], detection: ['delivery-price-missing', 'do-cost-pending'],
    decisionKey: 'ITEM-<inventoryItemId>', undo: 'full', undoBlockedBy: [DELIVERY_COST_TRANSITION_SCRIPT],
  },
  {
    // Again after 11.I3 and 11.S4: ITEM- rows wait for the value corrections of 11.I3 and 11.S4, which change the average they settle at.
    script: 'e11-cogs-queue-legacy', runbook: [{ stage: 'R5', order: 3 }, { stage: 'R5', order: 6 }, { stage: 'R6', order: 6 }], lockSteps: [1, 2, 3, 4], detection: ['Legacy COGS Queue', 'Inventory vs GL'],
    // 11.I2 reads JV-: 'accept' on cause cancelled-jv-unbacked, and on cancelled-jv-shared with value_row 'no'.
    // The undo itself refuses an item 11.I3 corrected since; listing 11.I3 here would refuse it for every item.
    decisionKey: 'ITEM-<inventoryItemId>,JV-<journalId>', undo: 'partial', undoBlockedBy: [DELIVERY_COST_TRANSITION_SCRIPT, INVENTORY_ALIGN_SCRIPT],
  },
  {
    script: 'e11-inventory-value-correction', runbook: [{ stage: 'R5', order: 4 }], lockSteps: [2, 3, 4],
    detection: ['e6-output-above-cost', 'opening-stock-dupes', 'opname-revaluation', 'Inventory vs GL', 'Stock Value Invariant'],
    // Decided in its plan file, or under a key of the accountant's own; the value book and the ledger move
    // together, so 11.I2 does not build on it.
    decisionKey: 'OUT-<itemId>-<fiscalYearId>|OPEN-<movementId>|COUNT-<stockOpnameId>-<itemId>', undo: 'full', undoBlockedBy: [],
  },
  {
    script: 'e11-cancelled-pi-revisions', runbook: [{ stage: 'R5', order: 5 }, { stage: 'R6', order: 5 }], lockSteps: [1, 2, 3, 4],
    detection: ['e5-purchase-audit --section legacy-revisions', 'AP vs Subledger', 'Inventory vs GL'],
    // 11.I2 reads 'skip' and leaves what the journal holds on inventory out of its sweep. Only correct-today can be undone.
    decisionKey: 'JV-<journalId>', undo: 'partial', undoBlockedBy: [INVENTORY_ALIGN_SCRIPT],
  },
  {
    script: 'e11-delivery-order-split', runbook: [{ stage: 'R5', order: 7 }], lockSteps: [1, 3],
    detection: ['e8-sales-payment-audit --section delivery-billing', 'Inventory vs GL'],
    // The transition posts the cost of an 'accept'; its detail.lines are AcceptedLine[] (deliveryOrderSplit.ts).
    decisionKey: 'DO-<deliveryOrderId>', undo: 'full', undoBlockedBy: [DELIVERY_COST_TRANSITION_SCRIPT, INVENTORY_ALIGN_SCRIPT],
  },
  {
    script: DELIVERY_COST_TRANSITION_SCRIPT, runbook: [{ stage: 'R5', order: 8 }], lockSteps: [1, 3, 4], detection: ['Inventory vs GL'],
    // The align waits for a decision on every row; an undo refuses a note billed since by itself.
    decisionKey: 'DO-<deliveryOrderId>|INV-<salesInvoiceId>|ACCRUAL-FROM|TRANSITION-YEAR', undo: 'full', undoBlockedBy: [INVENTORY_ALIGN_SCRIPT],
  },
  {
    script: INVENTORY_ALIGN_SCRIPT, runbook: [{ stage: 'R5', order: 9 }, { stage: 'R6', order: 7 }], lockSteps: [2, 3, 4], detection: ['Inventory vs GL', 'e11-legacy-inventory-audit --section inventory-components'],
    decisionKey: '<accountId>-<cause>-<side>-<fiscalYearId>', undo: 'full', undoBlockedBy: [],
  },
  {
    // --phase party in R6a, --phase rest in R7 and R8.
    script: 'e11-correction-journals', runbook: [{ stage: 'R6a', order: 2 }, { stage: 'R7', order: 1 }, { stage: 'R8', order: 5 }], lockSteps: [1, 3, 4],
    detection: ['AR vs Subledger', 'AP vs Subledger', 'Customer Deposit vs Subledger', 'the source named in the finding column'],
    decisionKey: '<key-of-corrections.csv>', undo: 'full', undoBlockedBy: [],
  },
  {
    script: 'e11-return-credit-excess', runbook: [{ stage: 'R6', order: 1 }], lockSteps: [0, 1, 3, 4],
    detection: ['e8-sales-payment-audit --section return-credit', 'AR vs Subledger', 'Customer Deposit vs Subledger'],
    decisionKey: 'RN-<salesReturnId>', undo: 'full', undoBlockedBy: [],
  },
  {
    script: 'e11-overpayment-to-deposit', runbook: [{ stage: 'R6', order: 2 }], lockSteps: [0, 1, 3, 4],
    detection: ['e8-sales-payment-audit --section overpayment', 'AR vs Subledger', 'AP vs Subledger'],
    decisionKey: 'PAY-<paymentId>', undo: 'full', undoBlockedBy: [],
  },
  {
    // No row locks: a table lock per batch, SHARE UPDATE EXCLUSIVE, which does not stop posting.
    script: 'e11-sales-total-validate', runbook: [{ stage: 'R6b', order: 1 }], lockSteps: [], detection: ['Required Database Constraints', '8.0a sales-totals'],
    decisionKey: null, undo: 'none', undoBlockedBy: [],
  },
  {
    script: 'e11-fixed-asset-register', runbook: [{ stage: 'R8', order: 2 }], lockSteps: [3, 4],
    detection: ['Fixed Assets vs GL', 'Depreciation Journals', 'asset-gl', 'depreciation-orphans'],
    // A voided depreciation, and a catch-up that posts depreciation along, cannot be taken back.
    decisionKey: 'ASSET-<assetId>|DEP-<journalId>|GL-<accountId>', undo: 'partial', undoBlockedBy: [],
  },
  {
    script: 'e11-guarantee-register', runbook: [{ stage: 'R8', order: 3 }], lockSteps: [1, 3, 4],
    detection: ['Project Guarantees vs GL', 'guarantees'],
    decisionKey: 'GL-<accountId>', undo: 'full', undoBlockedBy: [],
  },
  {
    script: 'e11-employee-advance', runbook: [{ stage: 'R8', order: 4 }], lockSteps: [3, 4],
    detection: ['Employee Advances vs GL', 'advances'], decisionKey: 'PR-<paymentRequestId>|REST-<accountId>[-closed]', undo: 'full', undoBlockedBy: [],
  },
  {
    // The prune mode (--prune); the capture of the same file is older and not a run.
    script: 'e1-close-baseline', runbook: [{ stage: 'R9', order: 1 }], lockSteps: [], detection: ['Year-close checklist: items covered by the baseline'],
    decisionKey: '<check-id>/<item-key-url-encoded>', undo: 'full', undoBlockedBy: [],
  },
];

export function registryEntry(script: string, registry: readonly RepairRegistryEntry[] = REPAIR_REGISTRY): RepairRegistryEntry | null {
  return registry.find((e) => e.script === script) ?? null;
}
