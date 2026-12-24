// A person gives a client permission: the request is checked, then answered with a one-time code (OAuth
// 2.1 with PKCE). The person is read from the tables, not from the JWT, which outlives an account that was
// switched off by up to a day. Nothing is redirected here: the consent screen follows `redirectTo`, and a
// request with a wrong client or address gets no such answer.

import bcrypt from 'bcrypt';
import type { McpOauthClient, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { BusinessError } from '../../utils/errors';
import { generateSecret, sha256Hex } from '../crypto';
import { isPrivilegedRole } from '../tokenLimits';
import { findClient } from './clients';
import {
  ACCESS_DENIED, ACTOR_NOT_REGISTERED, CLIENT_PENDING, CODE_PREFIX, CODE_TTL_MS, INVALID_CLIENT, INVALID_REDIRECT_URI, INVALID_REQUEST, INVALID_SCOPE, OAUTH_SCOPES,
  PRIVILEGED_USER, SCOPE_READ, SCOPE_WRITE,
} from './constants';
import type { OauthAddresses } from './metadata';

const TargetSchema = z.object({ client_id: z.string().max(200), redirect_uri: z.string().max(2000).default('') });
const RequestSchema = z.object({
  response_type: z.literal('code'),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal('S256'),
  scope: z.string().max(200).optional(),
  state: z.string().max(4000).optional(),
});

export interface AuthorizationRequest {
  client: McpOauthClient;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scopes: string[];
  state?: string;
}

/** Checks everything the client sent. Both routes start here, so what a screen saw earlier counts for nothing. */
export async function checkRequest(params: unknown, { resource }: OauthAddresses, now: Date): Promise<AuthorizationRequest> {
  const target = TargetSchema.safeParse(params);
  const client = target.success ? await findClient(target.data.client_id, now) : null;
  if (!target.success || !client) throw new BusinessError('Klien ini tidak terdaftar atau sudah dicabut. Sambungkan lagi dari aplikasinya.', INVALID_CLIENT);
  const redirectUri = target.data.redirect_uri;
  if (!client.redirectUris.includes(redirectUri)) {
    throw new BusinessError('Alamat balik permintaan ini berbeda dari yang didaftarkan kliennya. Jangan dilanjutkan.', INVALID_REDIRECT_URI);
  }
  const parsed = RequestSchema.safeParse(params);
  if (!parsed.success) throw new BusinessError('Permintaan izin ini tidak lengkap atau tidak didukung (wajib response_type=code dan PKCE S256).', INVALID_REQUEST);
  if ((params as { resource?: unknown }).resource !== resource) {
    throw new BusinessError('Permintaan izin ini bukan untuk alamat Entaris ini (resource).', INVALID_REQUEST);
  }
  const asked = (parsed.data.scope ?? '').split(' ').filter(Boolean);
  if (!asked.every((s) => (OAUTH_SCOPES as readonly string[]).includes(s))) throw new BusinessError('Cakupan izin yang diminta tidak dikenal.', INVALID_SCOPE);
  return {
    client, redirectUri, resource,
    codeChallenge: parsed.data.code_challenge,
    scopes: asked.includes(SCOPE_WRITE) ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ],
    state: parsed.data.state,
  };
}

interface Standing { passwordHash: string; refusal: BusinessError | null }

const pending = () => new BusinessError('Klien ini menunggu persetujuan super-admin.', CLIENT_PENDING, 403);

/** The person as they are now, and why this client may not act for them. */
export async function standingOf(userId: string, client: McpOauthClient, db: Pick<Prisma.TransactionClient, 'user' | 'role'> = prisma): Promise<Standing> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { role: true, isActive: true, airaEnabled: true, passwordHash: true } });
  if (!user?.isActive || !user.airaEnabled) {
    return { passwordHash: '', refusal: new BusinessError('Akun Anda belum diberi Akses AIRA, atau tidak aktif. Minta Admin mengaturnya di Manajemen Pengguna.', ACTOR_NOT_REGISTERED, 403) };
  }
  const { passwordHash } = user;
  if (!client.approvedAt) return { passwordHash, refusal: pending() };
  const named = client.privilegedUserIds.includes(userId) || !(await isPrivilegedRole(user.role, db));
  return { passwordHash, refusal: named ? null : new BusinessError('Akun berhak tinggi hanya bisa dipakai klien ini sesudah super-admin menambahkan namanya.', PRIVILEGED_USER, 403) };
}

/** What the consent screen shows; `refusal` is the code giveConsent would answer. */
export async function describeRequest(params: unknown, userId: string, addresses: OauthAddresses, now: Date = new Date()) {
  const { client, redirectUri, scopes } = await checkRequest(params, addresses, now);
  const { refusal } = await standingOf(userId, client);
  return {
    // Every address, not only the one of this request: an approval covers them all (clients.approveClient).
    client: { clientId: client.clientId, name: client.name, approved: !!client.approvedAt, registeredAt: client.createdAt, redirectUris: client.redirectUris },
    redirectUri,
    redirectHost: new URL(redirectUri).host,
    scopes,
    refusal: refusal?.code ?? null,
    needsPassword: true,
  };
}

/** The registered address with the answer added; its own query stays as it was. */
function answerTo({ redirectUri, state }: AuthorizationRequest, { issuer }: OauthAddresses, answer: Record<string, string>): string {
  const query = new URLSearchParams({ ...answer, ...(state !== undefined && { state }), iss: issuer });
  return `${redirectUri}${redirectUri.includes('?') ? '&' : '?'}${query}`;
}

export interface ConsentInput { params: unknown; allow: boolean; password?: string; userId: string }

const wrongPassword = () => new BusinessError('Ketik ulang kata sandi Anda dengan benar untuk memberi izin ini.', ACCESS_DENIED, 403);

/**
 * The person's answer, for themselves only. Allowed: the address with a code that works once, for a minute.
 * Everybody types their password: a session outlives a password change by up to a day, and a connection
 * made from it would last 90 days.
 */
export async function giveConsent({ params, allow, password, userId }: ConsentInput, addresses: OauthAddresses, now: Date = new Date()) {
  const request = await checkRequest(params, addresses, now);
  const { client } = request;
  const about = { allowed: allow, clientId: client.clientId, clientName: client.name, scopes: request.scopes };
  if (!allow) {
    if (!client.approvedAt) throw pending(); // an address nobody approved gets no visitor
    return { ...about, redirectTo: answerTo(request, addresses, { error: ACCESS_DENIED }) };
  }
  const { passwordHash, refusal } = await standingOf(userId, client);
  if (refusal) throw refusal;
  if (!password || !(await bcrypt.compare(password, passwordHash))) throw wrongPassword();
  const code = generateSecret(CODE_PREFIX);
  await prisma.$transaction(async (tx) => {
    // An account change updates the person, then deletes their codes (grants.ts). With the row held, either
    // the change is seen here, or it waits and deletes this code.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR SHARE`;
    const current = await standingOf(userId, client, tx);
    if (current.refusal) throw current.refusal;
    if (current.passwordHash !== passwordHash) throw wrongPassword();
    await tx.mcpOauthCode.create({
      data: {
        codeHash: sha256Hex(code), clientId: client.clientId, userId, redirectUri: request.redirectUri, codeChallenge: request.codeChallenge,
        resource: request.resource, scope: request.scopes.join(' '), expiresAt: new Date(now.getTime() + CODE_TTL_MS),
      },
    });
  });
  return { ...about, redirectTo: answerTo(request, addresses, { code }) };
}
