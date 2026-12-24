// Correction journals from a corrections.csv the accountant reviewed (E1-R1, E4-R2, E4-R7, E4-R11, E5-R4,
// E7-R6, E7-R7, E7-R9; plan step 11, PR-11.G1). Dry run by default. The file is the <out>.corrections.csv of
// another repair script, or written by hand with the same columns; all lines of a `key` are one journal.
//   decision  blank or apply: post it; skip: leave the key out; counter:<account>: on the Retained Earnings line,
//             post it to this income or expense account of the closed year instead (question #17)
//   status    review: not posted, `finding` says why
//   kind      doc, or party-adjust for a journal the party subledger follows (question #20)
//   from      yes: takes off what the rows without a party, or a group or inactive account, still hold
//   date      blank for the day of the apply
// A file with an unbalanced or unclear journal is refused whole. One line per key in the CSV:
//   repair              --apply posts it
//   review              see `cause` and `note`; not posted, unless the row offers the choices skip|apply: the finding
//                       is corrected under another key (finding-corrected), kind doc would close a difference of the
//                       party (kind-doc), or the account may have lost its last zero (account-unclear). Such a key is
//                       posted only with `apply` in --decisions
//   handled-elsewhere   posted before, or of the other --phase
//   closed-year, period-locked, no-fiscal-year   the date of the journal is in no open period
// A key left out with skip, or one with choices, makes a second dry run necessary: give the CSV of the first one
// as --decisions, so that the run records it. That dry run is refused when a key it leaves out changes what
// becomes of a later one. The same --plan and --phase go with every command but --undo and --close.
// Runbook stages R6a (--phase party, before e11-return-credit-excess and e11-overpayment-to-deposit), R7 and
// R8 (--phase rest).
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-correction-journals.js --plan <corrections>.csv [--phase party|rest] --out <a>.csv
//   node dist/scripts/repair/e11-correction-journals.js --plan <corrections>.csv [--phase party|rest] --decisions <a>.csv --out <b>.csv
//   node dist/scripts/repair/e11-correction-journals.js --plan <corrections>.csv [--phase party|rest] --apply --approved-plan <b>.manifest.json \
//     --approved-hash <12 characters> [--decisions <a>.csv] --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e11-correction-journals.js --undo <runId> --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username>

import { readFileSync } from 'node:fs';
import { readCorrectionGroups } from '../../services/repair/correctionGroups';
import {
  CORRECTION_JOURNALS_SCRIPT, CORRECTION_PHASES, correctionJournalsStep, correctionJournalsUndo, impactCorrectionJournals, planCorrectionJournals, previewCorrectionJournal,
} from '../../services/repair/correctionJournals';
import { repairMain, type PlanInput, type RepairScript } from './lib/repairCli';

/** `read` is only for tests, which pass the text of the file themselves. */
export function correctionJournalsScript(read: (file: string) => string = (file) => readFileSync(file, 'utf8')): RepairScript {
  return {
    name: CORRECTION_JOURNALS_SCRIPT,
    version: 1,
    flags: ['plan', 'phase'],
    plan: async (tx, { now, options }: PlanInput) => {
      const phase = CORRECTION_PHASES.find((p) => p === options.phase) ?? null;
      if (!options.plan) throw new Error('Refused: --plan <corrections.csv> is missing');
      if (options.phase !== undefined && phase === null) throw new Error(`Refused: --phase is ${CORRECTION_PHASES.join(' or ')}`);
      return planCorrectionJournals(tx, readCorrectionGroups(read(options.plan)), { now, phase });
    },
    preview: previewCorrectionJournal,
    impactTogether: impactCorrectionJournals,
    step: correctionJournalsStep,
    undo: correctionJournalsUndo,
  };
}

if (require.main === module) void repairMain(correctionJournalsScript());
