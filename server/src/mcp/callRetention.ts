// How long the call history of agents is kept (plan step 13 question #11, its default): the text of an
// answer and the card made from it 7 days after the call, the row 12 months. A key whose answer is gone
// still never runs its call again (callLog.claimIdempotency reads the row), and a call whose outcome
// nobody knows stays until a person closes it. Of an answer only `menggantikan` stays, which is an id and
// tells a repeat of that call from one that wants to replace a request for the first time.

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
  const before = new Date(now.getTime() - RESULT_KEPT_DAYS * DAY_MS).toISOString();
  const emptied = await prisma.$executeRaw`
    UPDATE mcp_call_logs
       SET card = NULL,
           result_json = CASE WHEN jsonb_typeof(result_json->'menggantikan') = 'string' THEN jsonb_build_object('menggantikan', result_json->'menggantikan') END
     WHERE created_at < ${before}::timestamp
       AND (card IS NOT NULL OR (result_json IS NOT NULL AND (
             jsonb_typeof(result_json->'menggantikan') IS DISTINCT FROM 'string' OR result_json <> jsonb_build_object('menggantikan', result_json->'menggantikan'))))`;
  return { emptied, deleted };
}

/** Whether the answer in `stored` is gone: nothing is left, or only the request the call replaced. */
export const isEmptied = (stored: unknown): boolean =>
  stored === null || stored === undefined || (typeof stored === 'object' && Object.keys(stored).every((key) => key === 'menggantikan'));
