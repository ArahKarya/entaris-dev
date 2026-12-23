// Payment cancel (POST /payments/:id/cancel), as submitPaymentInTx is the payment submit: one
// function for the route and for a document that cancels the payment it made. The caller owns the
// transaction and checks the doc.cancel right.
//
// Lock order (plan step 8 §2.2, services/inventory/stockLocks.ts): a caller that locks a document
// row of its own does so before calling, since the cancel starts with the payment claim (after a
// refund's source payment) and its deposit credits, then AR and the invoices, the accounts, the party.

import Decimal from 'decimal.js';
import type { Payment, Prisma } from '@prisma/client';
import { logger } from '../lib/logger';
import { recalcPartyOutstanding, updateAccountBalance } from '../utils/accountBalance';
import { claimCancel, type CancelTrail } from '../utils/cancelClaim';
import { BusinessError } from '../utils/errors';
import { assertPeriodOpen } from '../utils/periodGuard';
import { lockAccounts } from './coa/accountStructure';
import { assertDepositCreditReleasableInTx, lockPaymentCreditsInTx, releaseDepositCreditInTx } from './depositCredit';
import { cancelJournalsInTx } from './ledger/cancelJournals';
import {
  allocationSideOfPayment, lockPaymentReversalInTx, netPaymentAllocationsInTx, reversePaymentAllocationInTx,
} from './paymentAllocation';
import { assertNoActiveRefundInTx, cancelPaymentRefundInTx, lockRefundParentInTx, refundSideOfPayment } from './paymentRefund';
import {
  lockRevisionCreditsInTx, planRevisionCreditReleaseInTx, releaseRevisionCreditsInTx, revisionCreditAccountIds,
} from './purchaseRevisionCredit';
import { systemAccounts } from './systemAccounts';

type Tx = Prisma.TransactionClient;

/** A deposit refund Payment is cancelled from its deposit module, not here (plan step 8 §2.6). */
export const DEPOSIT_REFUND_USE_DEPOSIT_MODULE = 'DEPOSIT_REFUND_USE_DEPOSIT_MODULE';

/** The Payment was made by a payment request, which has to go back to APPROVED with it. */
export const PAYMENT_OF_REQUEST = 'PAYMENT_OF_REQUEST';

export interface CancelledPayment {
  id: string;
  status: 'Cancelled';
}

/**
 * Cancels a Receive, a Pay or a refund of one: voids its journal, gives back what it settled or took
 * and recalculates the party's outstanding. Deposits and deposit refunds are refused (their own
 * modules cancel them), and so is a Payment a payment request holds: the request releases it first
 * (cancelPaymentRequestPaymentInTx).
 */
export async function cancelPaymentInTx(tx: Tx, paymentId: string, trail: CancelTrail): Promise<CancelledPayment> {
  const payment = await tx.payment.findUnique({
    where: { id: paymentId },
    include: { party: true, paymentRequest: { select: { number: true } } },
  });
  if (!payment) throw new BusinessError('Pembayaran tidak ditemukan.');
  if (payment.status === 'Cancelled') throw new BusinessError('Pembayaran sudah dibatalkan.');
  if (payment.paymentRequest) {
    throw new BusinessError(
      `Pembayaran ini berasal dari pengajuan ${payment.paymentRequest.number}. Batalkan pembayarannya dari pengajuan itu supaya statusnya ikut kembali.`,
      PAYMENT_OF_REQUEST,
    );
  }
  // A refund's source is its parent (lock order step 0): locked before the refund's claim, as a
  // refund against it locks it first.
  const isRefund = refundSideOfPayment(payment.paymentType) !== null;
  if (isRefund) await lockRefundParentInTx(tx, payment);
  // First write: a concurrent second cancel gets STALE_STATUS instead of reopening the invoices
  // and reversing the balances again. The rejections below roll the claim back.
  await claimCancel(tx.payment, payment.id, { status: 'Cancelled', cancelledAt: new Date(), ...trail });
  await assertPeriodOpen(tx, { fiscalYearId: payment.fiscalYearId, date: payment.date }, 'pembayaran');
  assertNotDepositPayment(payment.paymentType);

  if (isRefund) await cancelPaymentRefundInTx(tx, payment, trail);
  else await cancelSettlingPaymentInTx(tx, payment, trail);

  // Recalc party outstanding from invoice data (source of truth)
  await recalcPartyOutstanding(tx, payment.partyId);
  return { id: payment.id, status: 'Cancelled' };
}

