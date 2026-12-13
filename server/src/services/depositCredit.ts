/**
 * Deposit credit, both sides (plan step 8 §2.4): the part of a document the invoice outstanding
 * cannot absorb, held as a deposit Payment on the role account so the existing deposit routes can
 * apply it to another invoice or refund it. A Supplier credit is a VendorDeposit on VENDOR_DEPOSIT
 * (routes/vendorDeposits.ts), a Customer credit a CustomerDeposit on CUSTOMER_DEPOSIT
 * (routes/customerDeposits.ts). The Payment has no journal of its own: the source document's journal
 * already posts the deposit account with the party's partyId.
 *
 * The one credit helper of the app. Sources today: a purchase return (services/purchaseReturnSubmit.ts,
 * through the services/vendorCredit.ts wrapper), a sales return (services/salesReturnSubmit.ts) and
 * the overpaid rest of a Receive / Pay (services/paymentSubmit.ts, PR-8.P4) and a price revision
 * that lowers a purchase invoice by more than its outstanding (services/purchaseInvoiceRevise.ts,
 * PR-8.P9). Each source owns its credit through its own marker: purchase_returns.vendor_deposit_id,
 * sales_returns.customer_deposit_id and purchase_invoice_revisions.credit_payment_id, written by the
 * document after the create, or the credit's own
 * payments.source_payment_id pointing at the Receive (Customer) or Pay (Supplier) it came from. Only a
 * Payment its source owns is a credit; a cash deposit never is.
 *
 * Lock order (services/inventory/stockLocks.ts): the release locks the Payment row (step 0, a source
 * payment before its credits: lockPaymentCreditsInTx), then the party; the create makes a new Payment
 * (nothing to lock) and locks the party, after the caller's document, inventory and number locks.
 */
import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { generateDocumentNumber } from '../utils/documentNumber';
import { mappedAccount } from './systemAccounts';
import { assertPartySideLocked } from './ledger/partySides';
import type { CancelTrail } from '../utils/cancelClaim';

type Tx = Prisma.TransactionClient;

/** Error code: a Supplier credit must be a positive amount (2 dp). */
export const VENDOR_CREDIT_AMOUNT = 'VENDOR_CREDIT_AMOUNT';
/** Error code: the Payment is not a Supplier credit (not a VendorDeposit owned by a return, revision or Pay). */
export const VENDOR_CREDIT_NOT_CREDIT = 'VENDOR_CREDIT_NOT_CREDIT';
/** Error code: the Supplier credit is already released (its Payment is cancelled). */
export const VENDOR_CREDIT_RELEASED = 'VENDOR_CREDIT_RELEASED';
/** Error code: part of the Supplier credit is applied to an invoice. */
export const VENDOR_CREDIT_APPLIED = 'VENDOR_CREDIT_APPLIED';
/** Error code: part of the Supplier credit is refunded. */
export const VENDOR_CREDIT_REFUNDED = 'VENDOR_CREDIT_REFUNDED';
/** Error code: a Customer credit must be a positive amount (2 dp). */
export const CUSTOMER_CREDIT_AMOUNT = 'CUSTOMER_CREDIT_AMOUNT';
/** Error code: the Payment is not a Customer credit (not a CustomerDeposit owned by a sales return). */
export const CUSTOMER_CREDIT_NOT_CREDIT = 'CUSTOMER_CREDIT_NOT_CREDIT';
/** Error code: the Customer credit is already released (its Payment is cancelled). */
export const CUSTOMER_CREDIT_RELEASED = 'CUSTOMER_CREDIT_RELEASED';
/** Error code: part of the Customer credit is applied to an invoice. */
export const CUSTOMER_CREDIT_APPLIED = 'CUSTOMER_CREDIT_APPLIED';
/** Error code: part of the Customer credit is refunded. */
export const CUSTOMER_CREDIT_REFUNDED = 'CUSTOMER_CREDIT_REFUNDED';

export type CreditSide = 'VENDOR' | 'CUSTOMER';

