// Siklus hidup token servis MCP: buat, autentikasi Bearer, revoke, rotate secret.
// Token mentah & signing secret HANYA dikembalikan sekali (saat dibuat / rotate).

import type { McpToken, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { asHeld, keepToken } from '../services/airaRestoreHold';
import { heldToken, releaseHeldToken } from '../services/airaTokenHold';
import { STALE_STATUS } from '../utils/cancelClaim';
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
import { authenticateAccessToken, isAccessToken, type AccessCode, type CloudConnection } from './oauth/access';
import { OAUTH_TOKEN_KIND } from './oauth/constants';
import { endGrantsInTx } from './oauth/grants';
import {
  assertDefaultActorCovered, assertManagesTokens, assertMayGrant, assertMayRotate, assertNoPeopleChosen, changedTokenLimits, isUnlimited, limitsOf, newTokenLimits,
  withConfirmedPeople, withoutOutgrownConfirmation, TOKEN_SUPER_ADMIN_ONLY, type TokenKind, type TokenLimits, type TokenLimitsInput,
} from './tokenLimits';
import { isSuperAdminInPerson, type SessionActor } from '../services/superAdminGuard';
import { changedListView, type ListViewInput } from './listView';
import { ensureServiceAccount } from '../services/serviceAccount';

export type McpTokenStatus = 'active' | 'revoked' | 'expired';
export type PublicMcpToken = Omit<McpToken, 'tokenHash' | 'signingSecretEnc'> & { status: McpTokenStatus; /** Old token nobody has limited yet. */ unlimited: boolean; /** Refused until a super-admin confirms it (services/airaTokenHold.ts); shown with the limits it gets then. */ held: boolean };

export function tokenStatus(t: Pick<McpToken, 'revokedAt' | 'expiresAt'>, now: Date = new Date()): McpTokenStatus {
  if (t.revokedAt) return 'revoked';
  if (t.expiresAt && t.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'active';
}

export function toPublicToken(t: McpToken): PublicMcpToken {
  const { tokenHash, signingSecretEnc, ...row } = asHeld(t);
  const limits = row.revokedAt ? undefined : heldToken(t.id);
  const rest = { ...row, ...limits };
  return { ...rest, status: tokenStatus(rest), unlimited: isUnlimited(rest), held: !!limits };
}

/** Someone a token may name: exists, active, has AIRA access. */
export async function assertRegisteredActor(userId: string, tokenKind: string | null = null): Promise<void> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { isActive: true, airaEnabled: true, fullName: true, isServiceAccount: true } });
  if (!u) throw new BusinessError('Pengguna yang dipilih untuk token tidak ditemukan.');
  if (u.isServiceAccount && tokenKind !== 'jadwal') throw new BusinessError(`${u.fullName} adalah akun layanan. Buat token jadwal untuk memakainya.`);
  if (!u.isActive) throw new BusinessError(`Pengguna ${u.fullName} tidak aktif.`);
  if (!u.airaEnabled) throw new BusinessError(`Pengguna ${u.fullName} belum diberi Akses AIRA (Manajemen Pengguna).`);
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

