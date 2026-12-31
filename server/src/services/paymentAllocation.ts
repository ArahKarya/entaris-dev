// Payment allocation for Receive and Pay (plan step 8 §2.3): the one helper both sides use. A
// payment either names its invoices (`explicit`, checked and taken as given, no FIFO) or leaves them
// to FIFO (oldest first, never an invoice dated after the payment). What is left takes the party's
// opening on the payment's side; a remainder after that is refused (PAYMENT_OVERPAYMENT, PR-8.P3b)
// unless the caller asked for a deposit (`overpayment: 'deposit'`, PR-8.P4: planOverpaymentDepositInTx).
// A cancel reverses it here too. Outstanding moves only through the invoice status helpers. The
// negative row of a price revision credit (PR-8.P9, plan step 8 §2.4) is written and cancelled here too.

import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { businessDayOf } from '../utils/businessDate';
import type { CancelTrail } from '../utils/cancelClaim';
import { OUTSTANDING_TOLERANCE, lockArThenSalesInvoiceInTx, setSalesInvoiceOutstandingInTx } from './salesInvoiceStatus';
import { setPurchaseInvoiceOutstandingInTx } from './purchaseInvoiceStatus';
import { consumePartyOpening, isOpeningAllocation, planOpeningConsumption, restorePartyOpening } from './ledger/partyOpeningConsumption';
import { findApSubledgerDiffs, findArSubledgerDiffs } from './ledger/arSubledgerCheck';

type Tx = Prisma.TransactionClient;

export type AllocationSide = 'RECEIVABLE' | 'PAYABLE';

export interface AllocationLine {
  invoiceId: string;
  amount: Decimal;
}

/** An allocation the caller chose (body `allocations`); `invoiceType` must match the payment's side. */
export interface ExplicitAllocationInput {
  invoiceType?: string;
  invoiceId: string;
  amount: Decimal.Value;
}

export interface PaymentAllocationPlan {
  lines: AllocationLine[];
  /** amount − Σ lines: what goes to the party's opening, then stays unallocated. */
  remainder: Decimal;
}

/** Error codes of a chosen allocation (body `allocations`), all HTTP 400. */
export const PAYMENT_ALLOCATION_NOT_ALLOWED = 'PAYMENT_ALLOCATION_NOT_ALLOWED';
export const PAYMENT_ALLOCATION_INVALID = 'PAYMENT_ALLOCATION_INVALID';
export const PAYMENT_ALLOCATION_DUPLICATE = 'PAYMENT_ALLOCATION_DUPLICATE';
export const PAYMENT_ALLOCATION_INVOICE_NOT_FOUND = 'PAYMENT_ALLOCATION_INVOICE_NOT_FOUND';
export const PAYMENT_ALLOCATION_PARTY_MISMATCH = 'PAYMENT_ALLOCATION_PARTY_MISMATCH';
export const PAYMENT_ALLOCATION_INVOICE_NOT_OPEN = 'PAYMENT_ALLOCATION_INVOICE_NOT_OPEN';
export const PAYMENT_ALLOCATION_AFTER_PAYMENT = 'PAYMENT_ALLOCATION_AFTER_PAYMENT';
export const PAYMENT_ALLOCATION_EXCEEDS_OUTSTANDING = 'PAYMENT_ALLOCATION_EXCEEDS_OUTSTANDING';
export const PAYMENT_ALLOCATION_EXCEEDS_AMOUNT = 'PAYMENT_ALLOCATION_EXCEEDS_AMOUNT';
/**
 * A Receive / Pay leaves more than 0.01 no invoice or opening takes and the caller did not ask for a
 * deposit (decision #12), HTTP 400.
 */
export const PAYMENT_OVERPAYMENT = 'PAYMENT_OVERPAYMENT';

export type OverpaymentMode = 'reject' | 'deposit';

