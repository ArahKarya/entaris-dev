// Old overpayments become deposits (E4-R10; plan step 11, PR-11.S1). Dry run by default.
// One line per Receive or Pay with an unallocated rest, the oldest first per party. A party gets no more than
// its balances show (columns party_* in `detail`), so `amount` can be below `rest`:
//   repair             reclass (default): the amount becomes Uang Muka of the party, dated the day of the run
//                      leave: it stays in the receivable or payable and can be refunded from the payment
//                      move:<invoice number>=<amount>: that much goes to that open invoice of the same party; an
//                      allocation row of today, no journal. The dry run refuses more than the invoice has open or the
//                      row has, and the apply leaves the row alone when the invoice no longer takes the amount. What
//                      is not moved stays for the next run
//                      cause partyless-offset: leave is the default. An opening without a party may be hidden by
//                      credits without a party (`balance_without_party_gross`); reclass once it is known not to be
//                      what this payment settled
//   review             nothing is written; `cause` and `note` say why and what to do. When an opposite old error of
//                      the party may hide the rest, `opposite_rows` names it: repair that one first, then run again
//   handled-elsewhere  refunds of the payment gave the rest back, or somebody decided on the screen to leave it
// Refunding the rest or correcting a typing error touches the bank: those are decided one by one in Pembayaran, tab
// Kelebihan Bayar. What is decided there changes the row, so an approval from before no longer holds for it.
// A payment of a closed year is repaired too: only a journal of today is written, on balance sheet accounts.
// While the deposit stands, its payment cannot be cancelled (PAYMENT_HAS_REPAIR_CREDIT), nor another one of the
// party whose rest went into it: undo the run first.
// Runbook stage R6, after e11-return-credit-excess. Stage R6a comes first: while the receivable or payable holds a
// balance without a party (`balance_without_party`), no payment of that side is moved, since it may have settled
// that balance. An opening balance that left no trace at all cannot be seen here: the accountant checks `rest`
// against the opening list of the party.
//
// Usage (from server/, DATABASE_URL set):
//   node dist/scripts/repair/e11-overpayment-to-deposit.js --out <a>.csv
//   node dist/scripts/repair/e11-overpayment-to-deposit.js --decisions <decisions>.csv --out <b>.csv
//   node dist/scripts/repair/e11-overpayment-to-deposit.js --decisions <decisions>.csv --request-approval --operator-user <username> --out <b>.csv
//   node dist/scripts/repair/e11-overpayment-to-deposit.js --apply --approval <id> --approved-plan <b>.manifest.json --approved-hash <12 characters> \
//     --decisions <decisions>.csv --operator-user <username> --out <result>.csv
//   node dist/scripts/repair/e11-overpayment-to-deposit.js --undo <runId> --request-approval --operator-user <username>, then --undo <runId> --approval <id> --operator-user <username>

import { OVERPAYMENT_REPAIR } from '../../services/paymentCancel';
import { withHiddenBy } from '../../services/repair/oppositeErrors';
import { overpaymentToDepositRepair, type OverpaymentScope } from '../../services/repair/overpaymentToDeposit';
import { repairMain, type RepairScript } from './lib/repairCli';

/** The script over the whole book; tests limit it to their parties. */
export function overpaymentToDepositScript(scope: OverpaymentScope = {}): RepairScript {
  const repair = overpaymentToDepositRepair(scope);
  return { name: OVERPAYMENT_REPAIR.script, version: 1, ...repair, plan: async (tx, { now }) => withHiddenBy(tx, await repair.plan(tx, { now }), now) };
}

if (require.main === module) void repairMain(overpaymentToDepositScript());
