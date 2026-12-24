// Events for the AIRA engine about requests its agents made (plan step 13, PR-13.J1): what became of a
// request, so the agent need not keep asking. A row is written in the transaction that moves the request
// (rolled back with it) and sent later by eventSender.ts. An event is only a trigger: it names the
// request and nothing in it, and the engine reads the state as its person (appr_request_get).
// Nothing is written while the events are not set up (chat/config.getEventsConfig).

import { randomUUID } from 'node:crypto';
import type { McpToken, Prisma, PrismaClient } from '@prisma/client';
import { getEventsConfig } from '../chat/config';

type Tx = Prisma.TransactionClient;

/** `ditolak` is also sent back for a revision; `gagal` = the run recorded nothing and the request waits again. */
export type RequestEvent =
  | 'permintaan.disetujui' | 'permintaan.ditolak' | 'permintaan.gagal'
  | 'permintaan.perlu_cek' | 'permintaan.kedaluwarsa' | 'permintaan.diganti';

export const EVENT_WAITING = 'menunggu';
export const EVENT_SENT = 'terkirim';
export const EVENT_FAILED = 'gagal';
const KEPT_DAYS = 30;
const DAY_MS = 86_400_000;
/** For a free connection and for the write. Prisma's 2 s for the first would fail a request whose document is already posted. */
const PATIENT = { maxWait: 60_000, timeout: 60_000 };

/** Tokens the engine calls with; null = made before tokens had a kind. A client of one person hears of nothing, nor does a kind not listed. */
const ENGINE_TOKENS: readonly McpToken['tokenKind'][] = [null, 'banyak_orang', 'jadwal'];

/** Call after the write that moved the request, in its transaction: that row lock keeps the events of one request in order. */
export async function recordRequestEvent(tx: Tx, requestId: string, jenis: RequestEvent): Promise<void> {
  if (getEventsConfig().state !== 'aktif') return;
  const request = await tx.approvalRequest.findUnique({ where: { id: requestId }, select: { via: true, mcpTokenId: true } });
  if (request?.via !== 'mcp' || !request.mcpTokenId) return;
  const token = await tx.mcpToken.findUnique({ where: { id: request.mcpTokenId }, select: { tokenKind: true } });
  if (!token || !ENGINE_TOKENS.includes(token.tokenKind)) return;
  const now = new Date();
  const id = randomUUID();
  await tx.airaEventOutbox.create({
    data: {
      id, eventType: jenis, requestId, createdAt: now, nextAttemptAt: now,
      payload: JSON.stringify({ v: 1, id, jenis, requestId, waktu: now.toISOString() }),
    },
  });
}

/** Runs a write that moves a request together with its event; as a plain write while no event would be written. */
export function movingRequest<T>(db: PrismaClient, move: (tx: Tx) => Promise<T>): Promise<T> {
  return getEventsConfig().state === 'aktif' ? db.$transaction(move, PATIENT) : move(db);
}

export async function purgeOldEvents(db: Pick<Tx, 'airaEventOutbox'>, now: Date = new Date()): Promise<number> {
  return (await db.airaEventOutbox.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - KEPT_DAYS * DAY_MS) } } })).count;
}

/**
 * Last statement of a backup restore, in its transaction: what waited when the backup was made is old news,
 * or was sent since. Deleted later, a sender waiting for the restored table would send it first.
 */
export const DISCARD_WAITING_EVENTS_SQL = `DO $$ BEGIN
  IF to_regclass('public.aira_event_outbox') IS NOT NULL THEN
    DELETE FROM public.aira_event_outbox WHERE status = '${EVENT_WAITING}';
  END IF;
END $$;`;