export async function createMcpToken(input: CreateTokenInput, db: Pick<Prisma.TransactionClient, 'mcpToken'> = prisma): Promise<{ record: PublicMcpToken; token: string; signingSecret: string }> {
  if (input.defaultActorUserId) await assertRegisteredActor(input.defaultActorUserId);
  const token = generateMcpToken();
  const signingSecret = generateSigningSecret();
  const row = await db.mcpToken.create({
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
export async function issueMcpToken({ name, rateLimitPerMin, listView, listToolsets, ...input }: IssueTokenInput, actor: SessionActor): ReturnType<typeof createMcpToken> {
  await assertManagesTokens(actor, prisma);
  const view = changedListView(null, { listView, listToolsets });
  if (input.tokenKind === 'jadwal') assertNoPeopleChosen(input);
  const chosen = input.tokenKind === 'jadwal' ? { ...input, allowedUserIds: [await ensureServiceAccount(actor.userId)] } : input;
  const limits = await withConfirmedPeople(actor, newTokenLimits(chosen), prisma);
  await assertMayGrant(actor, null, limits, prisma);
  for (const id of limits.allowedUserIds) await assertRegisteredActor(id, limits.tokenKind);
  return createMcpToken({ name, rateLimitPerMin, createdById: actor.userId, limits, view });
}

/** The row of a cloud connection has no settings: its limits are rules of the code (plan step 13 §2.10). */
export const TOKEN_OAUTH_REVOKE_ONLY = 'TOKEN_OAUTH_REVOKE_ONLY';
function assertHasSettings(token: Pick<McpToken, 'tokenKind'>): void {
  if (token.tokenKind !== OAUTH_TOKEN_KIND) return;
  throw new BusinessError('Token ini milik sambungan klien AI di cloud. Batasnya tidak bisa diubah dan rahasianya tidak bisa diputar; token ini hanya bisa dicabut.', TOKEN_OAUTH_REVOKE_ONLY);
}

/** A restored backup had no place for the limits of this token: refused until a super-admin confirms it. */
export const TOKEN_HELD = 'TOKEN_HELD';
function assertNotHeld(id: string): void {
  if (!heldToken(id)) return;
  throw new BusinessError('Token ini ditahan sesudah pemulihan backup lama. Super-admin harus mengonfirmasinya dulu, atau cabut token ini.', TOKEN_HELD, 409);
}

/** A super-admin lets a held token work again, with the limits it had before the restore. */
export async function confirmHeldToken(id: string, actor: SessionActor): Promise<PublicMcpToken> {
  const row = await prisma.$transaction(async (tx) => {
    if (!(await isSuperAdminInPerson(actor, tx))) throw new BusinessError('Hanya super-admin, dari sesinya sendiri, yang dapat mengonfirmasi token yang ditahan.', TOKEN_SUPER_ADMIN_ONLY, 403);
    await tx.$queryRaw`SELECT id FROM mcp_tokens WHERE id = ${id} FOR UPDATE`;
    const [found, limits] = [await tx.mcpToken.findUnique({ where: { id } }), heldToken(id)];
    if (!found || !limits || asHeld(found).revokedAt) throw new BusinessError('Token ini tidak sedang ditahan. Muat ulang daftarnya.', STALE_STATUS, 409);
    return tx.mcpToken.update({ where: { id }, data: limitsOf(limits) });
  });
  releaseHeldToken(id);
  keepToken(id, limitsOf(row));
  return toPublicToken(row);
}

/** Changes a token under a row lock: whether the change widens it is judged against its state of now. */
export async function updateMcpToken(id: string, { name, rateLimitPerMin, listView, listToolsets, ...input }: Partial<IssueTokenInput>, actor: SessionActor): Promise<PublicMcpToken> {
  const row = await prisma.$transaction(async (tx) => {
    await assertManagesTokens(actor, tx);
    await tx.$queryRaw`SELECT id FROM mcp_tokens WHERE id = ${id} FOR UPDATE`;
    const found = await tx.mcpToken.findUnique({ where: { id } });
    if (!found) throw new BusinessError('Token MCP tidak ditemukan.');
    assertHasSettings(found);
    assertNotHeld(id);
    const before = asHeld(found);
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
    return tx.mcpToken.update({
      where: { id },
      data: { ...(name !== undefined && { name }), ...(rateLimitPerMin !== undefined && { rateLimitPerMin }), ...changedListView(before, { listView, listToolsets }), ...limits },
    });
  });
  if (Object.keys(input).length > 0) keepToken(id, limitsOf(row));
  return toPublicToken(row);
}

export type BearerResult =
  /** `connection`: the call came through a cloud client, for that person only. */
  | { ok: true; token: McpToken; connection?: CloudConnection }
  | { ok: false; status: 401; code: 'token_missing' | 'token_invalid' | 'token_revoked' | 'token_held' | 'token_expired' | AccessCode; message: string };

/** Why calls with this token are refused; null while it is active. */
export function tokenRefusal(t: Pick<McpToken, 'id' | 'revokedAt' | 'expiresAt'>, now: Date = new Date()): Extract<BearerResult, { ok: false }> | null {
  const st = tokenStatus(t, now);
  if (st === 'revoked') return { ok: false, status: 401, code: 'token_revoked', message: 'Token MCP sudah dicabut.' };
  if (heldToken(t.id)) return { ok: false, status: 401, code: 'token_held', message: 'Token MCP ini ditahan sesudah pemulihan backup lama, karena batasnya tidak ada di backup itu. Minta super-admin mengonfirmasinya di Pengaturan > AIRA (MCP).' };
  if (st === 'expired') return { ok: false, status: 401, code: 'token_expired', message: 'Token MCP sudah kedaluwarsa.' };
  return null;
}

/** Autentikasi `Authorization: Bearer entmcp_…` (atau `entoat_…` dari sambungan cloud) → baris token aktif. */
export async function authenticateBearer(authHeader: string | undefined, now: Date = new Date()): Promise<BearerResult> {
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader ?? '');
  if (!m) return { ok: false, status: 401, code: 'token_missing', message: 'Header Authorization: Bearer <token MCP> wajib.' };
  const raw = m[1];
  if (isAccessToken(raw) && raw.length <= 200) return authenticateAccessToken(raw, now);
  if (!raw.startsWith(TOKEN_PREFIX) || raw.length > 200) {
    return { ok: false, status: 401, code: 'token_invalid', message: 'Token MCP tidak dikenal.' };
  }
  const found = await prisma.mcpToken.findUnique({ where: { tokenHash: sha256Hex(raw) } });
  // The ordinary token of a cloud connection was never given out: its access tokens are the only way in.
  if (!found || found.tokenKind === OAUTH_TOKEN_KIND) return { ok: false, status: 401, code: 'token_invalid', message: 'Token MCP tidak dikenal.' };
  const row = asHeld(found);
  return tokenRefusal(row, now) ?? { ok: true, token: row };
}

export function getSigningSecret(token: Pick<McpToken, 'signingSecretEnc'>): string {
  return decryptSecret(token.signingSecretEnc);
}

export async function revokeMcpToken(id: string): Promise<PublicMcpToken> {
  const existing = await prisma.mcpToken.findUnique({ where: { id } });
  if (!existing) throw new BusinessError('Token MCP tidak ditemukan.');
  if (existing.tokenKind === OAUTH_TOKEN_KIND) await prisma.$transaction((tx) => endGrantsInTx(tx, { mcpTokenId: id }, 'token_revoked'));
  if (existing.revokedAt) return toPublicToken(existing);
  const row = await prisma.mcpToken.update({ where: { id }, data: { revokedAt: new Date() } });
  keepToken(id, { revokedAt: row.revokedAt });
  releaseHeldToken(id);
  return toPublicToken(row);
}

export async function rotateSigningSecret(id: string, actor: SessionActor): Promise<{ record: PublicMcpToken; signingSecret: string }> {
  await assertManagesTokens(actor, prisma);
  const found = await prisma.mcpToken.findUnique({ where: { id } });
  if (!found) throw new BusinessError('Token MCP tidak ditemukan.');
  assertHasSettings(found);
  assertNotHeld(id);
  const existing = asHeld(found);
  if (existing.revokedAt) throw new BusinessError('Token sudah dicabut; buat token baru.');
  const limits = await assertMayRotate(actor, existing);
  const signingSecret = generateSigningSecret();
  const row = await prisma.mcpToken.update({ where: { id }, data: { signingSecretEnc: encryptSecret(signingSecret), ...limits } });
  keepToken(id, { signingSecretEnc: row.signingSecretEnc, ...limits });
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
