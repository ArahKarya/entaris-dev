// Purchase Invoices the v5 upgrade held because their journal does not match their STT or price revision
// (purchase_upgrade_holds). Dry run by default. One line per held Invoice and
// column; no default decision: the accountant chooses per row (see services/repair/purchaseUpgradeHolds.ts):
//   PI-<id>-LANDED   spread-current | zero | shares:<a>;<b>;...   landed_share of the item lines
//   PI-<id>-ACCRUAL  posted | stt | invoice                       accrual_reversed of the STT lines
// Columns only: no journal, stock or balance changes. Until a row is applied its Invoice cannot be revised, cancelled
// or returned, its month cannot be locked and its year not closed. Runbook stage R5, first.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e12-purchase-upgrade-holds.js --out <a>.csv
//   node dist/scripts/repair/e12-purchase-upgrade-holds.js --decisions <decisions>.csv --out <b>.csv --request-approval --operator-user <username>
//   node dist/scripts/repair/e12-purchase-upgrade-holds.js --apply --approved-plan <b>.manifest.json --approval <id> \
//     --decisions <decisions>.csv --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e12-purchase-upgrade-holds.js --undo <runId> --approval <id> --operator-user <username>

import { UPGRADE_HOLD_SCRIPT, planPurchaseUpgradeHolds, purchaseUpgradeHoldsStep, purchaseUpgradeHoldsUndo } from '../../services/repair/purchaseUpgradeHolds';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over every held Invoice; tests limit it to their own. */
export function purchaseUpgradeHoldsScript(scope: { invoiceIds?: readonly string[] } = {}): RepairScript {
  return {
    name: UPGRADE_HOLD_SCRIPT,
    version: 1,
    plan: (tx) => planPurchaseUpgradeHolds(tx, scope),
    step: purchaseUpgradeHoldsStep(),
    undo: purchaseUpgradeHoldsUndo,
  };
}

if (require.main === module) void repairMain(purchaseUpgradeHoldsScript());
