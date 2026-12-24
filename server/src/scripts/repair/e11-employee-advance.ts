// Employee advances against the ledger for old data (plan step 11 PR-11.A3, runbook R8 after
// e11-guarantee-register; E8-R11): cash book advances and returns without an employee, paid advance requests
// without a settlement status, and a balance on the advance account that nobody is named for. Dry run by
// default; --apply needs the approval of the accountant and the owner.
//
//   node dist/scripts/repair/e11-employee-advance.js --out <a>.csv
//     the accountant adds the column employee to <a>.csv, with a username per cash book row and an OPENING line
//     per employee who owes part of the unnamed balance (services/repair/employeeAdvanceAnswers.ts), and fills in
//     the column decision: link-closing:<journal number> or open for a request, apply or counter:<account> for
//     what is left of an account (REST-<account>, and REST-<account>-closed for the part of a closed year)
//   node dist/scripts/repair/e11-employee-advance.js --answers <a>.csv --decisions <a>.csv --out <b>.csv
//     the plan with its journals and the hash of the memo; --apply repeats --answers and --decisions
//
// Only what is left of an account posts a journal. Decide the requests first: the rest of an account is offered
// once none of its requests waits for a decision, in the next dry run after they were linked, opened or skipped.

import { readFileSync } from 'node:fs';
import { EMPLOYEE_ADVANCE_SCRIPT, planEmployeeAdvance, type AdvanceRepairScope } from '../../services/repair/employeeAdvance';
import { NO_ADVANCE_ANSWERS, OPENING_LINE, parseAdvanceAnswers, type AdvanceAnswers } from '../../services/repair/employeeAdvanceAnswers';
import { employeeAdvanceImpacts, employeeAdvanceStep, employeeAdvanceUndo, previewEmployeeAdvanceRow } from '../../services/repair/employeeAdvanceApply';
import { repairMain, type PlanInput, type RepairScript } from './lib/repairCli';

const answersOf = ({ options: { answers } }: PlanInput): AdvanceAnswers => (answers ? parseAdvanceAnswers(readFileSync(answers, 'utf8')) : NO_ADVANCE_ANSWERS);

/** `scope` limits the plan to the documents and accounts of a test; the command line covers the whole register. */
export const employeeAdvanceScript = (scope: AdvanceRepairScope = {}): RepairScript => ({
  name: EMPLOYEE_ADVANCE_SCRIPT, version: 1, flags: ['answers'], ownLines: { flag: 'answers', keys: [OPENING_LINE] },
  plan: (tx, input) => planEmployeeAdvance(tx, answersOf(input), input.now, scope),
  preview: previewEmployeeAdvanceRow, impactTogether: (tx, items, input) => employeeAdvanceImpacts(tx, items, { now: input.now, scope, answers: answersOf(input) }), step: employeeAdvanceStep(scope), undo: employeeAdvanceUndo,
});

if (require.main === module) void repairMain(employeeAdvanceScript());
