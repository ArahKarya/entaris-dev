// Journals booked to another fiscal year than the one holding their date (E2-R5; plan step 11, PR-11.L3).
// Dry run by default. It changes the stored year of the journal and of its ledger rows; dates, amounts
// and stored balances stay. One line per journal in the CSV:
//   repair             both years are open: --apply moves the journal to the year of its date
//                      (`profit_effect`: what leaves the one year for the other). Half of an old goods
//                      receipt cancel (cause legacy-stt-pair, class C of e1-stt-cancel-model) takes the
//                      decision `apply`, `skip` unless the accountant writes it
//   review             a ledger row in a third year or dated in another one, rows that do not balance, or a
//                      document that is also booked by ledger rows of its own: see `note` for the way out
//   closed-year        one of the years is closed, never written. Cause post-close-misbooked: dated in an open
//                      year but written into a closed one after its close; <out>.corrections.csv proposes its income
//                      and expense in the running year against Retained Earnings, with status `review`: the profit
//                      and loss by date has the journal already, so the accountant decides first
//   period-locked      on or before the period lock date: move the lock back first
//   no-fiscal-year     no fiscal year covers the date: create it first
//   handled-elsewhere  ledger rows whose journal is gone: e2-orphan-ale-repair
// Runbook stage R3, after e11-ale-stale-void and e11-ale-resync. Afterwards run again, for the journals
// that waited for their year: e11-ale-resync, and e1-stt-cancel-model when a goods receipt pair was moved.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-fiscal-year-retag.js --out <a>.csv
//   node dist/scripts/repair/e11-fiscal-year-retag.js --decisions <decisions>.csv --out <b>.csv
//   node dist/scripts/repair/e11-fiscal-year-retag.js --apply --approved-plan <b>.manifest.json --approved-hash <12 characters> \
//     [--decisions <decisions>.csv] --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e11-fiscal-year-retag.js --undo <runId> --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username>

import {
  FISCAL_YEAR_RETAG_SCRIPT, fiscalYearRetagStep, planFiscalYearRetag, previewFiscalYearRetag, restoreFiscalYear,
} from '../../services/repair/fiscalYearRetag';
import type { RetagScope } from '../../services/repair/fiscalYearRetagFacts';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over the whole book; tests limit it to their journals. */
export function fiscalYearRetagScript(scope?: RetagScope): RepairScript {
  return {
    name: FISCAL_YEAR_RETAG_SCRIPT,
    version: 1,
    plan: (tx) => planFiscalYearRetag(tx, scope),
    preview: previewFiscalYearRetag,
    step: fiscalYearRetagStep(),
    undo: { 'restore-columns': restoreFiscalYear },
  };
}

if (require.main === module) void repairMain(fiscalYearRetagScript());
