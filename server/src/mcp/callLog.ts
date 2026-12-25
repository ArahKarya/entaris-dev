// Riwayat panggilan MCP (satu baris per tools/call) + idempotensi tulis per orang.
// Argumen TIDAK disimpan — hanya hash (args_hash); hasil hanya disimpan bila ada idempotencyKey, atau
// bila jawaban yang hilang ditemukan lagi (mcp/retry.ts).
//
// Safe retries (plan step 13 §2.1): a claim is released only on a definite refusal. An outcome nobody
// knows (timeout, lost connection, 5xx, a restart) keeps it as `uncertain`, and mcp/retry.ts answers
// the repeated call; such a key never runs again.

import { createHash, randomUUID } from 'node:crypto';
import type { McpCallLog, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { AI_TOOL_DOC_PREFIX, AI_TOOL_EXECUTING, AI_TOOL_NEEDS_CHECK, CONFIRM_SELF_HOURS, INTERNAL_JWT_TTL_SEC } from './constants';
import type { PostedFacts } from './postedFacts';

export type CallDecision = 'allowed' | 'queued' | 'denied' | 'error' | 'inflight' | 'uncertain';

const MINUTE_MS = 60_000;
/** An inflight row older than this lost its run: the JWT of the route call has expired too. */
const INFLIGHT_MAX_MS = INTERNAL_JWT_TTL_SEC * 1000;
/** An identical call after an uncertain one is held for this long. */
const UNCERTAIN_WINDOW_MS = 24 * 60 * MINUTE_MS;
/** An identical call without a key within this time is answered with a warning. */
const TWIN_WINDOW_MS = 10 * MINUTE_MS;
/** The same after a person's own press on Jalankan, which may come this much later than the call. */
const OWN_PRESS_WINDOW_MS = UNCERTAIN_WINDOW_MS + CONFIRM_SELF_HOURS * 60 * MINUTE_MS;

/** `error` of a row a person closed as recorded (retry.ts); the agent has not heard of it yet. */
export const CLOSED_AS_RECORDED = 'sudah_tercatat';
/** `error` of a row whose run ended without finishing it. */
export const PROCESS_LOST = 'process_lost';
/** Prefix of `error` once the agent said it checked the data (`sudahDicek`). */
export const CHECKED_BY_AGENT = 'sudah_dicek';

function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, stable(x)]));
  }
  return v;
}

export function hashArgs(args: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(args ?? {}))).digest('hex');
}

export interface CallLogEntry {
  tokenId: string;
  actorUserId?: string | null;
  channel?: string | null;
  tool: string;
  risk: string;
  argsHash: string;
  decision: CallDecision;
  httpStatus?: number | null;
  durationMs: number;
  approvalId?: string | null;
  error?: string | null;
  idempotencyKey?: string | null;
  resultJson?: Prisma.InputJsonValue | null;
  /** `ref` actor assertion (panel chat: `<sessionId>:<turnId>`) untuk korelasi per giliran. */
  ref?: string | null;
  /** petunjuk kartu hasil (bukan hasil mentah). */
  card?: Prisma.InputJsonValue | null;
  /** Address of the MCP client. */
  clientIp?: string | null;
  /** Rows a read tool handed to the agent. */
  rowCount?: number | null;
}

function toData(e: CallLogEntry): Prisma.McpCallLogUncheckedCreateInput {
  return {
    tokenId: e.tokenId,
    actorUserId: e.actorUserId ?? null,
    channel: e.channel ?? null,
    tool: e.tool,
    risk: e.risk,
    argsHash: e.argsHash,
    decision: e.decision,
    httpStatus: e.httpStatus ?? null,
    durationMs: Math.max(0, Math.round(e.durationMs)),
    approvalId: e.approvalId ?? null,
    error: e.error ? e.error.slice(0, 500) : null,
    idempotencyKey: e.idempotencyKey ?? null,
    resultJson: e.resultJson ?? undefined,
    ref: e.ref ? e.ref.slice(0, 200) : null,
    card: e.card ?? undefined,
    clientIp: e.clientIp ? e.clientIp.slice(0, 64) : null,
    rowCount: e.rowCount ?? null,
  };
}

/** Catat panggilan. Tidak pernah melempar (log gagal tak boleh menggagalkan panggilan). */
export async function recordCall(e: CallLogEntry): Promise<string | undefined> {
  try {
    const row = await prisma.mcpCallLog.create({ data: toData(e), select: { id: true } });
    return row.id;
  } catch (err) {
    logger.error({ err, tool: e.tool }, 'MCP call log gagal ditulis');
    return undefined;
  }
}