const OPEN_STATUSES = ['Submitted', 'PartiallyPaid', 'Overdue'] as const;
const INVOICE_TYPE: Readonly<Record<AllocationSide, 'SalesInvoice' | 'PurchaseInvoice'>> = {
  RECEIVABLE: 'SalesInvoice',
  PAYABLE: 'PurchaseInvoice',
};

interface OpenInvoice {
  id: string;
  invoiceNumber: string;
  partyId: string;
  status: string;
  date: Date;
  outstanding: Prisma.Decimal;
}

const invoiceSelect = { id: true, invoiceNumber: true, partyId: true, status: true, date: true, outstanding: true } as const;
const fifoOrder = [
  { date: 'asc' as const },
  { dueDate: { sort: 'asc' as const, nulls: 'last' as const } },
  { invoiceNumber: 'asc' as const },
  { id: 'asc' as const },
];

function readInvoices(tx: Tx, side: AllocationSide, where: Prisma.SalesInvoiceWhereInput & Prisma.PurchaseInvoiceWhereInput, ordered: boolean): Promise<OpenInvoice[]> {
  const orderBy = ordered ? fifoOrder : undefined;
  return side === 'RECEIVABLE'
    ? tx.salesInvoice.findMany({ where, select: invoiceSelect, orderBy })
    : tx.purchaseInvoice.findMany({ where, select: invoiceSelect, orderBy });
}

const money = (v: Decimal.Value) => new Decimal(v).toDecimalPlaces(2);

/**
 * The invoices a Receive / Pay settles, read after the caller locked them (AR then the sales
 * invoices in id order, or the Supplier's open purchase invoices in id order).
 *
 * `explicit` sent (an empty array included): no FIFO. Each line must be an invoice of this side and
 * party, open with more than 0.01 outstanding, dated on or before the payment, at most its
 * outstanding, once per invoice, and the lines may not add up to more than the payment; otherwise
 * 400 PAYMENT_ALLOCATION_*. `explicit` undefined (an old payload, AIRA without a choice): FIFO by
 * date, due date, number, id, skipping invoices with 0.01 or less outstanding and invoices dated
 * after the payment (E4-R9: a Receive on 5 Oct does not settle an invoice of 10 Oct).
 */
export async function planPaymentAllocationInTx(tx: Tx, i: {
  side: AllocationSide;
  partyId: string;
  paymentDate: Date;
  amount: Decimal.Value;
  explicit?: readonly ExplicitAllocationInput[];
}): Promise<PaymentAllocationPlan> {
  const amount = money(i.amount);
  const paymentDay = businessDayOf(i.paymentDate);
  const lines = i.explicit === undefined
    ? await planFifo(tx, i.side, i.partyId, paymentDay, amount)
    : await planExplicit(tx, i.side, i.partyId, paymentDay, amount, i.explicit);
  const allocated = lines.reduce((s, l) => s.plus(l.amount), new Decimal(0));
  return { lines, remainder: amount.minus(allocated) };
}

async function planFifo(tx: Tx, side: AllocationSide, partyId: string, paymentDay: string, amount: Decimal): Promise<AllocationLine[]> {
  const invoices = await readInvoices(tx, side, {
    partyId,
    status: { in: [...OPEN_STATUSES] },
    outstanding: { gt: OUTSTANDING_TOLERANCE.toNumber() },
  }, true);
  const lines: AllocationLine[] = [];
  let remaining = amount;
  for (const inv of invoices) {
    if (remaining.lte(0)) break;
    if (businessDayOf(inv.date) > paymentDay) continue;
    const take = Decimal.min(remaining, new Decimal(inv.outstanding.toString()));
    lines.push({ invoiceId: inv.id, amount: take });
    remaining = remaining.minus(take);
  }
  return lines;
}

