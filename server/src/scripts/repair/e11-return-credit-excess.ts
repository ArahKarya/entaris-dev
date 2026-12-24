// Return credit above the money received on the invoice (E4-R5; plan step 11, PR-11.S2). Dry run by default.
// One line per sales return in the CSV, with the excess in `amount` and the accounts its journal credited:
//   repair   the excess is applied to the invoice of the return, dated the day of the run: the Uang Muka and
//            the receivable of the Customer both go down by it. Default apply; 'skip' leaves the return alone
//   review   nothing is written; `cause` and `note` say why and what to do (the journal credited the receivable,
//            the credit was used, the invoice is settled or cancelled, the balances look corrected already)
// A return of a closed year is repaired too: only a journal of today is written, on balance sheet accounts.
// Runbook stage R6, before e11-overpayment-to-deposit.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-return-credit-excess.js --out <a>.csv
//   node dist/scripts/repair/e11-return-credit-excess.js --decisions <decisions>.csv --out <b>.csv     (only to skip a line)
//   node dist/scripts/repair/e11-return-credit-excess.js --apply --approved-plan <a or b>.manifest.json --approved-hash <12 characters> \
//     [--decisions <decisions>.csv] --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e11-return-credit-excess.js --undo <runId> --approved-by "<accountant>" --approval-ref "<memo>" --operator-user <username>

import { RETURN_CREDIT_EXCESS_SCRIPT, returnCreditExcessRepair, type ReturnCreditScope } from '../../services/repair/returnCreditExcess';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over the whole book; tests limit it to their invoices. */
export function returnCreditExcessScript(scope: ReturnCreditScope = {}): RepairScript {
  return { name: RETURN_CREDIT_EXCESS_SCRIPT, version: 1, ...returnCreditExcessRepair(scope) };
}

if (require.main === module) void repairMain(returnCreditExcessScript());