/**
 * What a credit comes from. A return or a price revision links its credit on its own row after the
 * create, so it needs no id here; sources that mark the Payment itself add theirs: an overpaid
 * Receive (Customer) or Pay (Supplier) is stored as the credit's source_payment_id.
 */
export type CreditSource =
  | { kind: 'PurchaseReturn' }
  | { kind: 'SalesReturn' }
  | { kind: 'Payment'; sourcePaymentId: string }
  | { kind: 'PurchaseRevision' };

const SOURCE_SIDES: Readonly<Record<CreditSource['kind'], readonly CreditSide[]>> = {
  PurchaseReturn: ['VENDOR'],
  SalesReturn: ['CUSTOMER'],
  Payment: ['VENDOR', 'CUSTOMER'],
  PurchaseRevision: ['VENDOR'],
};

/** The payment type whose overpaid rest is a credit of the side. */
const SOURCE_PAYMENT_TYPE: Readonly<Record<CreditSide, 'Pay' | 'Receive'>> = { VENDOR: 'Pay', CUSTOMER: 'Receive' };

export interface CreateDepositCreditInput {
  side: CreditSide;
  source: CreditSource;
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

export interface DepositCredit {
  id: string;
  paymentNumber: string;
  amount: Decimal;
}

export interface ReleaseDepositCreditOptions {
  side: CreditSide;
  trail?: CancelTrail;
  /**
   * Refuse a credit that is partly refunded (default true). False only for the sales return cancel,
   * which never checked it (plan step 8 §2.4); PR-8.D4 turns it on with its announcement.
   */
  checkRefunded?: boolean;
  /**
   * Let a credit that is already released pass, and leave it as is on release (default false). True
   * only for the sales return cancel: a credit cancelled from the deposit menu before that menu
   * refused return credits (DEPOSIT_FROM_SALES_RETURN, Oct 2026) must not lock its return, and its
   * counter is already down (the cancel before this helper lowered it a second time). PR-8.D4 may
   * turn it off with its announcement.
   */
  allowReleased?: boolean;
  /**
   * Release only this part of the credit (2 dp, above 0 and below its amount): the Payment stays
   * Submitted with its amount lowered by the part, and the counter goes down by the part. Only the
   * price revision credit uses it (services/purchaseRevisionCredit.ts), when a cancel reopens its
   * invoice by less than the credit. Default: the whole credit.
   */
  part?: Decimal;
}

const vendor = (side: CreditSide) => side === 'VENDOR';

/**
 * Creates the credit: a Submitted deposit Payment on the side's deposit account, without a journal,
 * and raises the party's cached deposit balance (as a cash deposit does, services/paymentSubmit.ts)
 * so the invoice offers "Gunakan Uang Muka" for it. The caller links it from its source document.
 */
export async function createDepositCreditInTx(tx: Tx, input: CreateDepositCreditInput): Promise<DepositCredit> {
  const { side } = input;
  if (!SOURCE_SIDES[input.source.kind].includes(side)) {
    throw new Error(`createDepositCreditInTx: a ${input.source.kind} credit is not a ${side} credit`);
  }
  const amount = new Decimal(input.amount);
  if (!amount.isFinite() || amount.lte(0) || !amount.equals(amount.toDecimalPlaces(2))) {
    throw new BusinessError(
      vendor(side)
        ? 'Nilai kredit Supplier harus lebih dari 0 dengan paling banyak 2 desimal.'
        : 'Nilai kredit Customer harus lebih dari 0 dengan paling banyak 2 desimal.',
      vendor(side) ? VENDOR_CREDIT_AMOUNT : CUSTOMER_CREDIT_AMOUNT,
    );
  }
  await assertPartySideLocked(tx, input.partyId, vendor(side) ? 'PAYABLE' : 'RECEIVABLE');
  const depositAccount = await mappedAccount(tx, vendor(side) ? 'VENDOR_DEPOSIT' : 'CUSTOMER_DEPOSIT');
  const paymentNumber = input.paymentNumber ?? (await generateDocumentNumber(tx, 'PAY', input.date, input.fiscalYearId));
  const payment = await tx.payment.create({
    data: {
      paymentNumber,
      date: input.date,
      paymentType: vendor(side) ? 'VendorDeposit' : 'CustomerDeposit',
      partyId: input.partyId,
      accountId: depositAccount.id,
      amount: amount.toFixed(2),
      status: 'Submitted',
      referenceNo: input.referenceNo,
      notes: input.notes,
      sourcePaymentId: input.source.kind === 'Payment' ? input.source.sourcePaymentId : null,
      fiscalYearId: input.fiscalYearId,
      createdBy: input.userId,
      submittedAt: new Date(),
    },
    select: { id: true, paymentNumber: true },
  });
  await tx.party.update({
    where: { id: input.partyId },
    data: vendor(side)
      ? { depositBalance: { increment: amount.toFixed(2) } }
      : { customerDepositBalance: { increment: amount.toFixed(2) } },
  });
  return { id: payment.id, paymentNumber: payment.paymentNumber, amount };
}

/**
 * The credit row and its use, read without a lock. Refused unless the Payment is a credit of the
 * side: a deposit of that side without a journal that its source owns. A cash deposit, including a
 * legacy one without journalEntryId whose JV-<PAY> journal stands unlinked
 * (services/depositCancelGuard.ts), is not, since releasing it would leave its journal standing.
 */
async function loadCredit(tx: Tx, paymentId: string, side: CreditSide) {
  const credit = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      id: true, paymentNumber: true, paymentType: true, partyId: true, amount: true, refundedAmount: true,
      status: true, journalEntryId: true,
      purchaseReturnCredit: { select: { id: true } },
      purchaseRevisionCredit: { select: { id: true } },
      sourcePayment: { select: { paymentType: true } },
      depositApplications: { where: { isCancelled: false }, select: { id: true } },
      customerDepositApplications: { where: { isCancelled: false }, select: { id: true } },
    },
  });
  const fromPayment = credit?.sourcePayment?.paymentType === SOURCE_PAYMENT_TYPE[side];
  const owned = !credit ? false : vendor(side)
    ? credit.paymentType === 'VendorDeposit'
      && (credit.purchaseReturnCredit !== null || credit.purchaseRevisionCredit !== null || fromPayment)
    : credit.paymentType === 'CustomerDeposit'
      && (fromPayment || (await tx.salesReturn.count({ where: { customerDepositId: credit.id } })) > 0);
  if (!credit || !owned || credit.journalEntryId !== null) {
    throw new BusinessError(
      vendor(side) ? 'Pembayaran ini bukan kredit Supplier.' : 'Pembayaran ini bukan kredit Customer.',
      vendor(side) ? VENDOR_CREDIT_NOT_CREDIT : CUSTOMER_CREDIT_NOT_CREDIT,
    );
  }
  return credit;
}

