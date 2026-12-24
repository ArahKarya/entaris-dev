// Clients that register themselves (RFC 7591) and the super-admin who approves them. Anybody can register
// while the window is open, with any name, so a new client can do nothing until its name and destination
// were approved.

import { randomBytes } from 'node:crypto';
import type { McpOauthClient, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { AIRA_FEATURE_DISABLED } from '../../services/airaSwitches';
import { USER_SUPER_ADMIN_ONLY, isSuperAdminInPerson, type SessionActor } from '../../services/superAdminGuard';
import { BusinessError } from '../../utils/errors';
import {
  ACTOR_NOT_REGISTERED, APPROVAL_REASON_MIN, CLIENT_ADDRESSES_DIFFER, CLIENT_ID_PREFIX, INVALID_CLIENT, INVALID_REDIRECT_URI, INVALID_REQUEST, PENDING_CLIENT_TTL_MS, REGISTRATION_CLOSED,
} from './constants';
import { isPrivilegedRole } from '../tokenLimits';
import { activeOauth } from './metadata';
import { openWindow, takeSlot } from './window';

type Db = Pick<Prisma.TransactionClient, 'mcpOauthClient'>;

/** Answer of an address outside /api, in the form of the standards: `error` is the code. */
export class OauthError extends Error {
  readonly name = 'OauthError';
  constructor(readonly status: 400 | 401 | 403 | 413 | 429, readonly code: string, message: string) { super(message); }
}

/** Parameters the answer adds to the redirect address; one that already has them would be ambiguous. */
const ANSWER_PARAMS = ['code', 'state', 'iss', 'error'];

/**
 * Where a code may be sent: https, or a program on the person's own computer. Refuses what makes an
 * address read as another one than it is (user names, spaces, backslashes) and wildcards. Kept and
 * compared as the exact text that was registered.
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (uri.length > 2000 || !/^https?:\/\/[^/]/.test(uri) || /[\s\\#*]|[^\x21-\x7e]/.test(uri) || !URL.canParse(uri)) return false;
  if (uri.split('/')[2].split('?')[0].includes('@')) return false;
  const url = new URL(uri);
  if (ANSWER_PARAMS.some((name) => url.searchParams.has(name))) return false;
  return url.protocol === 'https:' || url.hostname === '127.0.0.1' || url.hostname === 'localhost';
}

/** The name as the client wrote it, without characters nobody can see (they can turn the text around). */
const visibleName = (name: string | undefined): string => (name ?? '').normalize('NFC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 80) || 'Klien tanpa nama';

/** Logo, website and key addresses are not read: Entaris never shows or fetches them. */
const RegistrationSchema = z.object({ redirect_uris: z.array(z.string()).min(1).max(5), client_name: z.string().max(1000).optional() });

const staleBefore = (now: Date): Date => new Date(now.getTime() - PENDING_CLIENT_TTL_MS);

/** Deletes clients nobody approved within a day. */
export async function purgePendingClients(now: Date = new Date(), db: Db = prisma): Promise<number> {
  return (await db.mcpOauthClient.deleteMany({ where: { approvedAt: null, createdAt: { lt: staleBefore(now) } } })).count;
}

/** What registerClient makes. Anything else is no client, and never reaches the database, which fails on some characters. */
const CLIENT_ID = new RegExp(`^${CLIENT_ID_PREFIX}[\\w-]{1,100}$`);

/** A client that can still be used or approved. */
export async function findClient(clientId: string, now: Date, db: Db = prisma): Promise<McpOauthClient | null> {
  if (!CLIENT_ID.test(clientId)) return null;
  const client = await db.mcpOauthClient.findUnique({ where: { clientId } });
  if (!client || client.revokedAt || (!client.approvedAt && client.createdAt < staleBefore(now))) return null;
  return client;
}

/** Whether the client may act for this person by their role of now: someone with a high right only when a super-admin named them. */
export const mayActFor = async (client: McpOauthClient, user: { id: string; role: string }, db?: Pick<Prisma.TransactionClient, 'role'>): Promise<boolean> =>
  client.privilegedUserIds.includes(user.id) || !(await isPrivilegedRole(user.role, db));

/** Registers a client that waits for a super-admin. Only while the window is open. */
export async function registerClient(body: unknown, now: Date = new Date()): Promise<McpOauthClient> {
  const parsed = RegistrationSchema.safeParse(body);
  if (!parsed.success) throw new OauthError(400, INVALID_REQUEST, 'Pendaftaran harus berisi redirect_uris (1 sampai 5 alamat).');
  if (!parsed.data.redirect_uris.every(isAllowedRedirectUri)) {
    throw new OauthError(400, INVALID_REDIRECT_URI, 'Alamat balik harus https, atau http://127.0.0.1 atau http://localhost, tanpa nama pengguna, tanda # atau *.');
  }
  const slot = takeSlot(now);
  if (!slot.ok && slot.reason === 'full') throw new OauthError(429, REGISTRATION_CLOSED, 'Jumlah klien untuk kesempatan ini sudah penuh. Minta super-admin membukanya lagi.');
  if (!slot.ok) throw new OauthError(403, REGISTRATION_CLOSED, 'Pendaftaran klien sedang ditutup. Minta super-admin membukanya di Entaris.');
  try {
    await purgePendingClients(now);
    return await prisma.mcpOauthClient.create({
      data: { clientId: CLIENT_ID_PREFIX + randomBytes(16).toString('base64url'), name: visibleName(parsed.data.client_name), redirectUris: [...new Set(parsed.data.redirect_uris)], createdAt: now },
    });
  } catch (err) {
    slot.giveBack();
    throw err;
  }
}

const superAdminOnly = () => new BusinessError('Hanya super-admin, dari sesinya sendiri, yang dapat menyambungkan klien AI di cloud.', USER_SUPER_ADMIN_ONLY, 403);

/** Lets clients register for ten minutes. The screen of 13.L2 calls it. */
export async function openRegistration(actor: SessionActor, now: Date = new Date()): Promise<{ until: Date }> {
  if (!(await isSuperAdminInPerson(actor))) throw superAdminOnly();
  if (!(await activeOauth())) throw new BusinessError('Sambungan klien AI di cloud sedang tidak aktif.', AIRA_FEATURE_DISABLED, 403);
  await purgePendingClients(now);
  return openWindow(now);
}

export interface ApproveClientInput {
  clientId: string;
  reason: string;
  /** The return addresses the approver was shown (describeRequest). They must be all the client has. */
  redirectUris: string[];
  /** High-right people the client may act for; replaces the list. Left out: unchanged. */
  privilegedUserIds?: string[];
  actor: SessionActor;
  ip?: string;
}

/** `stored` has no doubles (registerClient). */
const sameAddresses = (stored: string[], seen: string[]): boolean => stored.length === seen.length && stored.every((uri) => seen.includes(uri));

/** A super-admin accepts the name and every destination of a client; the audit row commits with it. */
export async function approveClient(input: ApproveClientInput, now: Date = new Date()): Promise<McpOauthClient> {
  const { clientId, actor } = input;
  return prisma.$transaction(async (tx) => {
    if (!(await isSuperAdminInPerson(actor, tx))) throw superAdminOnly();
    const reason = input.reason.trim();
    if (reason.length < APPROVAL_REASON_MIN) throw new BusinessError(`Alasan wajib diisi, minimal ${APPROVAL_REASON_MIN} karakter.`, INVALID_REQUEST);
    await tx.$queryRaw`SELECT id FROM mcp_oauth_clients WHERE client_id = ${clientId} FOR UPDATE`;
    const before = await findClient(clientId, now, tx);
    if (!before) throw new BusinessError('Klien ini tidak terdaftar atau sudah dicabut. Sambungkan lagi dari aplikasinya.', INVALID_CLIENT, 404);
    if (!sameAddresses(before.redirectUris, input.redirectUris)) {
      throw new BusinessError('Alamat tujuan klien ini berbeda dari yang Anda setujui. Periksa semua alamatnya, lalu coba lagi.', CLIENT_ADDRESSES_DIFFER, 409);
    }
    const people = [...new Set(input.privilegedUserIds ?? before.privilegedUserIds)];
    if (input.privilegedUserIds && (await tx.user.count({ where: { id: { in: people }, isActive: true, airaEnabled: true } })) !== people.length) {
      throw new BusinessError('Ada pengguna yang tidak aktif atau belum diberi Akses AIRA di daftar itu.', ACTOR_NOT_REGISTERED);
    }
    const client = await tx.mcpOauthClient.update({
      where: { id: before.id },
      data: { privilegedUserIds: people, ...(!before.approvedAt && { approvedAt: now, approvedBy: actor.userId }) },
    });
    await tx.auditLog.create({
      data: {
        userId: actor.userId, action: 'OAUTH_CLIENT_APPROVED', entityType: 'mcp_oauth_clients', entityId: client.id, ipAddress: input.ip ?? null,
        oldValues: { approved: !!before.approvedAt, privilegedUserIds: before.privilegedUserIds },
        newValues: { name: client.name, redirectUris: client.redirectUris, privilegedUserIds: people, reason },
      },
    });
    return client;
  });
}
