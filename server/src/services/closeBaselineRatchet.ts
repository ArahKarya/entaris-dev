import type { Prisma } from '@prisma/client';

/**
 * Lowers the accepted differences of the year-close checks to what is left of them, when the month lock
 * moves forward or a year closes (rule 40). Never raises one. Stub (L3): no-op.
 */
export async function ratchetBaselineInTx(_tx: Prisma.TransactionClient, _input: { endDay: string; trigger: 'LOCK' | 'CLOSE' }): Promise<void> {}
