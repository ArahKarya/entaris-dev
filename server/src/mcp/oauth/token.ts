// The token and revoke addresses (RFC 6749, 7009, 8707): a one-time code becomes a connection, its refresh
// token is replaced at every use, and the client can give the connection back. Every client is public, so
// the PKCE proof is what ties a code to whoever asked for it.
//
// Claiming the code is what an exchange and a change that ends connections meet at: the change deletes
// unused codes and only then ends connections (grants.ts, clear.ts). So it finds the connection of an
// exchange that came first, and an exchange that comes second finds no code.

import { createHash, randomUUID } from 'node:crypto';
import type { McpOauthGrant, Prisma } from '@prisma/client';
import { z } from 'zod';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { generateSecret, sha256Hex } from '../crypto';
import { createMcpToken } from '../tokenService';
import { standingOf } from './authorize';
import { OauthError, findClient } from './clients';
import {
  ACCESS_TOKEN_PREFIX, ACCESS_TOKEN_TTL_MS, GRANT_TTL_MS, INVALID_CLIENT, INVALID_GRANT, INVALID_REQUEST, INVALID_SCOPE, INVALID_TARGET, OAUTH_TOKEN_KIND, REFRESH_TOKEN_PREFIX,
  REFRESH_TOKEN_TTL_MS, SCOPE_WRITE, UNSUPPORTED_GRANT_TYPE,
} from './constants';
import { endGrantsInTx } from './grants';
import type { OauthAddresses } from './metadata';

const text = z.string().min(1).max(200);
const CodeSchema = z.object({ code: text, code_verifier: text, redirect_uri: z.string().max(2000).default('') });
const RefreshSchema = z.object({ refresh_token: text, scope: z.string().max(200).default('') });
const RevokeSchema = z.object({ token: text });

function parse<T>(schema: z.ZodType<T>, params: unknown): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new OauthError(400, INVALID_REQUEST, 'Isi permintaan tidak lengkap atau ada bagian yang dikirim dua kali.');
  return parsed.data;
}

/** The client that sent the request, by the id it names: public clients have no secret. */
async function clientOf(params: unknown, now: Date): Promise<string> {
  const { client_id: clientId } = parse(z.object({ client_id: text }), params);
  if (!(await findClient(clientId, now))?.approvedAt) throw new OauthError(401, INVALID_CLIENT, 'Klien ini tidak terdaftar atau sudah dicabut.');
  return clientId;
}

export interface TokenAnswer { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string }
/** A refusal is returned, not thrown: what it ended has to commit. `cause` is for the log only. */
type Outcome = { answer: TokenAnswer } | { cause: string };

const invalidGrant = () => new OauthError(400, INVALID_GRANT, 'Kode atau token ini tidak berlaku lagi untuk klien ini. Sambungkan lagi dari aplikasinya.');

/** Two new tokens for the connection; neither outlives it. Only their hashes are stored. */
async function newTokens(tx: Prisma.TransactionClient, grant: Pick<McpOauthGrant, 'id' | 'expiresAt' | 'scope'>, now: Date): Promise<Outcome> {
  const until = (ttl: number) => new Date(Math.min(now.getTime() + ttl, grant.expiresAt.getTime()));
  const access = { token: generateSecret(ACCESS_TOKEN_PREFIX), expiresAt: until(ACCESS_TOKEN_TTL_MS) };
  const refresh = { token: generateSecret(REFRESH_TOKEN_PREFIX), expiresAt: until(REFRESH_TOKEN_TTL_MS) };
  await tx.mcpOauthToken.createMany({
    data: [
      { tokenHash: sha256Hex(access.token), grantId: grant.id, kind: 'access', expiresAt: access.expiresAt },
      { tokenHash: sha256Hex(refresh.token), grantId: grant.id, kind: 'refresh', expiresAt: refresh.expiresAt },
    ],
  });
  const expiresIn = Math.floor((access.expiresAt.getTime() - now.getTime()) / 1000);
  return { answer: { access_token: access.token, token_type: 'Bearer', expires_in: expiresIn, refresh_token: refresh.token, scope: grant.scope } };
}

const isProof = (verifier: string, challenge: string): boolean =>
  /^[\w.~-]{43,128}$/.test(verifier) && createHash('sha256').update(verifier).digest('base64url') === challenge;

/** A second use means the code or token is in two hands, and nobody can tell which one is the client. */
async function reused(tx: Prisma.TransactionClient, grantId: string | null, now: Date): Promise<Outcome> {
  if (grantId) await endGrantsInTx(tx, { id: grantId }, 'reused', now);
  return { cause: 'reused' };
}

/** Checked before either grant type looks at its own part of the request. */
interface Asker { clientId: string; resource: string }

