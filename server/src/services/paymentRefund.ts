// Payment refunds against their source (plan step 8 §2.6, PR-8.P5, E4-R10): a CustomerRefund gives
// back money of a Receive, a VendorRefund money of a Pay. The source is required (decision #13). What
// the source still holds is refunded in this order: the rest of it no invoice, opening or deposit
// credit took (sourceUnallocatedInTx; a pre-PR-8.P3b overpayment that stayed in AR/AP), then the
// invoices it settles (a negative allocation row of the refund reopens each, decision #14), then what
// it took from the party's opening (a negative Opening* row gives it back). The source rows are never
// changed. A refund cancel voids its journal, settles its invoices again and takes the opening again.
//
// Lock order (plan step 8 §2.2, services/inventory/stockLocks.ts): the source payment (0, the parent)
// before the refund (0, the child: its cancel claim), then AR and the sales invoices in id order, or
// the purchase invoices in id order (1a), then the PAY number, then the accounts, then the party.

import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { businessDateValue, businessDayOf } from '../utils/businessDate';
import type { CancelTrail } from '../utils/cancelClaim';
import { cancelJournalsInTx } from './ledger/cancelJournals';
import { adjustPartyOpening } from './ledger/partySides';
import { isOpeningAllocation, openingBucketOf, restorePartyOpening } from './ledger/partyOpeningConsumption';
import { OUTSTANDING_TOLERANCE, lockArThenSalesInvoiceInTx, setSalesInvoiceOutstandingInTx } from './salesInvoiceStatus';
import { setPurchaseInvoiceOutstandingInTx } from './purchaseInvoiceStatus';
import { assertRefundWithinRevisionCreditInTx } from './purchaseRevisionCredit';
import { allocationSideOfPayment, netPaymentAllocationsInTx, sourceUnallocatedInTx, type AllocationSide, type NetAllocation } from './paymentAllocation';
import { withAllocationInvoiceNumbers } from './paymentAllocationDetail';

type Tx = Prisma.TransactionClient;

/** A CustomerRefund / VendorRefund without refundSourcePaymentId (decision #13), HTTP 400. */
export const REFUND_SOURCE_REQUIRED = 'REFUND_SOURCE_REQUIRED';
/** A refund above what its source still holds (invoices, opening, unallocated rest), HTTP 400. */
export const REFUND_EXCEEDS_SOURCE = 'REFUND_EXCEEDS_SOURCE';
/** A refund dated before the business day of the payment it reverses (plan step 8 §2.6). */
export const REFUND_BEFORE_SOURCE = 'REFUND_BEFORE_SOURCE';
/** A refund cancel whose reopened invoice was settled again by something else, HTTP 400. */
export const REFUND_INVOICE_RESETTLED = 'REFUND_INVOICE_RESETTLED';
/** A refund cancel whose given-back opening another payment already took, HTTP 400. */
export const REFUND_OPENING_CONSUMED = 'REFUND_OPENING_CONSUMED';
/** A refund cancel without a source (before PR-8.P2: it cut the source rows in place), HTTP 400. */
export const REFUND_UNSOURCED_MANUAL = 'REFUND_UNSOURCED_MANUAL';
/** A Receive / Pay cancel while one of its refunds is active (cancel the refund first), HTTP 400. */
export const PAYMENT_HAS_ACTIVE_REFUND = 'PAYMENT_HAS_ACTIVE_REFUND';

export const REFUND_PAYMENT_TYPES = ['CustomerRefund', 'VendorRefund'] as const;

/** The side a refund gives back; null for the other payment types. */
export const refundSideOfPayment = (paymentType: string): AllocationSide | null =>
  paymentType === 'CustomerRefund' ? 'RECEIVABLE' : paymentType === 'VendorRefund' ? 'PAYABLE' : null;

