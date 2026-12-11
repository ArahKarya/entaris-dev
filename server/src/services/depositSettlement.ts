/**
 * Deposit settlement, both sides (plan step 8 §2.5): applying a customer or supplier deposit to an
 * invoice and cancelling that application. The one helper for it; the deposit routes stay thin
 * (routes/vendorDeposits.ts, routes/customerDeposits.ts). The Supplier side came with PR-8.D1a and
 * the Customer side with PR-8.D1b; the dated offset and the refund as a Payment join in PR-8.D2 and
 * PR-8.D3a.
 *
 * Dates (owner decision #19, #21): the application date is the accounting date. It may not be
 * before the deposit's date or the invoice's date, nor after today's business day; its fiscal year
 * and period lock are checked by postJournal. applied_at stores it, and the journal carries it;
 * created_at keeps when the row was entered.
 *
 * Lock order (services/inventory/stockLocks.ts, step 8 §2.2):
 * - apply: the deposit Payment (0) -> [Customer: the AR account -> the sales invoice] / [Supplier:
 *   the purchase invoice (1a)] -> JV number -> accounts;
 * - cancel: the deposit Payment (0) -> the same invoice locks -> the application claim -> the
 *   journal void (accounts).
 * The Customer side takes AR before the invoice like a Receive, so an apply or a cancel never holds
 * the invoice while it waits for AR (lockArThenSalesInvoiceInTx).
 */
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type { CustomerDepositApplication, Prisma, VendorDepositApplication } from '@prisma/client';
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
import { lockArThenSalesInvoiceInTx, setSalesInvoiceOutstandingInTx } from './salesInvoiceStatus';
import { voidDepositApplicationJournalInTx } from './depositApplicationCancel';

type Tx = Prisma.TransactionClient;
type DecimalLike = Decimal.Value | { toString(): string } | null | undefined;
type JournalWithItems = Prisma.JournalEntryGetPayload<{ include: { items: true } }>;

export type DepositSettlementSide = 'VENDOR' | 'CUSTOMER';

/** Error code: the application date is before the deposit's date. */
export const DEPOSIT_APPLY_BEFORE_DEPOSIT = 'DEPOSIT_APPLY_BEFORE_DEPOSIT';
/** Error code: the application date is before the invoice's date. */
export const DEPOSIT_APPLY_BEFORE_INVOICE = 'DEPOSIT_APPLY_BEFORE_INVOICE';
/** Error code: the application date is after today's business day. */
export const DEPOSIT_APPLY_FUTURE_DATE = 'DEPOSIT_APPLY_FUTURE_DATE';

interface SettlementInvoice {
  id: string;
  invoiceNumber: string;
  partyId: string;
  status: string;
  date: Date;
  outstanding: DecimalLike;
}

interface SettlementApplication {
  id: string;
  isCancelled: boolean;
  appliedAmount: DecimalLike;
  appliedAt: Date;
  invoiceId: string;
  partyId: string;
  journalEntry: JournalWithItems | null;
}

interface NewApplication {
  id: string;
  depositPaymentId: string;
  invoiceId: string;
  appliedAmount: string;
  journalEntryId: string;
  appliedAt: Date;
  /** The entry moment (created_at); applied_at is the accounting date. */
  createdAt: Date;
  createdBy: string;
}

/**
 * What differs between the two sides: the deposit type and accounts, the invoice table and its
 * outstanding helper, the party counter and the application table. The journal of an application
 * debits `debitRole` and credits `creditRole`, both lines with the party.
 */
interface Side {
  paymentType: 'VendorDeposit' | 'CustomerDeposit';
  debitRole: 'AP' | 'CUSTOMER_DEPOSIT';
  creditRole: 'VENDOR_DEPOSIT' | 'AR';
  narration: string;
  lineDescription: string;
  notThisType: string;
  partyMismatch: string;
  invoiceNotFound: string;
  /** Lock step after the deposit Payment: PI (1a), or AR then SI. */
  lockInvoice(tx: Tx, invoiceId: string): Promise<void>;
  activeApplications(tx: Tx, depositId: string): Promise<Array<{ appliedAmount: DecimalLike }>>;
  findInvoice(tx: Tx, invoiceId: string): Promise<SettlementInvoice | null>;
  moveOutstanding(tx: Tx, invoiceId: string, delta: Decimal): Promise<unknown>;
  /** Moves the party's cached deposit counter by `delta` (negative = used). */
  moveCounter(tx: Tx, partyId: string, delta: Decimal): Promise<unknown>;
  createApplication(tx: Tx, data: NewApplication): Promise<VendorDepositApplication | CustomerDepositApplication>;
  applicationKeys(tx: Tx, applicationId: string): Promise<{ depositPaymentId: string; invoiceId: string } | null>;
  loadApplication(tx: Tx, applicationId: string): Promise<SettlementApplication>;
  claimApplication(tx: Tx, applicationId: string): Promise<unknown>;
}

const cancelledNow = () => ({ isCancelled: true as const, cancelledAt: new Date() });

