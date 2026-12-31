/**
 * Cross-Supplier landed cost (E5-R14, plan step 7 §2.7, owner decisions #11 and #16): a landed-cost
 * line of a purchase invoice may name the STT lines it is spread over (`landedTargets`), from any
 * Supplier, instead of the STT lines the invoice bills itself; e.g. a hauler's invoice for carrying
 * a farmer's paddy. The line is spread over its targets by `landedBasis`: DPP (the target's value at
 * its STT price before PPN, the default) or QTY (its physical quantity). A target is an STT line of a
 * Submitted STT that is not customer-owned and not a legacy backfill, dated on or before the
 * invoice, and not billed by the same invoice (that one takes a landed-cost line without targets).
 *
 * The share of a target is a price variance of its batch, posted by the submit through
 * postPurchaseVarianceInTx as 'PurchaseLandedCost' with the target's STT quantity as basis; the
 * accrual of the target's own Supplier is not touched. Pure except loadLandedTargets and
 * listLandedTargets (the picker, GET /api/goods-receipts/landed-targets).
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { businessDayOf } from '../utils/businessDate';
import { localDayRange } from '../utils/listQuery';
import { receiptPriceBeforeVat } from './purchasing/poPricing';
import { allocateLanded, type LandedAllocationRow, type LandedBasis } from './purchaseLandedCost';

type Db = Prisma.TransactionClient;

const TARGET_PO_SELECT = {
  estimatedRate: true, discount: true, taxPct: true, vatTreatment: true, vatSharePct: true, unit: true, inventoryItemId: true,
} satisfies Prisma.PurchaseOrderItemSelect;

/** Error code (400): a landed-cost target that cannot take landed cost (see the module header). */
export const PI_LANDED_TARGET_INVALID = 'PI_LANDED_TARGET_INVALID';
/** Error code (400): a landed-cost target received after the invoice date. */
export const PI_LANDED_TARGET_AFTER_INVOICE = 'PI_LANDED_TARGET_AFTER_INVOICE';

export interface LandedTargetsLine {
  itemName: string;
  quantity: number;
  rate: number;
  discount?: number;
  taxPct?: number;
  pphPct?: number;
  potonganItem?: number;
  timbanganDiterima?: number | null;
  isLandedCost?: boolean;
  goodsReceiptItemId?: string | null;
  landedTargets?: ReadonlyArray<{ goodsReceiptItemId: string }> | null;
  landedBasis?: LandedBasis | null;
}

/** An STT line a landed-cost line is spread over, read under its STT header lock. */
export interface LandedTarget {
  id: string;
  sttNumber: string;
  inventoryItemId: string;
  quantity: Decimal;
  /** The STT price without the PPN that is not credited; the locked cost when that part is unknown. */
  priceBeforeVat: Decimal;
  stockMovementId: string;
}

/** True when the line is spread over targets it names (a cross-Supplier landed-cost line). */
export const hasLandedTargets = (line: LandedTargetsLine): boolean => (line.landedTargets?.length ?? 0) > 0;

/** Every STT line named as a landed-cost target, once, sorted (the header lock order is by STT id). */
export function landedTargetIdsOf(items: readonly LandedTargetsLine[]): string[] {
  return [...new Set(items.flatMap((l) => (l.landedTargets ?? []).map((t) => t.goodsReceiptItemId)))].sort();
}

const invalid = (message: string) => new BusinessError(message, PI_LANDED_TARGET_INVALID);

/** Refuses targets on a line that is not landed cost, and a target named twice by one line. */
function assertTargetsShape(items: readonly LandedTargetsLine[]): void {
  for (const line of items) {
    const ids = (line.landedTargets ?? []).map((t) => t.goodsReceiptItemId);
    if (ids.length === 0) continue;
    if (!line.isLandedCost) {
      throw invalid(`Baris "${line.itemName}" bukan biaya perolehan, jadi tidak bisa memilih STT tujuan.`);
    }
    if (new Set(ids).size !== ids.length) {
      throw invalid(`Baris biaya perolehan "${line.itemName}" memilih satu baris STT lebih dari sekali.`);
    }
  }
}

/**
 * Reads and checks every target of the invoice (module header). Call it under the STT header
 * locks (step 1b of the purchase lock order) so a concurrent STT cancel is either seen or waits.
 */
