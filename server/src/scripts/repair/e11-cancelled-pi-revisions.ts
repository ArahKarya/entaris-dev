// Price revision journals still active on a cancelled purchase invoice (E5-R13; plan step 11, PR-11.S4).
// Dry run by default. One line per journal in the CSV, with what is still in stock of its amount, what was
// sold, and what was used without a sale; the first decision listed is the default:
//   irreversible   void-split | void-only, and no default: a blank line leaves the journal alone. void-split voids
//                  it, takes the part in stock off the item value and puts the part sold back against COGS.
//                  void-only voids it and nothing else: choose it when the item average never held the amount.
//                  Alone where the parts cannot be told (items-unclear, not-in-average, goods-cancelled, goods-returned),
//                  or where e11-cogs-queue-legacy took a part to COGS (queue-settled): undo that run first; `items` has
//                  the part still in stock for the case that its undo is refused
//                  Cause used-elsewhere: void-split:<account number>, the account for the part used without a sale
//   closed-year    correct-today: the journal stays, journals of today take the amount off the payable, against
//                  stock (with its value) and Retained Earnings. No default (the list starts with '|') for
//                  used-elsewhere and for journals that are too much together
//   cause party-worse  irreversible or closed-year as above, with `skip` listed first: the row would take the payable
//                      further from its subledger, because an opposite error of the Supplier hides it.
//                      `opposite_rows` names that one, `if_skip` and `if_apply` what the choices leave of the
//                      difference, `undo` whether they can be taken back. Repair both, in either order
//   review, period-locked, no-fiscal-year, and closed-year causes with a way out in `note`: skip, without a default
// Every journal is judged on its own; decisions that are too much together stop the dry run with --decisions.
// 'skip' is always accepted; it and void-only are recorded for e11-inventory-gl-align, a blank line is not.
// A run that wrote one of two opposite rows and stopped names the difference it opened (WIDER DIFFERENCE left by this
// run). --resume goes on with the other one as approved, unless something else moved the difference since.
// A void cannot be undone, so a run with one needs the application stopped. correct-today can be undone.
// Runbook stage R5, after e11-inventory-value-correction, before e11-delivery-order-split, and again in R6 after
// e11-overpayment-to-deposit while a skipped 'party-worse' row is left.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-cancelled-pi-revisions.js --out <a>.csv
//   node dist/scripts/repair/e11-cancelled-pi-revisions.js --decisions <decisions>.csv --out <b>.csv
//   node dist/scripts/repair/e11-cancelled-pi-revisions.js --apply --approved-plan <b>.manifest.json --approved-hash <12 characters> \
//     --decisions <decisions>.csv --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e11-cancelled-pi-revisions.js --undo <runId> --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username>

import { CANCELLED_PI_REVISIONS_SCRIPT, type RevisionScope } from '../../services/repair/cancelledPiRevisionFacts';
import { cancelledPiRevisionRepair } from '../../services/repair/cancelledPiRevisions';
import { withOppositeErrors } from '../../services/repair/oppositeErrors';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over the whole book; tests limit it to their journals. */
export function cancelledPiRevisionsScript(scope: RevisionScope = {}): RepairScript {
  const repair = cancelledPiRevisionRepair(scope);
  return {
    name: CANCELLED_PI_REVISIONS_SCRIPT, version: 2, ...repair,
    plan: async (tx, { now, approved }) => withOppositeErrors(tx, CANCELLED_PI_REVISIONS_SCRIPT, await repair.plan(tx, { now, approved }), now),
  };
}

if (require.main === module) void repairMain(cancelledPiRevisionsScript());
