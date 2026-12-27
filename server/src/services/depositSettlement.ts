/**
 * Deposit settlement, both sides (plan step 8 §2.5): applying a customer or supplier deposit to an
 * invoice, offsetting it against the party's open invoices, and cancelling an application. The one
 * helper for it; the deposit routes stay thin (routes/vendorDeposits.ts, routes/customerDeposits.ts).
 * The Supplier side came with PR-8.D1a, the Customer side with PR-8.D1b, the dated, targeted
 * offset with PR-8.D2 and the cash refund as a Payment document with PR-8.D3a.
 *
 * Dates (owner decision #19, #21): the application date is the accounting date. It may not be
 * before the deposit's date or the invoice's date, nor after today's business day; its fiscal year
 * and period lock are checked by postJournal. applied_at stores it, and the journal carries it;
 * created_at keeps when the row was entered.
 *
 * Lock order (services/inventory/stockLocks.ts, step 8 §2.2):
 * - apply: the deposit Payment (0) -> [Customer: the AR account -> the sales invoice] / [Supplier:
 *   the purchase invoice (1a)] -> JV number -> accounts;
 * - offset: the same, with every invoice it may touch locked in id order before any is read: the
 *   chosen ones, or for a FIFO offset every open invoice of the party dated on or before the offset;
 * - cancel: the deposit Payment (0) -> the same invoice locks -> the application claim -> the
 *   journal void (accounts);
 * - refund: the deposit Payment (0) -> PAY number -> accounts; the refund Payment is created, not
 *   locked. With an offset in the same request the PAY number is taken once the offset's invoices
 *   are locked, before its JV numbers and journals (reserveDepositRefundNumberInTx). Its cancel:
 *   the deposit Payment (0) -> the refund Payment (0, the child after its parent) -> the claim ->
 *   the journal void (accounts).
 * The Customer side takes AR before the invoice like a Receive, so an apply or a cancel never holds
 * the invoice while it waits for AR (lockArThenSalesInvoiceInTx).
 */
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { Prisma, type CustomerDepositApplication, type Payment, type VendorDepositApplication } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { addDays, businessToday, startOfBusinessDay } from '../utils/businessDate';
import { generateDocumentNumber } from '../utils/documentNumber';
import { getOpenFiscalYear } from '../utils/fiscalYear';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { claimCancel, STALE_STATUS, type CancelTrail } from '../utils/cancelClaim';
import { assertPeriodOpen, businessDay } from '../utils/periodGuard';
import { postJournal } from './ledger/postJournal';
import type { JournalLineInput } from '../utils/journalLineRules';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { sourceKeys } from './ledger/journalSource';
import { cashAccountNotMappedError, mappedAccount, systemAccounts } from './systemAccounts';
import { setPurchaseInvoiceOutstandingInTx } from './purchaseInvoiceStatus';
import { lockArThenSalesInvoiceInTx, OUTSTANDING_TOLERANCE, setSalesInvoiceOutstandingInTx } from './salesInvoiceStatus';
import { voidDepositApplicationJournalInTx } from './depositApplicationCancel';
import {
  lockRevisionCreditsInTx, planRevisionCreditReleaseInTx, releaseRevisionCreditsInTx, revisionCreditAccountIds,
} from './purchaseRevisionCredit';
import { lockAccounts } from './coa/accountStructure';
import {
  cancelDepositRefundJournalInTx, DEPOSIT_REFUND_MISMATCH, depositRefundSourceKey, type CancelDepositRefundJournalResult,
} from './depositRefundCancel';
import { STALE_STATUS_ERROR } from './paymentRequestRules';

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
/** Error code: the chosen offset invoices do not add up to the offset amount. */
export const DEPOSIT_OFFSET_ALLOCATION_SUM = 'DEPOSIT_OFFSET_ALLOCATION_SUM';
/** Error code: a chosen offset invoice is missing, of another party, not open, chosen twice, or owes less. */
export const DEPOSIT_OFFSET_ALLOCATION_INVALID = 'DEPOSIT_OFFSET_ALLOCATION_INVALID';
/** Error code: the party's open invoices dated on or before the offset owe less than the offset. */
export const DEPOSIT_OFFSET_SHORT = 'DEPOSIT_OFFSET_SHORT';
/** Error code: the offset is more than the deposit's remaining amount. */
export const DEPOSIT_OFFSET_EXCEEDS_REMAINING = 'DEPOSIT_OFFSET_EXCEEDS_REMAINING';
/** Error code: the refund date is before the deposit's date. */
export const DEPOSIT_REFUND_BEFORE_DEPOSIT = 'DEPOSIT_REFUND_BEFORE_DEPOSIT';
/** Error code: the refund date is after today's business day. */
export const DEPOSIT_REFUND_FUTURE_DATE = 'DEPOSIT_REFUND_FUTURE_DATE';
/** Error code: the cash refund is more than the deposit's remaining amount. */
export const DEPOSIT_REFUND_EXCEEDS_REMAINING = 'DEPOSIT_REFUND_EXCEEDS_REMAINING';
/** Error code: no refund Payment of this side with that id. */
export const DEPOSIT_REFUND_NOT_FOUND = 'DEPOSIT_REFUND_NOT_FOUND';

