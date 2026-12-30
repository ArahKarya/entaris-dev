import type { PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { editProductionRunInTx } from '../productionRunEdit';
import type { SubmitProductionRunInput } from '../productionRunSubmit';
import { HppPreview } from './hppPosting';

const PREVIEW_TX_TIMEOUT_MS = 30_000;

/**
 * The variance an edit of a run valued by hand would post now: the edit itself, rolled back after costing, so
 * the run's own goods are back in stock when it is costed. A refusal of the edit propagates.
 */
export async function previewEditHpp(db: Pick<PrismaClient, '$transaction'>, runId: string, body: SubmitProductionRunInput, userId: string): Promise<Decimal> {
  try {
    return await db.$transaction(async (tx) => {
      await editProductionRunInTx(tx, runId, body, userId, { previewHpp: true });
      return new Decimal(0);
    }, { timeout: PREVIEW_TX_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof HppPreview) return e.variance;
    throw e;
  }
}