/** Shape checks that need no invoice row: a positive amount, no invoice twice, Σ <= amount. */
function checkExplicitShape(side: AllocationSide, amount: Decimal, explicit: readonly ExplicitAllocationInput[]): AllocationLine[] {
  const seen = new Set<string>();
  const lines = explicit.map((a) => {
    if (a.invoiceType !== undefined && a.invoiceType !== INVOICE_TYPE[side]) {
      throw new BusinessError(
        side === 'RECEIVABLE'
          ? 'Penerimaan dari Customer hanya bisa dialokasikan ke Invoice penjualan.'
          : 'Pembayaran ke Supplier hanya bisa dialokasikan ke Invoice pembelian.',
        PAYMENT_ALLOCATION_INVALID,
      );
    }
    const lineAmount = money(a.amount);
    if (!lineAmount.gt(0)) throw new BusinessError('Nilai alokasi harus lebih dari 0.', PAYMENT_ALLOCATION_INVALID);
    if (seen.has(a.invoiceId)) throw new BusinessError('Invoice yang sama dipilih lebih dari sekali.', PAYMENT_ALLOCATION_DUPLICATE);
    seen.add(a.invoiceId);
    return { invoiceId: a.invoiceId, amount: lineAmount };
  });
  const total = lines.reduce((s, l) => s.plus(l.amount), new Decimal(0));
  if (total.gt(amount)) {
    throw new BusinessError(
      `Total alokasi (${total.toFixed(2)}) melebihi jumlah pembayaran (${amount.toFixed(2)}).`,
      PAYMENT_ALLOCATION_EXCEEDS_AMOUNT,
    );
  }
  return lines;
}

async function planExplicit(
  tx: Tx,
  side: AllocationSide,
  partyId: string,
  paymentDay: string,
  amount: Decimal,
  explicit: readonly ExplicitAllocationInput[],
): Promise<AllocationLine[]> {
  const lines = checkExplicitShape(side, amount, explicit);
  if (lines.length === 0) return [];
  const found = await readInvoices(tx, side, { id: { in: lines.map((l) => l.invoiceId) } }, false);
  const byId = new Map(found.map((inv) => [inv.id, inv]));
  for (const line of lines) {
    const inv = byId.get(line.invoiceId);
    if (!inv) throw new BusinessError('Invoice yang dipilih untuk alokasi tidak ditemukan.', PAYMENT_ALLOCATION_INVOICE_NOT_FOUND);
    if (inv.partyId !== partyId) {
      throw new BusinessError(
        side === 'RECEIVABLE'
          ? `Invoice ${inv.invoiceNumber} bukan milik Customer penerimaan ini.`
          : `Invoice ${inv.invoiceNumber} bukan milik Supplier pembayaran ini.`,
        PAYMENT_ALLOCATION_PARTY_MISMATCH,
      );
    }
    const outstanding = new Decimal(inv.outstanding.toString());
    if (!(OPEN_STATUSES as readonly string[]).includes(inv.status) || outstanding.lte(OUTSTANDING_TOLERANCE)) {
      throw new BusinessError(
        `Invoice ${inv.invoiceNumber} berstatus ${inv.status} dengan sisa Rp ${outstanding.toFixed(2)}, tidak bisa menerima alokasi.`,
        PAYMENT_ALLOCATION_INVOICE_NOT_OPEN,
      );
    }
    const invoiceDay = businessDayOf(inv.date);
    if (invoiceDay > paymentDay) {
      throw new BusinessError(
        `Invoice ${inv.invoiceNumber} bertanggal ${invoiceDay}, sesudah tanggal pembayaran ${paymentDay}.`,
        PAYMENT_ALLOCATION_AFTER_PAYMENT,
      );
    }
    if (line.amount.gt(outstanding)) {
      throw new BusinessError(
        `Alokasi Rp ${line.amount.toFixed(2)} melebihi sisa Invoice ${inv.invoiceNumber} (Rp ${outstanding.toFixed(2)}).`,
        PAYMENT_ALLOCATION_EXCEEDS_OUTSTANDING,
      );
    }
  }
  return lines;
}