/** Invoice statuses an offset may settle. */
const OPEN_STATUSES = ['Submitted', 'PartiallyPaid', 'Overdue'] as const;

interface SettlementInvoice {
  id: string;
  invoiceNumber: string;
  partyId: string;
  status: string;
  date: Date;
  dueDate: Date | null;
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
  /** The Payment type of a cash refund of this side's deposit; its parent is the deposit. */
  refundType: 'VendorDepositRefund' | 'CustomerDepositRefund';
  depositRole: 'VENDOR_DEPOSIT' | 'CUSTOMER_DEPOSIT';
  /** Narration prefix of a refund journal, the one legacy refunds carry (services/depositRefundCancel.ts). */
  refundNarration: string;
  /** The side name of services/depositRefundCancel.ts. */
  refundSide: 'vendor' | 'customer';
  /** The refund journal: Supplier DR cash / CR VENDOR_DEPOSIT, Customer DR CUSTOMER_DEPOSIT / CR cash. */
  refundLines(cashAccountId: string, depositAccountId: string, partyId: string, amount: string, description: string): JournalLineInput[];
  narration: string;
  lineDescription: string;
  notThisType: string;
  partyMismatch: string;
  invoiceNotFound: string;
  /** The FIFO offset left `rest` unplaced. */
  offsetShort(rest: string): string;
  /** Lock step after the deposit Payment: PI (1a), or AR then SI. */
  lockInvoice(tx: Tx, invoiceId: string): Promise<void>;
  /** The same step for several invoices, in id order. */
  lockInvoices(tx: Tx, invoiceIds: readonly string[]): Promise<void>;
  /** The same step for every open invoice of the party dated before `before`, in id order; returns their ids. */
  lockOpenInvoices(tx: Tx, partyId: string, before: Date): Promise<string[]>;
  activeApplications(tx: Tx, depositId: string): Promise<Array<{ appliedAmount: DecimalLike }>>;
  findInvoice(tx: Tx, invoiceId: string): Promise<SettlementInvoice | null>;
  findInvoices(tx: Tx, invoiceIds: readonly string[]): Promise<SettlementInvoice[]>;
  moveOutstanding(tx: Tx, invoiceId: string, delta: Decimal): Promise<unknown>;
  /** Moves the party's cached deposit counter by `delta` (negative = used). */
  moveCounter(tx: Tx, partyId: string, delta: Decimal): Promise<unknown>;
  createApplication(tx: Tx, data: NewApplication): Promise<VendorDepositApplication | CustomerDepositApplication>;
  applicationKeys(tx: Tx, applicationId: string): Promise<{ depositPaymentId: string; invoiceId: string } | null>;
  loadApplication(tx: Tx, applicationId: string): Promise<SettlementApplication>;
  claimApplication(tx: Tx, applicationId: string): Promise<unknown>;
}

const cancelledNow = () => ({ isCancelled: true as const, cancelledAt: new Date() });

/** A stored DateTime column holds the UTC wall clock (timestamp without time zone). */
const utcTimestamp = (instant: Date) => instant.toISOString().slice(0, 23);

