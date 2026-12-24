// Connections: one client acting for one person, with one row in mcp_tokens (token_kind oauth) that carries
// its call log and rate limit. This file ends them and cleans up; token.ts makes them. A connection that
// has ended never comes back: the person gives permission again. Imports no switch: clear.ts uses it.

import type { Prisma } from '@prisma/client';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { USED_CODE_KEPT_MS } from './constants';

/** Why a connection ended (mcp_oauth_grants.revoked_reason). `reused`: a code or refresh token came back after its one use. */
export type GrantEnd =
  | 'password_changed' | 'role_changed' | 'deactivated' | 'aira_access_removed'
  | 'client_request' | 'token_revoked' | 'reused' | 'feature_switched';

/** Ends the connections `where` finds, with their rows in mcp_tokens. */
export async function endGrantsInTx(tx: Prisma.TransactionClient, where: Prisma.McpOauthGrantWhereInput, reason: GrantEnd, now: Date = new Date()): Promise<void> {
  const ended = await tx.mcpOauthGrant.updateManyAndReturn({
    where: { ...where, revokedAt: null }, data: { revokedAt: now, revokedReason: reason }, select: { id: true, mcpTokenId: true },
  });
  if (ended.length === 0) return;
  await tx.mcpToken.updateMany({ where: { id: { in: ended.map((g) => g.mcpTokenId) }, revokedAt: null }, data: { revokedAt: now } });
  logger.warn({ grantIds: ended.map((g) => g.id), reason }, 'OAuth: sambungan diputus');
}

/**
 * Ends everything cloud clients hold for this person, codes not exchanged yet included. Call it in the
 * transaction that changes the account, after the change: a consent that is running holds the person
 * (authorize.ts), so the change waits for its code. Codes go first: an exchange that is running has
 * claimed its code (token.ts), so the delete waits for it, and the connection it made is there to end.
 */
export async function revokeOauthGrantsForUser(tx: Prisma.TransactionClient, userId: string, reason: GrantEnd): Promise<void> {
  await tx.mcpOauthCode.deleteMany({ where: { userId, usedAt: null } });
  await endGrantsInTx(tx, { userId }, reason);
}

/** Hourly (jobs/scheduler.ts). Connections stay, as the history of who was connected. */
export async function purgeExpiredOauth(now: Date = new Date()): Promise<void> {
  await prisma.mcpOauthCode.deleteMany({
    where: { OR: [{ usedAt: null, expiresAt: { lt: now } }, { usedAt: { lt: new Date(now.getTime() - USED_CODE_KEPT_MS) } }] },
  });
  await prisma.mcpOauthToken.deleteMany({ where: { expiresAt: { lt: now } } });
}
