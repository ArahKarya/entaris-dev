// Sends the events of eventOutbox.ts to AIRA_EVENTS_URL. A row is claimed in a short transaction that
// already sets its next attempt, and the network is only used after it: no lock or connection is held
// while the engine answers, two senders never take the same row, and one cut off by a restart is sent
// again with the same id. An event waits for the earlier ones of its request.
//
//   X-Entaris-Event-Time       epoch seconds of this attempt
//   X-Entaris-Event-Signature  hex(HMAC-SHA256(K, '<time>.<exact body>'))
//   K                          HMAC-SHA256(AIRA_ENGINE_TURN_SECRET, 'aira-events-v1')

import { createHmac } from 'node:crypto';
import type { AiraEventOutbox } from '@prisma/client';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { getEventsConfig } from '../chat/config';
import { EVENT_FAILED, EVENT_SENT, EVENT_WAITING } from './eventOutbox';

const KEY_LABEL = 'aira-events-v1';
const MINUTE_MS = 60_000;
/** Minutes until the next attempt after the first, second, ... one; LATER_MIN after those. */
const PAUSES_MIN = [1, 5, 15, 60];
const LATER_MIN = 6 * 60;
const GIVE_UP_MS = 3 * 24 * 60 * MINUTE_MS;
const TIMEOUT_MS = 10_000;
const BATCH = 10;

type Target = { url: string; secret: string };

export function signEvent(secret: string, sentAt: number, body: string): string {
  const key = createHmac('sha256', secret).update(KEY_LABEL).digest();
  return createHmac('sha256', key).update(`${sentAt}.${body}`).digest('hex');
}

/** Due rows, each the oldest waiting one of its request, with their next attempt set. */
function claimDue(now: Date): Promise<AiraEventOutbox[]> {
  return prisma.$transaction(async (tx) => {
    // An ISO string: a bare Date parameter is read in the session's TimeZone.
    const due = await tx.$queryRaw<{ id: string }[]>`
      SELECT e.id FROM aira_event_outbox e
       WHERE e.status = ${EVENT_WAITING}
         AND e.next_attempt_at <= ${now.toISOString()}::timestamptz AT TIME ZONE 'UTC'
         AND NOT EXISTS (SELECT 1 FROM aira_event_outbox p WHERE p.request_id = e.request_id AND p.status = ${EVENT_WAITING} AND p.seq < e.seq)
       ORDER BY e.seq
       LIMIT ${BATCH}
       FOR UPDATE OF e SKIP LOCKED`;
    const claimed: AiraEventOutbox[] = [];
    for (const { id } of due) {
      const { attempts } = await tx.airaEventOutbox.update({ where: { id }, data: { attempts: { increment: 1 } }, select: { attempts: true } });
      const pause = (PAUSES_MIN[attempts - 1] ?? LATER_MIN) * MINUTE_MS;
      claimed.push(await tx.airaEventOutbox.update({ where: { id }, data: { nextAttemptAt: new Date(now.getTime() + pause) } }));
    }
    return claimed;
  });
}

/** null = delivered; else the HTTP status, or `timeout` for no answer at all. The answer itself is never read. */
async function deliver({ url, secret }: Target, body: string, now: Date): Promise<string | null> {
  const sentAt = Math.floor(now.getTime() / 1000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Entaris-Event-Time': String(sentAt), 'X-Entaris-Event-Signature': signEvent(secret, sentAt, body) },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    void res.body?.cancel().catch(() => undefined);
    return res.ok ? null : String(res.status);
  } catch {
    return 'timeout';
  }
}

async function sendOne(target: Target, event: AiraEventOutbox, clock: () => Date): Promise<boolean> {
  const error = await deliver(target, event.payload, clock());
  await prisma.airaEventOutbox.updateMany({
    where: { id: event.id, status: EVENT_WAITING },
    data: error ? { lastError: error } : { status: EVENT_SENT, sentAt: clock(), lastError: null },
  });
  if (error) logger.warn({ eventId: event.id, attempts: event.attempts, error }, 'AIRA event not delivered');
  return !error;
}

/** Sends what is due; returns how many were delivered. Stops after a batch of which none was: the engine is away. */
export async function sendWaitingEvents(clock: () => Date = () => new Date()): Promise<number> {
  const config = getEventsConfig();
  if (config.state !== 'aktif') return 0;
  const given = await prisma.airaEventOutbox.updateMany({
    where: { status: EVENT_WAITING, createdAt: { lte: new Date(clock().getTime() - GIVE_UP_MS) } },
    data: { status: EVENT_FAILED },
  });
  if (given.count > 0) logger.error({ count: given.count }, 'AIRA events given up after three days');
  let sent = 0;
  for (;;) {
    const batch = await claimDue(clock());
    const delivered = (await Promise.all(batch.map((event) => sendOne(config, event, clock)))).filter(Boolean).length;
    sent += delivered;
    if (delivered === 0) return sent;
  }
}