/** The AR account row, the first lock of the Customer side (step 8 §2.2). */
async function lockAr(tx: Tx): Promise<void> {
  const ar = await systemAccounts.getAccount('AR');
  await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${ar.id} FOR UPDATE`;
}

const SIDES: Record<DepositSettlementSide, Side> = {
  VENDOR: {
    paymentType: 'VendorDeposit',
    debitRole: 'AP',
    creditRole: 'VENDOR_DEPOSIT',
    refundType: 'VendorDepositRefund',
    depositRole: 'VENDOR_DEPOSIT',
    refundNarration: 'Refund UM Vendor',
    refundSide: 'vendor',
    refundLines: (cashAccountId, depositAccountId, partyId, amount, description) => [
      { accountId: cashAccountId, debit: amount, credit: '0', description },
      { accountId: depositAccountId, partyId, debit: '0', credit: amount, description },
    ],
    narration: 'Aplikasi Uang Muka',
    lineDescription: 'Aplikasi UM',
    notThisType: 'Pembayaran bukan tipe Uang Muka Supplier.',
    partyMismatch: 'Uang muka dan invoice harus dari supplier yang sama.',
    invoiceNotFound: 'Invoice pembelian tidak ditemukan.',
    offsetShort: (rest) => `Hutang supplier tidak cukup untuk offset. Sisa offset yang tidak teralokasi: Rp ${rest}.`,
    lockInvoice: async (tx, invoiceId) => {
      await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${invoiceId} FOR UPDATE`;
    },
    lockInvoices: async (tx, invoiceIds) => {
      await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id IN (${Prisma.join(invoiceIds)}) ORDER BY id FOR UPDATE`;
    },
    lockOpenInvoices: async (tx, partyId, before) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM purchase_invoices WHERE party_id = ${partyId} AND status IN ('Submitted', 'PartiallyPaid', 'Overdue') AND date < ${utcTimestamp(before)}::timestamp ORDER BY id FOR UPDATE`;
      return rows.map((r) => r.id);
    },
    activeApplications: (tx, depositId) => tx.vendorDepositApplication.findMany({
      where: { depositPaymentId: depositId, isCancelled: false }, select: { appliedAmount: true },
    }),
    findInvoice: (tx, invoiceId) => tx.purchaseInvoice.findUnique({ where: { id: invoiceId } }),
    findInvoices: (tx, invoiceIds) => tx.purchaseInvoice.findMany({ where: { id: { in: [...invoiceIds] } } }),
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
    refundType: 'CustomerDepositRefund',
    depositRole: 'CUSTOMER_DEPOSIT',
    refundNarration: 'Refund UM Pelanggan',
    refundSide: 'customer',
    refundLines: (cashAccountId, depositAccountId, partyId, amount, description) => [
      { accountId: depositAccountId, partyId, debit: amount, credit: '0', description },
      { accountId: cashAccountId, debit: '0', credit: amount, description },
    ],
    narration: 'Aplikasi Uang Muka Pelanggan',
    lineDescription: 'Aplikasi UM Pelanggan',
    notThisType: 'Pembayaran bukan tipe Uang Muka Customer.',
    partyMismatch: 'Uang muka dan invoice harus dari customer yang sama.',
    invoiceNotFound: 'Invoice penjualan tidak ditemukan.',
    offsetShort: (rest) => `Piutang customer tidak cukup untuk offset. Sisa offset yang tidak teralokasi: Rp ${rest}.`,
    lockInvoice: (tx, invoiceId) => lockArThenSalesInvoiceInTx(tx, invoiceId),
    lockInvoices: async (tx, invoiceIds) => {
      await lockAr(tx);
      await tx.$queryRaw`SELECT id FROM sales_invoices WHERE id IN (${Prisma.join(invoiceIds)}) ORDER BY id FOR UPDATE`;
    },
    lockOpenInvoices: async (tx, partyId, before) => {
      await lockAr(tx);
      const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM sales_invoices WHERE party_id = ${partyId} AND status IN ('Submitted', 'PartiallyPaid', 'Overdue') AND date < ${utcTimestamp(before)}::timestamp ORDER BY id FOR UPDATE`;
      return rows.map((r) => r.id);
    },
    activeApplications: (tx, depositId) => tx.customerDepositApplication.findMany({
      where: { depositPaymentId: depositId, isCancelled: false }, select: { appliedAmount: true },
    }),
    findInvoice: (tx, invoiceId) => tx.salesInvoice.findUnique({ where: { id: invoiceId } }),
    findInvoices: (tx, invoiceIds) => tx.salesInvoice.findMany({ where: { id: { in: [...invoiceIds] } } }),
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

/*
 * Date checks in business days. Stored dates are read with periodGuard's businessDay, as postJournal
 * reads the journal date: a date-only value at UTC midnight keeps its calendar day under a negative
 * offset.
 */
function assertNotBeforeDeposit(day: string, deposit: { paymentNumber: string; date: Date }): void {
  const depositDay = businessDay(deposit.date);
  if (day < depositDay) {
    throw new BusinessError(
      `Tanggal aplikasi ${day} sebelum tanggal Uang Muka ${deposit.paymentNumber} (${depositDay}).`,
      DEPOSIT_APPLY_BEFORE_DEPOSIT,
    );
  }
}

function assertNotBeforeInvoice(day: string, invoice: { invoiceNumber: string; date: Date }): void {
  const invoiceDay = businessDay(invoice.date);
  if (day < invoiceDay) {
    throw new BusinessError(
      `Tanggal aplikasi ${day} sebelum tanggal Invoice ${invoice.invoiceNumber} (${invoiceDay}).`,
      DEPOSIT_APPLY_BEFORE_INVOICE,
    );
  }
}

function assertNotFuture(day: string): void {
  const today = businessToday();
  if (day > today) {
    throw new BusinessError(`Tanggal aplikasi ${day} melewati hari ini (${today}).`, DEPOSIT_APPLY_FUTURE_DATE);
  }
}

/** Refuses a date before the deposit or the invoice, or after today (business days). */
export function assertApplyDate(day: string, deposit: { paymentNumber: string; date: Date }, invoice: { invoiceNumber: string; date: Date }): void {
  assertNotBeforeDeposit(day, deposit);
  assertNotBeforeInvoice(day, invoice);
  assertNotFuture(day);
}

/** Reads the locked deposit and refuses another type or a cancelled one. */
async function loadDeposit(tx: Tx, side: Side, depositId: string): Promise<Payment> {
  const deposit = await tx.payment.findUnique({ where: { id: depositId } });
  if (!deposit) throw new BusinessError('Uang muka tidak ditemukan.');
  if (deposit.paymentType !== side.paymentType) throw new BusinessError(side.notThisType);
  if (deposit.status !== 'Submitted') throw new BusinessError('Uang muka sudah dibatalkan.');
  return deposit;
}

/**
 * Posts one application of a locked deposit to a locked invoice on `day`: the invoice outstanding
 * through its helper, one journal through postJournal, the party's deposit counter down, and the
 * application row. The caller checked the amount, the dates and the party; it recalculates the
 * party's outstanding once at the end.
 */
async function postApplicationInTx(
  tx: Tx,
  side: Side,
  deposit: Payment,
  invoice: SettlementInvoice,
  amount: Decimal,
  day: string,
  userId: string,
): Promise<VendorDepositApplication | CustomerDepositApplication> {
  await side.moveOutstanding(tx, invoice.id, amount.neg());

  const date = new Date(`${day}T00:00:00.000Z`);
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
    createdBy: userId,
    accountRule: DOCUMENT_RULE,
    partyRule: 'strict',
  });

  await side.moveCounter(tx, invoice.partyId, amount.neg());

  return side.createApplication(tx, {
    id: applicationId,
    depositPaymentId: deposit.id,
    invoiceId: invoice.id,
    appliedAmount: amount.toFixed(2),
    journalEntryId: journal.id,
    appliedAt: date,
    createdAt: new Date(),
    createdBy: userId,
  });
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

  const deposit = await loadDeposit(tx, side, input.depositId);

  const invoice = await side.findInvoice(tx, input.invoiceId);
  if (!invoice) throw new BusinessError(side.invoiceNotFound);
  if (invoice.status === 'Cancelled') throw new BusinessError('Invoice sudah dibatalkan.');
  if (invoice.status === 'Paid') throw new BusinessError('Invoice sudah lunas.');
  if (deposit.partyId !== invoice.partyId) throw new BusinessError(side.partyMismatch);

  assertApplyDate(input.date, deposit, invoice);

  const amount = new Decimal(input.amount).toDecimalPlaces(2);
  const remaining = depositRemaining({ ...deposit, applications: await side.activeApplications(tx, deposit.id) });
  if (amount.gt(remaining)) throw new BusinessError(`Sisa uang muka hanya Rp ${remaining.toFixed(2)}. Tidak cukup.`);
  const outstanding = toDecimal(invoice.outstanding);
  if (amount.gt(outstanding)) throw new BusinessError(`sisa tagihan Invoice hanya Rp ${outstanding.toFixed(2)}.`);

  const application = await postApplicationInTx(tx, side, deposit, invoice, amount, input.date, input.userId);
  await recalcPartyOutstanding(tx, invoice.partyId);
  return application;
}

export interface OffsetAllocation {
  invoiceId: string;
  amount: Decimal.Value;
}

export interface OffsetDepositInput {
  side: DepositSettlementSide;
  depositId: string;
  /** Business day YYYY-MM-DD; the accounting date of every application and journal of the offset. */
  date: string;
  amount: Decimal.Value;
  /** The invoices to settle and how much each; absent or empty = FIFO over the party's open invoices. */
  allocations?: ReadonlyArray<OffsetAllocation>;
  userId: string;
  /**
   * Runs once the invoices are locked, before any number or journal: an offset with a cash refund
   * in the same request takes the refund's PAY number here, so the number (step 3) comes before
   * the account rows (step 4) the offset journals lock (step 8 §2.2).
   */
  afterInvoiceLocks?: () => Promise<void>;
}

interface OffsetLine {
  invoice: SettlementInvoice;
  amount: Decimal;
}

const isOpen = (status: string) => (OPEN_STATUSES as readonly string[]).includes(status);

/** Checks the chosen invoices (already locked) against the deposit, the date and the amount. */
function chosenLines(
  side: Side,
  deposit: Payment,
  day: string,
  amount: Decimal,
  allocations: ReadonlyArray<OffsetAllocation>,
  invoices: readonly SettlementInvoice[],
): OffsetLine[] {
  const byId = new Map(invoices.map((inv) => [inv.id, inv]));
  const seen = new Set<string>();
  const lines = allocations.map((a): OffsetLine => {
    const invoice = byId.get(a.invoiceId);
    if (!invoice) throw new BusinessError(side.invoiceNotFound, DEPOSIT_OFFSET_ALLOCATION_INVALID);
    if (seen.has(invoice.id)) {
      throw new BusinessError(`Invoice ${invoice.invoiceNumber} dipilih lebih dari sekali.`, DEPOSIT_OFFSET_ALLOCATION_INVALID);
    }
    seen.add(invoice.id);
    if (invoice.partyId !== deposit.partyId) throw new BusinessError(side.partyMismatch, DEPOSIT_OFFSET_ALLOCATION_INVALID);
    if (!isOpen(invoice.status)) {
      throw new BusinessError(`Invoice ${invoice.invoiceNumber} tidak terbuka untuk offset.`, DEPOSIT_OFFSET_ALLOCATION_INVALID);
    }
    assertNotBeforeInvoice(day, invoice);
    const lineAmount = new Decimal(a.amount).toDecimalPlaces(2);
    const outstanding = toDecimal(invoice.outstanding);
    if (lineAmount.lte(0) || lineAmount.gt(outstanding)) {
      throw new BusinessError(
        `sisa tagihan Invoice ${invoice.invoiceNumber} hanya Rp ${outstanding.toFixed(2)}.`,
        DEPOSIT_OFFSET_ALLOCATION_INVALID,
      );
    }
    return { invoice, amount: lineAmount };
  });
  const total = lines.reduce((sum, l) => sum.plus(l.amount), new Decimal(0));
  if (!total.eq(amount)) {
    throw new BusinessError(
      `Jumlah per Invoice Rp ${total.toFixed(2)} tidak sama dengan jumlah offset Rp ${amount.toFixed(2)}.`,
      DEPOSIT_OFFSET_ALLOCATION_SUM,
    );
  }
  return lines;
}

/**
 * FIFO by due date (the invoice date when there is none), then number, over the locked invoices; an
 * invoice is checked again for being open as it is read.
 */
function fifoLines(side: Side, day: string, amount: Decimal, invoices: readonly SettlementInvoice[]): OffsetLine[] {
  const key = (inv: SettlementInvoice) => (inv.dueDate ?? inv.date).getTime();
  const candidates = invoices
    .filter((inv) => isOpen(inv.status) && businessDay(inv.date) <= day && toDecimal(inv.outstanding).gt(OUTSTANDING_TOLERANCE))
    .sort((a, b) => key(a) - key(b) || a.invoiceNumber.localeCompare(b.invoiceNumber) || a.id.localeCompare(b.id));
  const lines: OffsetLine[] = [];
  let rest = amount;
  for (const invoice of candidates) {
    if (rest.lte(0)) break;
    const take = Decimal.min(toDecimal(invoice.outstanding), rest);
    lines.push({ invoice, amount: take });
    rest = rest.minus(take);
  }
  if (rest.gt(OUTSTANDING_TOLERANCE)) throw new BusinessError(side.offsetShort(rest.toFixed(2)), DEPOSIT_OFFSET_SHORT);
  return lines;
}

/**
 * Offsets `amount` of a deposit against the party's invoices on `date` (E5-R7, E4-R8): one
 * application with its own journal per invoice (owner decision #21), each through the same posting
 * as an apply. With `allocations` only the chosen invoices are locked and settled, by the amounts
 * given, which must add up to `amount`. Without them (or with an empty list) every open invoice of
 * the party dated on or before `date` is locked (Customer: after AR; id order) and only the rows
 * locked are read, so an invoice that opens after the lock stays out; the offset settles them by due
 * date, then number; a shortfall over 0.01 is refused. Invoices dated after the offset
 * never take part. The date may not be before the deposit nor after today.
 */
export async function offsetDepositInTx(
  tx: Tx,
  input: OffsetDepositInput,
): Promise<Array<VendorDepositApplication | CustomerDepositApplication>> {
  const side = SIDES[input.side];
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${input.depositId} FOR UPDATE`;
  const deposit = await loadDeposit(tx, side, input.depositId);
  assertNotBeforeDeposit(input.date, deposit);
  assertNotFuture(input.date);

  const allocations = input.allocations?.length ? input.allocations : null;
  const chosenIds = allocations && [...new Set(allocations.map((a) => a.invoiceId))];
  let lockedIds: string[];
  if (chosenIds) {
    await side.lockInvoices(tx, chosenIds);
    lockedIds = chosenIds;
  } else {
    lockedIds = await side.lockOpenInvoices(tx, deposit.partyId, latestStartOf(addDays(input.date, 1)));
  }
  if (input.afterInvoiceLocks) await input.afterInvoiceLocks();

  const amount = new Decimal(input.amount).toDecimalPlaces(2);
  const remaining = depositRemaining({ ...deposit, applications: await side.activeApplications(tx, deposit.id) });
  if (amount.gt(remaining)) {
    throw new BusinessError(`Sisa uang muka hanya Rp ${remaining.toFixed(2)}. Tidak cukup.`, DEPOSIT_OFFSET_EXCEEDS_REMAINING);
  }

  const invoices = lockedIds.length > 0 ? await side.findInvoices(tx, lockedIds) : [];
  const lines = allocations
    ? chosenLines(side, deposit, input.date, amount, allocations, invoices)
    : fifoLines(side, input.date, amount, invoices);

  const applications = [];
  for (const line of lines) {
    applications.push(await postApplicationInTx(tx, side, deposit, line.invoice, line.amount, input.date, input.userId));
  }
  await recalcPartyOutstanding(tx, deposit.partyId);
  return applications;
}

