/**
 * Deposit settlement, both sides (plan step 8 §2.5): applying a customer or supplier deposit to an
 * invoice and cancelling that application. The one helper for it; the deposit routes stay thin
 * (routes/vendorDeposits.ts). The Supplier side is wired here (PR-8.D1a); the Customer side, the
 * dated offset and the refund as a Payment join in PR-8.D1b, PR-8.D2 and PR-8.D3a.
 *
 * Dates (owner decision #19, #21): the application date is the accounting date. It may not be
 * before the deposit's date or the invoice's date, nor after today's business day; its fiscal year
 * and period lock are checked by postJournal. applied_at stores it, and the journal carries it.
 *
 * Lock order (services/inventory/stockLocks.ts, step 8 §2.2):
 * - apply: the deposit Payment (0) -> the purchase invoice (1a) -> JV number -> accounts;
 * - cancel: the deposit Payment (0) -> the purchase invoice (1a) -> the application claim -> the
 *   journal void (accounts).
 */
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { Prisma, VendorDepositApplication } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { businessToday } from '../utils/businessDate';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { claimCancel, type CancelTrail } from '../utils/cancelClaim';
import { assertPeriodOpen, businessDay } from '../utils/periodGuard';
import { postJournal } from './ledger/postJournal';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { sourceKeys } from './ledger/journalSource';
import { mappedAccount } from './systemAccounts';
import { setPurchaseInvoiceOutstandingInTx } from './purchaseInvoiceStatus';
import { voidDepositApplicationJournalInTx } from './depositApplicationCancel';

type Tx = Prisma.TransactionClient;
type DecimalLike = Decimal.Value | { toString(): string } | null | undefined;

/** Sides wired so far; 'CUSTOMER' joins with PR-8.D1b. */
export type DepositSettlementSide = 'VENDOR';

/** Error code: the application date is before the deposit's date. */
export const DEPOSIT_APPLY_BEFORE_DEPOSIT = 'DEPOSIT_APPLY_BEFORE_DEPOSIT';
/** Error code: the application date is before the invoice's date. */
export const DEPOSIT_APPLY_BEFORE_INVOICE = 'DEPOSIT_APPLY_BEFORE_INVOICE';
/** Error code: the application date is after today's business day. */
export const DEPOSIT_APPLY_FUTURE_DATE = 'DEPOSIT_APPLY_FUTURE_DATE';

const SIDES = {
  VENDOR: {
    paymentType: 'VendorDeposit',
    depositRole: 'VENDOR_DEPOSIT',
    invoiceRole: 'AP',
    notThisType: 'Pembayaran bukan tipe Uang Muka Supplier.',
    partyMismatch: 'Deposit dan invoice harus dari supplier yang sama.',
  },
} as const;

const toDecimal = (v: DecimalLike) => new Decimal(v === null || v === undefined ? 0 : v.toString());

/** The one remaining-deposit rule: amount − active applications − refunded. */
export function depositRemaining(d: {
  amount: DecimalLike;
  refundedAmount: DecimalLike;
  applications: ReadonlyArray<{ appliedAmount: DecimalLike }>;
}): Decimal {
  const applied = d.applications.reduce((sum, a) => sum.plus(toDecimal(a.appliedAmount)), new Decimal(0));
  return toDecimal(d.amount).minus(applied).minus(toDecimal(d.refundedAmount));
}

export interface ApplyDepositInput {
  side: DepositSettlementSide;
  depositId: string;
  invoiceId: string;
  amount: Decimal.Value;
  /** Business day YYYY-MM-DD; the accounting date of the application and its journal. */
  date: string;
  userId: string;
}

/**
 * Refuses a date before the deposit or the invoice, or after today (business days). Stored dates
 * are read with periodGuard's businessDay, as postJournal reads the journal date: a date-only value
 * at UTC midnight keeps its calendar day under a negative offset.
 */
export function assertApplyDate(day: string, deposit: { paymentNumber: string; date: Date }, invoice: { invoiceNumber: string; date: Date }): void {
  const depositDay = businessDay(deposit.date);
  if (day < depositDay) {
    throw new BusinessError(
      `Tanggal aplikasi ${day} sebelum tanggal Uang Muka ${deposit.paymentNumber} (${depositDay}).`,
      DEPOSIT_APPLY_BEFORE_DEPOSIT,
    );
  }
  const invoiceDay = businessDay(invoice.date);
  if (day < invoiceDay) {
    throw new BusinessError(
      `Tanggal aplikasi ${day} sebelum tanggal Invoice ${invoice.invoiceNumber} (${invoiceDay}).`,
      DEPOSIT_APPLY_BEFORE_INVOICE,
    );
  }
  const today = businessToday();
  if (day > today) {
    throw new BusinessError(`Tanggal aplikasi ${day} melewati hari ini (${today}).`, DEPOSIT_APPLY_FUTURE_DATE);
  }
}

/**
 * Applies `amount` of a deposit to an invoice of the same party on `date`: one journal through
 * postJournal (Supplier: DR AP / CR VENDOR_DEPOSIT, both with the party; sourceType DEPOSIT_OFFSET,
 * sourceKey DEPOSIT_APPLICATION:<application id>), the invoice outstanding through its helper, the
 * party's deposit counter down, and the application row dated `date`.
 */
