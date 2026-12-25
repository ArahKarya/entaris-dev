// Active ledger rows of Cancelled and Draft journals (E2-R3, E2-R14; plan step 11, PR-11.L1). Dry run by
// default. It cancels the ledger rows and posts nothing. One line per journal in the CSV:
//   repair             the document is cancelled or gone, or there is none: --apply cancels the rows
//   review             see `cause` and `note`; 'cash-lines' and 'impact-worse' take the decision `apply`,
//                      'manual-draft' `void-ale`, all `skip` unless the accountant writes it, also when `impact`
//                      shows a wider difference: two errors of one party hide each other, and one has to go first.
//                      `opposite_rows` names the other one, `if_skip` and `if_apply` what each choice leaves. Once
//                      the other one is repaired, run this script again: the row is a 'repair' then
//   closed-year        a journal or ledger row in a closed year: the reversal of today is in <out>.corrections.csv.
//                      The proposals assume that every 'repair' row is written and no decided one is: take the
//                      file of a dry run made after the apply
//   period-locked      on or before the period lock date: move the lock back first
//   handled-elsewhere  legacy STT cancel: e1-stt-cancel-model
// A run that wrote one of two opposite rows and stopped names the difference it opened (WIDER DIFFERENCE left by this
// run). --resume goes on with the other one as approved, unless something else moved the difference since.
// An 'impact-worse' row of a closed year or a locked period takes no decision: `note` says what has to come first.
// A dry run with decisions is refused while they make another approved row widen a difference: skip that row.
// Runbook stage R2, after e1-stt-cancel-model and e2-orphan-ale-repair and before e11-ale-resync, and again in
// R6 after e11-overpayment-to-deposit while a skipped 'impact-worse' row is left. Run
// e1-journal-source-backfill first: a journal without a source type is 'source-unknown' here.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-ale-stale-void.js --out <a>.csv
//   node dist/scripts/repair/e11-ale-stale-void.js --decisions <decisions>.csv --out <b>.csv
//   node dist/scripts/repair/e11-ale-stale-void.js --apply --approved-plan <b>.manifest.json --approved-hash <12 characters> \
//     [--decisions <decisions>.csv] --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e11-ale-stale-void.js --undo <runId> --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username>

import type { AleMismatchScope } from '../../services/ledger/aleSyncCheck';
import {
  ALE_STALE_VOID_SCRIPT, aleStaleVoidStep, impactAleStaleVoid, planAleStaleVoid, previewAleStaleVoid, reactivateAle,
} from '../../services/repair/aleStaleVoid';
import { withOppositeErrors } from '../../services/repair/oppositeErrors';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over the whole book; tests limit it to their journals and set the clock. */
export function aleStaleVoidScript({ scope, clock }: { scope?: AleMismatchScope; clock?: () => Date } = {}): RepairScript {
  return {
    name: ALE_STALE_VOID_SCRIPT,
    version: 2,
    plan: async (tx, { now, approved }) => withOppositeErrors(tx, ALE_STALE_VOID_SCRIPT, await planAleStaleVoid(tx, now, scope, approved), now),
    preview: previewAleStaleVoid,
    impactTogether: (tx, items, { now }) => impactAleStaleVoid(tx, items, now),
    step: aleStaleVoidStep(clock),
    undo: { 'reactivate-ale': reactivateAle },
  };
}

if (require.main === module) void repairMain(aleStaleVoidScript());
