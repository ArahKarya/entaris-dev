// Finance part of GET /reports/daily (E2-R24, G-67, plan step 9 PR-9.D2): every figure is as of the
// END of the report day and comes from the active ledger rows through services/ledger/ledgerQueries.ts,
// so the report of 5 March opened on 20 March shows what the balance sheet of 5 March shows.
// - Cash: the accounts mapped to CASH, matched by id (systemAccounts.getCashAccountIds, E2-R19); the
//   balance of each at the end of the day; cash in / out = debit / credit of their rows of the day
//   without journals sourced OPENING (owner default #11) and without journals whose every line is on
//   a cash account (a transfer between cash accounts moves the balances, not money in or out; the
//   cash-flow rule). An opening deposit posts on the opening equity, never on cash, and its payment
//   is not listed.
// - The day's payments on a cash account are the detail; what the ledger moved on cash beyond them
//   (journals, cash book, payment requests, a payment's non-cash split) is the "other" figure, so the
//   listed payments plus it are the ledger figure.
// - Receivables and payables: the one aging reconstruction (agingAsOf, owner defaults #4 and #5) as of
//   the day, per party id, tied to GL AR / AP; adjustments + the difference against the GL are `unaged`.
//   The day's invoices show what was left on each at the end of the day from the same documents.
// - Supplier and Customer deposits: the GL balance of the deposit-role accounts per party at the end
//   of the day (partyBalancesAsOf); the summary splits the same accounts into money in, used and
//   refunded (journals sourced DEPOSIT_REFUND).
// - Revenue: DPP of the day's active invoices (lines − header discount + other charges, without PPN
//   and PPh, allocateInvoiceAdjustments) less the DPP of the active returns dated that day (#6), by the
//   return rule of the per-SKU reports (postedSalesCost.returnDppInRange: no header PPN share).
// Money stays Decimal until dailyFinanceResponse.
import { Prisma } from '@prisma/client';
import { systemAccounts } from '../systemAccounts';
import { isInflowPaymentType } from '../paymentList';
import { allocateInvoiceAdjustments, type InvoiceMathInput } from '../salesInvoiceMath';
import { roleAccountIds } from '../ledger/partyRules';
import { accountBalancesAsOf, accountMovements, partyBalancesAsOf, type Day } from '../ledger/ledgerQueries';
import { AGING_BUCKETS, agingAsOf, type AgingReport } from './agingAsOf';
import { businessDayRange } from '../../utils/businessDate';

type Tx = Prisma.TransactionClient;
type Decimal = Prisma.Decimal;

const ZERO = new Prisma.Decimal(0);
const sum = (values: readonly Decimal[]): Decimal => values.reduce((s, v) => s.add(v), ZERO);
const num = (d: Decimal): number => d.toDecimalPlaces(2).toNumber();

export interface CashAccountBalance {
  accountId: string;
  accountNumber: string;
  accountName: string;
  balance: Decimal;
}

export interface CashPayment {
  paymentNumber: string;
  partyName: string;
  accountName: string;
  amount: Decimal;
}

export interface DailyCash {
  balances: CashAccountBalance[];
  /** Debit / credit of the cash accounts' rows of the day, OPENING journals and cash-to-cash journals left out. */
  totalIn: Decimal;
  totalOut: Decimal;
  paymentsIn: CashPayment[];
  paymentsOut: CashPayment[];
}

export type DepositRole = 'VENDOR_DEPOSIT' | 'CUSTOMER_DEPOSIT';

export interface DailyDeposits {
  parties: Array<{ partyId: string | null; name: string | null; balance: Decimal }>;
  /** Into the deposit accounts up to the day (payments, credits, openings). */
  deposited: Decimal;
  /** Taken off them other than by a refund (applications, offsets). */
  applied: Decimal;
  refunded: Decimal;
  /** deposited − applied − refunded = Σ parties. */
  remaining: Decimal;
}

export interface DailyFinance {
  cash: DailyCash;
  receivable: AgingReport;
  payable: AgingReport;
  vendorDeposits: DailyDeposits;
  customerDeposits: DailyDeposits;
}