/**
 * Deposits must be cancelled via their own endpoints (vendor-deposits / customer-deposits
 * PATCH /:id/cancel); cancelling here too causes a double cancel and GL drift. A deposit refund is
 * undone from its deposit (plan step 8 §2.6), like the deposit itself.
 */
function assertNotDepositPayment(paymentType: Payment['paymentType']): void {
  if (paymentType === 'VendorDeposit') {
    throw new BusinessError('Gunakan endpoint Uang Muka Supplier untuk membatalkan deposit.');
  }
  if (paymentType === 'CustomerDeposit') {
    throw new BusinessError('Gunakan endpoint Uang Muka Customer untuk membatalkan deposit.');
  }
  if (paymentType === 'VendorDepositRefund') {
    throw new BusinessError('Refund Uang Muka Supplier dibatalkan dari menu Uang Muka Supplier.', DEPOSIT_REFUND_USE_DEPOSIT_MODULE);
  }
  if (paymentType === 'CustomerDepositRefund') {
    throw new BusinessError('Refund Uang Muka Customer dibatalkan dari menu Uang Muka Customer.', DEPOSIT_REFUND_USE_DEPOSIT_MODULE);
  }
}

/**
 * Receive / Pay cancel branch, in the lock order of plan step 8 §2.2: the caller's claim and then
 * its deposit credits (step 0, parent before children), then AR and the sales invoices it settles
 * (Receive) or its purchase invoices (Pay) in id order, then the journal void. The allocation is
 * reversed and the credits released after the void (the opening and the deposit counter are party
 * rows, locked after the account rows). A refund against this payment keeps its journal (S-22), so
 * the cancel is refused while one is active: cancel the refund first.
 */
async function cancelSettlingPaymentInTx(tx: Tx, payment: Payment, trail: CancelTrail): Promise<void> {
  const side = allocationSideOfPayment(payment.paymentType);
  if (!side) throw new BusinessError('Jenis pembayaran ini tidak bisa dibatalkan di sini.');
  await assertNoActiveRefundInTx(tx, payment.id);
  const creditSide = side === 'RECEIVABLE' ? 'CUSTOMER' : 'VENDOR';
  // An overpaid rest made a deposit goes with the payment; refused while that deposit is applied
  // to an Invoice or refunded (cancel those first).
  const creditIds = await lockPaymentCreditsInTx(tx, payment.id);
  for (const creditId of creditIds) await assertDepositCreditReleasableInTx(tx, creditId, { side: creditSide });
  const net = await netPaymentAllocationsInTx(tx, payment.id);
  // A Pay on a purchase invoice whose price revision made a Supplier credit (PR-8.P9): the cancel
  // takes back only what would reopen the invoice beyond its grand total. The credit Payments are
  // locked with the other payments (step 0), then the invoices (1a); unused credit covers that
  // need, else the cancel is refused (PI_REVISION_CREDIT_ACTIVE).
  const reopenPi = new Map(side === 'PAYABLE'
    ? net.filter((a) => a.invoiceType === 'PurchaseInvoice' && a.amount.gt(0)).map((a) => [a.invoiceId, a.amount] as const)
    : []);
  const revisionCredits = await lockRevisionCreditsInTx(tx, [...reopenPi.keys()]);
  await lockPaymentReversalInTx(tx, side, net);
  const creditReleases = await planRevisionCreditReleaseInTx(tx, revisionCredits, reopenPi);

  await voidPaymentJournalInTx(tx, payment, creditReleases, trail);

  // Per target the net of the payment's active rows and its refunds' negative rows goes back to
  // the invoice, those rows are marked cancelled, never deleted (E7-R14), and what it took from
  // the party's opening goes back into the same bucket (PR-5.13). After the journal void: the
  // AR/AP account rows are locked before the party row, the order payment submit and the opening
  // balance save use, so a concurrent one cannot deadlock (40P01).
  const creditReleased = await releaseRevisionCreditsInTx(tx, creditReleases, { userId: trail.cancelledById, trail });
  await reversePaymentAllocationInTx(tx, payment.id, trail, { creditReleased });
  for (const creditId of creditIds) await releaseDepositCreditInTx(tx, creditId, { side: creditSide, trail });
}