/**
 * The later of the two instants a stored date of `day` may start at: UTC midnight (a date-only
 * value) and midnight in the business offset. Every invoice dated before `day` is below it.
 */
function latestStartOf(day: string): Date {
  const utc = new Date(`${day}T00:00:00.000Z`);
  const local = startOfBusinessDay(day);
  return utc > local ? utc : local;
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
  // A price revision of the purchase invoice that made a Supplier credit (PR-8.P9): its credit
  // Payments are locked with the deposit (step 0), before the invoice (1a).
  const revisionCredits = input.side === 'VENDOR' ? await lockRevisionCreditsInTx(tx, [keys.invoiceId]) : [];
  await side.lockInvoice(tx, keys.invoiceId);

  const application = await side.loadApplication(tx, input.applicationId);
  if (application.isCancelled) throw new BusinessError('Aplikasi sudah dibatalkan.');
  await side.claimApplication(tx, application.id);

  const amount = toDecimal(application.appliedAmount);
  // The cancel takes back only what would reopen the invoice beyond its grand total; unused credit
  // covers that need, else the cancel is refused (PI_REVISION_CREDIT_ACTIVE). The void and the
  // credit release journal lock their account rows together, in id order. Supplier side only: the
  // Customer invoice has no revision credit.
  const creditReleases = input.side === 'VENDOR'
    ? await planRevisionCreditReleaseInTx(tx, revisionCredits, new Map([[application.invoiceId, amount]]))
    : [];
  if (creditReleases.length > 0) {
    await lockAccounts(tx, [
      ...(application.journalEntry?.items.map((it) => it.accountId) ?? []), ...(await revisionCreditAccountIds(tx, creditReleases)),
    ]);
  }

  // Rejected when the journal's fiscal year is closed, or when the old Journal menu already cancelled
  // it (it reversed the deposit balance then). Legacy applications without a journal are checked
  // against the application date.
  if (application.journalEntry) {
    await voidDepositApplicationJournalInTx(tx, application.journalEntry, input.trail);
  } else {
    await assertPeriodOpen(tx, { date: application.appliedAt }, 'uang muka');
  }

  const released = (await releaseRevisionCreditsInTx(tx, creditReleases, { userId: input.trail.cancelledById, trail: input.trail }))
    .get(application.invoiceId) ?? new Decimal(0);
  await side.moveOutstanding(tx, application.invoiceId, amount.minus(released));
  await side.moveCounter(tx, application.partyId, amount);
  await recalcPartyOutstanding(tx, application.partyId);

  return { id: application.id, status: 'Cancelled' };
}