/**
 * The part of a planned Receive / Pay that becomes a deposit (plan step 8 §2.4, decision #12): with
 * `overpayment: 'deposit'`, what the invoices leave and the party's opening on the payment's side
 * cannot take; 0 otherwise, or when that is 0.01 or less. Read after the invoice locks and before the
 * PAY numbers and the journal, which posts it to the deposit account; the opening is read without the
 * party lock (a party row is locked after the account rows), and applyPaymentAllocationInTx takes
 * only the rest from it, so a concurrent change of the opening can only leave a remainder it refuses.
 */
export async function planOverpaymentDepositInTx(tx: Tx, i: {
  side: AllocationSide; partyId: string; plan: PaymentAllocationPlan; overpayment?: OverpaymentMode;
}): Promise<Decimal> {
  if (i.overpayment !== 'deposit' || !i.plan.remainder.gt(OUTSTANDING_TOLERANCE)) return new Decimal(0);
  const party = await tx.party.findUnique({
    where: { id: i.partyId },
    select: { partyType: true, openingReceivable: true, openingPayable: true, openingOutstanding: true },
  });
  if (!party) return new Decimal(0);
  const opening = planOpeningConsumption(party, i.side, i.plan.remainder.toFixed(2));
  const deposit = i.plan.remainder.minus(opening.side.toString()).minus(opening.unassigned.toString());
  return deposit.gt(OUTSTANDING_TOLERANCE) ? deposit : new Decimal(0);
}

/**
 * Writes a plan for a new Receive / Pay: one payment_allocations row per line (allocation_date =
 * the payment's business day) with the invoice outstanding moved by its status helper, then the
 * remainder less `deposit` (planOverpaymentDepositInTx; the caller posts and records that part as a
 * deposit) against the party's opening on the payment's side (Opening* rows). More than 0.01 left
 * after that is refused with PAYMENT_OVERPAYMENT and the amount (plan step 8 §2.4, decision #12); the
 * caller's transaction rolls back what was written. Returns what the opening took and what is left
 * (at most 0.01).
 */
export async function applyPaymentAllocationInTx(
  tx: Tx,
  paymentId: string,
  i: { side: AllocationSide; partyId: string; plan: PaymentAllocationPlan; allocationDate: Date; deposit?: Decimal },
): Promise<{ openingTaken: Decimal; unallocated: Decimal }> {
  const invoiceType = INVOICE_TYPE[i.side];
  for (const line of i.plan.lines) {
    if (i.side === 'RECEIVABLE') await setSalesInvoiceOutstandingInTx(tx, line.invoiceId, { delta: line.amount.neg() });
    else await setPurchaseInvoiceOutstandingInTx(tx, line.invoiceId, { delta: line.amount.neg() });
    await tx.paymentAllocation.create({
      data: { paymentId, invoiceType, invoiceId: line.invoiceId, allocatedAmount: line.amount.toFixed(2), allocationDate: i.allocationDate },
    });
  }
  const forOpening = i.plan.remainder.minus(i.deposit ?? 0);
  if (!forOpening.gt(OUTSTANDING_TOLERANCE)) return { openingTaken: new Decimal(0), unallocated: forOpening };
  const taken = await consumePartyOpening(tx, paymentId, i.partyId, i.side, forOpening.toFixed(2), i.allocationDate);
  const openingTaken = new Decimal(taken.toString());
  const unallocated = forOpening.minus(openingTaken);
  if (unallocated.gt(OUTSTANDING_TOLERANCE)) {
    throw new BusinessError(
      `Sisa pembayaran Rp ${unallocated.toFixed(2)} tidak teralokasi ke Invoice maupun saldo awal (Invoice bertanggal sesudah tanggal pembayaran tidak ikut dilunasi). Kurangi jumlah pembayaran, pilih Invoice yang dilunasi, atau jadikan sisanya uang muka.`,
      PAYMENT_OVERPAYMENT,
    );
  }
  return { openingTaken, unallocated };
}

