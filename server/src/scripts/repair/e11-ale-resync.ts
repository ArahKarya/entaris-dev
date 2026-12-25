// Submitted journals without active ledger rows, or with ledger rows that differ from the journal lines
// (E2-R3, E2-R14; plan step 11, PR-11.L2). Dry run by default. It cancels the active ledger rows of the
// journal and writes those of its lines; it posts nothing. One line per journal in the CSV, `amount` as
// the check 'ALE vs JournalItem Sync' measures it (debit and credit differences added up):
//   repair             the document is in force, or there is none: --apply rebuilds the ledger rows
//   review             see `cause` and `note`; 'cash-lines' and 'impact-worse' take the decision `apply` (`skip`
//                      unless the accountant writes it), also when `impact` shows a wider difference: two errors
//                      of one party hide each other, and one has to go first. `opposite_rows` names the other
//                      one, `if_skip` and `if_apply` what each choice leaves. Once the other one is repaired, run
//                      this script again: the row is a 'repair' then
//   closed-year        a journal or ledger row in a closed year: the correction of today is in <out>.corrections.csv.
//                      The proposals assume that every 'repair' row is written and no decided one is: take the
//                      file of a dry run made after the apply
//   period-locked      on or before the period lock date: move the lock back first
//   handled-elsewhere  the fiscal year of the journal is not that of its date: e11-fiscal-year-retag, then this again
// A run that wrote one of two opposite rows and stopped names the difference it opened (WIDER DIFFERENCE left by this
// run). --resume goes on with the other one as approved, unless something else moved the difference since.
// An 'impact-worse' row of a closed year or a locked period takes no decision: `note` says what has to come first.
// A dry run with decisions is refused while they make another approved row widen a difference: skip that row.
// Runbook stage R2, after e11-ale-stale-void, again in R3 after e11-fiscal-year-retag, and in R6 after
// e11-overpayment-to-deposit while a skipped 'impact-worse' row is left. Run
// e1-journal-source-backfill first: a journal without a source type is 'source-unknown' here.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-ale-resync.js --out <a>.csv
//   node dist/scripts/repair/e11-ale-resync.js --decisions <decisions>.csv --out <b>.csv
//   node dist/scripts/repair/e11-ale-resync.js --apply --approved-plan <b>.manifest.json --approved-hash <12 characters> \
//     [--decisions <decisions>.csv] --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e11-ale-resync.js --undo <runId> --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username>

import type { AleMismatchScope } from '../../services/ledger/aleSyncCheck';
import { ALE_RESYNC_SCRIPT, aleResyncStep, cancelAle, impactAleResync, planAleResync, previewAleResync } from '../../services/repair/aleResync';
import { withOppositeErrors } from '../../services/repair/oppositeErrors';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over the whole book; tests limit it to their journals and set the clock. */
export function aleResyncScript({ scope, clock }: { scope?: AleMismatchScope; clock?: () => Date } = {}): RepairScript {
  return {
    name: ALE_RESYNC_SCRIPT,
    version: 2,
    plan: async (tx, { now, approved }) => withOppositeErrors(tx, ALE_RESYNC_SCRIPT, await planAleResync(tx, now, scope, approved), now),
    preview: previewAleResync,
    impactTogether: (tx, items, { now }) => impactAleResync(tx, items, now),
    step: aleResyncStep(clock),
    undo: { 'cancel-ale': cancelAle },
  };
}

if (require.main === module) void repairMain(aleResyncScript());
