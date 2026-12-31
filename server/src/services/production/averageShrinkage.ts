/**
 * Average production shrinkage, the limit of a normal count difference (rules 15 and 25; plan section 1.7).
 * Nobody types the limit: it is what the runs of the 12 months before the count lost, in kg.
 * A run can carry several processes, which are traceability only, so the average is per item. A consigned
 * variant shares the runs of its base item.
 */
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { startOfBusinessDay } from '../../utils/businessDate';
import { kgPerUnit, toKg } from '../../utils/massUnits';

/** ITEM: 3 or more runs of the item; COMPANY: all runs; NONE: no runs, or an item not in a mass unit: the limit is 0. */
export type ShrinkageBasis = 'ITEM' | 'COMPANY' | 'NONE';

export interface ShrinkageRate {
  ratePct: Decimal;
  basis: ShrinkageBasis;
  runCount: number;
}

export const SHRINKAGE_WINDOW_MONTHS = 12;
/** Fewer runs of the item than this say too little; the average of the company is taken instead. */
export const SHRINKAGE_MIN_RUNS = 3;
const RATE_DP = 4;
const ZERO = new Decimal(0);

export interface RunMass {
  inputKg: Decimal;
  mainKg: Decimal;
  byProductKg: Decimal;
  /** Items (base items) the run used or made as its main output. */
  itemIds: ReadonlySet<string>;
}

/** (input - main output - by-product) / input in percent: sums first, never below 0. */
export function shrinkagePct(runs: readonly RunMass[]): Decimal {
  const total = (pick: (r: RunMass) => Decimal) => runs.reduce((s, r) => s.plus(pick(r)), ZERO);
  const input = total((r) => r.inputKg);
  if (!input.gt(0)) return ZERO;
  const lost = input.minus(total((r) => r.mainKg)).minus(total((r) => r.byProductKg));
  return Decimal.max(lost, 0).div(input).mul(100).toDecimalPlaces(RATE_DP, Decimal.ROUND_HALF_UP);
}

/** First day of the window that ends the day before `countDay`; 29 February becomes 28 February. */
export function shrinkageWindowStart(countDay: string): string {
  const [year, month, day] = countDay.split('-').map(Number);
  const lastOfMonth = new Date(Date.UTC(year - SHRINKAGE_WINDOW_MONTHS / 12, month, 0)).getUTCDate();
  return new Date(Date.UTC(year - SHRINKAGE_WINDOW_MONTHS / 12, month - 1, Math.min(day, lastOfMonth))).toISOString().slice(0, 10);
}

/**
 * The runs of the window that weigh in on both sides; one without a yield is left out, as on the production
 * menu. So is one with an output or by-product that has no weight (sacks, pcs): what it made would count as
 * lost. Inputs without a weight are packaging and do not matter.
 */
async function runsBefore(db: Prisma.TransactionClient, countDay: string): Promise<RunMass[]> {
  const runs = await db.productionRun.findMany({
    where: {
      isCancelled: false, yieldPct: { not: null },
      date: { gte: startOfBusinessDay(shrinkageWindowStart(countDay)), lt: startOfBusinessDay(countDay) },
    },
    select: { items: { select: { itemId: true, lineType: true, isByProduct: true, quantity: true, item: { select: { unit: true, baseItemId: true } } } } },
  });
  const weighed = runs.filter(({ items }) => items.every((l) => l.lineType === 'Input' || !l.quantity.gt(0) || kgPerUnit(l.item.unit) !== null));
  return weighed.map(({ items }) => {
    const input = items.filter((l) => l.lineType === 'Input');
    const byProduct = items.filter((l) => l.lineType !== 'Input' && (l.isByProduct || l.lineType === 'ByProduct'));
    const main = items.filter((l) => l.lineType !== 'Input' && !byProduct.includes(l));
    const kg = (lines: typeof items) => lines.reduce((s, l) => s.plus(toKg(l.item.unit, l.quantity.toString()) ?? 0), ZERO);
    return {
      inputKg: kg(input), mainKg: kg(main), byProductKg: kg(byProduct),
      itemIds: new Set([...input, ...main].map((l) => l.item.baseItemId ?? l.itemId)),
    };
  }).filter((r) => r.inputKg.gt(0) && r.mainKg.gt(0));
}

/** One entry per item asked for. */
export async function averageShrinkage(
  db: Prisma.TransactionClient, { itemIds, countDay }: { itemIds: readonly string[]; countDay: string },
): Promise<Map<string, ShrinkageRate>> {
  if (itemIds.length === 0) return new Map();
  const items = await db.inventoryItem.findMany({ where: { id: { in: [...itemIds] } }, select: { id: true, unit: true, baseItemId: true } });
  const runs = await runsBefore(db, countDay);
  const byItem = new Map<string, RunMass[]>();
  for (const run of runs) for (const id of run.itemIds) byItem.set(id, [...(byItem.get(id) ?? []), run]);

  const none: ShrinkageRate = { ratePct: ZERO, basis: 'NONE', runCount: 0 };
  const company: ShrinkageRate = runs.length > 0 ? { ratePct: shrinkagePct(runs), basis: 'COMPANY', runCount: runs.length } : none;
  const rateOf = ({ id, unit, baseItemId }: (typeof items)[number]): ShrinkageRate => {
    if (kgPerUnit(unit) === null) return none;
    const own = byItem.get(baseItemId ?? id) ?? [];
    return own.length >= SHRINKAGE_MIN_RUNS ? { ratePct: shrinkagePct(own), basis: 'ITEM', runCount: own.length } : company;
  };
  return new Map(items.map((i) => [i.id, rateOf(i)]));
}