const SIDES: Record<DepositSettlementSide, Side> = {
  VENDOR: {
    paymentType: 'VendorDeposit',
    debitRole: 'AP',
    creditRole: 'VENDOR_DEPOSIT',
    narration: 'Aplikasi Uang Muka',
    lineDescription: 'Aplikasi UM',
    notThisType: 'Pembayaran bukan tipe Uang Muka Supplier.',
    partyMismatch: 'Deposit dan invoice harus dari supplier yang sama.',
    invoiceNotFound: 'Invoice pembelian tidak ditemukan.',
    lockInvoice: async (tx, invoiceId) => {
      await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${invoiceId} FOR UPDATE`;
    },
    activeApplications: (tx, depositId) => tx.vendorDepositApplication.findMany({
      where: { depositPaymentId: depositId, isCancelled: false }, select: { appliedAmount: true },
    }),
    findInvoice: (tx, invoiceId) => tx.purchaseInvoice.findUnique({ where: { id: invoiceId } }),
    moveOutstanding: (tx, invoiceId, delta) => setPurchaseInvoiceOutstandingInTx(tx, invoiceId, { delta }),
    moveCounter: (tx, partyId, delta) => tx.party.update({
      where: { id: partyId }, data: { depositBalance: { increment: delta.toFixed(2) } },
    }),
    createApplication: (tx, { invoiceId, ...data }) => tx.vendorDepositApplication.create({
      data: { ...data, purchaseInvoiceId: invoiceId },
    }),
    applicationKeys: async (tx, applicationId) => {
      const row = await tx.vendorDepositApplication.findUnique({
        where: { id: applicationId }, select: { depositPaymentId: true, purchaseInvoiceId: true },
      });
      return row && { depositPaymentId: row.depositPaymentId, invoiceId: row.purchaseInvoiceId };
    },
    loadApplication: async (tx, applicationId) => {
      const row = await tx.vendorDepositApplication.findUniqueOrThrow({
        where: { id: applicationId },
        include: { purchaseInvoice: { select: { partyId: true } }, journalEntry: { include: { items: true } } },
      });
      return { ...row, invoiceId: row.purchaseInvoiceId, partyId: row.purchaseInvoice.partyId };
    },
    claimApplication: (tx, applicationId) => claimCancel(tx.vendorDepositApplication, applicationId, cancelledNow()),
  },
  CUSTOMER: {
    paymentType: 'CustomerDeposit',
    debitRole: 'CUSTOMER_DEPOSIT',
    creditRole: 'AR',
    narration: 'Aplikasi Uang Muka Pelanggan',
    lineDescription: 'Aplikasi UM Pelanggan',
    notThisType: 'Pembayaran bukan tipe Uang Muka Customer.',
    partyMismatch: 'Deposit dan invoice harus dari customer yang sama.',
    invoiceNotFound: 'Invoice penjualan tidak ditemukan.',
    lockInvoice: (tx, invoiceId) => lockArThenSalesInvoiceInTx(tx, invoiceId),
    activeApplications: (tx, depositId) => tx.customerDepositApplication.findMany({
      where: { depositPaymentId: depositId, isCancelled: false }, select: { appliedAmount: true },
    }),
    findInvoice: (tx, invoiceId) => tx.salesInvoice.findUnique({ where: { id: invoiceId } }),
    moveOutstanding: (tx, invoiceId, delta) => setSalesInvoiceOutstandingInTx(tx, invoiceId, { delta }),
    moveCounter: (tx, partyId, delta) => tx.party.update({
      where: { id: partyId }, data: { customerDepositBalance: { increment: delta.toFixed(2) } },
    }),
    createApplication: (tx, { invoiceId, ...data }) => tx.customerDepositApplication.create({
      data: { ...data, salesInvoiceId: invoiceId },
    }),
    applicationKeys: async (tx, applicationId) => {
      const row = await tx.customerDepositApplication.findUnique({
        where: { id: applicationId }, select: { depositPaymentId: true, salesInvoiceId: true },
      });
      return row && { depositPaymentId: row.depositPaymentId, invoiceId: row.salesInvoiceId };
    },
    loadApplication: async (tx, applicationId) => {
      const row = await tx.customerDepositApplication.findUniqueOrThrow({
        where: { id: applicationId },
        include: { salesInvoice: { select: { partyId: true } }, journalEntry: { include: { items: true } } },
      });
      return { ...row, invoiceId: row.salesInvoiceId, partyId: row.salesInvoice.partyId };
    },
    claimApplication: (tx, applicationId) => claimCancel(tx.customerDepositApplication, applicationId, cancelledNow()),
  },
};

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
 * postJournal (Supplier: DR AP / CR VENDOR_DEPOSIT; Customer: DR CUSTOMER_DEPOSIT / CR AR; both lines
 * with the party; sourceType DEPOSIT_OFFSET, sourceKey DEPOSIT_APPLICATION:<application id>), the
 * invoice outstanding through its helper, the party's deposit counter down, and the application row
 * dated `date`. The deposit may not give more than depositRemaining, so a refunded part stays out.
 */
export async function applyDepositInTx(
  tx: Tx,
  input: ApplyDepositInput,
): Promise<VendorDepositApplication | CustomerDepositApplication> {
  const side = SIDES[input.side];
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${input.depositId} FOR UPDATE`;
  await side.lockInvoice(tx, input.invoiceId);

  const deposit = await tx.payment.findUnique({ where: { id: input.depositId } });
  if (!deposit) throw new BusinessError('Deposit tidak ditemukan.');
  if (deposit.paymentType !== side.paymentType) throw new BusinessError(side.notThisType);
  if (deposit.status !== 'Submitted') throw new BusinessError('Deposit sudah dibatalkan.');

  const invoice = await side.findInvoice(tx, input.invoiceId);
  if (!invoice) throw new BusinessError(side.invoiceNotFound);
  if (invoice.status === 'Cancelled') throw new BusinessError('Invoice sudah dibatalkan.');
  if (invoice.status === 'Paid') throw new BusinessError('Invoice sudah lunas.');
  if (deposit.partyId !== invoice.partyId) throw new BusinessError(side.partyMismatch);

  assertApplyDate(input.date, deposit, invoice);

  const amount = new Decimal(input.amount).toDecimalPlaces(2);
  const remaining = depositRemaining({ ...deposit, applications: await side.activeApplications(tx, deposit.id) });
  if (amount.gt(remaining)) throw new BusinessError(`Sisa deposit hanya Rp ${remaining.toFixed(2)}. Tidak cukup.`);
  const outstanding = toDecimal(invoice.outstanding);
  if (amount.gt(outstanding)) throw new BusinessError(`Sisa outstanding invoice hanya Rp ${outstanding.toFixed(2)}.`);

  await side.moveOutstanding(tx, invoice.id, amount.neg());

  const date = new Date(`${input.date}T00:00:00.000Z`);
  const applicationId = randomUUID();
  const [debitAccount, creditAccount] = [await mappedAccount(tx, side.debitRole), await mappedAccount(tx, side.creditRole)];
  const description = `${side.lineDescription}: ${deposit.paymentNumber}`;
  const { journal } = await postJournal(tx, {
    date,
    narration: `${side.narration}: ${deposit.paymentNumber} → ${invoice.invoiceNumber}`,
    lines: [
      { accountId: debitAccount.id, partyId: invoice.partyId, debit: amount.toFixed(2), credit: '0', description },
      { accountId: creditAccount.id, partyId: invoice.partyId, debit: '0', credit: amount.toFixed(2), description },
    ],
    sourceType: 'DEPOSIT_OFFSET',
    sourceKey: sourceKeys.depositApplication(applicationId),
    createdBy: input.userId,
    accountRule: DOCUMENT_RULE,
    partyRule: 'strict',
  });

  await side.moveCounter(tx, invoice.partyId, amount.neg());
  await recalcPartyOutstanding(tx, invoice.partyId);

  return side.createApplication(tx, {
    id: applicationId,
    depositPaymentId: deposit.id,
    invoiceId: invoice.id,
    appliedAmount: amount.toFixed(2),
    journalEntryId: journal.id,
    appliedAt: date,
    createdAt: new Date(),
    createdBy: input.userId,
  });
}

export interface CancelApplicationInput {
  side: DepositSettlementSide;
  applicationId: string;
  trail: CancelTrail;
}

/**
 * Cancels one application: locks its deposit and invoice first (step 8 §2.2; the Customer side AR
 * before the invoice), claims the row (a second concurrent cancel gets STALE_STATUS), voids its
 * journal (PERIOD_CLOSED when that year is closed; a legacy application without a journal is checked
 * against applied_at), raises the invoice outstanding through its helper and the party's deposit
 * counter.
 */
export async function cancelApplicationInTx(tx: Tx, input: CancelApplicationInput): Promise<{ id: string; status: 'Cancelled' }> {
  const side = SIDES[input.side];
  const keys = await side.applicationKeys(tx, input.applicationId);
  if (!keys) throw new BusinessError('Aplikasi uang muka tidak ditemukan.');
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${keys.depositPaymentId} FOR UPDATE`;
  await side.lockInvoice(tx, keys.invoiceId);

  const application = await side.loadApplication(tx, input.applicationId);
  if (application.isCancelled) throw new BusinessError('Aplikasi sudah dibatalkan.');
  await side.claimApplication(tx, application.id);

  // Rejected when the journal's fiscal year is closed, or when the old Journal menu already cancelled
  // it (it reversed the deposit balance then). Legacy applications without a journal are checked
  // against the application date.
  if (application.journalEntry) {
    await voidDepositApplicationJournalInTx(tx, application.journalEntry, input.trail);
  } else {
    await assertPeriodOpen(tx, { date: application.appliedAt }, 'uang muka');
  }

  const amount = toDecimal(application.appliedAmount);
  await side.moveOutstanding(tx, application.invoiceId, amount);
  await side.moveCounter(tx, application.partyId, amount);
  await recalcPartyOutstanding(tx, application.partyId);

  return { id: application.id, status: 'Cancelled' };
}