type LoadedCredit = Awaited<ReturnType<typeof loadCredit>>;

function assertReleasable(credit: LoadedCredit, opts: ReleaseDepositCreditOptions): void {
  const { side } = opts;
  if (credit.status === 'Cancelled' && !opts.allowReleased) {
    throw new BusinessError(
      vendor(side) ? `Kredit Supplier ${credit.paymentNumber} sudah dilepas.` : `Kredit Customer ${credit.paymentNumber} sudah dilepas.`,
      vendor(side) ? VENDOR_CREDIT_RELEASED : CUSTOMER_CREDIT_RELEASED,
    );
  }
  const applications = vendor(side) ? credit.depositApplications : credit.customerDepositApplications;
  if (applications.length > 0) {
    throw new BusinessError(
      vendor(side)
        ? `Kredit Supplier ${credit.paymentNumber} sudah dipakai di Invoice. Batalkan penggunaannya terlebih dahulu.`
        : credit.sourcePayment
          ? `Kredit Customer ${credit.paymentNumber} sudah dipakai di Invoice. Batalkan penggunaannya terlebih dahulu.`
          // The sales return cancel's message before this helper (kept: no change of behavior in PR-8.F2).
          : 'Kredit customer dari retur ini sudah dipakai di invoice lain. Batalkan penggunaan kredit terlebih dahulu.',
      vendor(side) ? VENDOR_CREDIT_APPLIED : CUSTOMER_CREDIT_APPLIED,
    );
  }
  if ((opts.checkRefunded ?? true) && new Decimal(credit.refundedAmount.toString()).gt(0)) {
    throw new BusinessError(
      vendor(side)
        ? `Kredit Supplier ${credit.paymentNumber} sudah di-refund. Batalkan refund-nya terlebih dahulu.`
        : `Kredit Customer ${credit.paymentNumber} sudah di-refund. Batalkan refund-nya terlebih dahulu.`,
      vendor(side) ? VENDOR_CREDIT_REFUNDED : CUSTOMER_CREDIT_REFUNDED,
    );
  }
}