const INVOICE_TYPE: Readonly<Record<AllocationSide, 'SalesInvoice' | 'PurchaseInvoice'>> = {
  RECEIVABLE: 'SalesInvoice',
  PAYABLE: 'PurchaseInvoice',
};

/** The source id of a refund request; refused without one (decision #13). */
export function requireRefundSource(sourcePaymentId: string | null | undefined): string {
  if (sourcePaymentId) return sourcePaymentId;
  throw new BusinessError(
    'Refund wajib menunjuk pembayaran asalnya (penerimaan untuk refund Customer, pembayaran untuk refund Supplier).',
    REFUND_SOURCE_REQUIRED,
  );
}

async function lockInvoicesInTx(tx: Tx, side: AllocationSide, invoiceIds: readonly string[]): Promise<void> {
  if (side === 'RECEIVABLE') {
    await lockArThenSalesInvoiceInTx(tx, invoiceIds);
    return;
  }
  if (invoiceIds.length > 0) {
    await tx.$queryRaw`SELECT id FROM purchase_invoices WHERE id IN (${Prisma.join([...invoiceIds])}) ORDER BY id FOR UPDATE`;
  }
}

/**
 * Locks a refund's source payment (step 0), then AR and the sales invoices it still settles, or the
 * purchase invoices it still settles, in id order; called before the refund's PAY number. A Receive
 * holds AR while it waits on the PAY number of its month, a Pay its PIs; a refund that took the
 * number first and AR or the PIs at its journal could deadlock against it (40P01).
 */
