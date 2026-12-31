/** Production runs of the shrinkage limit of a stock count: only their masses count, so no stock or journal. */
import type { Tx } from './routeHarness';

let seq = 0;

interface RunSpec {
  day: string;
  inputItemId: string;
  mainItemId: string;
  byProductItemId?: string;
  inputKg: number;
  mainKg: number;
  byProductKg?: number;
  /** Another main output, in the unit of its item. */
  extraOutput?: { itemId: string; quantity: number };
  cancelled?: boolean;
  /** Without a yield, as a run in units without a weight. */
  withoutYield?: boolean;
}

export async function recordRunMass(tx: Tx, userId: string, fiscalYearId: string, r: RunSpec): Promise<void> {
  const byProduct = r.byProductItemId && r.byProductKg ? [{ itemId: r.byProductItemId, lineType: 'ByProduct', quantity: r.byProductKg, isByProduct: true }] : [];
  const extra = r.extraOutput ? [{ itemId: r.extraOutput.itemId, lineType: 'Output', quantity: r.extraOutput.quantity }] : [];
  await tx.productionRun.create({
    data: {
      runNumber: `IT-SHR-${Date.now().toString(36)}-${++seq}`, date: new Date(r.day), fiscalYearId, createdById: userId,
      isCancelled: r.cancelled ?? false, yieldPct: r.withoutYield ? null : ((r.mainKg / r.inputKg) * 100).toFixed(2),
      items: { create: [{ itemId: r.inputItemId, lineType: 'Input', quantity: r.inputKg }, { itemId: r.mainItemId, lineType: 'Output', quantity: r.mainKg }, ...extra, ...byProduct] },
    },
  });
}

/** Reason of a count line above the normal limit; without production history every difference is above it. */
export const COUNT_REASON = 'Selisih hitungan fisik';