/** One allocation target of a payment, netted (plan step 8 §2.6/§2.7). */
export interface NetAllocation {
  invoiceType: string;
  invoiceId: string;
  /** Active rows of the payment plus the negative rows of its active refunds. */
  amount: Decimal;
  /** The active rows behind `amount`, the payment's own and its refunds'. */
  rowIds: string[];
}

/**
 * The active allocations of a Receive/Pay per target (invoice or opening bucket), less what its
 * active refunds took back with their negative rows. A refund from before PR-8.P2 cut the source rows
 * in place and has no rows; both shapes net the same. Order: first row date, then id.
 */
export async function netPaymentAllocationsInTx(tx: Tx, paymentId: string): Promise<NetAllocation[]> {
  const rows = await tx.paymentAllocation.findMany({
    where: {
      isCancelled: false,
      OR: [
        { paymentId },
        { payment: { sourcePaymentId: paymentId, paymentType: { in: ['VendorRefund', 'CustomerRefund'] }, status: { not: 'Cancelled' } } },
      ],
    },
    orderBy: [{ allocationDate: 'asc' }, { id: 'asc' }],
  });
  const byTarget = new Map<string, NetAllocation>();
  for (const row of rows) {
    const key = `${row.invoiceType}:${row.invoiceId}`;
    const prev = byTarget.get(key);
    const amount = new Decimal(row.allocatedAmount.toString());
    byTarget.set(key, prev
      ? { ...prev, amount: prev.amount.plus(amount), rowIds: [...prev.rowIds, row.id] }
      : { invoiceType: row.invoiceType, invoiceId: row.invoiceId, amount, rowIds: [row.id] });
  }
  return [...byTarget.values()];
}

const REFUND_TYPES = ['VendorRefund', 'CustomerRefund'] as const;
const CREDIT_TYPES = ['VendorDeposit', 'CustomerDeposit'] as const;

/**
 * What of a Receive / Pay no invoice, opening or deposit credit holds and no refund gave back yet
 * (plan step 8 §2.6, PR-8.P5): amount − Σ its own active rows (Opening* included) − Σ its active
 * deposit credits (an overpaid rest made a deposit, PR-8.P4) − Σ the part of its active refunds that
 * reopened nothing (refund amount + its negative rows). A remainder from before PR-8.P3b was only
 * logged and stayed in AR/AP; a refund may give it back without reopening an invoice. Never below 0.
 *
 * Capped at the credit the party really has on that side (partySideCreditInTx). A source can lack
 * rows for money that is not in AR/AP: a remainder that cut opening_outstanding before PR-5.13 wrote
 * no Opening* row, and a refund from before PR-8.P2 cut or deleted the source rows in place without a
 * source link. The formula reads both as a rest; refunding it would pay out again with no row behind
 * it. `postedRefund`: the refund journal the caller already posted for the party (DR AR / CR AP).
 * Read under the source payment lock and the AR/AP account lock. The one formula for this rest:
 * refund limit, readers and audit.
 */
export async function sourceUnallocatedInTx(tx: Tx, sourcePaymentId: string, opts: { postedRefund?: Decimal.Value } = {}): Promise<Decimal> {
  const { source, rest } = await sourceRestInTx(tx, sourcePaymentId);
  if (!rest.gt(0)) return new Decimal(0);
  const side = allocationSideOfPayment(source.paymentType);
  if (!side || !source.partyId) return new Decimal(0);
  const credit = (await partySideCreditInTx(tx, side, source.partyId)).plus(opts.postedRefund ?? 0);
  return Decimal.max(Decimal.min(rest, credit), 0);
}

/**
 * The formula of sourceUnallocatedInTx without its cap: what the rows of the payment leave, whether or
 * not the party really has that credit. Below 0 when the rows hold more than the payment. For a caller
 * that caps several payments of one party together (services/repair/overpaymentToDeposit.ts).
 */
