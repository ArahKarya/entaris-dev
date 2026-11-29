/**
 * Landed-cost allocations of a purchase invoice (E5-R14, plan step 7 §2.7): where each landed-cost
 * amount went, one row per (source, target STT line, revision) in purchase_landed_cost_allocations.
 * A source is a landed-cost invoice line, or the invoice's biayaLain without own account (no line).
 *
 * The spread itself is the one of PR-7.7a2 (allocateLandedCost, by the DPP of the STT lines); this
 * module only splits it per source so every row is known: the shares per target are exactly
 * allocateLandedCost(targets, Σ sources), so what the invoice posts does not change. Posting stays
 * with the caller (the submit, a revision): the share of an STT line is part of that line's price
 * variance and goes through postPurchaseVarianceInTx with it; the rows name the Revaluation that
 * carried it. Rows are written once and never rewritten: a revision that changes the spread adds
 * rows for the change under its revision id. Cancelling the invoice only marks its rows.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { allocateLandedCost, landedCostBasis, type RawPurchaseItemInput } from './purchaseInvoiceCalc';

type Tx = Prisma.TransactionClient;

/** How a landed-cost amount is weighed over its targets: DPP, or QTY for a cross-Supplier line (PR-7.11b). */
export type LandedBasis = 'DPP' | 'QTY';

/**
 * Error code (400): a price revision of an invoice whose landed cost still sits on another
 * Supplier's STT lines (owner decision #16: cancel and create the voucher again).
 */
export const PI_REVISE_LANDED_EXTERNAL = 'PI_REVISE_LANDED_EXTERNAL';

export interface LandedAllocation {
  /** Per target: what all sources together give it, = allocateLandedCost(targets, Σ sources). */
  shares: Decimal[];
  /** Per target: its weight (landedCostBasis, the DPP). */
  bases: Decimal[];
  /** [source][target]: the part of each source that went to each target. */
  bySource: Decimal[][];
}

/**
 * Spreads every source over the targets by DPP. Each source but the last is spread on its own
 * (allocateLandedCost); the last takes, per target, the share minus what the others gave, so rows
 * add up both ways: per target to its share, per source to its amount (the last source absorbs the
 * cents of rounding). Throws PI_LANDED_COST_NO_BASIS like allocateLandedCost. Pure.
 */
export function allocateLanded(targets: readonly RawPurchaseItemInput[], sources: readonly Decimal.Value[]): LandedAllocation {
  const amounts = sources.map((s) => new Decimal(s));
  const pool = amounts.reduce((sum, a) => sum.plus(a), new Decimal(0));
  const shares = allocateLandedCost(targets, pool);
  const given = targets.map(() => new Decimal(0));
  const bySource = amounts.map((amount, s) => {
    const row = s === amounts.length - 1 ? shares.map((share, j) => share.minus(given[j]!)) : allocateLandedCost(targets, amount);
    row.forEach((v, j) => { given[j] = given[j]!.plus(v); });
    return row;
  });
  return { shares, bases: targets.map(landedCostBasis), bySource };
}

export interface LandedAllocationRow {
  /** The landed-cost line; null for biayaLain without own account. */
  purchaseInvoiceItemId: string | null;
  goodsReceiptItemId: string;
  /** DPP when left out. */
  basis?: LandedBasis;
  basisValue: Decimal;
  amount: Decimal;
  /** The Revaluation that carried the target line's change; null when stock took none of it. */
  stockMovementId: string | null;
}

/**
 * Rows of an allocation: `sources[s]` names the line of source s (null = biayaLain), `targets[j]`
 * the STT line and Revaluation of target j. Zero amounts are left out (nothing went there). Pure.
 */
export function landedAllocationRows(
  allocation: LandedAllocation,
  sources: readonly (string | null)[],
  targets: readonly { goodsReceiptItemId: string; stockMovementId: string | null }[],
): LandedAllocationRow[] {
  return allocation.bySource.flatMap((row, s) => row.flatMap((amount, j) => (amount.isZero() ? [] : [{
    purchaseInvoiceItemId: sources[s] ?? null,
    goodsReceiptItemId: targets[j]!.goodsReceiptItemId,
    basisValue: allocation.bases[j]!,
    amount,
    stockMovementId: targets[j]!.stockMovementId,
  }])));
}

