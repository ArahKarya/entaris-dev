// Cancelling a customer or supplier deposit payment (PATCH /customer-deposits/:id/cancel and
// PATCH /vendor-deposits/:id/cancel), moved out of the two routes unchanged so the opening balance
// service (services/ledger/openingBalance.ts) replaces an opening deposit through the same steps.
// The full deposit settlement (cancel and refund, E5-R6) builds on this module, not beside it.
import type { Prisma } from '@prisma/client';
import { applyAccountImpacts } from '../utils/accountBalance';
import { BusinessError } from '../utils/errors';
import { voidJournalInTx } from '../utils/journalCancel';
import { claimCancel, type CancelTrail } from '../utils/cancelClaim';
import { assertPeriodOpen, type PeriodGuardOptions } from '../utils/periodGuard';
import { systemAccounts } from './systemAccounts';
import {
  assertDepositNotFromPayment, assertDepositNotFromPurchaseReturn, assertDepositNotFromRevision, assertDepositNotFromSalesReturn,
  assertDepositNotRefunded, findUnlinkedDepositJournal, legacyDepositWithoutJournalError,
} from './depositCancelGuard';

type Tx = Prisma.TransactionClient;

export type DepositSide = 'CUSTOMER' | 'VENDOR';

const SIDE = {
  CUSTOMER: { paymentType: 'CustomerDeposit', role: 'CUSTOMER_DEPOSIT', wrongType: 'Bukan tipe uang muka customer.' },
  VENDOR: { paymentType: 'VendorDeposit', role: 'VENDOR_DEPOSIT', wrongType: 'Bukan tipe uang muka supplier.' },
} as const;

export interface DepositCancelOptions {
  /** Passed to the period guard of the deposit and of its journal (the opening balance through the lock). */
  periodOptions?: PeriodGuardOptions;
  /**
   * Reverse the balances of a legacy deposit that never had a journal, against opening equity. Only
   * the party opening balance passes it, when it replaces that deposit (owner decision #22); the
   * deposit menu refuses such a deposit with DEPOSIT_LEGACY_NO_JOURNAL.
   */
  reverseLegacyWithoutJournal?: boolean;
}

export interface CancelledDeposit {
  id: string;
  paymentNumber: string;
  amount: Prisma.Decimal;
  /** Entry number of the voided journal; null for a legacy deposit that never had one. */
  journalNumber: string | null;
}

/**
 * Cancels the deposit payment `depositId` in the caller's transaction: row lock, claim, refuse when it
 * is applied to an invoice, refunded, created by a sales return (customer) or a purchase return (supplier credit), or the
 * credit of an overpaid Receive / Pay, period check, void its journal in place, and lower the
 * party's deposit balance by its amount. A legacy deposit without a journal is refused
 * (DEPOSIT_LEGACY_NO_JOURNAL) unless opts.reverseLegacyWithoutJournal, which reverses its balances instead.
 */
export async function cancelDepositPaymentInTx(
  tx: Tx,
  depositId: string,
  side: DepositSide,
  trail: CancelTrail,
  opts: DepositCancelOptions = {},
): Promise<CancelledDeposit> {
  const cfg = SIDE[side];
  // Row lock: a second concurrent cancel waits here, then sees status Cancelled.
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${depositId} FOR UPDATE`;
  const deposit = await tx.payment.findUnique({
    where: { id: depositId },
    include: {
      customerDepositApplications: { where: { isCancelled: false } },
      depositApplications: { where: { isCancelled: false } },
      journalEntry: { include: { items: true } },
    },
  });
  if (!deposit) throw new BusinessError('Uang muka tidak ditemukan.');
  if (deposit.paymentType !== cfg.paymentType) throw new BusinessError(cfg.wrongType);
  if (deposit.status === 'Cancelled') throw new BusinessError('Uang muka sudah dibatalkan.');
  // First write, like every cancel: nothing below runs for a deposit another request cancelled.
  await claimCancel(tx.payment, depositId, { status: 'Cancelled', cancelledAt: new Date(), ...trail });

  const applications = side === 'CUSTOMER' ? deposit.customerDepositApplications : deposit.depositApplications;
  if (applications.length > 0) {
    throw new BusinessError('Uang muka sudah digunakan untuk invoice. Batalkan penggunaan terlebih dahulu.');
  }
  assertDepositNotRefunded(deposit);
  if (side === 'CUSTOMER') await assertDepositNotFromSalesReturn(tx, deposit.id);
  else {
    await assertDepositNotFromPurchaseReturn(tx, deposit.id);
    await assertDepositNotFromRevision(tx, deposit.id);
  }
  await assertDepositNotFromPayment(tx, deposit.id);

  // The journal's year when there is one; legacy deposits without a journal use their own.
  await assertPeriodOpen(
    tx,
    deposit.journalEntry
      ? { fiscalYearId: deposit.journalEntry.fiscalYearId, date: deposit.journalEntry.date }
      : { fiscalYearId: deposit.fiscalYearId, date: deposit.date },
    'uang muka',
    opts.periodOptions,
  );

  const depositAmount = Number(deposit.amount);

  // Void the journal in place (JE Cancelled, ALE isCancelled, balances reversed per item).
  // Deposits posted before the payment→journal link still have their journal, found unlinked.
  const journal = deposit.journalEntry ?? (await findUnlinkedDepositJournal(tx, { ...deposit, paymentType: cfg.paymentType }));
  if (journal) {
    await voidJournalInTx(tx, journal, 'uang muka', trail, opts.periodOptions);
  } else if (!opts.reverseLegacyWithoutJournal) {
    throw legacyDepositWithoutJournalError(deposit.paymentNumber);
  } else {
    // No journal and no ledger rows at all — reverse account balances directly.
    // Never add a [BATAL] reversal JV: there is no original to pair it with.
    const depositAccount = await systemAccounts.getAccount(cfg.role);
    const openingEquityAccount = await systemAccounts.getAccount('OPENING_EQUITY');
    // Customer: DR Customer Deposit / CR Ekuitas Saldo Awal; Supplier: CR Vendor Deposit / DR Ekuitas
    // Saldo Awal. In account id order, like the journal void above.
    const depositDebit = side === 'CUSTOMER' ? depositAmount : 0;
    await applyAccountImpacts(tx, [
      { accountId: depositAccount.id, debit: depositDebit, credit: depositAmount - depositDebit },
      { accountId: openingEquityAccount.id, debit: depositAmount - depositDebit, credit: depositDebit },
    ]);
  }

  // Restore party deposit balance
  await tx.party.update({
    where: { id: deposit.partyId },
    data: side === 'CUSTOMER'
      ? { customerDepositBalance: { decrement: depositAmount } }
      : { depositBalance: { decrement: depositAmount } },
  });

  return { id: deposit.id, paymentNumber: deposit.paymentNumber, amount: deposit.amount, journalNumber: journal?.entryNumber ?? null };
}