async function cashOfDay(tx: Tx, day: Day): Promise<DailyCash> {
  const ids = await systemAccounts.getCashAccountIds(tx);
  if (ids.length === 0) return { balances: [], totalIn: ZERO, totalOut: ZERO, paymentsIn: [], paymentsOut: [] };
  const accounts = await tx.account.findMany({
    where: { id: { in: ids } }, select: { id: true, accountNumber: true, name: true }, orderBy: { accountNumber: 'asc' },
  });
  const balances = await accountBalancesAsOf(tx, day, { accountIds: ids });
  const moved = await accountMovements(tx, { start: day, end: day }, { accountIds: ids, excludeSourceTypes: ['OPENING'], excludeDocumentsOnlyOn: ids });
  const payments = await tx.payment.findMany({
    where: {
      date: businessDayRange(day), status: 'Submitted', accountId: { in: ids },
      // Not an opening deposit (its journal is sourced OPENING); a journal without a source is kept.
      OR: [{ journalEntryId: null }, { journalEntry: { sourceType: null } }, { journalEntry: { sourceType: { not: 'OPENING' } } }],
    },
    select: { paymentNumber: true, paymentType: true, amount: true, party: { select: { name: true } }, account: { select: { name: true } } },
    orderBy: [{ date: 'asc' }, { paymentNumber: 'asc' }],
  });
  const line = (p: (typeof payments)[number]): CashPayment => ({
    paymentNumber: p.paymentNumber, partyName: p.party?.name || '—', accountName: p.account?.name || '—', amount: p.amount,
  });
  return {
    balances: accounts.map((a) => ({ accountId: a.id, accountNumber: a.accountNumber, accountName: a.name, balance: balances.get(a.id)?.balance ?? ZERO })),
    totalIn: sum([...moved.values()].map((m) => m.debit)),
    totalOut: sum([...moved.values()].map((m) => m.credit)),
    paymentsIn: payments.filter((p) => isInflowPaymentType(p.paymentType)).map(line),
    paymentsOut: payments.filter((p) => !isInflowPaymentType(p.paymentType)).map(line),
  };
}

/** The side a deposit account grows on: a Supplier deposit is an asset (debit), a Customer's a liability. */
const DEPOSIT_IN: Readonly<Record<DepositRole, 'debit' | 'credit'>> = { VENDOR_DEPOSIT: 'debit', CUSTOMER_DEPOSIT: 'credit' };

async function depositsAsOf(tx: Tx, day: Day, role: DepositRole): Promise<DailyDeposits> {
  const ids = await roleAccountIds(tx, role, { includeFormer: true });
  if (ids.length === 0) return { parties: [], deposited: ZERO, applied: ZERO, refunded: ZERO, remaining: ZERO };
  const inSide = DEPOSIT_IN[role];
  const outSide = inSide === 'debit' ? 'credit' : 'debit';
  const all = [...(await accountBalancesAsOf(tx, day, { accountIds: ids })).values()];
  const noRefund = [...(await accountBalancesAsOf(tx, day, { accountIds: ids, excludeSourceTypes: ['DEPOSIT_REFUND'] })).values()];
  const byParty = await partyBalancesAsOf(tx, day, ids);
  const partyIds = [...byParty.keys()].filter((id): id is string => id !== null);
  const names = new Map((await tx.party.findMany({ where: { id: { in: partyIds } }, select: { id: true, name: true } })).map((p) => [p.id, p.name]));
  const usedTotal = sum(all.map((s) => s[outSide]));
  const applied = sum(noRefund.map((s) => s[outSide]));
  return {
    parties: [...byParty.entries()]
      .filter(([, balance]) => !balance.isZero())
      .map(([partyId, balance]) => ({ partyId, name: partyId ? names.get(partyId) ?? null : null, balance }))
      .sort((a, b) => b.balance.comparedTo(a.balance) || (a.name ?? '').localeCompare(b.name ?? '', 'id')),
    deposited: sum(all.map((s) => s[inSide])),
    applied,
    refunded: usedTotal.sub(applied),
    remaining: sum(all.map((s) => s.balance)),
  };
}

/** The finance figures of the daily report as of the end of `day`. Run it on one snapshot (inAgingSnapshot). */
export async function dailyFinance(tx: Tx, day: Day): Promise<DailyFinance> {
  // One after the other: a transaction's connection runs one query at a time.
  const cash = await cashOfDay(tx, day);
  const receivable = await agingAsOf(tx, 'RECEIVABLE', day);
  const payable = await agingAsOf(tx, 'PAYABLE', day);
  const vendorDeposits = await depositsAsOf(tx, day, 'VENDOR_DEPOSIT');
  const customerDeposits = await depositsAsOf(tx, day, 'CUSTOMER_DEPOSIT');
  return { cash, receivable, payable, vendorDeposits, customerDeposits };
}

type MoneyLike = Decimal | string | number;

export interface DppInvoice {
  potongan: MoneyLike;
  biayaLain: MoneyLike;
  items: ReadonlyArray<{ amount: MoneyLike; taxPct: MoneyLike; pphPct: MoneyLike }>;
}