export async function loadLandedTargets(
  db: Db,
  body: { date?: string | null; items: readonly LandedTargetsLine[] },
): Promise<Map<string, LandedTarget>> {
  assertTargetsShape(body.items);
  const ids = landedTargetIdsOf(body.items);
  if (ids.length === 0) return new Map();
  const invoiceDate = new Date(body.date ?? '');
  if (isNaN(invoiceDate.getTime())) throw new BusinessError('Format tanggal tidak valid.');
  const own = new Set(body.items.flatMap((l) => (l.goodsReceiptItemId ? [l.goodsReceiptItemId] : [])));
  const rows = await db.goodsReceiptItem.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, inventoryItemId: true, quantity: true, unit: true, lockedUnitCost: true, stockMovementId: true,
      purchaseOrderItem: { select: TARGET_PO_SELECT },
      goodsReceipt: { select: { sttNumber: true, date: true, status: true, isCustomerOwned: true, isLegacyBackfill: true } },
    },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const targets = new Map<string, LandedTarget>();
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) throw invalid('Baris STT tujuan biaya perolehan tidak ditemukan.');
    const stt = row.goodsReceipt;
    if (stt.status !== 'Submitted') throw invalid(`STT ${stt.sttNumber} tidak aktif, jadi tidak bisa menerima biaya perolehan.`);
    if (stt.isCustomerOwned) throw invalid(`STT ${stt.sttNumber} adalah barang titipan customer, jadi tidak bisa menerima biaya perolehan.`);
    if (stt.isLegacyBackfill || !row.stockMovementId) {
      throw invalid(`STT ${stt.sttNumber} dibuat otomatis dari Invoice lama, jadi tidak bisa menerima biaya perolehan.`);
    }
    if (own.has(id)) {
      throw invalid(`STT ${stt.sttNumber} ditagih Invoice ini; biaya perolehannya pakai baris biaya perolehan tanpa STT tujuan.`);
    }
    if (businessDayOf(stt.date) > businessDayOf(invoiceDate)) {
      throw new BusinessError(
        `STT ${stt.sttNumber} diterima sesudah tanggal Invoice, jadi tidak bisa menerima biaya perolehannya.`,
        PI_LANDED_TARGET_AFTER_INVOICE,
      );
    }
    targets.set(id, {
      id, sttNumber: stt.sttNumber, inventoryItemId: row.inventoryItemId, stockMovementId: row.stockMovementId,
      quantity: new Decimal(row.quantity.toString()), priceBeforeVat: receiptPriceBeforeVat(row.lockedUnitCost, row, row.purchaseOrderItem),
    });
  }
  return targets;
}

/** One cross-Supplier landed-cost line and how it is spread over its targets. */
export interface ExternalLandedSource {
  /** Index of the line in the invoice's lines. */
  lineIndex: number;
  basis: LandedBasis;
  targetIds: string[];
  /** Per target: its weight (DPP at the STT price before PPN, or the STT quantity). */
  bases: Decimal[];
  /** Per target: its part of the line amount; they add up to the amount (rounding on the last). */
  shares: Decimal[];
}

/**
 * The weight of a target: DPP is its value at the STT price before PPN (as the lines of
 * the invoice's own STTs are weighed), QTY its physical STT quantity. Shaped as an invoice line so
 * the one landed-cost spread (allocateLandedCost) weighs it.
 */
function targetWeightLine(target: LandedTarget, basis: LandedBasis) {
  return { quantity: target.quantity.toNumber(), rate: basis === 'QTY' ? 1 : target.priceBeforeVat.toNumber() };
}

/**
 * Spreads each cross-Supplier landed-cost line (amounts[i] is line i's amount) over its targets by
 * its basis, through allocateLanded (PI_LANDED_COST_NO_BASIS when the targets weigh nothing). Pure.
 */
export function planExternalLanded(
  items: readonly LandedTargetsLine[],
  amounts: readonly Decimal[],
  targets: ReadonlyMap<string, LandedTarget>,
): ExternalLandedSource[] {
  return items.flatMap((line, lineIndex) => {
    if (!hasLandedTargets(line)) return [];
    const basis: LandedBasis = line.landedBasis ?? 'DPP';
    const targetIds = line.landedTargets!.map((t) => t.goodsReceiptItemId);
    const weights = targetIds.map((id) => targetWeightLine(targets.get(id)!, basis));
    const allocation = allocateLanded(weights, [amounts[lineIndex]!]);
    return [{ lineIndex, basis, targetIds, bases: allocation.bases, shares: allocation.bySource[0]! }];
  });
}