/**
 * The refusals of releaseDepositCreditInTx without its lock and writes, for a cancel that checks
 * the credit before its other work (services/salesReturnCancel.ts) and releases it at the end.
 */
export async function assertDepositCreditReleasableInTx(tx: Tx, paymentId: string, opts: ReleaseDepositCreditOptions): Promise<void> {
  assertReleasable(await loadCredit(tx, paymentId, opts.side), opts);
}

/**
 * Releases a credit made by createDepositCreditInTx: cancels its Payment and lowers the party's
 * cached deposit balance by its amount. Refused while any of it is applied to an invoice (an active
 * application, offsets included) or refunded (unless opts.checkRefunded is false): cancel those first.
 * Refused when already released, unless opts.allowReleased, which then writes nothing.
 */
export async function releaseDepositCreditInTx(tx: Tx, paymentId: string, opts: ReleaseDepositCreditOptions): Promise<DepositCredit> {
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`;
  const credit = await loadCredit(tx, paymentId, opts.side);
  assertReleasable(credit, opts);
  const whole = new Decimal(credit.amount.toString());
  // Released before (opts.allowReleased): nothing left to cancel or take off the counter.
  if (credit.status === 'Cancelled') return { id: credit.id, paymentNumber: credit.paymentNumber, amount: whole };
  const part = opts.part;
  if (part && (!part.gt(0) || !part.lt(whole) || !part.equals(part.toDecimalPlaces(2)))) {
    throw new Error(`releaseDepositCreditInTx: part ${part.toString()} of credit ${credit.paymentNumber} is not within (0, ${whole.toFixed(2)})`);
  }
  const amount = part ?? whole;
  await tx.payment.update({
    where: { id: credit.id },
    data: part
      ? { amount: whole.minus(part).toFixed(2) }
      : { status: 'Cancelled', cancelledAt: new Date(), ...(opts.trail ?? {}) },
  });
  await assertPartySideLocked(tx, credit.partyId, vendor(opts.side) ? 'PAYABLE' : 'RECEIVABLE');
  await tx.party.update({
    where: { id: credit.partyId },
    data: vendor(opts.side)
      ? { depositBalance: { decrement: amount.toFixed(2) } }
      : { customerDepositBalance: { decrement: amount.toFixed(2) } },
  });
  return { id: credit.id, paymentNumber: credit.paymentNumber, amount };
}

/**
 * Locks the active credits an overpaid Receive / Pay made (payments.source_payment_id), in id order,
 * after the caller locked or claimed the source payment (lock order step 0: a parent before its
 * children), and returns their ids. A cancel of the source releases them with
 * releaseDepositCreditInTx; refunds of the source are not credits and are not returned.
 */
export async function lockPaymentCreditsInTx(tx: Tx, sourcePaymentId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM payments
     WHERE source_payment_id = ${sourcePaymentId}
       AND payment_type IN ('CustomerDeposit', 'VendorDeposit')
       AND status <> 'Cancelled'
     ORDER BY id FOR UPDATE`;
  return rows.map((r) => r.id);
}
