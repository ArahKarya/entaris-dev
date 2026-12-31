/**
 * PPh % of Sales Order lines. PUT /sales-orders/:id replaces all lines, so a client from before the
 * column, or an AIRA call that leaves pphPct out, would drop the PPh of the order without a word. Like
 * an omitted quotationId (services/salesDocumentLinks.ts), an omitted rate keeps the stored one; on a
 * new order the lines of its quotation stand for the stored ones.
 */
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../utils/errors';

/** Error code: a line without pphPct that could mean more than one rate. */
export const SALES_ORDER_PPH_UNCLEAR = 'SALES_ORDER_PPH_UNCLEAR';

interface ItemOfLine {
  inventoryItemId?: string | null;
  itemName: string;
}

export interface PphLine extends ItemOfLine {
  /** Undefined or null: not sent. */
  pphPct?: number | null;
}

export interface StoredPphLine extends ItemOfLine {
  pphPct?: Prisma.Decimal | number | null;
}

const nameOf = (line: { itemName: string }): string => line.itemName.trim().toLowerCase();
const rateOf = (line: StoredPphLine): number => Number(line.pphPct ?? 0);

/** The same stock item, or the same name when one of the two is not tied to one. */
export const sameItem = (a: ItemOfLine, b: ItemOfLine): boolean =>
  (a.inventoryItemId && b.inventoryItemId ? a.inventoryItemId === b.inventoryItemId : nameOf(a) === nameOf(b));

const unclear = (itemName: string): BusinessError => new BusinessError(
  `Baris '${itemName}': PPh belum disebut, padahal Sales Order atau Penawarannya memakai PPh. Isi pphPct baris ini (0 bila tanpa PPh).`,
  SALES_ORDER_PPH_UNCLEAR,
);

/**
 * Every line with a rate: the one sent, or else that of the stored line(s) of the same item. A line that
 * matches none is new and gets 0. Refused instead of guessed: stored lines of the item with different
 * rates, and a new line while a stored line with PPh is gone (it was renamed or replaced).
 */
export function resolveLinePph<T extends PphLine>(lines: readonly T[], stored: readonly StoredPphLine[]): (T & { pphPct: number })[] {
  const lostPph = stored.some((s) => rateOf(s) > 0 && !lines.some((l) => sameItem(l, s)));
  return lines.map((line) => {
    if (line.pphPct !== undefined && line.pphPct !== null) return { ...line, pphPct: line.pphPct };
    const rates = [...new Set(stored.filter((s) => sameItem(line, s)).map(rateOf))];
    if (rates.length > 1 || (rates.length === 0 && lostPph)) throw unclear(line.itemName);
    return { ...line, pphPct: rates[0] ?? 0 };
  });
}

/** Day and lines of the quotation a new order is made from, with their PPh and PPN; no lines without a quotation. */
export async function quotationTaxSource(tx: Pick<Prisma.TransactionClient, 'quotation'>, quotationId: string | null | undefined) {
  const quotation = !quotationId ? null : await tx.quotation.findUnique({
    where: { id: quotationId },
    select: { date: true, items: { select: { inventoryItemId: true, itemName: true, pphPct: true, taxPct: true, vatStatus: true } } },
  });
  return { lines: quotation?.items ?? [], date: quotation?.date };
}