/** Row of a write without a key, written before its route runs so that its fate can be looked up. undefined = not written. */
export function openCall(e: CallLogEntry): Promise<string | undefined> {
  return recordCall({ ...e, decision: 'inflight' });
}

/** The stored key starts with the person, so one token's people never share a key. */
const storedKey = (actorUserId: string, key: string): string => `${actorUserId}:${key}`;

/**
 * Idempotency-Key the route of a call gets. No token id: a token cannot be rotated, so a key must
 * still be known on the token that replaces it. A call without a key gets one of its own row.
 */
export function routeKeyOf(row: Pick<McpCallLog, 'id' | 'actorUserId' | 'idempotencyKey'>): string {
  if (!row.idempotencyKey) return `mcp-auto:${row.id}`;
  const prefix = storedKey(row.actorUserId ?? '', '');
  const key = row.idempotencyKey.startsWith(prefix) ? row.idempotencyKey.slice(prefix.length) : row.idempotencyKey;
  return `mcp:${createHash('sha256').update(JSON.stringify([row.actorUserId, key])).digest('hex')}`;
}

/** Route keys of the calls whose outcome nobody has settled: their claim is what still tells it (mcp/retry.fateOf). */
export async function unsettledRouteKeys(): Promise<string[]> {
  const rows = await prisma.mcpCallLog.findMany({
    where: { decision: { in: ['uncertain', 'inflight'] } }, select: { id: true, actorUserId: true, idempotencyKey: true },
  });
  return rows.map(routeKeyOf);
}

export type IdempotencyClaim =
  | { kind: 'claimed'; logId: string }
  | { kind: 'replay'; row: McpCallLog }
  | { kind: 'inflight' }
  /** The person used the key for another tool or other arguments. */
  | { kind: 'reused' }
  /** It ran, or may have run, and its result is not known here: retry.ts looks it up. */
  | { kind: 'unknown'; row: McpCallLog };

const isLost = (row: Pick<McpCallLog, 'createdAt'>, now: Date): boolean => now.getTime() - row.createdAt.getTime() > INFLIGHT_MAX_MS;

type KeyedEntry = CallLogEntry & { idempotencyKey: string; actorUserId: string };

/**
 * Claims the person's key atomically; the winner runs the tool. It is looked up on every token (the
 * unique index covers one), so a lock on the key stops two tokens from claiming it at once. Keys
 * stored before they carried the person are found by their raw value. INSERT ... ON CONFLICT DO
 * NOTHING as in middleware/idempotency.ts, so a lost race never aborts a surrounding transaction.
 */
