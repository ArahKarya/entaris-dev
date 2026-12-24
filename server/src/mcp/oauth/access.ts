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
