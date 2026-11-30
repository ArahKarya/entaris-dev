// Preview of a purchase invoice price revision (plan §2.6, owner decision #14): the real revision
// run in its own transaction and rolled back, so the figures are exactly what posting would write
// now (same locks, checks and rounding) and nothing stays. The approval queue stores its totalDelta
// as previewTotalDelta; the preview route of PR-7.10c returns the whole summary.

import type { PrismaClient } from '@prisma/client';
import { revisePurchaseInvoiceInTx, type RevisePurchaseInvoiceInput, type RevisionSummary } from './purchaseInvoiceRevise';

/** Thrown to roll the preview back, carrying what the revision would have posted. */
class PreviewRollback extends Error {
  constructor(readonly summary: RevisionSummary) {
    super(PreviewRollback.name);
    this.name = PreviewRollback.name;
  }
}

const PREVIEW_TX_TIMEOUT_MS = 30_000;

/** Runs the revision and rolls it back; a refusal (BusinessError) propagates as the revision would raise it. */
export async function previewPurchaseInvoiceRevision(
  db: Pick<PrismaClient, '$transaction'>,
  input: RevisePurchaseInvoiceInput,
  userId: string,
): Promise<RevisionSummary> {
  try {
    return await db.$transaction(async (tx): Promise<never> => {
      const result = await revisePurchaseInvoiceInTx(tx, input, userId);
      throw new PreviewRollback(result.revision);
    }, { timeout: PREVIEW_TX_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof PreviewRollback) return e.summary;
    throw e;
  }
}
