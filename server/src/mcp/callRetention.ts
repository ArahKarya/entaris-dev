// How long the call history of agents is kept (plan step 13 question #11, its default): the text of an
// answer and the card made from it 7 days after the call, the row 12 months. A key whose answer is gone
// still never runs its call again (callLog.claimIdempotency reads the row), and a call whose outcome
// nobody knows stays until a person closes it.

import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';

export const RESULT_KEPT_DAYS = 7;
export const ROW_KEPT_MONTHS = 12;
const DAY_MS = 24 * 60 * 60 * 1000;

export async function purgeCallHistory(now: Date = new Date()): Promise<{ emptied: number; deleted: number }> {
  const rowsBefore = new Date(now);
  rowsBefore.setUTCMonth(rowsBefore.getUTCMonth() - ROW_KEPT_MONTHS);
  const { count: deleted } = await prisma.mcpCallLog.deleteMany({
    where: { createdAt: { lt: rowsBefore }, decision: { notIn: ['uncertain', 'inflight'] } },
  });
  const { count: emptied } = await prisma.mcpCallLog.updateMany({
    where: {
      createdAt: { lt: new Date(now.getTime() - RESULT_KEPT_DAYS * DAY_MS) },
      OR: [{ resultJson: { not: Prisma.DbNull } }, { card: { not: Prisma.DbNull } }],
    },
    data: { resultJson: Prisma.DbNull, card: Prisma.DbNull },
  });
  return { emptied, deleted };
}
