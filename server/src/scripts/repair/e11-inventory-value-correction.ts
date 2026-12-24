// Corrects the stock value of single items whose average itself is wrong while the goods are still there
// (plan step 11 PR-11.I3, runbook R5 after e11-cogs-queue-legacy): production output valued above its cost
// (E6-R7), opening stock imported twice (E3-R18), old revaluing stock counts (E3-R12, only when the
// accountant asks). Each correction is one Revaluation row with its journal, so ledger minus value book
// does not move. Dry run by default; --apply needs the approval of the accountant and the owner.
//
//   node dist/scripts/repair/e11-inventory-value-correction.js --suggest [--audit <e11-legacy-inventory-audit>.csv] --out <a>.csv
//     the accountant writes `apply`, `counter:<account>` or `skip` in the decision column (all forms:
//     services/repair/inventoryValueCorrection.ts); the manifest of this step approves nothing
//   node dist/scripts/repair/e11-inventory-value-correction.js --plan <a>.csv --out <b>.csv
//     the plan with its journals and the hash of the memo; --apply repeats --plan with the same file. With
//     skipped lines the hash comes from a second dry run: the same command with --decisions <b>.csv

import { planValueCorrections, previewValueCorrection, valueCorrectionStep, valueCorrectionUndo, VALUE_CORRECTION_SCRIPT } from '../../services/repair/inventoryValueCorrection';
import { suggestValueCorrections, type ValueFindingScope } from '../../services/repair/inventoryValueFindings';
import { repairMain, type RepairScript } from './lib/repairCli';

/** `scope` limits the suggestions to the items of a test; the command line covers the whole book. */
export const inventoryValueCorrectionScript = (scope: ValueFindingScope = {}): RepairScript => ({
  name: VALUE_CORRECTION_SCRIPT, version: 1, flags: ['plan', 'audit'], switches: ['suggest'],
  plan: async (tx, { now, options: { suggest, plan, audit } }) => {
    if (Boolean(suggest) === Boolean(plan)) throw new Error('Use either --suggest or --plan <csv>.');
    if (plan && audit) throw new Error('--audit only goes with --suggest.');
    return plan ? planValueCorrections(tx, plan, now, scope) : suggestValueCorrections(tx, VALUE_CORRECTION_SCRIPT, audit ?? null, scope);
  },
  preview: previewValueCorrection, step: valueCorrectionStep, undo: valueCorrectionUndo,
});

if (require.main === module) void repairMain(inventoryValueCorrectionScript());
