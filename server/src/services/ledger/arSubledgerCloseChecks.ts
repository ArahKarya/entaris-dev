// Year-close checks for receivables and customer deposits (E4-R3) and payables (PR-5.10, owner
// decision #9), plugged into the E1 checklist
// with registerCloseCheck. Loaded through services/closeCheckPlugins.ts, never from
// fiscalYearClose.ts itself (a circular import would run this before the registry exists).
//
// All block the close (owner decision #3) and are baseline-aware: differences that exist at
// release are captured once with `e1-close-baseline --check <id> --apply --allow-existing`, and
// only a new difference, or a known one that grew or changed sign, blocks; one the accountant
// reduced stays covered. The balances compared are today's (see arSubledgerCheck.ts), limited to
// the parties with a ledger row or a document in the year. The month-end check compares them as of its
// month end instead (subledgerAsOf.ts), under the same keys and baseline, and marks a difference that
// today's balances do not have (historyOnly).
import { Prisma } from '@prisma/client';
import { businessDayRange } from '../../utils/businessDate';
import { registerCloseCheck, type CloseCheck, type CloseCheckItem, type CloseCheckOutcome, type CloseCheckYear } from '../fiscalYearClose';
import { findApSubledgerDiffs, findArSubledgerDiffs, findCustomerDepositDiffs, type PartySubledger, type PartySubledgerDiff } from './arSubledgerCheck';
import { findSubledgerDiffsAsOf, type SubledgerDiffAsOf } from './subledgerAsOf';

type Tx = Prisma.TransactionClient;

/**
 * Every difference as an item keyed by party. A Customer's amount is its full balance today, the
 * same whichever year runs, so its key has no year (one baseline row per Customer). The bucket
 * without a party only counts the year's rows, so its key carries the year: a capture over several
 * years stores each year's amount.
 */
function outcome(rows: readonly SubledgerDiffAsOf[], fy: CloseCheckYear, noParty: string): CloseCheckOutcome {
  return {
    count: rows.length,
    items: rows.map((r) => ({
      key: r.partyId ? `Party:${r.partyId}` : `Party:none:${fy.id}`,
      kind: 'Party',
      label: r.partyName ?? noParty,
      amount: r.difference.toFixed(2),
    })),
  };
}

/** The baseline covers a difference of the same sign that is no larger: a partial fix does not block. */
export function subledgerBaselineCovers(current: Prisma.Decimal, baseline: Prisma.Decimal): boolean {
  return current.isNegative() === baseline.isNegative() && current.abs().lessThanOrEqualTo(baseline.abs());
}

function subledgerCheck(
  id: string,
  subledger: PartySubledger,
  find: (tx: Tx, scope: { fiscalYear: CloseCheckYear }) => Promise<PartySubledgerDiff[]>,
  noParty = '(tanpa Customer)',
): CloseCheck {
  return {
    id,
    severity: 'block',
    baselineAware: true,
    baselineCovers: subledgerBaselineCovers,
    async run(tx, fy) {
      return outcome(await find(tx, { fiscalYear: fy }), fy, noParty);
    },
    async runMonth(tx, month) {
      const { count, items } = outcome(await findSubledgerDiffsAsOf(tx, subledger, month), month, noParty);
      if (count === 0) return { count, items };
      const year = { ...month, gte: month.yearGte, lt: businessDayRange(month.yearEndDay).lt };
      const today = new Set(outcome(await find(tx, { fiscalYear: year }), month, noParty).items.map((i) => i.key));
      const past = items.filter((i) => !today.has(i.key)).map((i): CloseCheckItem => ({ ...i, historyOnly: true }));
      return { count, items: [...items.filter((i) => today.has(i.key)), ...past] };
    },
  };
}

/** Receivable in the ledger vs invoice outstanding plus opening outstanding, per Customer. */
export const arSubledgerCloseCheck = subledgerCheck('ar-subledger', 'AR', findArSubledgerDiffs);

/** Customer deposit in the ledger vs what is left of the Submitted deposits, per Customer. */
export const customerDepositSubledgerCloseCheck = subledgerCheck('customer-deposit-subledger', 'CUSTOMER_DEPOSIT', findCustomerDepositDiffs);

/** Payable in the ledger vs invoice outstanding plus opening payable, per Supplier. */
export const apSubledgerCloseCheck = subledgerCheck('ap-subledger', 'AP', findApSubledgerDiffs, '(tanpa Supplier)');

registerCloseCheck(arSubledgerCloseCheck);
registerCloseCheck(customerDepositSubledgerCloseCheck);
registerCloseCheck(apSubledgerCloseCheck);