/** Refuses a refund dated before the deposit or after today (business days; owner decision #21). */
function assertRefundDate(day: string, deposit: { paymentNumber: string; date: Date }): void {
  const depositDay = businessDay(deposit.date);
  if (day < depositDay) {
    throw new BusinessError(
      `Tanggal refund ${day} sebelum tanggal Uang Muka ${deposit.paymentNumber} (${depositDay}).`,
      DEPOSIT_REFUND_BEFORE_DEPOSIT,
    );
  }
  const today = businessToday();
  if (day > today) {
    throw new BusinessError(`Tanggal refund ${day} melewati hari ini (${today}).`, DEPOSIT_REFUND_FUTURE_DATE);
  }
}

export interface RefundDepositInput {
  side: DepositSettlementSide;
  depositId: string;
  /** Business day YYYY-MM-DD; the date of the refund Payment and its journal. */
  date: string;
  cashAccountId: string;
  amount: Decimal.Value;
  notes?: string | null;
  userId: string;
  /** The PAY number taken earlier in the transaction for this date (reserveDepositRefundNumberInTx). */
  reserved?: ReservedRefundNumber;
}

/** A refund's PAY number taken before the posting that uses it. */
export interface ReservedRefundNumber {
  /** Business day YYYY-MM-DD the number was taken for. */
  date: string;
  paymentNumber: string;
}

