/**
 * Cross-Supplier landed cost in the purchase invoice form (E5-R14) — the form side of
 * server/src/services/purchaseLandedTargets.ts. A landed-cost line either spreads over the STT
 * lines of its own invoice (landedTargets unset) or over STT lines it picks from any Supplier
 * (landedTargets set, maybe still empty), weighed by landedBasis: DPP (the target's value at its
 * STT price before PPN) or QTY (its physical quantity). The server stays the judge; the preview here
 * only mirrors planExternalLanded so the user sees each target's share before posting.
 */
import { toNumber } from '@/lib/format';

/** How a landed-cost line is weighed over the STT lines it picked. */
export type LandedBasis = 'DPP' | 'QTY';

export const DEFAULT_LANDED_BASIS: LandedBasis = 'DPP';

type Num = string | number;

/** A row of GET /goods-receipts/landed-targets. */
export interface LandedTargetOption {
  goodsReceiptItemId: string;
  goodsReceiptId: string;
  sttNumber: string;
  date: string;
  supplier: { id: string; name: string } | null;
  itemName: string;
  quantity: Num;
  unit: string;
  lockedUnitCost: Num;
  /** The STT price without the PPN that is not credited. */
  priceBeforeVat: Num;
  /** quantity × priceBeforeVat, 2 decimals (the DPP weight). */
  value: Num;
  /** Landed cost the line already carries from active invoices. */
  landedCarried: Num;
}

/**
 * A picked target. Only the id is sent; the rest is what the picker showed. A target carried over
 * from a queued payload has only its id until the picker list resolves it (resolveTargets).
 */
export type LandedTargetRef = Pick<LandedTargetOption, 'goodsReceiptItemId'> & Partial<Omit<LandedTargetOption, 'goodsReceiptItemId'>>;

interface TargetFields {
  isLandedCost: boolean;
  landedTargets?: readonly LandedTargetRef[] | null;
  landedBasis?: LandedBasis | null;
}

/** True when the line spreads over targets it picks (cross-Supplier), even before one is picked. */
export const usesLandedTargets = (item: TargetFields): boolean => item.isLandedCost && Array.isArray(item.landedTargets);

export const landedBasisOf = (item: Pick<TargetFields, 'landedBasis'>): LandedBasis => item.landedBasis ?? DEFAULT_LANDED_BASIS;

const round2 = (v: number): number => Math.round(v * 100) / 100;

/** The target has what its weight needs (quantity, and the price before PPN for DPP). */
const isResolved = (t: LandedTargetRef): boolean => t.quantity != null && t.priceBeforeVat != null;

/**
 * Weight of a target: DPP = round(quantity × priceBeforeVat, 2), QTY = round(quantity, 2), as the
 * server weighs it (targetWeightLine through landedCostBasis). Null while the target is unresolved.
 */
export function targetWeight(target: LandedTargetRef, basis: LandedBasis): number | null {
  if (!isResolved(target)) return null;
  const qty = toNumber(target.quantity) ?? 0;
  const rate = basis === 'QTY' ? 1 : (toNumber(target.priceBeforeVat) ?? 0);
  return round2(qty * rate);
}

/**
 * Shares of `amount` per target, rounded to cents with the remainder on the last target (the one
 * allocateLandedCost of the server). Null when no target is picked, one is unresolved, or a
 * non-zero amount has no positive weight to spread over (PI_LANDED_COST_NO_BASIS).
 */
export function allocateLandedTargets(amount: number, targets: readonly LandedTargetRef[], basis: LandedBasis): number[] | null {
  if (targets.length === 0) return null;
  const weights = targets.map((t) => targetWeight(t, basis));
  if (weights.some((w) => w === null)) return null;
  if (amount === 0) return targets.map(() => 0);
  const bases = weights as number[];
  const sum = bases.reduce((s, b) => s + b, 0);
  if (sum <= 0 || bases.some((b) => b < 0)) return null;
  let allocated = 0;
  return bases.map((b, idx) => {
    if (idx === bases.length - 1) return round2(amount - allocated);
    const share = round2((amount * b) / sum);
    allocated = round2(allocated + share);
    return share;
  });
}

/** Adds or removes a target, keeping the order the user picked them in. */
export function toggleLandedTarget(targets: readonly LandedTargetRef[], option: LandedTargetOption): LandedTargetRef[] {
  return targets.some((t) => t.goodsReceiptItemId === option.goodsReceiptItemId)
    ? targets.filter((t) => t.goodsReceiptItemId !== option.goodsReceiptItemId)
    : [...targets, { ...option }];
}

/** Fills unresolved targets from picker rows; null when nothing changed (so no state update loops). */
export function resolveTargets(targets: readonly LandedTargetRef[], options: readonly LandedTargetOption[]): LandedTargetRef[] | null {
  const byId = new Map(options.map((o) => [o.goodsReceiptItemId, o]));
  let changed = false;
  const next = targets.map((t) => {
    const option = isResolved(t) ? undefined : byId.get(t.goodsReceiptItemId);
    if (!option) return t;
    changed = true;
    return { ...option };
  });
  return changed ? next : null;
}

/** Payload fields of a cross-Supplier line; both absent on any other line. */
export interface LandedTargetsPayload {
  landedTargets?: { goodsReceiptItemId: string }[];
  landedBasis?: LandedBasis;
}

/** The fields the server reads for a cross-Supplier line: ids only, and the basis. */
export function landedTargetsPayload(item: TargetFields): LandedTargetsPayload {
  if (!usesLandedTargets(item)) return {};
  return {
    landedTargets: (item.landedTargets ?? []).map((t) => ({ goodsReceiptItemId: t.goodsReceiptItemId })),
    landedBasis: landedBasisOf(item),
  };
}
