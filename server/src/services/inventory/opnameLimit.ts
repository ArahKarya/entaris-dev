/**
 * The normal limit of a stock count line (rules 15 and 25): the average shrinkage of production times the
 * book stock, less what earlier counts of the same month already took as normal, so counting twice in a
 * month does not give the limit twice. A difference above it needs a reason.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessMonthRange } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { averageShrinkage, type ShrinkageRate } from '../production/averageShrinkage';

const ZERO = new Decimal(0);
const QTY_DP = 3;

/** Shortest reason of a line above the limit. */
export const OPNAME_REASON_MIN = 10;

/** Error code (400): lines above the normal limit have no reason; the answer lists them. */
export const OPNAME_REASON_REQUIRED = 'OPNAME_REASON_REQUIRED';

export interface CountLimit extends ShrinkageRate {
  /** Normal part that other counts of the month took. */
  takenQty: Decimal;
  /** What is left for this count. */
  limitQty: Decimal;
}

async function takenThisMonth(db: Prisma.TransactionClient, q: { warehouseId: string; itemIds: string[]; day: string }): Promise<Map<string, Decimal>> {
  const [year, month] = q.day.split('-').map(Number);
  const { gte, lt } = businessMonthRange(year, month);
  const lines = await db.stockOpnameItem.findMany({
    where: { itemId: { in: q.itemIds }, warehouseId: q.warehouseId, normalQty: { not: null }, stockOpname: { status: 'Submitted', date: { gte, lt } } },
    select: { itemId: true, normalQty: true },
  });
  return lines.reduce((taken, l) => new Map([...taken, [l.itemId, (taken.get(l.itemId) ?? ZERO).plus(l.normalQty!.abs().toString())]]), new Map<string, Decimal>());
}

/** One entry per item of `systemStock` (the book stock of the warehouse as of the count date). */
export async function countLimits(
  db: Prisma.TransactionClient, { warehouseId, day, systemStock }: { warehouseId: string; day: string; systemStock: ReadonlyMap<string, Decimal> },
): Promise<Map<string, CountLimit>> {
  const itemIds = [...systemStock.keys()];
  const rates = await averageShrinkage(db, { itemIds, countDay: day });
  const taken = await takenThisMonth(db, { warehouseId, itemIds, day });
  return new Map([...rates].map(([itemId, rate]) => {
    const takenQty = taken.get(itemId) ?? ZERO;
    const whole = rate.ratePct.times(Decimal.max(systemStock.get(itemId)!, 0)).div(100).toDecimalPlaces(QTY_DP, Decimal.ROUND_DOWN);
    return [itemId, { ...rate, takenQty, limitQty: Decimal.max(whole.minus(takenQty), 0) }];
  }));
}

const NAMED_LINES = 5;

export interface ReasonMissing {
  itemId: string;
  itemName: string;
  unit: string;
  difference: string;
  ratePct: string;
  limitQty: string;
  aboveQty: string;
}

export class OpnameReasonRequiredError extends BusinessError {
  /** `consigned`: goods of a Customer, where the size of the difference does not matter. */
  constructor(readonly items: ReasonMissing[], consigned = false) {
    const named = items.slice(0, NAMED_LINES).map((i) => `${i.itemName} (selisih ${i.difference}, batas ${i.limitQty} ${i.unit})`).join(', ');
    const more = items.length > NAMED_LINES ? `, dan ${items.length - NAMED_LINES} lainnya` : '';
    super(consigned
      ? `Alasan wajib diisi (minimal ${OPNAME_REASON_MIN} karakter) untuk setiap selisih barang titipan: ${named}${more}.`
      : `Alasan wajib diisi (minimal ${OPNAME_REASON_MIN} karakter) untuk selisih di atas batas wajar: ${named}${more}.`, OPNAME_REASON_REQUIRED, 400);
    this.name = 'OpnameReasonRequiredError';
  }
}

export const hasReason = (reason: string | null | undefined): boolean => (reason ?? '').trim().length >= OPNAME_REASON_MIN;
