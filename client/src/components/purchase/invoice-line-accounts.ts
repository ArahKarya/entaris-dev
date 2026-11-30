/**
 * Accounts and landed cost of purchase invoice lines in the form (E5-R10) — mirrors
 * purchaseLineKind / planPurchaseInvoiceLines in server/src/services/purchaseInvoiceLineAccounts.ts.
 * A line without inventory item and without STT line (a service, or goods by name only) is either
 * landed cost (spread over the STT lines by DPP) or booked to its own account. Landed cost needs
 * STT lines on the same invoice, or STT lines it picks from any Supplier (landed-targets.ts, E5-R14);
 * without either every such line and biayaLain needs an account.
 */
import { allocateLandedCost, computeLine, type InvoiceItem } from './invoice-item';
import { allocateLandedTargets, landedBasisOf, landedTargetsPayload, usesLandedTargets, type LandedTargetsPayload } from './landed-targets';

/** receipt = from an STT line; inventory = item without STT (refused); landed = spread; account = own account. */
export type LineKind = 'receipt' | 'inventory' | 'landed' | 'account';

type KindFields = Pick<InvoiceItem, 'goodsReceiptItemId' | 'inventoryItemId' | 'isLandedCost' | 'landedTargets'>;

export const hasReceiptLines = (items: readonly KindFields[]): boolean => items.some((i) => !!i.goodsReceiptItemId);

/** The kind the server will give the line; the landed mark counts with STT lines on the invoice or picked targets. */
export function lineKind(item: KindFields, hasReceipt: boolean): LineKind {
  if (item.goodsReceiptItemId) return 'receipt';
  if (item.inventoryItemId) return 'inventory';
  return item.isLandedCost && (hasReceipt || usesLandedTargets(item)) ? 'landed' : 'account';
}

export interface LandedPlan {
  hasReceipt: boolean;
  kinds: LineKind[];
  /** Σ final price of the landed lines without picked targets + biayaLain when it is landed cost. */
  pool: number;
  /** Landed-cost share per line: a number on STT lines, null elsewhere. */
  shares: (number | null)[];
  /** A non-zero pool the STT lines have no DPP for (the server refuses it). */
  unspreadable: boolean;
  /** Share per picked target on lines with targets (E5-R14); null elsewhere and while it cannot be spread. */
  targetShares: (number[] | null)[];
  /** A line with targets has none picked, an unresolved one, or nothing to weigh by. */
  targetsIncomplete: boolean;
  /** biayaLain needs its own account: it is not zero and there is no STT line to spread it over. */
  biayaLainNeedsAccount: boolean;
}

export function planLandedCost(items: readonly InvoiceItem[], biayaLain: number): LandedPlan {
  const hasReceipt = hasReceiptLines(items);
  const kinds = items.map((i) => lineKind(i, hasReceipt));
  const withTargets = items.map((item, idx) => kinds[idx] === 'landed' && usesLandedTargets(item));
  const landedLines = items.reduce(
    (sum, item, idx) => (kinds[idx] === 'landed' && !withTargets[idx] ? sum + computeLine(item).hargaAkhir : sum),
    0,
  );
  // With STT lines biayaLain is always landed cost; without them it is booked to its account.
  const pool = Math.round((landedLines + (hasReceipt ? biayaLain : 0)) * 100) / 100;
  const receiptLines = items.filter((_, idx) => kinds[idx] === 'receipt');
  const receiptShares = allocateLandedCost(receiptLines, pool);
  let next = 0;
  const shares = kinds.map((kind) => (kind === 'receipt' ? (receiptShares?.[next++] ?? null) : null));
  const targetShares = items.map((item, idx) =>
    withTargets[idx] ? allocateLandedTargets(computeLine(item).hargaAkhir, item.landedTargets ?? [], landedBasisOf(item)) : null,
  );
  return {
    hasReceipt,
    kinds,
    pool,
    shares,
    unspreadable: receiptShares === null,
    targetShares,
    targetsIncomplete: withTargets.some((w, idx) => w && targetShares[idx] === null),
    biayaLainNeedsAccount: !hasReceipt && biayaLain !== 0,
  };
}

/** Lines booked to their own account that have none from the allowed list (an old or invalid id counts as none). */
export function linesMissingAccount(
  items: readonly InvoiceItem[],
  kinds: readonly LineKind[],
  allowedIds: ReadonlySet<string> | null,
): InvoiceItem[] {
  return items.filter((item, idx) => kinds[idx] === 'account' && !accountAllowed(item.accountId, allowedIds));
}

/** True for a picked account that is in the list (or while the list is still loading). */
export const accountAllowed = (accountId: string, allowedIds: ReadonlySet<string> | null): boolean =>
  !!accountId && (allowedIds === null || allowedIds.has(accountId));

/** The account fields the server reads per line: an account only on account lines, the mark and targets only on landed ones. */
export const linePayloadAccount = (item: InvoiceItem, kind: LineKind): { accountId: string | null; isLandedCost: boolean } & LandedTargetsPayload => ({
  accountId: kind === 'account' && item.accountId ? item.accountId : null,
  isLandedCost: kind === 'landed',
  ...(kind === 'landed' ? landedTargetsPayload(item) : {}),
});
