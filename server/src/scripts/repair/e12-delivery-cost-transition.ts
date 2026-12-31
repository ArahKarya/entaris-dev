// The cost of goods old Surat Jalan delivered, in the year they were delivered (step 12, numbers 13, 24, 26).
// Dry run by default. One line per note, Invoice or setting in the CSV; the default decision is apply:
//   repair   post-note-cost        a note whose cost was never posted, or the lines its Invoice left out and
//                                  e11-delivery-order-split accepted: one journal, on the last day of the
//                                  transition year for a note of that year, else on the delivery day; against
//                                  retained earnings once the year of the delivery can no longer be corrected
//            restate-invoice-cost  an Invoice that posted the cost of a note of an earlier year: JV-COGS-<invoice>
//                                  is voided and each note posts its own; the Invoice itself does not change
//            set-accrual-start     the first month whose unbilled notes are accrued, when none is set
//   review   no decision, see `note`: a year to reopen or unlock first, an Invoice that cannot be restated, and lists
//            for the owner (notes to cancel, a Customer's goods on an own item, a first accrued month set by hand)
// The transition year is the last one that is over, or in its last month, on the day of the first run; later runs
// keep it (every row shows it in `transition_year`). A delivery_accrual_from set before the run is listed.
// Amounts e11-inventory-value-correction changes later are not followed: run it before.
// An apply is refused while e11-cogs-queue-legacy, e11-cancelled-pi-revisions or e11-delivery-order-split still
// has rows without a decision. Runbook stage R5, after those and before e11-inventory-gl-align. The last month
// of the transition year and the months since must not be locked. --undo is refused once one of the notes was
// billed, returned, closed or cancelled since, or a month was accrued.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e12-delivery-cost-transition.js --out <a>.csv
//   node dist/scripts/repair/e12-delivery-cost-transition.js --decisions <decisions>.csv --out <b>.csv --request-approval --operator-user <username>
//   node dist/scripts/repair/e12-delivery-cost-transition.js --apply --approved-plan <b>.manifest.json --approval <id> \
//     --decisions <decisions>.csv --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e12-delivery-cost-transition.js --undo <runId> --approval <id> --operator-user <username>

import { DELIVERY_COST_TRANSITION_SCRIPT, planDeliveryCostTransition, transitionPrerequisites, type TransitionScope } from '../../services/repair/deliveryCostTransition';
import { deliveryCostTransitionStep, previewTransition, transitionUndo } from '../../services/repair/deliveryCostTransitionApply';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over the whole book; tests limit it to their documents. */
export function deliveryCostTransitionScript(scope: TransitionScope = {}): RepairScript {
  return {
    name: DELIVERY_COST_TRANSITION_SCRIPT,
    version: 1,
    plan: (tx, { now }) => planDeliveryCostTransition(tx, now, scope),
    blockers: (tx, { now }) => transitionPrerequisites(tx, now, scope),
    preview: previewTransition,
    step: deliveryCostTransitionStep(),
    undo: transitionUndo,
  };
}

if (require.main === module) void repairMain(deliveryCostTransitionScript());
