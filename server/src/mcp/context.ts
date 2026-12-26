// Konteks per request MCP: identifikasi aktor dari actor assertion (atau aktor default token).
//   assertion ada  → verifikasi HMAC + TTL + nonce sekali-pakai → user harus aktif & terdaftar AIRA
//   assertion tak ada → pakai token.defaultActorUserId (token lama dan token satu orang); tanpa itu → 401
//   sambungan klien cloud → orang yang memberi izin; identitas yang ikut dikirim ditolak
// Token yang dibatasi hanya bertindak untuk orang yang dipilih (mcp/tokenLimits.ts) → selain itu 403.
// Token jadwal hanya bertindak sebagai akun layanan, dan akun itu tidak menerima token lain.

import type { McpToken } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { ASSERTION_FUTURE_SKEW_SEC, ASSERTION_TTL_SEC, CLOUD_CHANNEL, type McpChannel } from './constants';
import { verifyAssertion } from './assertion';
import type { CloudConnection } from './oauth/access';
import { mayActFor } from './oauth/clients';
import { mayActUnsigned, personRefusal } from './tokenLimits';
import { consumeNonce, getSigningSecret } from './tokenService';

export interface ActorContext {
  id: string;
  fullName: string;
  email: string;
  role: string;
  airaTier: string;
  airaJabatan: string | null;
  channel: McpChannel | null;
  groupFloor: boolean;
  ref?: string;
  /** true bila identitas berasal dari assertion bertanda tangan; false = aktor default token. */
  viaAssertion: boolean;
  /** Limits of the token (mcp/tokenLimits.ts): highest level (null = the person's own) and toolsets (empty = all). */
  maxTier?: string | null;
  toolsets?: readonly string[];
}

export type ContextError = {
  ok: false;
  status: 401 | 403;
  code: string;
  message: string;
};

export type ActorResult = { ok: true; actor: ActorContext | null } | ContextError;

const fail = (status: 401 | 403, code: string, message: string): ContextError => ({ ok: false, status, code, message });

type TokenActor = ReturnType<typeof toActor>;
type LoadedUser = ContextError | { ok: true; user: NonNullable<Awaited<ReturnType<typeof findUser>>> };

async function loadAiraUser(userId: string): Promise<LoadedUser> {
  const user = await findUser(userId);
  if (!user) return fail(403, 'actor_unknown', 'Pengguna aktor tidak dikenal di Entaris.');
  if (!user.isActive) return fail(403, 'actor_inactive', 'Pengguna aktor tidak aktif.');
  if (!user.airaEnabled) return fail(403, 'actor_not_registered', 'Pengguna belum diberi Akses AIRA (Manajemen Pengguna).');
  return { ok: true, user };
}

/** Whom a token acts for when a call names this person. Reads only: also what the connection test asks (mcp/tokenCheck.ts). */
export async function resolvePerson(userId: string, token: McpToken): Promise<ContextError | { ok: true; person: TokenActor }> {
  const loaded = await loadAiraUser(userId);
  if (!loaded.ok) return loaded;
  const { user } = loaded;
  const refusal = await personRefusal(token, user);
  if (refusal === 'actor_service_account') return fail(403, refusal, `${user.fullName} adalah akun layanan: hanya token jadwal yang bisa memakainya, selama perannya bukan Admin.`);
  if (refusal === 'actor_not_allowed' && token.tokenKind === 'jadwal') return fail(403, refusal, `Token jadwal hanya bertindak sebagai akun layanan, bukan sebagai ${user.fullName}. Pakai token biasa untuk orang.`);
  if (refusal === 'actor_not_allowed') return fail(403, refusal, `Token ini tidak berlaku untuk ${user.fullName}. Admin bisa menambahkan namanya pada token ini di Pengaturan > AIRA (MCP).`);
  if (refusal === 'actor_not_confirmed') return fail(403, refusal, `${user.fullName} menjadi super-admin sesudah dipilih untuk token ini. Super-admin perlu mengonfirmasinya: buka "Ubah" pada token ini di Pengaturan > AIRA (MCP), lalu simpan.`);
  if (refusal) return fail(403, refusal, `${user.fullName} berhak tinggi dan tidak ikut dalam "Semua pengguna AIRA". Admin bisa mencentang "Sertakan orang berhak tinggi" pada token ini di Pengaturan > AIRA (MCP).`);
  return { ok: true, person: toActor(user, token) };
}