export async function sourceRestInTx(
  tx: Tx, sourcePaymentId: string,
): Promise<{ source: { partyId: string; paymentType: string }; rest: Decimal }> {
  const source = await tx.payment.findUniqueOrThrow({ where: { id: sourcePaymentId }, select: { amount: true, partyId: true, paymentType: true } });
  const own = await tx.paymentAllocation.aggregate({ where: { paymentId: sourcePaymentId, isCancelled: false }, _sum: { allocatedAmount: true } });
  const children = await tx.payment.findMany({
    where: { sourcePaymentId, status: { not: 'Cancelled' }, paymentType: { in: [...REFUND_TYPES, ...CREDIT_TYPES] } },
    select: { amount: true, paymentType: true, allocations: { where: { isCancelled: false }, select: { allocatedAmount: true } } },
  });
  let rest = new Decimal(source.amount.toString()).minus((own._sum.allocatedAmount ?? 0).toString());
  for (const child of children) {
    rest = rest.minus(child.amount.toString());
    // A refund's negative rows reopened invoices or the opening; only the rest of it came out of here.
    if ((REFUND_TYPES as readonly string[]).includes(child.paymentType)) {
      for (const row of child.allocations) rest = rest.minus(row.allocatedAmount.toString());
    }
  }
  return { source, rest };
}

/**
 * The party's credit on a side: its subledger (invoice outstanding + opening + manual adjustment)
 * less its AR balance in the GL (Supplier: less its AP balance), as the health check
 * (services/ledger/arSubledgerCheck.ts) compares them. A Receive / Pay that left money in AR/AP with
 * no row shows up here; 0 when the two agree within 0.01.
 */
export async function partySideCreditInTx(tx: Tx, side: AllocationSide, partyId: string): Promise<Decimal> {
  const diffs = side === 'RECEIVABLE'
    ? await findArSubledgerDiffs(tx, { partyIds: [partyId] })
    : await findApSubledgerDiffs(tx, { partyIds: [partyId] });
  const diff = diffs.find((d) => d.partyId === partyId);
  return diff ? new Decimal(diff.difference.toString()).neg() : new Decimal(0);
}

/** The side a Receive / Pay settles; null for the other payment types. */
export const allocationSideOfPayment = (paymentType: string): AllocationSide | null =>
  paymentType === 'Receive' ? 'RECEIVABLE' : paymentType === 'Pay' ? 'PAYABLE' : null;

/**
 * Locks what cancelling a Receive / Pay moves, after its cancel claim (step 0) and before its
 * journal void (plan step 8 §2.2, services/inventory/stockLocks.ts): a Receive locks the AR account
 * row, then the sales invoices it still settles in id order; a Pay locks the purchase invoices it
 * still settles in id order (step 1a), its AP row staying with the journal void (step 4). A Receive,
 * return, invoice cancel or deposit apply takes AR before its invoice; a cancel that reopened the
 * invoice first and reached AR at the void could deadlock against it (40P01).
 */
export async function lockPaymentReversalInTx(tx: Tx, side: AllocationSide, net: readonly NetAllocation[]): Promise<void> {
  const ids = net.filter((a) => a.invoiceType === INVOICE_TYPE[side] && a.amount.gt(0)).map((a) => a.invoiceId);
  if (side === 'RECEIVABLE') {
    await lockArThenSalesInvoiceInTx(tx, ids);
    return;
  }
  if (ids.length > 0) await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
}

/** What a cancel gave back per target: the invoice reopened or the opening bucket restored. */
export interface ReversedAllocation {
  invoiceType: string;
  invoiceId: string;
  amount: Decimal;
}

/**
 * Reverses the allocation of a cancelled Receive / Pay (plan step 8 §2.3/§2.7): per target the net
 * of its active rows and its refunds' negative rows goes back to the invoice through its status
 * helper (out of [0, grand total] is INVOICE_OUTSTANDING_RANGE), all those rows are marked cancelled,
 * never deleted, and what it took from the party's opening goes back to the same bucket. Call after
 * lockPaymentReversalInTx and the journal void: the opening is a party row, locked after the account
 * rows as payment submit does.
 */
