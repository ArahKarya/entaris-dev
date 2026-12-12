/**
 * Deposit settlement, both sides (plan step 8 §2.5): applying a customer or supplier deposit to an
 * invoice, offsetting it against the party's open invoices, and cancelling an application. The one
 * helper for it; the deposit routes stay thin (routes/vendorDeposits.ts, routes/customerDeposits.ts).
 * The Supplier side came with PR-8.D1a, the Customer side with PR-8.D1b and the dated, targeted
 * offset with PR-8.D2; the refund as a Payment joins in PR-8.D3a.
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
 *   journal void (accounts).
 * The Customer side takes AR before the invoice like a Receive, so an apply or a cancel never holds
 * the invoice while it waits for AR (lockArThenSalesInvoiceInTx).
 */
import { randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import { Prisma, type CustomerDepositApplication, type Payment, type VendorDepositApplication } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { addDays, businessToday, startOfBusinessDay } from '../utils/businessDate';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { claimCancel, type CancelTrail } from '../utils/cancelClaim';
import { assertPeriodOpen, businessDay } from '../utils/periodGuard';
import { postJournal } from './ledger/postJournal';
import { DOCUMENT_RULE } from './ledger/accountGuard';
import { sourceKeys } from './ledger/journalSource';
import { mappedAccount, systemAccounts } from './systemAccounts';
import { setPurchaseInvoiceOutstandingInTx } from './purchaseInvoiceStatus';
import { lockArThenSalesInvoiceInTx, OUTSTANDING_TOLERANCE, setSalesInvoiceOutstandingInTx } from './salesInvoiceStatus';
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
/** Error code: the chosen offset invoices do not add up to the offset amount. */
export const DEPOSIT_OFFSET_ALLOCATION_SUM = 'DEPOSIT_OFFSET_ALLOCATION_SUM';
/** Error code: a chosen offset invoice is missing, of another party, not open, chosen twice, or owes less. */
export const DEPOSIT_OFFSET_ALLOCATION_INVALID = 'DEPOSIT_OFFSET_ALLOCATION_INVALID';
/** Error code: the party's open invoices dated on or before the offset owe less than the offset. */
export const DEPOSIT_OFFSET_SHORT = 'DEPOSIT_OFFSET_SHORT';
/** Error code: the offset is more than the deposit's remaining amount. */
export const DEPOSIT_OFFSET_EXCEEDS_REMAINING = 'DEPOSIT_OFFSET_EXCEEDS_REMAINING';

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
  /** The same step for every open invoice of the party dated before `before`, in id order. */
  lockOpenInvoices(tx: Tx, partyId: string, before: Date): Promise<void>;
  activeApplications(tx: Tx, depositId: string): Promise<Array<{ appliedAmount: DecimalLike }>>;
  findInvoice(tx: Tx, invoiceId: string): Promise<SettlementInvoice | null>;
  findInvoices(tx: Tx, invoiceIds: readonly string[]): Promise<SettlementInvoice[]>;
  findOpenInvoices(tx: Tx, partyId: string, before: Date): Promise<SettlementInvoice[]>;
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
    narration: 'Aplikasi Uang Muka',
    lineDescription: 'Aplikasi UM',
    notThisType: 'Pembayaran bukan tipe Uang Muka Supplier.',
    partyMismatch: 'Deposit dan invoice harus dari supplier yang sama.',
    invoiceNotFound: 'Invoice pembelian tidak ditemukan.',
    offsetShort: (rest) => `Hutang supplier tidak cukup untuk offset. Sisa offset yang tidak teralokasi: Rp ${rest}.`,
    lockInvoice: async (tx, invoiceId) => {
      await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id = ${invoiceId} FOR UPDATE`;
    },
    lockInvoices: async (tx, invoiceIds) => {
      await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id IN (${Prisma.join(invoiceIds)}) ORDER BY id FOR UPDATE`;
    },
    lockOpenInvoices: async (tx, partyId, before) => {
      await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE party_id = ${partyId} AND status IN ('Submitted', 'PartiallyPaid', 'Overdue') AND date < ${utcTimestamp(before)}::timestamp ORDER BY id FOR UPDATE`;
    },
    activeApplications: (tx, depositId) => tx.vendorDepositApplication.findMany({
      where: { depositPaymentId: depositId, isCancelled: false }, select: { appliedAmount: true },
    }),
    findInvoice: (tx, invoiceId) => tx.purchaseInvoice.findUnique({ where: { id: invoiceId } }),
    findInvoices: (tx, invoiceIds) => tx.purchaseInvoice.findMany({ where: { id: { in: [...invoiceIds] } } }),
    findOpenInvoices: (tx, partyId, before) => tx.purchaseInvoice.findMany({
      where: { partyId, status: { in: [...OPEN_STATUSES] }, date: { lt: before } },
    }),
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
    offsetShort: (rest) => `Piutang customer tidak cukup untuk offset. Sisa offset yang tidak teralokasi: Rp ${rest}.`,
    lockInvoice: (tx, invoiceId) => lockArThenSalesInvoiceInTx(tx, invoiceId),
    lockInvoices: async (tx, invoiceIds) => {
      await lockAr(tx);
      await tx.$queryRaw`SELECT id FROM sales_invoices WHERE id IN (${Prisma.join(invoiceIds)}) ORDER BY id FOR UPDATE`;
    },
    lockOpenInvoices: async (tx, partyId, before) => {
      await lockAr(tx);
      await tx.$queryRaw`SELECT id FROM sales_invoices WHERE party_id = ${partyId} AND status IN ('Submitted', 'PartiallyPaid', 'Overdue') AND date < ${utcTimestamp(before)}::timestamp ORDER BY id FOR UPDATE`;
    },
    activeApplications: (tx, depositId) => tx.customerDepositApplication.findMany({
      where: { depositPaymentId: depositId, isCancelled: false }, select: { appliedAmount: true },
    }),
    findInvoice: (tx, invoiceId) => tx.salesInvoice.findUnique({ where: { id: invoiceId } }),
    findInvoices: (tx, invoiceIds) => tx.salesInvoice.findMany({ where: { id: { in: [...invoiceIds] } } }),
    findOpenInvoices: (tx, partyId, before) => tx.salesInvoice.findMany({
      where: { partyId, status: { in: [...OPEN_STATUSES] }, date: { lt: before } },
    }),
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
  if (!deposit) throw new BusinessError('Deposit tidak ditemukan.');
  if (deposit.paymentType !== side.paymentType) throw new BusinessError(side.notThisType);
  if (deposit.status !== 'Submitted') throw new BusinessError('Deposit sudah dibatalkan.');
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
  if (amount.gt(remaining)) throw new BusinessError(`Sisa deposit hanya Rp ${remaining.toFixed(2)}. Tidak cukup.`);
  const outstanding = toDecimal(invoice.outstanding);
  if (amount.gt(outstanding)) throw new BusinessError(`Sisa outstanding invoice hanya Rp ${outstanding.toFixed(2)}.`);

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
  /** The invoices to settle and how much each; absent = FIFO over the party's open invoices. */
  allocations?: ReadonlyArray<OffsetAllocation>;
  userId: string;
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
        `Sisa outstanding Invoice ${invoice.invoiceNumber} hanya Rp ${outstanding.toFixed(2)}.`,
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

/** FIFO by due date (the invoice date when there is none), then number, over the locked invoices. */
function fifoLines(side: Side, day: string, amount: Decimal, invoices: readonly SettlementInvoice[]): OffsetLine[] {
  const key = (inv: SettlementInvoice) => (inv.dueDate ?? inv.date).getTime();
  const candidates = invoices
    .filter((inv) => businessDay(inv.date) <= day && toDecimal(inv.outstanding).gt(OUTSTANDING_TOLERANCE))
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
 * given, which must add up to `amount`. Without them every open invoice of the party dated on or
 * before `date` is locked (Customer: after AR; id order) before any is read, and the offset settles
 * them by due date, then number; a shortfall over 0.01 is refused. Invoices dated after the offset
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

  const chosenIds = input.allocations ? [...new Set(input.allocations.map((a) => a.invoiceId))] : null;
  const before = latestStartOf(addDays(input.date, 1));
  if (chosenIds) {
    if (chosenIds.length > 0) await side.lockInvoices(tx, chosenIds);
  } else {
    await side.lockOpenInvoices(tx, deposit.partyId, before);
  }

  const amount = new Decimal(input.amount).toDecimalPlaces(2);
  const remaining = depositRemaining({ ...deposit, applications: await side.activeApplications(tx, deposit.id) });
  if (amount.gt(remaining)) {
    throw new BusinessError(`Sisa deposit hanya Rp ${remaining.toFixed(2)}. Tidak cukup.`, DEPOSIT_OFFSET_EXCEEDS_REMAINING);
  }

  const lines = chosenIds
    ? chosenLines(side, deposit, input.date, amount, input.allocations!, chosenIds.length > 0 ? await side.findInvoices(tx, chosenIds) : [])
    : fifoLines(side, input.date, amount, await side.findOpenInvoices(tx, deposit.partyId, before));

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