function findUser(id: string) {
  return prisma.user.findUnique({
    where: { id },
    select: { id: true, fullName: true, email: true, role: true, isActive: true, airaEnabled: true, airaTier: true, airaJabatan: true, isServiceAccount: true },
  });
}

function header(h: string | string[] | undefined): string | undefined {
  return Array.isArray(h) ? h[0] : h;
}

/**
 * @param needsActor false untuk method protokol (initialize/ping): aktor opsional, tetapi
 *                   assertion yang DIKIRIM tetap diverifikasi penuh (tak ada jalur lunak).
 */
export async function resolveActor(
  headers: Record<string, string | string[] | undefined>,
  token: McpToken,
  needsActor: boolean,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<ActorResult> {
  const payloadB64 = header(headers['x-entaris-actor']);
  const sig = header(headers['x-entaris-actor-sig']);

  if (payloadB64 !== undefined || sig !== undefined) {
    const v = verifyAssertion(payloadB64 ?? '', sig ?? '', getSigningSecret(token), nowSec);
    if (!v.ok) return fail(401, v.code, v.message);
    const a = v.assertion;
    // Nonce sekali pakai; disimpan sampai melewati jendela TTL (+ skew) agar replay tetap tertolak.
    const fresh = await consumeNonce(token.id, a.nonce, new Date((a.ts + ASSERTION_TTL_SEC + ASSERTION_FUTURE_SKEW_SEC) * 1000));
    if (!fresh) return fail(401, 'actor_nonce_replayed', 'Actor assertion sudah pernah dipakai (nonce replay).');
    const u = await resolvePerson(a.uid, token);
    if (!u.ok) return u;
    return {
      ok: true,
      actor: { ...u.person, channel: token.tokenKind === 'jadwal' ? 'jadwal' : a.ch, groupFloor: a.gf, ref: a.ref, viaAssertion: true },
    };
  }

  if (token.defaultActorUserId && mayActUnsigned(token)) {
    const u = await resolvePerson(token.defaultActorUserId, token);
    if (!u.ok) return u;
    return { ok: true, actor: { ...u.person, channel: 'cli', groupFloor: false, viaAssertion: false } };
  }
  if (needsActor) return fail(401, 'actor_required', 'Actor assertion (X-Entaris-Actor + X-Entaris-Actor-Sig) wajib; token ini tidak punya aktor bawaan.');
  return { ok: true, actor: null };
}

/**
 * The person of a cloud connection, for every method. The connection already says who it is, so a
 * request that names somebody (`namesActor`: headers or arguments) is refused, whomever it names. The
 * person counts as they are now: someone who got a high right since waits until a super-admin names them
 * on the client.
 */
export async function resolveCloudActor({ userId, client, level }: CloudConnection, token: McpToken, namesActor: boolean): Promise<ActorResult> {
  if (namesActor) return fail(403, 'actor_not_allowed', 'Sambungan ini hanya berlaku untuk orang yang memberi izin. Jangan mengirim identitas aktor.');
  const loaded = await loadAiraUser(userId);
  if (!loaded.ok) return loaded;
  const { user } = loaded;
  if (!(await mayActFor(client, user))) {
    return fail(403, 'actor_not_allowed', `${user.fullName} sekarang berhak tinggi. Klien ini hanya berlaku untuknya sesudah super-admin menambahkan namanya pada klien ini.`);
  }
  return { ok: true, actor: { ...toActor(user, token), channel: CLOUD_CHANNEL, groupFloor: false, viaAssertion: false, maxTier: level, toolsets: [] } };
}

function toActor(u: NonNullable<Awaited<ReturnType<typeof findUser>>>, token: McpToken) {
  return { id: u.id, fullName: u.fullName, email: u.email, role: u.role, airaTier: u.airaTier, airaJabatan: u.airaJabatan, maxTier: token.maxTier, toolsets: token.allowedToolsets };
}