export async function claimIdempotency(entry: KeyedEntry, now: Date = new Date()): Promise<IdempotencyClaim> {
  const key = storedKey(entry.actorUserId, entry.idempotencyKey);
  return prisma.$transaction(async (tx): Promise<IdempotencyClaim> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('mcp_idempotency'), hashtext(${key}))`;
    // Listing the tokens lets the (token_id, idempotency_key) index serve the lookup.
    const tokens = await tx.mcpToken.findMany({ select: { id: true } });
    const rows = await tx.mcpCallLog.findMany({
      where: { tokenId: { in: tokens.map((t) => t.id) }, idempotencyKey: { in: [key, entry.idempotencyKey] }, actorUserId: entry.actorUserId },
      orderBy: { createdAt: 'desc' },
    });
    // Two tokens may both hold an old raw key: the row of this very call wins.
    const row = rows.find((r) => r.idempotencyKey === key) ?? rows.find((r) => isSameCall(r, entry)) ?? rows[0];
    if (row) return classify(row, entry, now);
    const id = randomUUID();
    const { count } = await tx.mcpCallLog.createMany({ data: [{ ...toData({ ...entry, idempotencyKey: key, decision: 'inflight' }), id }], skipDuplicates: true });
    return count === 1 ? { kind: 'claimed', logId: id } : { kind: 'inflight' };
  });
}

const isSameCall = (row: McpCallLog, entry: KeyedEntry): boolean => row.tool === entry.tool && row.argsHash === entry.argsHash;

function classify(row: McpCallLog, entry: KeyedEntry, now: Date): IdempotencyClaim {
  if (!isSameCall(row, entry)) return { kind: 'reused' };
  if (row.decision === 'inflight' && !isLost(row, now)) return { kind: 'inflight' };
  return row.decision === 'allowed' || row.decision === 'queued' ? { kind: 'replay', row } : { kind: 'unknown', row };
}

export interface EarlierCalls {
  /** Identical calls of the last 24 hours whose outcome the agent does not know and has not checked. */
  unknown: McpCallLog[];
  /** The latest call of this tool with other arguments in the same state. */
  otherUnknown?: McpCallLog;
  /** Identical call of the last minutes that still runs or, when this call has no key, went through. */
  twin?: McpCallLog;
  /** Identical call that waits for the person's own press on Jalankan, runs after it or, when this call has no key, ran in the last minutes. */
  pressTwin?: McpCallLog & { requestStatus: string };
}

type CallOfPerson = { actorUserId: string; tool: string; id?: { not: string } };

/**
 * This person's calls to a tool that wait for, or had, their own press (confirm_mode, mcp/ownConfirm.ts),
 * newest first. Their rows stay `queued`: what became of the call is only on its request.
 */
async function findOwnPressCalls(base: CallOfPerson, now: Date) {
  const rows = await prisma.mcpCallLog.findMany({
    where: { ...base, decision: 'queued', approvalId: { not: null }, createdAt: { gte: new Date(now.getTime() - OWN_PRESS_WINDOW_MS) } },
    orderBy: { createdAt: 'desc' },
  });
  if (rows.length === 0) return [];
  const requests = await prisma.approvalRequest.findMany({
    where: { id: { in: rows.flatMap((r) => r.approvalId ?? []) }, confirmMode: { not: null } },
    select: { id: true, status: true, expiresAt: true, decidedAt: true },
  });
  const byId = new Map(requests.map((r) => [r.id, r]));
  return rows.flatMap((row) => {
    const request = byId.get(row.approvalId!);
    return request ? [{ row, request }] : [];
  });
}

const isChecked = (row: Pick<McpCallLog, 'error'>): boolean => !!row.error?.startsWith(CHECKED_BY_AGENT);

/** Earlier calls of this person and tool that matter to a new one. */
export async function findEarlierCalls(
  q: { actorUserId: string; tool: string; argsHash: string; keyed: boolean; excludeId?: string },
  now: Date = new Date(),
): Promise<EarlierCalls> {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const base = { actorUserId: q.actorUserId, tool: q.tool, ...(q.excludeId ? { id: { not: q.excludeId } } : {}) };
  const orderBy = { createdAt: 'desc' as const };
  const recent = { ...base, createdAt: { gte: ago(UNCERTAIN_WINDOW_MS) } };
  const unknown: Prisma.McpCallLogWhereInput[] = [
    { decision: 'uncertain', OR: [{ error: null }, { NOT: { error: { startsWith: CHECKED_BY_AGENT } } }] },
    { decision: 'inflight', createdAt: { lt: ago(INFLIGHT_MAX_MS) } },
  ];
  const logged = await prisma.mcpCallLog.findMany({ where: { ...recent, argsHash: q.argsHash, OR: [...unknown, { error: CLOSED_AS_RECORDED }] }, orderBy });
  const presses = await findOwnPressCalls(base, now);
  const unsure = presses.filter(({ row, request }) => request.status === AI_TOOL_NEEDS_CHECK && !isChecked(row)).map((p) => p.row);
  const closed = presses.filter(({ row }) => row.error === CLOSED_AS_RECORDED).map((p) => p.row);
  const pressed = [...new Set([...unsure, ...closed])].filter((row) => row.argsHash === q.argsHash && !logged.some((r) => r.id === row.id));
  const otherUnknown = await prisma.mcpCallLog.findFirst({ where: { ...recent, argsHash: { not: q.argsHash }, OR: unknown }, orderBy })
    ?? unsure.find((row) => row.argsHash !== q.argsHash);
  // A new key tells a finished call apart from this one, but not a retry sent while the first still runs.
  const twins: Prisma.McpCallLogWhereInput[] = [{ decision: 'inflight' }, ...(q.keyed ? [] : [{ decision: 'allowed', httpStatus: { lt: 300 } }])];
  const twin = await prisma.mcpCallLog.findFirst({
    where: { ...base, argsHash: q.argsHash, OR: twins, createdAt: { gte: ago(TWIN_WINDOW_MS) } },
    orderBy,
  });
  const pressTwin = presses.find(({ row, request: { status, expiresAt, decidedAt } }) => row.argsHash === q.argsHash
    && ((status === 'Pending' && !!expiresAt && expiresAt > now) || status === AI_TOOL_EXECUTING
      || (!q.keyed && status === 'Approved' && !!decidedAt && decidedAt >= ago(TWIN_WINDOW_MS))));
  return {
    unknown: [...logged, ...pressed],
    ...(otherUnknown ? { otherUnknown } : {}),
    ...(twin ? { twin } : {}),
    ...(pressTwin ? { pressTwin: { ...pressTwin.row, requestStatus: pressTwin.request.status } } : {}),
  };
}

/**
 * Whether an outcome of this person's calls to `tool` is still unknown, however old, also after the
 * agent said it checked: until the same key found the answer or a person closed the call. A call that
 * lost its run becomes `uncertain` here, because the history offers only those to be closed. One run by
 * the person's own press counts while its request is Perlu Cek.
 */
export async function hasUncertainCall(actorUserId: string, tool: string, now: Date = new Date()): Promise<boolean> {
  await prisma.mcpCallLog.updateMany({
    where: { actorUserId, tool, decision: 'inflight', createdAt: { lt: new Date(now.getTime() - INFLIGHT_MAX_MS) } },
    data: { decision: 'uncertain', error: PROCESS_LOST },
  });
  const row = await prisma.mcpCallLog.findFirst({ where: { actorUserId, tool, decision: 'uncertain' }, select: { id: true } });
  if (row) return true;
  const pressed = await prisma.approvalRequest.findFirst({
    where: { requestedBy: actorUserId, documentType: `${AI_TOOL_DOC_PREFIX}${tool}`, confirmMode: { not: null }, status: AI_TOOL_NEEDS_CHECK }, select: { id: true },
  });
  return !!pressed;
}

/** The agent looked at the data (`sudahDicek`): these rows no longer hold its next call. */
export async function markChecked(rows: readonly McpCallLog[]): Promise<void> {
  for (const row of rows) {
    const decision = row.decision === 'inflight' ? 'uncertain' : row.decision;
    await prisma.mcpCallLog.update({ where: { id: row.id }, data: { decision, error: `${CHECKED_BY_AGENT}: ${row.error ?? ''}`.slice(0, 500) } });
  }
}

/**
 * Boot: the server runs as one instance, so a call still inflight from before `before` was cut off by
 * a restart, perhaps after its route committed.
 */
export async function sweepStaleCalls(before: Date): Promise<number> {
  const { count } = await prisma.mcpCallLog.updateMany({
    where: { decision: 'inflight', createdAt: { lt: before } },
    data: { decision: 'uncertain', error: 'Server dimulai ulang saat panggilan berjalan.' },
  });
  if (count > 0) logger.warn({ count }, 'MCP: panggilan dari proses sebelumnya ditandai uncertain');
  return count;
}

export async function finishClaimed(logId: string, e: Partial<CallLogEntry> & { decision: CallDecision; durationMs: number }): Promise<void> {
  try {
    await prisma.mcpCallLog.update({
      where: { id: logId },
      data: {
        decision: e.decision,
        httpStatus: e.httpStatus ?? null,
        durationMs: Math.max(0, Math.round(e.durationMs)),
        approvalId: e.approvalId ?? null,
        error: e.error ? e.error.slice(0, 500) : null,
        resultJson: e.resultJson ?? undefined,
        card: e.card ?? undefined,
      },
    });
  } catch (err) {
    logger.error({ err, logId }, 'MCP call log (idempotency) gagal diperbarui');
  }
}

/**
 * Document of a write that went through (mcp/postedFacts.ts). A statement of its own, after the
 * decision is stored: a value the columns refuse must not leave the call undecided. An approved
 * request stores it on the call that queued it, with the status of its route.
 */
export async function recordFacts(where: { id: string } | { approvalId: string; httpStatus?: number }, facts: PostedFacts): Promise<void> {
  const { httpStatus, ...call } = { httpStatus: undefined, ...where };
  try {
    await prisma.mcpCallLog.updateMany({
      where: { ...call, ...('approvalId' in where ? { decision: 'queued' } : {}) },
      data: { docId: facts.docId ?? null, docNumber: facts.docNumber ?? null, amount: facts.amount ?? null, ...(httpStatus ? { httpStatus } : {}) },
    });
  } catch (err) {
    logger.error({ err, ...where }, 'MCP: dokumen hasil panggilan tidak tersimpan');
  }
}

/** Calls whose outcome nobody knows at `now` and no person has closed. */
export const openCallsWhere = (now: Date): Prisma.McpCallLogWhereInput => ({
  OR: [{ decision: 'uncertain' }, { decision: 'inflight', createdAt: { lt: new Date(now.getTime() - INFLIGHT_MAX_MS) } }],
});

/** Lepas klaim sesudah penolakan PASTI, agar kunci yang sama bisa dicoba lagi. */
export async function releaseClaim(logId: string): Promise<void> {
  await prisma.mcpCallLog.delete({ where: { id: logId } }).catch(() => undefined);
}
