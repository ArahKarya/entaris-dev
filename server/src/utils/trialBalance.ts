import Decimal from 'decimal.js';
import { computeImpact } from './accountBalance';
import { compareAccountNumber } from './accountSort';

export interface TrialBalanceAccount {
  id: string;
  name: string;
  accountNumber: string;
  accountType: string;
  rootType: string;
  /** Group and inactive accounts with postings are listed too, flagged (G-47 legacy postings). */
  isGroup?: boolean;
  isActive?: boolean;
}

export interface TrialBalanceSums {
  accountId: string;
  /** Movement inside the period. */
  debit: Decimal.Value;
  credit: Decimal.Value;
  /** Totals before the period start (default 0: no opening, e.g. a report without startDate). */
  openingDebit?: Decimal.Value;
  openingCredit?: Decimal.Value;
}

/**
 * One account. `debit`, `credit` and `balance` keep their meaning from before the opening columns:
 * the period movement, and that movement signed on the account's normal side. Opening and closing
 * are the net position before and at the end of the period, in the debit or the credit column
 * (one of the two is 0), plus the same figure signed on the normal side.
 */
export type TrialBalanceRow = TrialBalanceAccount & {
  debit: number;
  credit: number;
  balance: number;
  openingDebit: number;
  openingCredit: number;
  openingBalance: number;
  closingDebit: number;
  closingCredit: number;
  closingBalance: number;
};

export interface TrialBalanceTotals {
  openingDebit: number;
  openingCredit: number;
  debit: number;
  credit: number;
  closingDebit: number;
  closingCredit: number;
}

/** The report: every row, the column totals over ALL rows, and whether each column pair agrees. */
export interface TrialBalanceReport {
  rows: TrialBalanceRow[];
  totals: TrialBalanceTotals;
  balanced: boolean;
}

type Column = keyof TrialBalanceTotals;
const COLUMNS: readonly Column[] = ['openingDebit', 'openingCredit', 'debit', 'credit', 'closingDebit', 'closingCredit'];
const ZERO = new Decimal(0);

/** A net debit-minus-credit position split into its debit and credit column. */
function sides(net: Decimal): { debit: Decimal; credit: Decimal } {
  return net.isNegative() ? { debit: ZERO, credit: net.neg() } : { debit: net, credit: ZERO };
}

interface Draft {
  account: TrialBalanceAccount;
  figures: Record<Column, Decimal>;
}

function draftOf(account: TrialBalanceAccount, s: TrialBalanceSums | undefined): Draft {
  const debit = new Decimal(s?.debit ?? 0);
  const credit = new Decimal(s?.credit ?? 0);
  const openingNet = new Decimal(s?.openingDebit ?? 0).minus(s?.openingCredit ?? 0);
  const opening = sides(openingNet);
  const closing = sides(openingNet.plus(debit).minus(credit));
  return {
    account,
    figures: {
      openingDebit: opening.debit, openingCredit: opening.credit, debit, credit,
      closingDebit: closing.debit, closingCredit: closing.credit,
    },
  };
}

function toRow({ account, figures: f }: Draft): TrialBalanceRow {
  const { rootType } = account;
  return {
    ...account,
    debit: f.debit.toNumber(),
    credit: f.credit.toNumber(),
    balance: computeImpact(rootType, f.debit, f.credit),
    openingDebit: f.openingDebit.toNumber(),
    openingCredit: f.openingCredit.toNumber(),
    openingBalance: computeImpact(rootType, f.openingDebit, f.openingCredit),
    closingDebit: f.closingDebit.toNumber(),
    closingCredit: f.closingCredit.toNumber(),
    closingBalance: computeImpact(rootType, f.closingDebit, f.closingCredit),
  };
}

/**
 * The trial balance from per-account ledger sums (opening, period movement, closing; E2-R17, G-45).
 *
 * Every account with postings is included: detail AND group accounts, active or not. Group accounts
 * are not supposed to receive postings, but legacy data (e.g. COGS mapped to group '5') does;
 * dropping them would leave the report unbalanced. Accounts whose every column is 0 are omitted.
 * Sorted by account number. Totals are summed in Decimal over all rows, so a filter applied on top
 * (search) never changes them (G-69).
 */
export function buildTrialBalanceReport(
  accounts: readonly TrialBalanceAccount[],
  sums: readonly TrialBalanceSums[],
): TrialBalanceReport {
  const sumMap = new Map(sums.map((s) => [s.accountId, s]));
  const drafts = [...accounts]
    .sort((a, b) => compareAccountNumber(a.accountNumber, b.accountNumber))
    .map((account) => draftOf(account, sumMap.get(account.id)))
    .filter((d) => COLUMNS.some((c) => !d.figures[c].isZero()));
  const total = (c: Column) => drafts.reduce((s, d) => s.plus(d.figures[c]), ZERO);
  const sum = Object.fromEntries(COLUMNS.map((c) => [c, total(c)])) as Record<Column, Decimal>;
  const balanced = sum.openingDebit.eq(sum.openingCredit) && sum.debit.eq(sum.credit) && sum.closingDebit.eq(sum.closingCredit);
  const totals = Object.fromEntries(COLUMNS.map((c) => [c, sum[c].toNumber()])) as unknown as TrialBalanceTotals;
  return { rows: drafts.map(toRow), totals, balanced };
}

/** The rows of buildTrialBalanceReport. */
export function buildTrialBalance(
  accounts: readonly TrialBalanceAccount[],
  sums: readonly TrialBalanceSums[],
): TrialBalanceRow[] {
  return buildTrialBalanceReport(accounts, sums).rows;
}
