// What an approver should know before approving a request of an agent: AIRA was switched off, its token
// revoked, its tool disabled, or its person was deactivated or lost the right to write since it was made. A warning only,
// unless the option tahan_antrean_dicabut is on: then the request waits. Rejecting always works, and a
// token that merely expired is no reason at all.

import type { ApprovalRequest } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { AIRA_GUARDS_UNREADABLE, AIRA_GUARDS_UNREADABLE_MESSAGE, AIRA_SWITCHES, readAiraSwitches } from '../services/airaSwitches';
import { isFromAgent } from '../services/approvalOrigin';
import { BusinessError } from '../utils/errors';
import { AI_TOOL_DOC_PREFIX, isAiToolDocumentType } from './constants';
import { loadActiveTools } from './toolAccess';

/** The option tahan_antrean_dicabut holds this request (409); it stays Pending. */
export const AIRA_REQUEST_HELD = 'AIRA_REQUEST_HELD';

const WARNINGS = {
  aira_mati: 'AIRA sedang dimatikan.',
  token_dicabut: 'Token AIRA yang mengajukan ini sudah dicabut.',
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

type Row = Pick<ApprovalRequest, 'id' | 'status' | 'documentType' | 'requestedBy' | 'via' | 'mcpTokenId' | 'mcpTool'>;

const CLEAR: OriginState = { originWarnings: [], originHeld: false };
const UNKNOWN: OriginState = { originWarnings: [], originHeld: true };
const toolOf = (r: Row): string | null => (isAiToolDocumentType(r.documentType) ? r.documentType.slice(AI_TOOL_DOC_PREFIX.length) : r.mcpTool);

async function warningsOf(rows: readonly Row[]): Promise<Map<string, OriginWarning[]>> {
  const tokenIds = [...new Set(rows.flatMap((r) => r.mcpTokenId ?? []))];
  const [setting, tokens, tools, people] = await Promise.all([
    prisma.aiSetting.findFirst({ select: { agenticEnabled: true } }),
    tokenIds.length ? prisma.mcpToken.findMany({ where: { id: { in: tokenIds }, revokedAt: null }, select: { id: true } }) : [],
    loadActiveTools(),
    prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.requestedBy))] } }, select: { id: true, isActive: true, airaEnabled: true, airaTier: true } }),
  ]);
  const usable = new Set(tokens.map((t) => t.id));
  const active = new Set(tools.map((t) => t.tool.name));
  const byId = new Map(people.map((u) => [u.id, u]));
  return new Map(rows.map((r) => {
    const tool = toolOf(r);
    const person = byId.get(r.requestedBy);
    const holds: Record<OriginWarning['code'], boolean> = {
      aira_mati: !setting?.agenticEnabled,
      token_dicabut: !!r.mcpTokenId && !usable.has(r.mcpTokenId),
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
  const ids = new Set(rows.map((r) => r.id));
  const { on, readable } = await readAiraSwitches(prisma);
  const holding = on.has('tahan_antrean_dicabut');
  let warnings: Map<string, OriginWarning[]> | null = null;
  try {
    warnings = await warningsOf(rows);
  } catch (err) {
    logger.error({ err }, 'AIRA: keadaan asal permintaan tidak terbaca');
  }
  return (id) => {
    if (!ids.has(id)) return CLEAR;
    if (!readable || (holding && !warnings)) return UNKNOWN;
    const originWarnings = warnings?.get(id) ?? [];
    return { originWarnings, originHeld: holding && originWarnings.length > 0 };
  };
}

/** Warnings about one request that is about to be approved. Throws a 409 when it has to wait. */
export async function assertMayApproveNow(request: Row): Promise<OriginWarning[]> {
  const { originWarnings, originHeld } = (await readOriginStates([request]))(request.id);
  if (!originHeld) return originWarnings;
  if (originWarnings.length === 0) throw new BusinessError(AIRA_GUARDS_UNREADABLE_MESSAGE, AIRA_GUARDS_UNREADABLE, 409);
  throw new BusinessError(
    `Belum bisa disetujui: Admin menyalakan pengaman "${AIRA_SWITCHES.tahan_antrean_dicabut.name}". ${originWarnings[0].message} Pengajuan tetap menunggu, dan masih bisa ditolak.`,
    AIRA_REQUEST_HELD, 409,
  );
}