export async function reversePaymentAllocationInTx(
  tx: Tx,
  paymentId: string,
  trail: CancelTrail,
  opts: { creditReleased?: ReadonlyMap<string, Decimal> } = {},
): Promise<ReversedAllocation[]> {
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { partyId: true } });
  const net = await netPaymentAllocationsInTx(tx, paymentId);
  const reversed: ReversedAllocation[] = [];
  for (const a of net) {
    if (!a.amount.gt(0)) continue;
    if (a.invoiceType === 'SalesInvoice') await setSalesInvoiceOutstandingInTx(tx, a.invoiceId, { delta: a.amount });
    else if (a.invoiceType === 'PurchaseInvoice') {
      // A price revision credit released with this cancel (opts.creditReleased, PR-8.P9) took its
      // negative row off the invoice: the invoice reopens by the rest only.
      const released = opts.creditReleased?.get(a.invoiceId) ?? new Decimal(0);
      await setPurchaseInvoiceOutstandingInTx(tx, a.invoiceId, { delta: a.amount.minus(released) });
    }
    else if (!isOpeningAllocation(a.invoiceType)) continue;
    reversed.push({ invoiceType: a.invoiceType, invoiceId: a.invoiceId, amount: a.amount });
  }
  const rowIds = net.flatMap((a) => a.rowIds);
  if (rowIds.length > 0) {
    await tx.paymentAllocation.updateMany({
      where: { id: { in: rowIds }, isCancelled: false },
      data: { isCancelled: true, cancelledAt: new Date(), cancelledById: trail.cancelledById },
    });
  }
  for (const a of reversed) {
    if (isOpeningAllocation(a.invoiceType)) await restorePartyOpening(tx, payment.partyId, a.invoiceType, a.amount.toFixed(2));
  }
  return reversed;
}