/**
 * Records allocation rows of an invoice by DPP: the submit's (revisionId null) or a revision's
 * change of the spread. The amounts are already posted by the caller through
 * postPurchaseVarianceInTx (the receipt lines' price variance, and for a cross-Supplier line the
 * 'PurchaseLandedCost' variance of its targets, services/purchaseLandedTargets.ts). Returns the
 * number of rows written.
 */
export async function postLandedAllocations(
  tx: Tx,
  i: { purchaseInvoiceId: string; revisionId?: string | null; rows: readonly LandedAllocationRow[] },
): Promise<number> {
  if (i.rows.length === 0) return 0;
  const { count } = await tx.purchaseLandedCostAllocation.createMany({
    data: i.rows.map((r) => ({
      purchaseInvoiceId: i.purchaseInvoiceId,
      purchaseInvoiceItemId: r.purchaseInvoiceItemId,
      goodsReceiptItemId: r.goodsReceiptItemId,
      revisionId: i.revisionId ?? null,
      stockMovementId: r.stockMovementId,
      basis: r.basis ?? 'DPP',
      basisValue: r.basisValue.toString(),
      amount: r.amount.toFixed(2),
    })),
  });
  return count;
}

/**
 * Marks the active allocation rows of a cancelled invoice. Their amounts went back with the
 * invoice's Revaluation rows and journals (services/invoiceCancellation.ts); nothing is posted here.
 */
export async function cancelLandedAllocations(tx: Tx, purchaseInvoiceId: string): Promise<number> {
  const { count } = await tx.purchaseLandedCostAllocation.updateMany({
    where: { purchaseInvoiceId, isCancelled: false },
    data: { isCancelled: true, cancelledAt: new Date() },
  });
  return count;
}

/** The first active allocation onto a line of the STT, with its invoice number; null when none. */
export async function findActiveLandedAllocation(tx: Tx, goodsReceiptId: string) {
  return tx.purchaseLandedCostAllocation.findFirst({
    where: { isCancelled: false, goodsReceiptItem: { goodsReceiptId } },
    select: { purchaseInvoice: { select: { invoiceNumber: true } } },
    orderBy: { createdAt: 'asc' },
  });
}

/**
 * Active allocation rows of the invoice onto STT lines it does not bill itself (a cross-Supplier
 * landed-cost line, services/purchaseLandedTargets.ts), as the STT numbers they reach.
 */
async function externalAllocationReceipts(db: Tx, purchaseInvoiceId: string) {
  return db.purchaseLandedCostAllocation.findMany({
    where: { purchaseInvoiceId, isCancelled: false, goodsReceiptItem: { invoiceItems: { none: { purchaseInvoiceId } } } },
    select: { goodsReceiptItem: { select: { goodsReceiptId: true, goodsReceipt: { select: { sttNumber: true } } } } },
  });
}

/** The STT headers the invoice's cross-Supplier landed cost reaches (step 1b of a cancel), sorted. */
export async function externalLandedReceiptIds(db: Tx, purchaseInvoiceId: string): Promise<string[]> {
  const rows = await externalAllocationReceipts(db, purchaseInvoiceId);
  return [...new Set(rows.map((r) => r.goodsReceiptItem.goodsReceiptId))].sort();
}

/**
 * Refuses (PI_REVISE_LANDED_EXTERNAL) a price revision while the invoice has landed cost on another
 * Supplier's STT lines: a revision only re-spreads over the invoice's own STT lines. Shared by the
 * post and the approval queue.
 */
export async function assertNoExternalLanded(db: Tx, invoice: { id: string; invoiceNumber: string }): Promise<void> {
  const rows = await externalAllocationReceipts(db, invoice.id);
  if (rows.length === 0) return;
  const stts = [...new Set(rows.map((r) => r.goodsReceiptItem.goodsReceipt.sttNumber))].sort().join(', ');
  throw new BusinessError(
    `Invoice ${invoice.invoiceNumber} membagi biaya perolehan ke STT Supplier lain (${stts}), jadi harganya tidak bisa direvisi. Batalkan Invoice lalu buat ulang.`,
    PI_REVISE_LANDED_EXTERNAL,
  );
}