/** Per target: what every cross-Supplier line gives it together (its batch's value change). */
export function externalDeltaByTarget(sources: readonly ExternalLandedSource[]): Map<string, Decimal> {
  const deltas = new Map<string, Decimal>();
  for (const s of sources) {
    s.targetIds.forEach((id, j) => deltas.set(id, (deltas.get(id) ?? new Decimal(0)).plus(s.shares[j]!)));
  }
  return deltas;
}

/**
 * Allocation rows of the cross-Supplier lines: one per line and target, naming the Revaluation that
 * carried the target's change (null when stock took none of it). Zero shares are left out. Pure.
 */
export function externalAllocationRows(
  sources: readonly ExternalLandedSource[],
  lineIds: readonly string[],
  revaluationOf: ReadonlyMap<string, string | null>,
): LandedAllocationRow[] {
  return sources.flatMap((s) => s.targetIds.flatMap((id, j) => (s.shares[j]!.isZero() ? [] : [{
    purchaseInvoiceItemId: lineIds[s.lineIndex]!,
    goodsReceiptItemId: id,
    basis: s.basis,
    basisValue: s.bases[j]!,
    amount: s.shares[j]!,
    stockMovementId: revaluationOf.get(id) ?? null,
  }])));
}

export interface LandedTargetQuery {
  /** Only STTs received on or before this business day (the invoice date), `YYYY-MM-DD`. */
  date?: string;
  partyId?: string;
  /** STT number or item name, case-insensitive. */
  search?: string;
  limit: number;
}

/**
 * STT lines that can take cross-Supplier landed cost (the rules of loadLandedTargets except the
 * invoice's own lines), newest first, with the landed cost they already carry from active invoices.
 */
export async function listLandedTargets(db: Db, q: LandedTargetQuery) {
  const search = q.search?.trim();
  const rows = await db.goodsReceiptItem.findMany({
    where: {
      stockMovementId: { not: null },
      goodsReceipt: {
        status: 'Submitted', isCustomerOwned: false, isLegacyBackfill: false,
        ...(q.partyId ? { partyId: q.partyId } : {}),
        ...(q.date ? { date: { lt: localDayRange(undefined, q.date).lt } } : {}),
      },
      ...(search ? {
        OR: [
          { goodsReceipt: { sttNumber: { contains: search, mode: 'insensitive' as const } } },
          { itemName: { contains: search, mode: 'insensitive' as const } },
        ],
      } : {}),
    },
    select: {
      id: true, itemName: true, inventoryItemId: true, quantity: true, unit: true, lockedUnitCost: true,
      purchaseOrderItem: { select: TARGET_PO_SELECT },
      inventoryItem: { select: { id: true, name: true } },
      warehouse: { select: { id: true, name: true } },
      goodsReceipt: { select: { id: true, sttNumber: true, date: true, supplier: { select: { id: true, name: true } } } },
    },
    orderBy: [{ goodsReceipt: { date: 'desc' } }, { goodsReceipt: { sttNumber: 'desc' } }, { id: 'asc' }],
    take: q.limit,
  });
  const carried = rows.length === 0 ? [] : await db.purchaseLandedCostAllocation.groupBy({
    by: ['goodsReceiptItemId'],
    where: { goodsReceiptItemId: { in: rows.map((r) => r.id) }, isCancelled: false },
    _sum: { amount: true },
  });
  const carriedBy = new Map(carried.map((c) => [c.goodsReceiptItemId, new Decimal(c._sum.amount?.toString() ?? 0)]));
  return rows.map((r) => {
    const quantity = new Decimal(r.quantity.toString());
    const priceBeforeVat = receiptPriceBeforeVat(r.lockedUnitCost, r, r.purchaseOrderItem);
    return {
      goodsReceiptItemId: r.id,
      goodsReceiptId: r.goodsReceipt.id,
      sttNumber: r.goodsReceipt.sttNumber,
      date: r.goodsReceipt.date,
      supplier: r.goodsReceipt.supplier,
      inventoryItem: r.inventoryItem,
      warehouse: r.warehouse,
      itemName: r.itemName,
      quantity: quantity.toString(),
      unit: r.unit,
      lockedUnitCost: new Decimal(r.lockedUnitCost.toString()).toString(),
      priceBeforeVat: priceBeforeVat.toString(),
      value: quantity.times(priceBeforeVat).toDecimalPlaces(2).toFixed(2),
      landedCarried: (carriedBy.get(r.id) ?? new Decimal(0)).toFixed(2),
    };
  });
}