/**
 * Takes the PAY number of a refund dated `day` ahead of its posting. A request that offsets and
 * refunds in one transaction calls it after the offset's invoice locks and before the offset's
 * journals (OffsetDepositInput.afterInvoiceLocks): taking it after those journals would hold AP or
 * AR while waiting for the PAY series, which a Pay or Receive takes the other way round.
 */
export async function reserveDepositRefundNumberInTx(tx: Tx, day: string): Promise<ReservedRefundNumber> {
  const date = new Date(`${day}T00:00:00.000Z`);
  const fiscalYear = await getOpenFiscalYear(tx, date);
  return { date: day, paymentNumber: await generateDocumentNumber(tx, 'PAY', date, fiscalYear.id) };
}

/**
 * Pays back `amount` of a deposit in cash on `date` (E5-R6): a refund Payment (VendorDepositRefund /
 * CustomerDepositRefund, sourcePaymentId = the deposit, PAY number, on the cash account) with its
 * journal JV-<PAY> through postJournal (Supplier: DR cash / CR VENDOR_DEPOSIT; Customer: DR
 * CUSTOMER_DEPOSIT / CR cash; the deposit line with the party; sourceType DEPOSIT_REFUND, sourceKey
 * DEPOSIT_REFUND:<deposit id> as before). The deposit's refundedAmount goes up and the party's
 * deposit counter down: the GL checks, the credit release and the cancel guard read them. The
 * amount may not exceed depositRemaining; the date may not be before the deposit nor after today.
 * The JV-<PAY> number keeps the journal out of /payments/cash-journals, where the Payment shows.
 */