export async function applyDepositInTx(tx: Tx, input: ApplyDepositInput): Promise<VendorDepositApplication> {
  const side = SIDES[input.side];
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${input.depositId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${input.invoiceId} FOR UPDATE`;

  const deposit = await tx.payment.findUnique({
    where: { id: input.depositId },
    include: { depositApplications: { where: { isCancelled: false } } },
  });
  if (!deposit) throw new BusinessError('Deposit tidak ditemukan.');
  if (deposit.paymentType !== side.paymentType) throw new BusinessError(side.notThisType);
  if (deposit.status !== 'Submitted') throw new BusinessError('Deposit sudah dibatalkan.');

  const invoice = await tx.purchaseInvoice.findUnique({ where: { id: input.invoiceId } });
  if (!invoice) throw new BusinessError('Invoice pembelian tidak ditemukan.');
  if (invoice.status === 'Cancelled') throw new BusinessError('Invoice sudah dibatalkan.');
  if (invoice.status === 'Paid') throw new BusinessError('Invoice sudah lunas.');
  if (deposit.partyId !== invoice.partyId) throw new BusinessError(side.partyMismatch);

  assertApplyDate(input.date, deposit, invoice);

  const amount = new Decimal(input.amount).toDecimalPlaces(2);
  const remaining = depositRemaining({ ...deposit, applications: deposit.depositApplications });
  if (amount.gt(remaining)) throw new BusinessError(`Sisa deposit hanya Rp ${remaining.toFixed(2)}. Tidak cukup.`);
  const outstanding = new Decimal(invoice.outstanding.toString());
  if (amount.gt(outstanding)) throw new BusinessError(`Sisa outstanding invoice hanya Rp ${outstanding.toFixed(2)}.`);

  await setPurchaseInvoiceOutstandingInTx(tx, invoice.id, { delta: amount.neg() });

  const date = new Date(`${input.date}T00:00:00.000Z`);
  const applicationId = randomUUID();
  const [invoiceAccount, depositAccount] = [await mappedAccount(tx, side.invoiceRole), await mappedAccount(tx, side.depositRole)];
  const description = `Aplikasi UM: ${deposit.paymentNumber}`;
  const { journal } = await postJournal(tx, {
    date,
    narration: `Aplikasi Uang Muka: ${deposit.paymentNumber} → ${invoice.invoiceNumber}`,
    lines: [
      { accountId: invoiceAccount.id, partyId: invoice.partyId, debit: amount.toFixed(2), credit: '0', description },
      { accountId: depositAccount.id, partyId: invoice.partyId, debit: '0', credit: amount.toFixed(2), description },
    ],
    sourceType: 'DEPOSIT_OFFSET',
    sourceKey: sourceKeys.depositApplication(applicationId),
    createdBy: input.userId,
    accountRule: DOCUMENT_RULE,
    partyRule: 'strict',
  });

  await tx.party.update({ where: { id: invoice.partyId }, data: { depositBalance: { decrement: amount.toFixed(2) } } });
  await recalcPartyOutstanding(tx, invoice.partyId);

  return tx.vendorDepositApplication.create({
    data: {
      id: applicationId,
      depositPaymentId: deposit.id,
      purchaseInvoiceId: invoice.id,
      appliedAmount: amount.toFixed(2),
      journalEntryId: journal.id,
      appliedAt: date,
      createdBy: input.userId,
    },
  });
}

export interface CancelApplicationInput {
  side: DepositSettlementSide;
  applicationId: string;
  trail: CancelTrail;
}

/**
 * Cancels one application: locks its deposit and invoice first (step 8 §2.2), claims the row (a
 * second concurrent cancel gets STALE_STATUS), voids its journal (PERIOD_CLOSED when that year is
 * closed; a legacy application without a journal is checked against applied_at), raises the invoice
 * outstanding through its helper and the party's deposit counter.
 */
export async function cancelApplicationInTx(tx: Tx, input: CancelApplicationInput): Promise<{ id: string; status: 'Cancelled' }> {
  const found = await tx.vendorDepositApplication.findUnique({
    where: { id: input.applicationId },
    select: { depositPaymentId: true, purchaseInvoiceId: true },
  });
  if (!found) throw new BusinessError('Aplikasi uang muka tidak ditemukan.');
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${found.depositPaymentId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${found.purchaseInvoiceId} FOR UPDATE`;

  const application = await tx.vendorDepositApplication.findUniqueOrThrow({
    where: { id: input.applicationId },
    include: { purchaseInvoice: { select: { partyId: true } }, journalEntry: { include: { items: true } } },
  });
  if (application.isCancelled) throw new BusinessError('Aplikasi sudah dibatalkan.');
  await claimCancel(tx.vendorDepositApplication, application.id, { isCancelled: true, cancelledAt: new Date() });

  // Rejected when the journal's fiscal year is closed, or when the old Journal menu already cancelled
  // it (it reversed the deposit balance then). Legacy applications without a journal are checked
  // against the application date.
  if (application.journalEntry) {
    await voidDepositApplicationJournalInTx(tx, application.journalEntry, input.trail);
  } else {
    await assertPeriodOpen(tx, { date: application.appliedAt }, 'uang muka');
  }

  const amount = new Decimal(application.appliedAmount.toString());
  await setPurchaseInvoiceOutstandingInTx(tx, application.purchaseInvoiceId, { delta: amount });
  const partyId = application.purchaseInvoice.partyId;
  await tx.party.update({ where: { id: partyId }, data: { depositBalance: { increment: amount.toFixed(2) } } });
  await recalcPartyOutstanding(tx, partyId);

  return { id: application.id, status: 'Cancelled' };
}
