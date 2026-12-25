// Siklus hidup token servis MCP: buat, autentikasi Bearer, revoke, rotate secret.
// Token mentah & signing secret HANYA dikembalikan sekali (saat dibuat / rotate).

import type { McpToken } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { BusinessError } from '../utils/errors';
import { DEFAULT_RATE_LIMIT_PER_MIN, TOKEN_PREFIX } from './constants';
import {
  decryptSecret,
  encryptSecret,
  generateMcpToken,
  generateSigningSecret,
  sha256Hex,
  tokenPrefix,
} from './crypto';
import {
  assertDefaultActorCovered, assertManagesTokens, assertMayGrant, assertMayRotate, assertNoPeopleChosen, changedTokenLimits, isUnlimited, limitsOf, newTokenLimits,
  withConfirmedPeople, withoutOutgrownConfirmation, type TokenKind, type TokenLimits, type TokenLimitsInput,
} from './tokenLimits';
import { changedListView, type ListViewInput } from './listView';
import type { SwitchActor } from '../services/airaSwitches';
import { ensureServiceAccount } from '../services/serviceAccount';

export type McpTokenStatus = 'active' | 'revoked' | 'expired';
export type PublicMcpToken = Omit<McpToken, 'tokenHash' | 'signingSecretEnc'> & { status: McpTokenStatus; /** Old token nobody has limited yet. */ unlimited: boolean };

export function tokenStatus(t: Pick<McpToken, 'revokedAt' | 'expiresAt'>, now: Date = new Date()): McpTokenStatus {
  if (t.revokedAt) return 'revoked';
  if (t.expiresAt && t.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'active';
}

export function toPublicToken(t: McpToken): PublicMcpToken {
  const { tokenHash, signingSecretEnc, ...rest } = t;
  return { ...rest, status: tokenStatus(t), unlimited: isUnlimited(t) };
}

/** Someone a token may name: exists, active, has AIRA access. */
export async function assertRegisteredActor(userId: string, tokenKind: string | null = null): Promise<void> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { isActive: true, airaEnabled: true, fullName: true, isServiceAccount: true } });
  if (!u) throw new BusinessError('Pengguna yang dipilih untuk token tidak ditemukan.');
  if (u.isServiceAccount && tokenKind !== 'jadwal') throw new BusinessError(`${u.fullName} adalah akun layanan. Buat token jadwal untuk memakainya.`);
  if (!u.isActive) throw new BusinessError(`User ${u.fullName} tidak aktif.`);
  if (!u.airaEnabled) throw new BusinessError(`User ${u.fullName} belum diberi Akses AIRA (Manajemen Pengguna).`);
}

export interface CreateTokenInput {
  name: string;
  defaultActorUserId?: string | null;
  expiresAt?: Date | null;
  rateLimitPerMin?: number;
  createdById: string;
  /** Left out: a token without limits, like those made before them. issueMcpToken always sends them. */
  limits?: TokenLimits;
  /** What tools/list shows; left out: every tool. */
  view?: ReturnType<typeof changedListView>;
}

export async function createMcpToken(input: CreateTokenInput): Promise<{ record: PublicMcpToken; token: string; signingSecret: string }> {
  if (input.defaultActorUserId) await assertRegisteredActor(input.defaultActorUserId);
  const token = generateMcpToken();
  const signingSecret = generateSigningSecret();
  const row = await prisma.mcpToken.create({
    data: {
      name: input.name,
      prefix: tokenPrefix(token),
      tokenHash: sha256Hex(token),
      signingSecretEnc: encryptSecret(signingSecret),
      defaultActorUserId: input.defaultActorUserId ?? null,
      expiresAt: input.expiresAt ?? null,
      rateLimitPerMin: input.rateLimitPerMin ?? DEFAULT_RATE_LIMIT_PER_MIN,
      createdById: input.createdById,
      ...input.limits,
      ...input.view,
    },
  });
  return { record: toPublicToken(row), token, signingSecret };
}

export interface IssueTokenInput extends TokenLimitsInput, ListViewInput { name: string; tokenKind?: TokenKind; rateLimitPerMin?: number }

/** A new token from the settings screen: always with limits, for people who may use AIRA. */
export async function issueMcpToken({ name, rateLimitPerMin, listView, listToolsets, ...input }: IssueTokenInput, actor: SwitchActor): ReturnType<typeof createMcpToken> {
  await assertManagesTokens(actor, prisma);
  if (input.tokenKind === 'jadwal') assertNoPeopleChosen(input);
  const chosen = input.tokenKind === 'jadwal' ? { ...input, allowedUserIds: [await ensureServiceAccount(actor.userId)] } : input;
  const view = changedListView(null, { listView, listToolsets });
  const limits = await withConfirmedPeople(actor, newTokenLimits(chosen), prisma);
  await assertMayGrant(actor, null, limits, prisma);
  for (const id of limits.allowedUserIds) await assertRegisteredActor(id, limits.tokenKind);
  return createMcpToken({ name, rateLimitPerMin, createdById: actor.userId, limits, view });
}