export async function refundDepositInTx(tx: Tx, input: RefundDepositInput): Promise<Payment> {
  const side = SIDES[input.side];
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${input.depositId} FOR UPDATE`;
  const deposit = await loadDeposit(tx, side, input.depositId);
  assertRefundDate(input.date, deposit);

  const amount = new Decimal(input.amount).toDecimalPlaces(2);
  const remaining = depositRemaining({ ...deposit, applications: await side.activeApplications(tx, deposit.id) });
  if (amount.lte(0) || amount.gt(remaining)) {
    throw new BusinessError(`Sisa uang muka hanya Rp ${remaining.toFixed(2)}. Tidak cukup.`, DEPOSIT_REFUND_EXCEEDS_REMAINING);
  }
  const cashAccount = await tx.account.findUnique({ where: { id: input.cashAccountId } });
  if (!cashAccount) throw new BusinessError('Akun kas/bank tidak ditemukan.');
  if (!(await systemAccounts.isCashAccountId(cashAccount.id, tx))) throw cashAccountNotMappedError(cashAccount);

  const date = new Date(`${input.date}T00:00:00.000Z`);
  const fiscalYear = await getOpenFiscalYear(tx, date);
  if (input.reserved && input.reserved.date !== input.date) {
    throw new Error(`Refund number reserved for ${input.reserved.date}, refund dated ${input.date}.`);
  }
  const paymentNumber = input.reserved?.paymentNumber ?? await generateDocumentNumber(tx, 'PAY', date, fiscalYear.id);
  const depositAccount = await mappedAccount(tx, side.depositRole);
  const party = await tx.party.findUniqueOrThrow({ where: { id: deposit.partyId }, select: { name: true } });
  const description = `${side.refundNarration}: ${deposit.paymentNumber}`;
  const { journal } = await postJournal(tx, {
    date,
    narration: `${description} - ${party.name}`,
    lines: side.refundLines(cashAccount.id, depositAccount.id, deposit.partyId, amount.toFixed(2), description),
    sourceType: 'DEPOSIT_REFUND',
    sourceKey: depositRefundSourceKey(deposit.id),
    entryNumber: `JV-${paymentNumber}`,
    expectFiscalYearId: fiscalYear.id,
    createdBy: input.userId,
    accountRule: DOCUMENT_RULE,
    partyRule: 'strict',
  });

  const refund = await tx.payment.create({
    data: {
      paymentNumber,
      date,
      paymentType: side.refundType,
      partyId: deposit.partyId,
      accountId: cashAccount.id,
      amount: amount.toFixed(2),
      status: 'Submitted',
      referenceNo: deposit.paymentNumber,
      notes: input.notes ?? null,
      createdBy: input.userId,
      sourcePaymentId: deposit.id,
      journalEntryId: journal.id,
      fiscalYearId: fiscalYear.id,
      submittedAt: new Date(),
    },
  });
  await tx.payment.update({ where: { id: deposit.id }, data: { refundedAmount: { increment: amount.toFixed(2) } } });
  await side.moveCounter(tx, deposit.partyId, amount.neg());
  return refund;
}

export interface CancelDepositRefundInput {
  side: DepositSettlementSide;
  refundPaymentId: string;
  /** The deposit the caller addressed (a route with the deposit id); refused when it is not the parent. */
  depositId?: string;
  trail: CancelTrail;
}

export interface CancelledDepositRefund extends CancelDepositRefundJournalResult {
  id: string;
  paymentNumber: string;
  status: 'Cancelled';
}

/**
 * Cancels a refund Payment: locks its deposit, then the refund (parent before child, step 8 §2.2),
 * claims the refund (a second concurrent cancel gets STALE_STATUS), and voids its journal through
 * services/depositRefundCancel.ts, which lowers the deposit's refundedAmount and gives the party's
 * deposit counter back (PERIOD_CLOSED when the journal's year is closed). A Cancelled deposit is
 * allowed, as for a refund posted as a journal: it corrects a deposit cancelled while refunded.
 */
export async function cancelDepositRefundInTx(tx: Tx, input: CancelDepositRefundInput): Promise<CancelledDepositRefund> {
  const side = SIDES[input.side];
  const keys = await tx.payment.findUnique({ where: { id: input.refundPaymentId }, select: { paymentType: true, sourcePaymentId: true } });
  if (!keys || keys.paymentType !== side.refundType || !keys.sourcePaymentId) {
    throw new BusinessError('Refund uang muka tidak ditemukan.', DEPOSIT_REFUND_NOT_FOUND);
  }
  if (input.depositId && input.depositId !== keys.sourcePaymentId) {
    throw new BusinessError('Refund ini bukan refund dari uang muka tersebut.', DEPOSIT_REFUND_MISMATCH);
  }
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${keys.sourcePaymentId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${input.refundPaymentId} FOR UPDATE`;

  const refund = await tx.payment.findUniqueOrThrow({ where: { id: input.refundPaymentId } });
  if (refund.status === 'Cancelled') throw new BusinessError(STALE_STATUS_ERROR, STALE_STATUS);
  if (!refund.journalEntryId) throw new BusinessError('Refund uang muka ini tidak punya jurnal. Koreksi dengan jurnal manual.', DEPOSIT_REFUND_MISMATCH);
  await claimCancel(tx.payment, refund.id, { status: 'Cancelled', cancelledAt: new Date(), ...input.trail });

  const voided = await cancelDepositRefundJournalInTx(tx, {
    side: side.refundSide,
    depositId: keys.sourcePaymentId,
    journalEntryId: refund.journalEntryId,
    trail: input.trail,
    refundPaymentId: refund.id,
  });
  return { id: refund.id, paymentNumber: refund.paymentNumber, status: 'Cancelled', ...voided };
}

/**
 * The cancel of the refund route by journal id (kept for refunds posted as journals, owner decision
 * #20): a journal owned by a refund Payment of this side cancels that Payment, any other goes to
 * the journal cancel of services/depositRefundCancel.ts.
 */
export async function cancelDepositRefundByJournalInTx(
  tx: Tx,
  input: { side: DepositSettlementSide; depositId: string; journalEntryId: string; trail: CancelTrail },
): Promise<CancelDepositRefundJournalResult & { id?: string; paymentNumber?: string }> {
  const side = SIDES[input.side];
  const owner = await tx.payment.findUnique({ where: { journalEntryId: input.journalEntryId }, select: { id: true, paymentType: true } });
  if (owner?.paymentType === side.refundType) {
    return cancelDepositRefundInTx(tx, { side: input.side, refundPaymentId: owner.id, depositId: input.depositId, trail: input.trail });
  }
  return cancelDepositRefundJournalInTx(tx, {
    side: side.refundSide, depositId: input.depositId, journalEntryId: input.journalEntryId, trail: input.trail,
  });
}
