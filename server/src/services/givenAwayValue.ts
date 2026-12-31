// What a Surat Jalan of goods given away (sample, donation, replacement) posts once it is approved: the cost
// of the goods at today's average, and for a PKP company the output VAT on that cost of each taxable item
// (services/deliveryCost.ts ensureNoteCostInTx, services/vat/freeGoodsVat.ts).

import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { estimateNoteCost } from './deliveryOrderRules';
import { freeGoodsVat } from './vat/freeGoodsVat';

type Db = Prisma.TransactionClient;

export interface NoteLine {
  inventoryItemId?: string | null;
  quantity: number;
}

export interface GivenAwayValue {
  cost: Decimal;
  vat: Decimal;
}

/** Cost and VAT of the lines delivered on `day`; the journal debits their sum to the expense of the note type. */
export async function givenAwayValue(db: Db, lines: readonly NoteLine[], day: string): Promise<GivenAwayValue> {
  const items = await db.inventoryItem.findMany({
    where: { id: { in: lines.flatMap((l) => l.inventoryItemId ?? []) } }, select: { id: true, averageCost: true },
  });
  const average = new Map(items.map((i) => [i.id, i.averageCost.toString()]));
  const costOf = (l: NoteLine): Decimal => new Decimal(l.quantity).times(average.get(l.inventoryItemId ?? '') ?? 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const cost = await estimateNoteCost(db, lines);
  const vatLines = await freeGoodsVat(db, { day, lines: lines.map((l, i) => ({ deliveryOrderItemId: String(i), inventoryItemId: l.inventoryItemId ?? null, cost: costOf(l) })) });
  return { cost: new Decimal(cost), vat: vatLines.reduce((sum, l) => sum.plus(l.vat), new Decimal(0)) };
}