/**
 * Voids the payment's journal: its ledger entries are cancelled and account balances reversed per
 * journal line, so an AR/AP remap after posting cannot move the wrong account (P-11).
 */
async function voidPaymentJournalInTx(
  tx: Tx,
  payment: Payment,
  creditReleases: Awaited<ReturnType<typeof planRevisionCreditReleaseInTx>>,
  trail: CancelTrail,
): Promise<void> {
  const journal = await tx.journalEntry.findFirst({
    where: payment.journalEntryId ? { id: payment.journalEntryId } : { entryNumber: `JV-${payment.paymentNumber}` },
    include: { items: true },
  });
  // The void and the credit release journal lock their account rows together, in id order.
  if (creditReleases.length > 0) {
    await lockAccounts(tx, [...(journal?.items.map((it) => it.accountId) ?? []), ...(await revisionCreditAccountIds(tx, creditReleases))]);
  }
  if (journal) {
    const voided = await cancelJournalsInTx(tx, [journal], { label: 'pembayaran', trail });
    if (voided.length === 0) {
      logger.warn(
        { paymentId: payment.id, journalId: journal.id },
        'Payment cancel: journal was already cancelled, balances left as they are',
      );
    }
    return;
  }
  // Legacy payment posted without a journal: reverse from the nominal amount and the current
  // AR/AP mapping, as before. Rejecting it would leave the payment impossible to cancel.
  logger.warn({ paymentId: payment.id, paymentNumber: payment.paymentNumber }, 'Payment cancel: no journal, nominal reversal');
  await reverseNominalPaymentBalances(tx, payment);
}

/**
 * Balance reversal for a legacy payment that has no journal: the splits (or the payment account)
 * and the AR/AP account mapped today, for the nominal amount.
 */
async function reverseNominalPaymentBalances(
  tx: Tx,
  payment: { id: string; paymentType: string; accountId: string; amount: Prisma.Decimal },
): Promise<void> {
  const amount = new Decimal(payment.amount.toString()).toNumber();
  const paymentSplits = await tx.paymentSplit.findMany({ where: { paymentId: payment.id } });
  const reverseSplits = paymentSplits.length > 0
    ? paymentSplits.map((s) => ({ accountId: s.accountId, amount: Number(s.amount) }))
    : [{ accountId: payment.accountId, amount }];

  if (payment.paymentType === 'Receive') {
    // Original: each split DR; AR CR. Reverse: each split CR; AR DR.
    const arAccount = await systemAccounts.getAccount('AR');
    for (const sp of reverseSplits) {
      await updateAccountBalance(tx, sp.accountId, 0, sp.amount);
    }
    await updateAccountBalance(tx, arAccount.id, amount, 0);
  } else {
    // Original: each split CR; AP DR. Reverse: each split DR; AP CR.
    const apAccount = await systemAccounts.getAccount('AP');
    for (const sp of reverseSplits) {
      await updateAccountBalance(tx, sp.accountId, sp.amount, 0);
    }
    await updateAccountBalance(tx, apAccount.id, 0, amount);
  }
}