/** DPP of an invoice: Σ of its lines' DPP neto (amount + share of other charges − discount), no PPN / PPh. */
export function invoiceDpp(inv: DppInvoice): Decimal {
  const input: InvoiceMathInput = {
    lines: inv.items.map((it) => ({ amount: it.amount.toString(), taxPct: it.taxPct.toString(), pphPct: it.pphPct.toString() })),
    potongan: inv.potongan.toString(),
    biayaLain: inv.biayaLain.toString(),
  };
  return allocateInvoiceAdjustments(input).lines.reduce((s, l) => s.add(l.netAmount.toString()), ZERO);
}

/**
 * What was left on each document of an aging as of its day, by document id. A document of that
 * side missing from it (active, dated up to the day) was settled by then: 0.
 */
export function outstandingByDocument(report: AgingReport): Map<string, Decimal> {
  return new Map(report.parties.flatMap((p) => p.documents.map((d) => [d.id, d.outstanding] as const)));
}

// --- response ---

const OVERDUE = AGING_BUCKETS.filter((k) => k !== 'current');

/**
 * One aging row per party with something on it, largest first. The bucket keys are the report's old
 * ones; `unaged` = manual adjustments + the difference against the GL; total = the party's GL.
 */
function agingBlock(report: AgingReport, nameKey: 'customerName' | 'supplierName', noPartyLabel: string) {
  const rows = report.parties
    .filter((p) => !p.total.isZero() || AGING_BUCKETS.some((k) => !p.buckets[k].isZero()))
    .map((p) => ({
      partyId: p.partyId,
      [nameKey]: p.name ?? noPartyLabel,
      current: num(p.buckets.current),
      d1_30: num(p.buckets.d1to30),
      d31_60: num(p.buckets.d31to60),
      d61_90: num(p.buckets.d61to90),
      d91_plus: num(p.buckets.over90),
      unaged: num(p.adjustments.add(p.difference)),
      total: num(p.total),
    }))
    .sort((a, b) => b.total - a.total);
  const t = report.totals;
  return {
    rows,
    summary: {
      totalOutstanding: num(t.gl),
      totalOverdue: num(sum(OVERDUE.map((k) => t.buckets[k]))),
      unaged: num(t.adjustments.add(t.difference)),
    },
  };
}

function depositBlock(d: DailyDeposits, nameKey: 'customerName' | 'supplierName', noPartyLabel: string) {
  return {
    deposits: d.parties.map((p) => ({ partyId: p.partyId, [nameKey]: p.name ?? noPartyLabel, remaining: num(p.balance) })),
    summary: { totalDeposits: num(d.deposited), totalApplied: num(d.applied), totalRefunded: num(d.refunded), totalRemaining: num(d.remaining) },
  };
}

const paymentRow = (p: CashPayment) => ({ paymentNumber: p.paymentNumber, partyName: p.partyName, amount: num(p.amount), accountName: p.accountName });

/** The finance blocks of the GET /reports/daily body. `noPartyLabel` names the rows without a party. */
export function dailyFinanceResponse(f: DailyFinance, manualJournals: number, noPartyLabel: string) {
  const listedIn = sum(f.cash.paymentsIn.map((p) => p.amount));
  const listedOut = sum(f.cash.paymentsOut.map((p) => p.amount));
  const ar = agingBlock(f.receivable, 'customerName', noPartyLabel);
  const ap = agingBlock(f.payable, 'supplierName', noPartyLabel);
  return {
    finance: {
      paymentsIn: f.cash.paymentsIn.map(paymentRow),
      paymentsOut: f.cash.paymentsOut.map(paymentRow),
      manualJournals,
      cashBankBalances: f.cash.balances.map((b) => ({ accountId: b.accountId, accountNumber: b.accountNumber, accountName: b.accountName, balance: num(b.balance) })),
      summary: {
        totalIn: num(f.cash.totalIn),
        totalOut: num(f.cash.totalOut),
        netCashFlow: num(f.cash.totalIn.sub(f.cash.totalOut)),
        // Ledger cash movement of the day not on a listed payment: the difference row of the lists.
        otherIn: num(f.cash.totalIn.sub(listedIn)),
        otherOut: num(f.cash.totalOut.sub(listedOut)),
        totalCash: num(sum(f.cash.balances.map((b) => b.balance))),
      },
    },
    receivables: { byCustomer: ar.rows, summary: { ...ar.summary, totalCustomers: ar.rows.length } },
    payables: { bySupplier: ap.rows, summary: { ...ap.summary, totalSuppliers: ap.rows.length } },
    vendorDeposits: depositBlock(f.vendorDeposits, 'supplierName', noPartyLabel),
    customerDeposits: depositBlock(f.customerDeposits, 'customerName', noPartyLabel),
  };
}
