// What a delivery note should have accrued in a month against what its active pairs hold.
import type { Prisma, VatStatus } from '@prisma/client';
import Decimal from 'decimal.js';

/** One line of an accrual pair; quantities and amounts are signed, a difference may be negative. */
export interface AccrualLine {
  partyId: string;
  deliveryOrderItemId: string | null;
  inventoryItemId: string | null;
  itemName: string;
  unit: string;
  quantity: Decimal;
  price: Decimal;
  priceSource: 'SALES_ORDER' | 'NOTE';
  net: Decimal;
  vatBase: Decimal;
  vatPct: Decimal;
  vat: Decimal;
  vatStatus: VatStatus | null;
  revenueAccountId: string;
}

export const ACTIVE_PAIR_SELECT = {
  id: true, deliveryOrderId: true, partyId: true, accrualJournalId: true, reversalJournalId: true,
  accrualJournal: { select: { date: true } }, reversalJournal: { select: { date: true } }, lines: { orderBy: { id: 'asc' } },
} satisfies Prisma.DeliveryAccrualSelect;
export type ActivePair = Prisma.DeliveryAccrualGetPayload<{ select: typeof ACTIVE_PAIR_SELECT }>;

const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());

export function pairLines(pair: ActivePair): AccrualLine[] {
  return pair.lines.map((l) => ({
    partyId: pair.partyId, deliveryOrderItemId: l.deliveryOrderItemId, inventoryItemId: l.inventoryItemId, itemName: l.itemName, unit: l.unit,
    quantity: dec(l.quantity), price: dec(l.price), priceSource: l.priceSource as AccrualLine['priceSource'], net: dec(l.netAmount),
    vatBase: dec(l.vatBase), vatPct: dec(l.vatPct), vat: dec(l.vatAmount), vatStatus: l.vatStatus, revenueAccountId: l.revenueAccountId,
  }));
}

const FIGURES = ['quantity', 'net', 'vatBase', 'vat'] as const;
type KeyOf = (line: AccrualLine) => string;

const goodsKey: KeyOf = (l) => [l.partyId, l.inventoryItemId ?? l.itemName, l.revenueAccountId, l.vatStatus, l.vatPct.toFixed(2)].join('|');
const revenueKey: KeyOf = (l) => [l.partyId, l.revenueAccountId].join('|');

const negated = (line: AccrualLine): AccrualLine => FIGURES.reduce((l, f) => ({ ...l, [f]: l[f].negated() }), line);

function sumBy(lines: readonly AccrualLine[], keyOf: KeyOf): AccrualLine[] {
  const sums = lines.reduce((map, line) => {
    const before = map.get(keyOf(line));
    return new Map(map).set(keyOf(line), before ? FIGURES.reduce((l, f) => ({ ...l, [f]: l[f].plus(line[f]) }), before) : line);
  }, new Map<string, AccrualLine>());
  return [...sums.values()];
}

const hasMoney = (l: AccrualLine): boolean => !l.net.isZero() || !l.vat.isZero();

/** Expected less active, per Customer and goods; a line without quantity and money is left out. */
export function difference(expected: readonly AccrualLine[], active: readonly AccrualLine[]): AccrualLine[] {
  return sumBy([...expected, ...active.map(negated)], goodsKey).filter((l) => hasMoney(l) || !l.quantity.isZero());
}

/** Whether the pairs must be posted again: other goods, quantity, amount or Customer. Goods worth 0 are never accrued. */
export function linesDiffer(expected: readonly AccrualLine[], active: readonly AccrualLine[]): boolean {
  return difference(expected.filter(hasMoney), active).length > 0;
}

/** Whether the amounts in the ledger differ, per Customer: what the lock and the year close look at. */
export function moneyDiffers(expected: readonly AccrualLine[], active: readonly AccrualLine[]): boolean {
  return sumBy([...expected, ...active.map(negated)], revenueKey).some(hasMoney);
}
