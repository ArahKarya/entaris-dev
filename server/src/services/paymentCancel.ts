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
import { sourceKeys } from './ledger/journalSource';
import { handMadePartyRaises } from './ledger/partyAdjustments';
import {
  allocationSideOfPayment, lockPaymentReversalInTx, netPaymentAllocationsInTx, partySideCreditInTx, reversePaymentAllocationInTx, sourceRestInTx,
  type AllocationSide,
} from './paymentAllocation';
import { assertNoRestDepositInTx, closeRestDecisionsInTx, restTakenByOthersInTx } from './paymentRestDecisions';
import { assertNoActiveRefundInTx, cancelPaymentRefundInTx, lockRefundParentInTx, refundSideOfPayment } from './paymentRefund';
import {
  lockRevisionCreditsInTx, planRevisionCreditReleaseInTx, releaseRevisionCreditsInTx, revisionCreditAccountIds,
} from './purchaseRevisionCredit';
import { OUTSTANDING_TOLERANCE } from './salesInvoiceStatus';
import { systemAccounts } from './systemAccounts';

type Tx = Prisma.TransactionClient;

/** A deposit refund Payment is cancelled from its deposit module, not here (plan step 8 §2.6). */
export const DEPOSIT_REFUND_USE_DEPOSIT_MODULE = 'DEPOSIT_REFUND_USE_DEPOSIT_MODULE';

/** The Payment was made by a payment request, which has to go back to APPROVED with it. */
export const PAYMENT_OF_REQUEST = 'PAYMENT_OF_REQUEST';

/** A repair run made the old overpayment of this Receive / Pay a deposit: undo that run first. */
export const PAYMENT_HAS_REPAIR_CREDIT = 'PAYMENT_HAS_REPAIR_CREDIT';

/** The script that makes old overpayments deposits, and the kind of its journals. */
export const OVERPAYMENT_REPAIR = { script: 'e11-overpayment-to-deposit', kind: 'overpay' } as const;

/** sourceKey of the repair journal that moved the overpayment of a payment from AR/AP to the deposit account. */
export const overpaymentRepairKey = (paymentId: string): string =>
  sourceKeys.repair(OVERPAYMENT_REPAIR.script, OVERPAYMENT_REPAIR.kind, paymentId);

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
  await closeRestDecisionsInTx(tx, payment.id);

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
    throw new BusinessError('Gunakan endpoint Uang Muka Supplier untuk membatalkan uang muka.');
  }
  if (paymentType === 'CustomerDeposit') {
    throw new BusinessError('Gunakan endpoint Uang Muka Customer untuk membatalkan uang muka.');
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
  await assertNoRepairCreditInTx(tx, payment);
  await assertNoRestDepositInTx(tx, payment);
  await assertRestNotTakenByOthersInTx(tx, payment, side);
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
 * Refuses the cancel while the overpayment of this payment is a deposit made by a repair (plan step 11,
 * PR-11.S1). A journal of its own posted that deposit; the cancel would release the deposit and leave
 * the journal, so AR/AP and the deposit account would both be off by it. Here and not in the route, so
 * that the cancel from a payment request is refused as well.
 */
async function assertNoRepairCreditInTx(tx: Tx, payment: Payment): Promise<void> {
  const journal = await tx.journalEntry.findFirst({
    where: { sourceType: 'SYSTEM_DOC', sourceKey: overpaymentRepairKey(payment.id), status: 'Submitted' }, select: { entryNumber: true },
  });
  if (!journal) return;
  throw new BusinessError(
    `Kelebihan bayar ${payment.paymentNumber} sudah dijadikan Uang Muka oleh perbaikan data lama (jurnal ${journal.entryNumber}). Minta operator meng-undo run perbaikannya dulu, dengan persetujuan akuntan, lalu batalkan pembayaran ini.`,
    PAYMENT_HAS_REPAIR_CREDIT,
  );
}

/**
 * The same refusal for a payment of a party where the rest of another one was used, by a repair or by a decision
 * on the screen (deposit, refund, move). What the party has too much goes to its oldest payments first, so that
 * may be the rest of this payment. The cancel would give that rest back as well and leave the deposit, refund or
 * moved amount without money behind it. While the party still has the rest on the receivable or payable, nobody
 * else holds it and the cancel is fine.
 * As in the budget of the repair, what journals by hand added there is used up: the subledger follows them, so
 * the credit alone still counts it.
 */
async function assertRestNotTakenByOthersInTx(tx: Tx, payment: Payment, side: AllocationSide): Promise<void> {
  const { rest } = await sourceRestInTx(tx, payment.id);
  if (rest.lte(OUTSTANDING_TOLERANCE)) return;
  const taken = (await restInRepairCreditInTx(tx, payment)) ?? (await restTakenByOthersInTx(tx, payment));
  if (!taken) return;
  const raised = await handMadePartyRaises(tx, side === 'RECEIVABLE' ? 'AR' : 'AP', [payment.partyId], { adjustmentsOnly: true });
  const left = (await partySideCreditInTx(tx, side, payment.partyId)).minus(raised.get(payment.partyId)?.toString() ?? 0);
  if (rest.minus(left).gt(OUTSTANDING_TOLERANCE)) throw taken;
}

/** The refusal that names the repair deposit of another payment of the party; null without one. */
async function restInRepairCreditInTx(tx: Tx, payment: Payment): Promise<BusinessError | null> {
  const prefix = overpaymentRepairKey(payment.id).slice(0, -payment.id.length);
  const journals = await tx.journalEntry.findMany({
    where: { sourceType: 'SYSTEM_DOC', sourceKey: { startsWith: prefix }, status: 'Submitted', items: { some: { partyId: payment.partyId } } },
    select: { entryNumber: true, sourceKey: true }, orderBy: { entryNumber: 'asc' },
  });
  const other = await tx.payment.findFirst({
    where: { id: { in: journals.map((j) => j.sourceKey!.slice(prefix.length)) }, paymentType: payment.paymentType }, orderBy: { paymentNumber: 'asc' },
  });
  if (!other) return null;
  const { entryNumber } = journals.find((j) => j.sourceKey === overpaymentRepairKey(other.id))!;
  return new BusinessError(
    `Sisa ${payment.paymentNumber} sudah ikut dalam Uang Muka yang dibuat perbaikan data lama dari ${other.paymentNumber} (jurnal ${entryNumber}). Minta operator meng-undo run perbaikannya dulu, dengan persetujuan akuntan, lalu batalkan pembayaran ini.`,
    PAYMENT_HAS_REPAIR_CREDIT,
  );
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
