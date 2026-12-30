// Output VAT of goods given away (samples, donations, replacements): rate x cost, only for a PKP company
// and a taxable item (rule 10). Posted in the cost journal of the note, to the account of its type.
import type { Prisma, VatStatus } from '@prisma/client';
import Decimal from 'decimal.js';
import { resolveLineVat } from './lineRate';
import { loadVatSettings, regimeOf } from './regime';

type Db = Pick<Prisma.TransactionClient, 'companySettings' | 'inventoryItem'>;

export interface FreeGoodsLine {
  deliveryOrderItemId: string;
  inventoryItemId: string | null;
  /** Cost of the goods that left, the base of the VAT. */
  cost: Decimal.Value;
}

/** What the note line stores (vat_status, vat_base, vat_pct, vat_amount). */
export interface FreeGoodsVatLine {
  deliveryOrderItemId: string;
  status: VatStatus | null;
  base: Decimal;
  pct: Decimal;
  vat: Decimal;
}

/** One row per line in input order; base, rate and VAT are 0 where no VAT is due. */
export async function freeGoodsVat(db: Db, { day, lines }: { day: string; lines: readonly FreeGoodsLine[] }): Promise<FreeGoodsVatLine[]> {
  const itemIds = [...new Set(lines.flatMap((l) => l.inventoryItemId ?? []))];
  const [settings, items] = await Promise.all([
    loadVatSettings(db),
    db.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, vatStatus: true } }),
  ]);
  const statusOf = new Map(items.map((i) => [i.id, i.vatStatus]));
  const isPkp = regimeOf(settings, day) === 'PKP';
  return lines.map(({ deliveryOrderItemId, inventoryItemId, cost }) => {
    const status = (inventoryItemId && statusOf.get(inventoryItemId)) || null;
    if (!isPkp || status !== 'TAXABLE') {
      return { deliveryOrderItemId, status, base: new Decimal(0), pct: new Decimal(0), vat: new Decimal(0) };
    }
    const { pct } = resolveLineVat({ itemStatus: status, regime: 'PKP', defaultPct: settings.defaultVatPct });
    const base = new Decimal(cost);
    return { deliveryOrderItemId, status, base, pct, vat: base.times(pct).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP) };
  });
}
