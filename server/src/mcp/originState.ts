// What an approver should know before approving a request of an agent: AIRA was switched off, its token
// revoked, its tool disabled, or its person was deactivated or lost the right to write since it was made. A warning only,
// unless the option tahan_antrean_dicabut is on: then the request waits. A request that came through a
// connection of a cloud client waits without the option too (plan step 13 §2.10), also while its client
// may not act for the person. Rejecting always works, and a token or connection that merely expired is
// no reason at all.

import type { ApprovalRequest } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { isAiraOn } from '../services/airaKillSwitch';
import { AIRA_GUARDS_UNREADABLE, AIRA_GUARDS_UNREADABLE_MESSAGE, AIRA_SWITCHES, readAiraSwitches } from '../services/airaSwitches';
import { isFromAgent } from '../services/approvalOrigin';
import { BusinessError } from '../utils/errors';
import { AI_TOOL_DOC_PREFIX, CLOUD_CHANNEL, isAiToolDocumentType } from './constants';
import { standingConnections } from './oauth/access';
import { mayActFor } from './oauth/clients';
import { loadActiveTools } from './toolAccess';

/** The option tahan_antrean_dicabut, or its origin in the cloud, holds this request (409); it stays Pending. */
export const AIRA_REQUEST_HELD = 'AIRA_REQUEST_HELD';

const WARNINGS = {
  aira_mati: 'AIRA sedang dimatikan.',
  token_dicabut: 'Token AIRA yang mengajukan ini sudah dicabut.',
  sambungan_dicabut: 'Sambungan klien AI di cloud yang mengajukan ini sudah dicabut.',
  klien_belum_diizinkan: 'Pengaju berhak tinggi, dan klien AI di cloud yang mengajukan ini belum diizinkan super-admin untuknya.',
  tool_mati: 'Tool AIRA yang dipakai untuk mengajukan ini sudah dimatikan.',
  pengaju_nonaktif: 'Akun pengaju sudah dinonaktifkan.',
  akses_dicabut: 'Akses AIRA pengaju sudah dicabut.',
  baca_saja: 'Level AIRA pengaju sekarang Baca saja.',
} as const;

export interface OriginWarning { code: keyof typeof WARNINGS; message: string }
export interface OriginState {
  originWarnings: OriginWarning[];
  /** Cannot be approved now. Without a warning: the options or the state could not be read. */
  originHeld: boolean;
}

type Row = Pick<ApprovalRequest, 'id' | 'status' | 'documentType' | 'requestedBy' | 'via' | 'mcpTokenId' | 'mcpTool' | 'channel'>;

const CLEAR: OriginState = { originWarnings: [], originHeld: false };
const UNKNOWN: OriginState = { originWarnings: [], originHeld: true };
const toolOf = (r: Row): string | null => (isAiToolDocumentType(r.documentType) ? r.documentType.slice(AI_TOOL_DOC_PREFIX.length) : r.mcpTool);

/** By the channel, which the server records and no request can name: it is known even when nothing else can be read. */
const isFromCloud = (r: Row): boolean => r.channel === CLOUD_CHANNEL;

