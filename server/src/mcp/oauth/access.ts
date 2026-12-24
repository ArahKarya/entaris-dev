// `/mcp` with an access token (plan step 13 §2.10): the token leads to a connection, the connection to
// one person and its row in mcp_tokens. Everything is read again at every call, so what ends a
// connection counts from the next one. The person is judged after this (mcp/context.resolveCloudActor).

import type { McpOauthClient, McpToken } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { asHeld } from '../../services/airaRestoreHold';
import { sha256Hex } from '../crypto';
import { findClient } from './clients';
import { ACCESS_TOKEN_PREFIX, OAUTH_TOKEN_KIND, SCOPE_WRITE } from './constants';
import { cloudAddresses } from './metadata';

/** Whom a call acts for, and through which client. */
export interface CloudConnection {
  userId: string;
  client: McpOauthClient;
  /** The most the connection may do. A rule of the code: the columns of its token row are not asked. */
  level: 'confirm' | 'read';
}

export type AccessCode = 'oauth_token_invalid' | 'oauth_token_expired' | 'oauth_grant_revoked';
export type AccessResult = { ok: true; token: McpToken; connection: CloudConnection } | { ok: false; status: 401; code: AccessCode; message: string };

const MESSAGES: Record<AccessCode, string> = {
  oauth_token_invalid: 'Token akses ini tidak dikenal atau bukan untuk alamat ini. Sambungkan lagi dari aplikasinya.',
  oauth_token_expired: 'Token akses ini sudah habis masa berlakunya.',
  oauth_grant_revoked: 'Sambungan ini sudah dicabut. Sambungkan lagi dari aplikasinya.',
};
const refuse = (code: AccessCode): AccessResult => ({ ok: false, status: 401, code, message: MESSAGES[code] });

/** Writing goes up to one press of the person (toolPolicy row 5a), and only when they gave that scope. */
export const connectionLevel = (scope: string): CloudConnection['level'] => (scope.split(' ').includes(SCOPE_WRITE) ? 'confirm' : 'read');

export const isAccessToken = (raw: string): boolean => raw.startsWith(ACCESS_TOKEN_PREFIX);

/**
 * The connections behind these rows of mcp_tokens that were not revoked and whose client is approved. For
 * the requests that wait (mcp/originState.ts): a connection that merely ran out is still in it.
 */
export async function standingConnections(mcpTokenIds: readonly string[], now: Date = new Date()): Promise<Map<string, Pick<CloudConnection, 'userId' | 'client'>>> {
  if (mcpTokenIds.length === 0) return new Map();
  const grants = await prisma.mcpOauthGrant.findMany({ where: { mcpTokenId: { in: [...mcpTokenIds] }, revokedAt: null }, select: { mcpTokenId: true, clientId: true, userId: true } });
  const found = await Promise.all([...new Set(grants.map((g) => g.clientId))].map((id) => findClient(id, now)));
  const approved = new Map(found.flatMap((client) => (client?.approvedAt ? [[client.clientId, client] as const] : [])));
  return new Map(grants.flatMap((g) => {
    const client = approved.get(g.clientId);
    return client ? [[g.mcpTokenId, { userId: g.userId, client }] as const] : [];
  }));
}

/** The connection behind this row of mcp_tokens as a call would find it now, for a link made through it (mcp/uploadGate.ts); null once it ended or the feature is off. */
export async function currentConnection(mcpTokenId: string, now: Date = new Date()): Promise<CloudConnection | null> {
  const addresses = await cloudAddresses();
  if (!addresses) return null;
  const grant = await prisma.mcpOauthGrant.findFirst({ where: { mcpTokenId, resource: addresses.resource, revokedAt: null, expiresAt: { gt: now } } });
  if (!grant) return null;
  const client = await findClient(grant.clientId, now);
  return client?.approvedAt ? { userId: grant.userId, client, level: connectionLevel(grant.scope) } : null;
}

/** While the feature is off every access token is unknown, also one from before. */
export async function authenticateAccessToken(raw: string, now: Date): Promise<AccessResult> {
  const addresses = await cloudAddresses();
  if (!addresses) return refuse('oauth_token_invalid');
  const access = await prisma.mcpOauthToken.findUnique({ where: { tokenHash: sha256Hex(raw) } });
  const grant = access?.kind === 'access' ? await prisma.mcpOauthGrant.findUnique({ where: { id: access.grantId } }) : null;
  if (!access || !grant || grant.resource !== addresses.resource) return refuse('oauth_token_invalid');
  const [client, row] = await Promise.all([findClient(grant.clientId, now), prisma.mcpToken.findUnique({ where: { id: grant.mcpTokenId } })]);
  const token = row && asHeld(row);
  if (grant.revokedAt || !client?.approvedAt || token?.tokenKind !== OAUTH_TOKEN_KIND || token.revokedAt) return refuse('oauth_grant_revoked');
  if (access.expiresAt <= now || grant.expiresAt <= now) return refuse('oauth_token_expired');
  return { ok: true, token, connection: { userId: grant.userId, client, level: connectionLevel(grant.scope) } };
}