/** Changes a token under a row lock: whether the change widens it is judged against its state of now. */
export async function updateMcpToken(id: string, { name, rateLimitPerMin, listView, listToolsets, ...input }: Partial<IssueTokenInput>, actor: SwitchActor): Promise<PublicMcpToken> {
  return prisma.$transaction(async (tx) => {
    await assertManagesTokens(actor, tx);
    await tx.$queryRaw`SELECT id FROM mcp_tokens WHERE id = ${id} FOR UPDATE`;
    const before = await tx.mcpToken.findUnique({ where: { id } });
    if (!before) throw new BusinessError('Token MCP tidak ditemukan.');
    if (before.revokedAt) throw new BusinessError('Token sudah dicabut dan tidak dapat diubah.');
    let limits: TokenLimits | undefined;
    if (Object.keys(input).length > 0) {
      limits = changedTokenLimits(limitsOf(before), input);
      const choosesPeople = input.allowedUserIds !== undefined || input.defaultActorUserId !== undefined;
      if (choosesPeople) limits = await withConfirmedPeople(actor, limits, tx);
      await assertMayGrant(actor, before, limits, tx);
      limits = await withoutOutgrownConfirmation(actor, before, limits, tx);
      const known = new Set([...before.allowedUserIds, before.defaultActorUserId]);
      const named = new Set([...limits.allowedUserIds, ...(limits.defaultActorUserId ? [limits.defaultActorUserId] : [])]);
      for (const person of named) if (!known.has(person)) await assertRegisteredActor(person);
      if (input.defaultActorUserId !== undefined || input.allUsers !== undefined || input.allowedUserIds || input.allowPrivileged !== undefined) await assertDefaultActorCovered(limits, tx);
    }
    const row = await tx.mcpToken.update({
      where: { id },
      data: { ...(name !== undefined && { name }), ...(rateLimitPerMin !== undefined && { rateLimitPerMin }), ...changedListView(before, { listView, listToolsets }), ...limits },
    });
    return toPublicToken(row);
  });
}

export type BearerResult =
  | { ok: true; token: McpToken }
  | { ok: false; status: 401; code: 'token_missing' | 'token_invalid' | 'token_revoked' | 'token_expired'; message: string };

/** Autentikasi `Authorization: Bearer entmcp_…` → baris token aktif. */
export async function authenticateBearer(authHeader: string | undefined, now: Date = new Date()): Promise<BearerResult> {
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader ?? '');
  if (!m) return { ok: false, status: 401, code: 'token_missing', message: 'Header Authorization: Bearer <token MCP> wajib.' };
  const raw = m[1];
  if (!raw.startsWith(TOKEN_PREFIX) || raw.length > 200) {
    return { ok: false, status: 401, code: 'token_invalid', message: 'Token MCP tidak dikenal.' };
  }
  const row = await prisma.mcpToken.findUnique({ where: { tokenHash: sha256Hex(raw) } });
  if (!row) return { ok: false, status: 401, code: 'token_invalid', message: 'Token MCP tidak dikenal.' };
  const st = tokenStatus(row, now);
  if (st === 'revoked') return { ok: false, status: 401, code: 'token_revoked', message: 'Token MCP sudah dicabut.' };
  if (st === 'expired') return { ok: false, status: 401, code: 'token_expired', message: 'Token MCP sudah kedaluwarsa.' };
  return { ok: true, token: row };
}

export function getSigningSecret(token: Pick<McpToken, 'signingSecretEnc'>): string {
  return decryptSecret(token.signingSecretEnc);
}

export async function revokeMcpToken(id: string): Promise<PublicMcpToken> {
  const existing = await prisma.mcpToken.findUnique({ where: { id } });
  if (!existing) throw new BusinessError('Token MCP tidak ditemukan.');
  if (existing.revokedAt) return toPublicToken(existing);
  return toPublicToken(await prisma.mcpToken.update({ where: { id }, data: { revokedAt: new Date() } }));
}

export async function rotateSigningSecret(id: string, actor: SwitchActor): Promise<{ record: PublicMcpToken; signingSecret: string }> {
  await assertManagesTokens(actor, prisma);
  const existing = await prisma.mcpToken.findUnique({ where: { id } });
  if (!existing) throw new BusinessError('Token MCP tidak ditemukan.');
  if (existing.revokedAt) throw new BusinessError('Token sudah dicabut; buat token baru.');
  const limits = await assertMayRotate(actor, existing);
  const signingSecret = generateSigningSecret();
  const row = await prisma.mcpToken.update({ where: { id }, data: { signingSecretEnc: encryptSecret(signingSecret), ...limits } });
  return { record: toPublicToken(row), signingSecret };
}

// Tulis lastUsed paling sering sekali per menit per token (hindari write per panggilan).
const lastTouch = new Map<string, number>();
export function touchToken(id: string, ip: string | undefined, nowMs: number = Date.now()): void {
  if (nowMs - (lastTouch.get(id) ?? 0) < 60_000) return;
  lastTouch.set(id, nowMs);
  void prisma.mcpToken
    .update({ where: { id }, data: { lastUsedAt: new Date(nowMs), lastUsedIp: ip ?? null } })
    .catch(() => lastTouch.delete(id));
}

/** Hapus nonce kedaluwarsa (dipanggil scheduler). */
export async function purgeExpiredNonces(now: Date = new Date()): Promise<number> {
  const r = await prisma.mcpNonce.deleteMany({ where: { expiresAt: { lt: now } } });
  return r.count;
}

/** Tandai nonce terpakai. false = sudah pernah dipakai (replay). Insert unik = atomik lintas replika. */
export async function consumeNonce(tokenId: string, nonce: string, expiresAt: Date): Promise<boolean> {
  try {
    await prisma.mcpNonce.create({ data: { tokenId, nonce, expiresAt } });
    return true;
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2002') return false;
    throw err;
  }
}