export async function lockRefundSourceInTx(tx: Tx, side: AllocationSide, sourcePaymentId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM payments WHERE id = ${sourcePaymentId} FOR UPDATE`;
  const net = await netPaymentAllocationsInTx(tx, sourcePaymentId);
  await lockInvoicesInTx(tx, side, net.filter((a) => a.invoiceType === INVOICE_TYPE[side] && a.amount.gt(0)).map((a) => a.invoiceId));
}

interface SourceCheck {
  side: AllocationSide;
  sourcePaymentId: string;
  partyId: string;
  date: Date;
}

async function checkedSourceInTx(tx: Tx, i: SourceCheck) {
  const expectedType = i.side === 'PAYABLE' ? 'Pay' : 'Receive';
  // Read under the lock lockRefundSourceInTx took: status and allocations as the last cancel or refund left them.
  const source = await tx.payment.findUnique({ where: { id: i.sourcePaymentId } });
  if (!source) throw new BusinessError('Pembayaran asal tidak ditemukan.');
  if (source.partyId !== i.partyId) throw new BusinessError('Pembayaran asal bukan dari pihak yang sama.');
  if (source.paymentType !== expectedType) throw new BusinessError(`Pembayaran asal harus bertipe ${expectedType}.`);
  if (source.status !== 'Submitted') throw new BusinessError('Pembayaran asal sudah dibatalkan.');
  // Its negative rows and journal may not settle before the source did, or the active rows of an
  // invoice as of a date in between would sum below zero.
  const refundDay = businessDayOf(i.date);
  const sourceDay = businessDayOf(source.date);
  if (refundDay < sourceDay) {
    throw new BusinessError(
      `Tanggal refund ${refundDay} sebelum tanggal pembayaran asal ${source.paymentNumber} (${sourceDay}). Refund tidak boleh bertanggal sebelum pembayaran yang dikembalikan.`,
      REFUND_BEFORE_SOURCE,
    );
  }
  return source;
}

/** What a refund of the source can still give back, per part (plan step 8 §2.6). */
export interface RefundableOfSource {
  unallocated: Decimal;
  /** The source's invoices of the refund's side, net of earlier refunds, largest first. */
  invoices: NetAllocation[];
  /** The source's Opening* rows, net of earlier refunds, largest first. */
  openings: NetAllocation[];
  total: Decimal;
}

/**
 * Read under the source lock (lockRefundSourceInTx). `postedRefund`: the new refund's journal, already
 * posted for the party (sourceUnallocatedInTx caps the rest at the party's credit before it).
 */
export async function refundableOfSourceInTx(
  tx: Tx, side: AllocationSide, sourcePaymentId: string, opts: { postedRefund?: Decimal.Value } = {},
): Promise<RefundableOfSource> {
  const net = (await netPaymentAllocationsInTx(tx, sourcePaymentId)).filter((a) => a.amount.gt(0));
  const byAmountDesc = (a: NetAllocation, b: NetAllocation) => b.amount.comparedTo(a.amount);
  const invoices = net.filter((a) => a.invoiceType === INVOICE_TYPE[side]).sort(byAmountDesc);
  const openings = net.filter((a) => isOpeningAllocation(a.invoiceType)).sort(byAmountDesc);
  const unallocated = await sourceUnallocatedInTx(tx, sourcePaymentId, opts);
  const total = [...invoices, ...openings].reduce((s, a) => s.plus(a.amount), unallocated);
  return { unallocated, invoices, openings, total };
}

/** One part of a source's refund limit as the payment detail shows it (plan step 8 §2.6, PR-8.P5b). */
export interface RefundablePartView {
  invoiceType: string;
  invoiceId: string;
  invoiceNumber: string | null;
  amount: string;
}

/** What a refund of a Receive / Pay can still give back, for the payment detail and the refund form. */
export interface RefundableView {
  unallocated: string;
  invoices: RefundablePartView[];
  openings: RefundablePartView[];
  total: string;
}

/**
 * The refund limit of a submitted Receive / Pay as refundableOfSourceInTx reads it, without its lock
 * (a display value: the refund re-reads it under the source lock); null for other payments.
 */
export async function refundableViewOf(
  tx: Tx, payment: { id: string; paymentType: string; status: string },
): Promise<RefundableView | null> {
  const side = allocationSideOfPayment(payment.paymentType);
  if (!side || payment.status !== 'Submitted') return null;
  const parts = await refundableOfSourceInTx(tx, side, payment.id);
  const view = async (rows: NetAllocation[]) => (await withAllocationInvoiceNumbers(tx, rows)).map((r) => ({
    invoiceType: r.invoiceType, invoiceId: r.invoiceId, invoiceNumber: r.invoiceNumber, amount: r.amount.toFixed(2),
  }));
  return {
    unallocated: parts.unallocated.toFixed(2),
    invoices: await view(parts.invoices),
    openings: await view(parts.openings),
    total: parts.total.toFixed(2),
  };
}

/**
 * Applies a new refund (its journal already posted for the whole amount, DR AR / CR cash or DR cash
 * / CR AP, partyId) to its source: the unallocated rest first (no row: the journal alone closes what
 * the source left in AR/AP), then the source's invoices (a negative row of the refund each, dated
 * the refund, outstanding up through the invoice status helper), then its opening (a negative
 * Opening* row, the bucket restored). More than the source holds is REFUND_EXCEEDS_SOURCE. Call
 * after lockRefundSourceInTx and the journal (the opening is a party row, locked after the accounts).
 */
export async function applyRefundToSourceInTx(tx: Tx, i: SourceCheck & { refundPaymentId: string; amount: Decimal.Value }): Promise<void> {
  const source = await checkedSourceInTx(tx, i);
  const amount = new Decimal(i.amount).toDecimalPlaces(2);
  const refundable = await refundableOfSourceInTx(tx, i.side, source.id, { postedRefund: amount });
  // No tolerance: the journal posts the whole amount, so a cent above what the parts give back
  // would stay in AR/AP with no row behind it.
  if (amount.gt(refundable.total)) {
    throw new BusinessError(
      `Nilai refund (${amount.toFixed(2)}) melebihi yang masih bisa direfund dari pembayaran asal ${source.paymentNumber} (Rp ${refundable.total.toFixed(2)}).`,
      REFUND_EXCEEDS_SOURCE,
    );
  }
  const allocationDate = businessDateValue(i.date);
  let remaining = amount.minus(Decimal.min(amount, refundable.unallocated));
  for (const alloc of [...refundable.invoices, ...refundable.openings]) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, alloc.amount);
    remaining = remaining.minus(take);
    await tx.paymentAllocation.create({
      data: { paymentId: i.refundPaymentId, invoiceType: alloc.invoiceType, invoiceId: alloc.invoiceId, allocatedAmount: take.neg().toFixed(2), allocationDate },
    });
    if (alloc.invoiceType === 'SalesInvoice') await setSalesInvoiceOutstandingInTx(tx, alloc.invoiceId, { delta: take });
    else if (alloc.invoiceType === 'PurchaseInvoice') {
      // A price revision credit holds the over-settlement beyond the grand total (PR-8.P9).
      await assertRefundWithinRevisionCreditInTx(tx, alloc.invoiceId, take);
      await setPurchaseInvoiceOutstandingInTx(tx, alloc.invoiceId, { delta: take });
    }
    else await restorePartyOpening(tx, i.partyId, alloc.invoiceType, take.toFixed(2));
  }
}

/**
 * Refuses a Receive / Pay cancel while one of its refunds is active: the refund journal would stay
 * against a cancelled source (S-22). Call after the source's cancel claim (step 0, the parent).
 */
export async function assertNoActiveRefundInTx(tx: Tx, paymentId: string): Promise<void> {
  const refunds = await tx.payment.findMany({
    where: { sourcePaymentId: paymentId, paymentType: { in: [...REFUND_PAYMENT_TYPES] }, status: { not: 'Cancelled' } },
    select: { paymentNumber: true },
    orderBy: { paymentNumber: 'asc' },
  });
  if (refunds.length === 0) return;
  throw new BusinessError(
    `Pembayaran ini punya refund aktif (${refunds.map((r) => r.paymentNumber).join(', ')}). Batalkan refund tersebut terlebih dahulu.`,
    PAYMENT_HAS_ACTIVE_REFUND,
  );
}

/** Locks the source of a refund about to be cancelled (step 0, the parent) before its cancel claim. */
export async function lockRefundParentInTx(tx: Tx, refund: { sourcePaymentId: string | null }): Promise<void> {
  if (refund.sourcePaymentId) await tx.$queryRaw`SELECT id FROM payments WHERE id = ${refund.sourcePaymentId} FOR UPDATE`;
}

interface RefundToCancel {
  id: string;
  paymentType: string;
  paymentNumber: string;
  partyId: string;
  journalEntryId: string | null;
  sourcePaymentId: string | null;
}

async function assertInvoicesCanSettleAgainInTx(tx: Tx, side: AllocationSide, rows: readonly { invoiceId: string; amount: Decimal }[]): Promise<void> {
  for (const row of rows) {
    const inv = side === 'RECEIVABLE'
      ? await tx.salesInvoice.findUnique({ where: { id: row.invoiceId }, select: { invoiceNumber: true, status: true, outstanding: true } })
      : await tx.purchaseInvoice.findUnique({ where: { id: row.invoiceId }, select: { invoiceNumber: true, status: true, outstanding: true } });
    const outstanding = new Decimal(inv?.outstanding.toString() ?? 0);
    if (inv && inv.status !== 'Cancelled' && row.amount.minus(outstanding).lte(OUTSTANDING_TOLERANCE)) continue;
    throw new BusinessError(
      `Invoice ${inv?.invoiceNumber ?? row.invoiceId} sudah dilunasi lagi atau dibatalkan (sisa Rp ${outstanding.toFixed(2)}), tidak cukup untuk menerima kembali Rp ${row.amount.toFixed(2)} dari refund ini. Batalkan pelunasan yang lain terlebih dahulu.`,
      REFUND_INVOICE_RESETTLED,
    );
  }
}

/**
 * Cancels a CustomerRefund / VendorRefund (plan step 8 §2.6, PR-8.P5). Call after lockRefundParentInTx,
 * the refund's cancel claim and the period check. Locks AR and the sales invoices its rows reopened,
 * or those purchase invoices, in id order; refuses REFUND_INVOICE_RESETTLED when one was settled again
 * meanwhile; voids its journal; settles those invoices again and marks its rows cancelled; then takes
 * the opening it gave back again, refused REFUND_OPENING_CONSUMED when another payment took it. A
 * refund whose rows a source cancel already marked (before PR-8.P5) only has its journal voided: that
 * is what closes the AR/AP it left behind. A refund without a source (before PR-8.P2) is refused
 * REFUND_UNSOURCED_MANUAL: it reopened its invoices by cutting the source rows in place, which a void
 * cannot undo (decision #13 leaves those refunds as they are).
 */
export async function cancelPaymentRefundInTx(tx: Tx, refund: RefundToCancel, trail: CancelTrail): Promise<void> {
  const side = refundSideOfPayment(refund.paymentType);
  if (!side) throw new BusinessError('Jenis pembayaran ini tidak bisa dibatalkan di sini.');
  if (!refund.sourcePaymentId) {
    throw new BusinessError(
      `Refund ${refund.paymentNumber} tidak menunjuk pembayaran asal (dibuat sebelum refund wajib bersumber) dan tidak bisa dibatalkan otomatis. Buat jurnal koreksi manual untuk membatalkan refund ini.`,
      REFUND_UNSOURCED_MANUAL,
    );
  }
  const rows = await tx.paymentAllocation.findMany({ where: { paymentId: refund.id, isCancelled: false }, orderBy: { id: 'asc' } });
  const invoiceRows = rows
    .filter((r) => r.invoiceType === INVOICE_TYPE[side])
    .map((r) => ({ invoiceId: r.invoiceId, amount: new Decimal(r.allocatedAmount.toString()).neg() }));
  await lockInvoicesInTx(tx, side, invoiceRows.map((r) => r.invoiceId));
  await assertInvoicesCanSettleAgainInTx(tx, side, invoiceRows);

  const journal = await tx.journalEntry.findFirst({
    where: refund.journalEntryId ? { id: refund.journalEntryId } : { entryNumber: `JV-${refund.paymentNumber}` },
    include: { items: true },
  });
  if (journal) await cancelJournalsInTx(tx, [journal], { label: 'pembayaran', trail });

  for (const row of invoiceRows) {
    if (side === 'RECEIVABLE') await setSalesInvoiceOutstandingInTx(tx, row.invoiceId, { delta: row.amount.neg() });
    else await setPurchaseInvoiceOutstandingInTx(tx, row.invoiceId, { delta: row.amount.neg() });
  }
  if (rows.length > 0) {
    await tx.paymentAllocation.updateMany({
      where: { id: { in: rows.map((r) => r.id) }, isCancelled: false },
      data: { isCancelled: true, cancelledAt: new Date(), cancelledById: trail.cancelledById },
    });
  }
  // After the journal void: the party row is locked after the account rows.
  for (const row of rows) {
    const bucket = openingBucketOf(row.invoiceType);
    if (!bucket) continue;
    const want = new Decimal(row.allocatedAmount.toString()).neg();
    const taken = new Decimal((await adjustPartyOpening(tx, refund.partyId, bucket, want.neg())).toString()).neg();
    if (want.minus(taken).gt(OUTSTANDING_TOLERANCE)) {
      throw new BusinessError(
        `Saldo awal yang dikembalikan refund ${refund.paymentNumber} (Rp ${want.toFixed(2)}) sudah dipakai pembayaran lain; tersisa Rp ${taken.toFixed(2)}. Batalkan pembayaran yang memakainya terlebih dahulu.`,
        REFUND_OPENING_CONSUMED,
      );
    }
  }
}