/** Locks the Invoices a rest is moved to or taken back from: AR first on the Customer side (lock order step 1). */
export async function lockRestTargetsInTx(tx: Tx, side: AllocationSide, invoiceIds: readonly string[]): Promise<void> {
  if (side === 'RECEIVABLE') {
    await lockArThenSalesInvoiceInTx(tx, [...invoiceIds].sort());
    return;
  }
  if (invoiceIds.length > 0) await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id IN (${Prisma.join([...invoiceIds].sort())}) ORDER BY id FOR UPDATE`;
}

/**
 * Moves a part of the unallocated rest of a Receive / Pay to another open Invoice of the same party (step
 * 12 number 27): one more allocation row, dated `day`. No journal: rest and Invoice are in the same
 * receivable or payable, so the year of the payment stays as it is. The Invoice is checked as one the
 * user chose on a payment of that day. Call after the source payment and lockRestTargetsInTx; the caller
 * checked that the payment has the rest. Returns the id of the row.
 */
export async function moveRestToInvoiceInTx(
  tx: Tx, i: { paymentId: string; side: AllocationSide; partyId: string; invoiceId: string; amount: Decimal; day: Date },
): Promise<string> {
  const { lines: [line] } = await planPaymentAllocationInTx(tx, {
    side: i.side, partyId: i.partyId, paymentDate: i.day, amount: i.amount, explicit: [{ invoiceId: i.invoiceId, amount: i.amount }],
  });
  if (i.side === 'RECEIVABLE') await setSalesInvoiceOutstandingInTx(tx, line.invoiceId, { delta: line.amount.neg() });
  else await setPurchaseInvoiceOutstandingInTx(tx, line.invoiceId, { delta: line.amount.neg() });
  const { id } = await tx.paymentAllocation.create({
    data: { paymentId: i.paymentId, invoiceType: INVOICE_TYPE[i.side], invoiceId: line.invoiceId, allocatedAmount: line.amount.toFixed(2), allocationDate: i.day },
    select: { id: true },
  });
  return id;
}

/** A moved rest a refund already gave back from its Invoice, HTTP 400. */
export const PAYMENT_REST_MOVE_REFUNDED = 'PAYMENT_REST_MOVE_REFUNDED';

/** Takes a row of moveRestToInvoiceInTx back; the caller holds the source payment and the Invoice. */
export async function takeBackMovedRestInTx(
  tx: Tx, row: { id: string; paymentId: string; invoiceType: string; invoiceId: string; allocatedAmount: { toString(): string } }, trail: CancelTrail,
): Promise<void> {
  const amount = new Decimal(row.allocatedAmount.toString());
  const held = (await netPaymentAllocationsInTx(tx, row.paymentId)).find((a) => a.invoiceType === row.invoiceType && a.invoiceId === row.invoiceId);
  if (!held || held.amount.lt(amount)) {
    throw new BusinessError('Sebagian nilai yang dipindahkan sudah dikembalikan dengan refund. Batalkan refund itu dulu.', PAYMENT_REST_MOVE_REFUNDED);
  }
  if (row.invoiceType === 'SalesInvoice') await setSalesInvoiceOutstandingInTx(tx, row.invoiceId, { delta: amount });
  else await setPurchaseInvoiceOutstandingInTx(tx, row.invoiceId, { delta: amount });
  await tx.paymentAllocation.updateMany({
    where: { id: row.id, isCancelled: false }, data: { isCancelled: true, cancelledAt: new Date(), cancelledById: trail.cancelledById },
  });
}

/**
 * The negative row of a price revision credit (PR-8.P9, plan step 8 §2.4): a revision that lowers a
 * purchase invoice below what was paid on it keeps the payments' rows and records the part beyond
 * the outstanding as a row of minus that amount owned by the credit Payment, so the active rows of
 * the invoice still sum to grand total minus outstanding. The revision moves the outstanding itself.
 */
export async function recordRevisionCreditAllocationInTx(
  tx: Tx,
  i: { creditPaymentId: string; invoiceId: string; amount: Decimal; allocationDate: Date },
): Promise<void> {
  await tx.paymentAllocation.create({
    data: {
      paymentId: i.creditPaymentId, invoiceType: INVOICE_TYPE.PAYABLE, invoiceId: i.invoiceId,
      allocatedAmount: i.amount.neg().toFixed(2), allocationDate: i.allocationDate,
    },
  });
}

/**
 * The row of a part of a price revision credit released by a cancel that reopens the invoice by less
 * than the credit (services/purchaseRevisionCredit.ts): rows are append-only, so the credit gets a
 * positive row of the part, dated the release, beside its negative row; the credit's net on the
 * invoice is what is left of it. A later release of the rest cancels both.
 */
export async function recordRevisionCreditPartReleaseInTx(
  tx: Tx,
  i: { creditPaymentId: string; invoiceId: string; amount: Decimal; allocationDate: Date },
): Promise<void> {
  await tx.paymentAllocation.create({
    data: {
      paymentId: i.creditPaymentId, invoiceType: INVOICE_TYPE.PAYABLE, invoiceId: i.invoiceId,
      allocatedAmount: i.amount.toFixed(2), allocationDate: i.allocationDate,
    },
  });
}

/**
 * Marks the rows of a released price revision credit cancelled (never deleted, E7-R14). The
 * caller moves the invoice's outstanding (reversePaymentAllocationInTx opts.creditReleased, or the
 * deposit apply cancel). `at` is the release journal's instant: the aging as of a date keeps the rows
 * until that day (services/reports/agingAsOf.ts).
 */
export async function cancelRevisionCreditAllocationInTx(
  tx: Tx, creditPaymentId: string, trail: CancelTrail, at: Date = new Date(),
): Promise<void> {
  await tx.paymentAllocation.updateMany({
    where: { paymentId: creditPaymentId, isCancelled: false },
    data: { isCancelled: true, cancelledAt: at, cancelledById: trail.cancelledById },
  });
}
