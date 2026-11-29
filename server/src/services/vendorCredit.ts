/**
 * Supplier credit (kredit Supplier, E5-R15 / plan step 7 §2.8): the part of a purchase return the
 * invoice outstanding cannot absorb, held as a VendorDeposit Payment on the role account
 * VENDOR_DEPOSIT so the existing deposit routes can apply it to another invoice or refund it
 * (routes/vendorDeposits.ts). The Payment has no journal of its own: the return journal debits
 * VENDOR_DEPOSIT with the Supplier's partyId. Mirror of the sales return credit
 * (services/salesReturnSubmit.ts, CustomerDeposit).
 *
 * Minimal on purpose: the connection point the full overpayment credit of E5-PR3 (step 8) extends.
 * Callers: the purchase return submit (PR-7.12a2) and cancel (PR-7.12b).
 *
 * Lock order (plan §2.2): the release locks the Payment row first (step 0), then the party; the
 * create makes a new Payment (nothing to lock) and locks the party, after the caller's document,
 * STT and inventory locks.
 */
import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { generateDocumentNumber } from '../utils/documentNumber';
import { mappedAccount } from './systemAccounts';
import { assertPartySideLocked } from './ledger/partySides';
import type { CancelTrail } from '../utils/cancelClaim';

type Tx = Prisma.TransactionClient;

/** Error code: a credit must be a positive amount (2 dp). */
export const VENDOR_CREDIT_AMOUNT = 'VENDOR_CREDIT_AMOUNT';
/** Error code: the Payment is not a Supplier credit (not a VendorDeposit owned by a purchase return). */
export const VENDOR_CREDIT_NOT_CREDIT = 'VENDOR_CREDIT_NOT_CREDIT';
/** Error code: the credit is already released (its Payment is cancelled). */
export const VENDOR_CREDIT_RELEASED = 'VENDOR_CREDIT_RELEASED';
/** Error code: part of the credit is applied to an invoice. */
export const VENDOR_CREDIT_APPLIED = 'VENDOR_CREDIT_APPLIED';
/** Error code: part of the credit is refunded. */
export const VENDOR_CREDIT_REFUNDED = 'VENDOR_CREDIT_REFUNDED';

export interface CreateVendorCreditInput {
  partyId: string;
  amount: Decimal.Value;
  date: Date;
  fiscalYearId: string;
  /** Number of the document the credit comes from (e.g. RB-202612-0001); stored as referenceNo. */
  referenceNo: string;
  notes: string;
  userId: string;
  /**
   * PAY number taken by the caller before its journal locks account rows (lock order step 3 before
   * step 4, services/inventory/stockLocks.ts); default: taken here.
   */
  paymentNumber?: string;
}

export interface VendorCredit {
  id: string;
  paymentNumber: string;
  amount: Decimal;
}

/**
 * Creates the Supplier credit: a Submitted VendorDeposit Payment on the VENDOR_DEPOSIT account,
 * without a journal, and raises the party's cached deposit balance (as a cash deposit does,
 * services/paymentSubmit.ts) so the invoice offers "Gunakan Uang Muka" for it.
 */
export async function createVendorCreditInTx(tx: Tx, input: CreateVendorCreditInput): Promise<VendorCredit> {
  const amount = new Decimal(input.amount);
  if (!amount.isFinite() || amount.lte(0) || !amount.equals(amount.toDecimalPlaces(2))) {
    throw new BusinessError('Nilai kredit Supplier harus lebih dari 0 dengan paling banyak 2 desimal.', VENDOR_CREDIT_AMOUNT);
  }
  await assertPartySideLocked(tx, input.partyId, 'PAYABLE');
  const depositAccount = await mappedAccount(tx, 'VENDOR_DEPOSIT');
  const paymentNumber = input.paymentNumber ?? (await generateDocumentNumber(tx, 'PAY', input.date, input.fiscalYearId));
  const payment = await tx.payment.create({
    data: {
      paymentNumber,
      date: input.date,
      paymentType: 'VendorDeposit',
      partyId: input.partyId,
      accountId: depositAccount.id,
      amount: amount.toFixed(2),
      status: 'Submitted',
      referenceNo: input.referenceNo,
      notes: input.notes,
      fiscalYearId: input.fiscalYearId,
      createdBy: input.userId,
      submittedAt: new Date(),
    },
    select: { id: true, paymentNumber: true },
  });
  await tx.party.update({
    where: { id: input.partyId },
    data: { depositBalance: { increment: amount.toFixed(2) } },
  });
  return { id: payment.id, paymentNumber: payment.paymentNumber, amount };
}

/**
 * Releases a Supplier credit made by createVendorCreditInTx: cancels its Payment and lowers the
 * party's cached deposit balance by its amount. Refused while any of it is applied to an invoice
 * (an active application, offsets included) or refunded: cancel those first. Only a Payment a
 * purchase return owns (purchase_returns.vendor_deposit_id) is a credit: a cash deposit is refused,
 * including a legacy one without journalEntryId whose JV-<PAY> journal stands unlinked
 * (services/depositCancelGuard.ts), since releasing it here would leave its journal standing.
 * E5-PR3 widens this to its own credit sources.
 */
export async function releaseVendorCreditInTx(tx: Tx, paymentId: string, trail?: CancelTrail): Promise<VendorCredit> {
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`;
  const credit = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      id: true, paymentNumber: true, paymentType: true, partyId: true, amount: true, refundedAmount: true,
      status: true, journalEntryId: true,
      purchaseReturnCredit: { select: { id: true } },
      depositApplications: { where: { isCancelled: false }, select: { id: true } },
    },
  });
  if (!credit || credit.paymentType !== 'VendorDeposit' || credit.journalEntryId !== null || !credit.purchaseReturnCredit) {
    throw new BusinessError('Pembayaran ini bukan kredit Supplier.', VENDOR_CREDIT_NOT_CREDIT);
  }
  if (credit.status === 'Cancelled') {
    throw new BusinessError(`Kredit Supplier ${credit.paymentNumber} sudah dilepas.`, VENDOR_CREDIT_RELEASED);
  }
  if (credit.depositApplications.length > 0) {
    throw new BusinessError(
      `Kredit Supplier ${credit.paymentNumber} sudah dipakai di Invoice. Batalkan penggunaannya terlebih dahulu.`,
      VENDOR_CREDIT_APPLIED,
    );
  }
  if (new Decimal(credit.refundedAmount.toString()).gt(0)) {
    throw new BusinessError(
      `Kredit Supplier ${credit.paymentNumber} sudah di-refund. Batalkan refund-nya terlebih dahulu.`,
      VENDOR_CREDIT_REFUNDED,
    );
  }
  const amount = new Decimal(credit.amount.toString());
  await tx.payment.update({
    where: { id: credit.id },
    data: { status: 'Cancelled', cancelledAt: new Date(), ...(trail ?? {}) },
  });
  await assertPartySideLocked(tx, credit.partyId, 'PAYABLE');
  await tx.party.update({
    where: { id: credit.partyId },
    data: { depositBalance: { decrement: amount.toFixed(2) } },
  });
  return { id: credit.id, paymentNumber: credit.paymentNumber, amount };
}