async function warningsOf(rows: readonly Row[], cloudOn: boolean): Promise<Map<string, OriginWarning[]>> {
  const tokenIds = [...new Set(rows.flatMap((r) => r.mcpTokenId ?? []))];
  const cloudIds = [...new Set(rows.flatMap((r) => (isFromCloud(r) && r.mcpTokenId) || []))];
  const [airaOn, tokens, tools, people, connections] = await Promise.all([
    isAiraOn(),
    tokenIds.length ? prisma.mcpToken.findMany({ where: { id: { in: tokenIds }, revokedAt: null }, select: { id: true } }) : [],
    loadActiveTools(),
    prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.requestedBy))] } }, select: { id: true, isActive: true, airaEnabled: true, airaTier: true, role: true } }),
    standingConnections(cloudIds),
  ]);
  const usable = new Set(tokens.map((t) => t.id));
  const active = new Set(tools.map((t) => t.tool.name));
  const byId = new Map(people.map((u) => [u.id, u]));
  const barred = new Set<string>(); // connections /mcp refuses because of the rights the person has now
  for (const [id, { client, userId }] of connections) {
    const person = byId.get(userId);
    if (person && !(await mayActFor(client, person))) barred.add(id);
  }
  return new Map(rows.map((r) => {
    const tool = toolOf(r);
    const person = byId.get(r.requestedBy);
    const revoked = !!r.mcpTokenId && !usable.has(r.mcpTokenId);
    const holds: Record<OriginWarning['code'], boolean> = {
      aira_mati: !airaOn,
      token_dicabut: revoked && !isFromCloud(r),
      // Off ends every connection, but a restored backup may bring back rows that look alive.
      sambungan_dicabut: isFromCloud(r) && (revoked || !connections.has(r.mcpTokenId ?? '') || !cloudOn),
      klien_belum_diizinkan: isFromCloud(r) && barred.has(r.mcpTokenId ?? ''),
      tool_mati: !!tool && !active.has(tool),
      // Deactivating leaves the AIRA settings of the account as they were.
      pengaju_nonaktif: !person?.isActive,
      akses_dicabut: !!person?.isActive && !person.airaEnabled,
      baca_saja: !!person?.isActive && person.airaEnabled && person.airaTier === 'read',
    };
    const codes = (Object.keys(holds) as OriginWarning['code'][]).filter((code) => holds[code]);
    return [r.id, codes.map((code) => ({ code, message: WARNINGS[code] }))];
  }));
}

/** The state of each request: all clear for one that is not waiting or came from the screen. Never throws. */
export async function readOriginStates(requests: readonly Row[]): Promise<(id: string) => OriginState> {
  const rows = requests.filter((r) => r.status === 'Pending' && isFromAgent(r));
  if (rows.length === 0) return () => CLEAR;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const { on, readable } = await readAiraSwitches(prisma);
  const holding = on.has('tahan_antrean_dicabut');
  let warnings: Map<string, OriginWarning[]> | null = null;
  try {
    warnings = await warningsOf(rows, on.has('cloud_oauth'));
  } catch (err) {
    logger.error({ err }, 'AIRA: keadaan asal permintaan tidak terbaca');
  }
  return (id) => {
    const row = byId.get(id);
    if (!row) return CLEAR;
    const waits = holding || isFromCloud(row);
    if (!readable || (waits && !warnings)) return UNKNOWN;
    const originWarnings = warnings?.get(id) ?? [];
    return { originWarnings, originHeld: waits && originWarnings.length > 0 };
  };
}

/** Warnings about one request that is about to be approved. Throws a 409 when it has to wait. */
export async function assertMayApproveNow(request: Row): Promise<OriginWarning[]> {
  const { originWarnings, originHeld } = (await readOriginStates([request]))(request.id);
  if (!originHeld) return originWarnings;
  if (originWarnings.length === 0) throw new BusinessError(AIRA_GUARDS_UNREADABLE_MESSAGE, AIRA_GUARDS_UNREADABLE, 409);
  if (isFromCloud(request)) {
    throw new BusinessError(`Belum bisa disetujui: permintaan dari klien AI di cloud hanya dijalankan selama sambungannya berlaku. ${originWarnings[0].message} Pengajuan tetap menunggu, dan masih bisa ditolak.`, AIRA_REQUEST_HELD, 409);
  }
  throw new BusinessError(
    `Belum bisa disetujui: Admin menyalakan pengaman "${AIRA_SWITCHES.tahan_antrean_dicabut.name}". ${originWarnings[0].message} Pengajuan tetap menunggu, dan masih bisa ditolak.`,
    AIRA_REQUEST_HELD, 409,
  );
}
