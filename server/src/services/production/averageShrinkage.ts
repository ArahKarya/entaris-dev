// Average production shrinkage, the limit of a normal count difference (rules 15 and 25; plan section 1.7).
import type { Prisma } from '@prisma/client';
import type Decimal from 'decimal.js';
import { pendingLane } from '../step12Pending';

/** ITEM: 3 or more runs of the item; COMPANY: all runs; NONE: no runs, the limit is 0. */
export type ShrinkageBasis = 'ITEM' | 'COMPANY' | 'NONE';

export interface ShrinkageRate {
  ratePct: Decimal;
  basis: ShrinkageBasis;
  runCount: number;
}

/** (input - main output - by-product) / input over the 12 months before `countDay`, sums first. One entry per item asked for. */
export async function averageShrinkage(
  _tx: Prisma.TransactionClient, _input: { itemIds: readonly string[]; countDay: string },
): Promise<Map<string, ShrinkageRate>> {
  return pendingLane('averageShrinkage', 'L4');
}
