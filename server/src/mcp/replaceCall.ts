// `menggantikan` on a call that queues nothing itself (plan step 13, PR-13.N2): one that runs at once,
// and one whose key was used before. A queued call and an approval of a document close the replaced
// request in the transaction that makes the new one (queue.ts, services/approvalOrigin.ts).

import type { Prisma } from '@prisma/client';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { allowReplacementAgain, APPROVAL_NOT_REPLACEABLE, closeReplacedInTx } from '../services/approvalWithdraw';
import { BusinessError } from '../utils/errors';
import type { ActorContext } from './context';

interface Caller { token: { id: string }; actor: Pick<ActorContext, 'id' | 'role'> }
type Session = Parameters<typeof closeReplacedInTx>[1];

const sessionOf = ({ token, actor }: Caller, tool: string): Session => ({ userId: actor.id, role: actor.role, via: 'mcp', mcpTokenId: token.id, mcpTool: tool });

/**
 * Before a call that runs at once: its route cannot close the old request in its own transaction, and
 * the other way round both could be recorded. It counts as replaced from here on, so an outcome nobody
 * knows leaves it so; reopenAfterRefusal undoes that. True when this call took its place.
 */
export function closeBeforeRun(ctx: Caller, tool: string, replaces: string): Promise<boolean> {
  return prisma.$transaction((tx) => closeReplacedInTx(tx, sessionOf(ctx, tool), replaces));
}

/** The call was surely refused: its correction may take the same place. Never throws, the refusal is the answer. */
export async function reopenAfterRefusal(replaces: string): Promise<void> {
  try {
    await allowReplacementAgain(prisma, replaces);
  } catch (err) {
    logger.error({ err, requestId: replaces }, 'MCP: permintaan yang digantikan tidak bisa dibuka untuk pengganti berikutnya');
  }
}

interface SeenCall {
  rowId: string;
  /** Answer of the first call. */
  stored: Record<string, unknown>;
  /** The request the first call made, if it made one. */
  first?: string | null;
  replaces: string;
}

/**
 * A used key came back with a `menggantikan` its first call did not carry: that call takes the place of
 * the old request now, or nothing changes and it throws. Returns the answer to store and repeat.
 */
export async function replaceLate(ctx: Caller, tool: string, { rowId, stored, first, replaces }: SeenCall): Promise<Record<string, unknown>> {
  const answer = { ...stored, menggantikan: replaces };
  await prisma.$transaction(async (tx) => {
    const made = first ? await tx.approvalRequest.findUnique({ where: { id: first }, select: { status: true } }) : null;
    const over = !!first && (!made || ['Rejected', 'NeedsRevision', 'Withdrawn', 'Expired'].includes(made.status));
    if (first === replaces || over || typeof stored.menggantikan === 'string') {
      throw new BusinessError('Tidak ada yang digantikan: idempotencyKey ini sudah dipakai, dan panggilan pertamanya tidak bisa menjadi pengganti permintaan itu. Untuk menggantinya, kirim panggilan yang benar dengan idempotencyKey baru.', APPROVAL_NOT_REPLACEABLE, 409);
    }
    await closeReplacedInTx(tx, sessionOf(ctx, tool), replaces);
    await tx.mcpCallLog.update({ where: { id: rowId }, data: { resultJson: answer as Prisma.InputJsonObject } });
  });
  return answer;
}