async function exchangeCode(tx: Prisma.TransactionClient, params: unknown, { clientId, resource }: Asker, now: Date): Promise<Outcome> {
  const given = parse(CodeSchema, params);
  const codeHash = sha256Hex(given.code);
  const code = await tx.mcpOauthCode.findUnique({ where: { codeHash } });
  if (!code) return { cause: 'unknown' };
  if (code.usedAt) return reused(tx, code.grantId, now);
  if (code.clientId !== clientId || code.redirectUri !== given.redirect_uri || code.resource !== resource) return { cause: 'other_request' };
  if (!isProof(given.code_verifier, code.codeChallenge)) return { cause: 'pkce' };
  if (code.expiresAt <= now) return { cause: 'expired' };
  const client = await findClient(clientId, now, tx);
  const refusal = client ? (await standingOf(code.userId, client, tx)).refusal?.code : INVALID_CLIENT;
  if (!client || refusal) return { cause: refusal ?? INVALID_CLIENT };

  const grantId = randomUUID();
  const { count } = await tx.mcpOauthCode.updateMany({ where: { codeHash, usedAt: null }, data: { usedAt: now, grantId } });
  if (count === 0) return reused(tx, (await tx.mcpOauthCode.findUnique({ where: { codeHash } }))?.grantId ?? null, now);
  const { userId, scope } = code;
  const expiresAt = new Date(now.getTime() + GRANT_TTL_MS);
  // The secrets of this row are dropped: only the tokens of the connection are ever given out.
  const { record } = await createMcpToken({
    name: `Klien cloud: ${client.name}`, createdById: userId,
    limits: {
      tokenKind: OAUTH_TOKEN_KIND, defaultActorUserId: null, expiresAt, allUsers: false, allowPrivileged: false, allowedUserIds: [userId],
      confirmedUserIds: client.privilegedUserIds.includes(userId) ? [userId] : [], maxTier: scope.split(' ').includes(SCOPE_WRITE) ? 'confirm' : 'read', allowedToolsets: [],
    },
  }, tx);
  const grant = await tx.mcpOauthGrant.create({ data: { id: grantId, clientId, userId, mcpTokenId: record.id, resource, scope, createdAt: now, expiresAt } });
  return newTokens(tx, grant, now);
}

async function renew(tx: Prisma.TransactionClient, params: unknown, { clientId, resource }: Asker, now: Date): Promise<Outcome> {
  const given = parse(RefreshSchema, params);
  const tokenHash = sha256Hex(given.refresh_token);
  const findToken = () => tx.mcpOauthToken.findUnique({ where: { tokenHash } });
  const seen = await findToken();
  if (seen?.kind !== 'refresh') return { cause: 'unknown' };
  await tx.$queryRaw`SELECT id FROM mcp_oauth_grants WHERE id = ${seen.grantId} FOR UPDATE`;
  const [token, grant] = [await findToken(), await tx.mcpOauthGrant.findUnique({ where: { id: seen.grantId } })];
  if (!token || !grant || grant.revokedAt) return { cause: 'ended' };
  if (token.rotatedAt) return reused(tx, grant.id, now);
  if (grant.clientId !== clientId || grant.resource !== resource) return { cause: 'other_request' };
  if (token.expiresAt <= now || grant.expiresAt <= now) return { cause: 'expired' };
  // Asking for less gets the scope of the connection, which the answer names; asking for more is refused.
  const scopes = grant.scope.split(' ');
  if (!given.scope.split(' ').filter(Boolean).every((s) => scopes.includes(s))) throw new OauthError(400, INVALID_SCOPE, 'Cakupan sambungan tidak bisa dilebarkan. Sambungkan lagi dari aplikasinya.');
  // Not ended: a person who got a high right can go on once a super-admin names them on the client.
  const client = await findClient(clientId, now, tx);
  const refusal = client ? (await standingOf(grant.userId, client, tx)).refusal?.code : INVALID_CLIENT;
  if (refusal) return { cause: refusal };
  await tx.mcpOauthToken.update({ where: { tokenHash }, data: { rotatedAt: now } });
  return newTokens(tx, grant, now);
}

/** POST /oauth/token. Throws an OauthError for every refusal; one text for all of invalid_grant, so it tells a guesser nothing. */
export async function answerTokenRequest(params: unknown, { resource }: OauthAddresses, now: Date = new Date()): Promise<TokenAnswer> {
  const { grant_type: type, resource: target } = parse(z.object({ grant_type: text, resource: z.string().max(2000).optional() }), params);
  if (type !== 'authorization_code' && type !== 'refresh_token') throw new OauthError(400, UNSUPPORTED_GRANT_TYPE, 'grant_type harus authorization_code atau refresh_token.');
  const clientId = await clientOf(params, now);
  if (target !== resource) throw new OauthError(400, INVALID_TARGET, 'Token hanya diberikan untuk alamat /mcp Entaris ini (resource).');
  const answer = type === 'authorization_code' ? exchangeCode : renew;
  const outcome = await prisma.$transaction((tx) => answer(tx, params, { clientId, resource }, now));
  if ('answer' in outcome) return outcome.answer;
  logger.warn({ clientId, type, cause: outcome.cause }, 'OAuth: kode atau token ditolak');
  throw invalidGrant();
}

/** POST /oauth/revoke: either token ends the whole connection. A token nobody knows is already gone. */
export async function answerRevokeRequest(params: unknown, now: Date = new Date()): Promise<void> {
  const clientId = await clientOf(params, now);
  const found = await prisma.mcpOauthToken.findUnique({ where: { tokenHash: sha256Hex(parse(RevokeSchema, params).token) } });
  const grant = found && (await prisma.mcpOauthGrant.findUnique({ where: { id: found.grantId } }));
  if (!grant) return;
  if (grant.clientId !== clientId) throw invalidGrant();
  await prisma.$transaction((tx) => endGrantsInTx(tx, { id: grant.id }, 'client_request', now));
}
