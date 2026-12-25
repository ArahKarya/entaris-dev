/**
 * State of the AIRA layer for its admins (plan step 13 PR-13.O2): the card on Settings > AIRA (MCP), and
 * a notification to every active super-admin when agents cannot work, are about to lose their token, or
 * post far more than usual. It only tells: nothing here stops, slows or queues a call.
 */
import { existsSync } from 'node:fs';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { openCallsWhere } from '../mcp/callLog';
import { AI_TOOL_DOC_PREFIX, AI_TOOL_NEEDS_CHECK } from '../mcp/constants';
import { POSTED } from '../mcp/postedFacts';
import { registryState, type RegistryState } from '../mcp/readiness';
import { addDays, businessDayOf, businessToday, daysBetween, startOfBusinessDay } from '../utils/businessDate';
import { EVENT_FAILED, EVENT_WAITING } from './aira/eventOutbox';
import { dayText } from './airaControlText';
import { heldTokenIds } from './airaTokenHold';
import { FROM_AGENT, stillWaiting } from './approvalOrigin';
import { getEventsConfig, type EventsConfig } from './chat/config';
import { pdfBundlePath } from './documentPdf';
import { notifyUsers } from './notificationService';
import { activeSuperAdminIds } from './superAdmins';

export const AIRA_MONITOR_TYPE = 'aira_monitor';
const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN_NOTICE_DAYS = 14;
const SURGE_FACTOR = 3;
const SURGE_DAYS = 14;
/** A younger history has no usual day to compare with. */
const SURGE_MIN_DAYS = 3;
/** Fewer postings than this in a day are never a surge. */
const SURGE_MIN_POSTINGS = 10;
/** A state that lasts is told again after this many days. */
const REPEAT_DAYS = 30;
const MAX_NAMES = 5;
/** Start of the key of the token alert; its business day follows. */
const TOKENS_KEY = 'tokens:';

/** Direct postings of a day (`today` on the card) against the average day before; `average` null = too little history. */
export interface Surge { today: number; average: number | null; high: boolean }

export interface AiraMonitor {
  registry: RegistryState;
  pending: { count: number; oldest: { id: string; createdAt: Date } | null };
  needsCheck: number;
  uncertain: number;
  pdfAvailable: boolean;
  expiringTokens: { id: string; name: string; expiresAt: Date }[];
  surge: Surge;
  /** Events to the engine: `state` says whether they are set up, `failed` were given up in the last 30 days. */
  events: { state: EventsConfig['state']; waiting: number; failed: number };
}

/** Surge of a business day, as far as it has gone at `now`. */
async function surgeOf(day: string, now: Date): Promise<Surge> {
  const direct = (createdAt: Prisma.DateTimeFilter) => prisma.mcpCallLog.count({ where: { AND: [POSTED, { decision: 'allowed', createdAt }] } });
  const count = await direct({ gte: startOfBusinessDay(day), lt: startOfBusinessDay(addDays(day, 1)), lte: now });
  const first = (await prisma.mcpCallLog.aggregate({ _min: { createdAt: true } }))._min.createdAt;
  const days = first ? Math.min(SURGE_DAYS, daysBetween(businessDayOf(first), day)) : 0;
  if (days < SURGE_MIN_DAYS) return { today: count, average: null, high: false };
  const average = (await direct({ gte: startOfBusinessDay(addDays(day, -days)), lt: startOfBusinessDay(day) })) / days;
  return { today: count, average, high: count >= SURGE_MIN_POSTINGS && count > SURGE_FACTOR * average };
}

function expiringTokens(now: Date): Promise<AiraMonitor['expiringTokens']> {
  return prisma.mcpToken.findMany({
    where: { revokedAt: null, expiresAt: { gt: now, lte: new Date(now.getTime() + TOKEN_NOTICE_DAYS * DAY_MS) } },
    select: { id: true, name: true, expiresAt: true },
    orderBy: { expiresAt: 'asc' },
  }) as Promise<AiraMonitor['expiringTokens']>; // the filter leaves no token without expiresAt
}

/** Everything the status card shows. */
export async function readAiraMonitor(now: Date): Promise<AiraMonitor> {
  // An AIRA request, or a request for a document that an agent's call made.
  const waiting: Prisma.ApprovalRequestWhereInput = { ...stillWaiting(now), OR: FROM_AGENT };
  const [count, oldest, needsCheck, uncertain, eventsWaiting, eventsFailed] = await Promise.all([
    prisma.approvalRequest.count({ where: waiting }),
    prisma.approvalRequest.findFirst({ where: waiting, orderBy: { createdAt: 'asc' }, select: { id: true, createdAt: true } }),
    prisma.approvalRequest.count({ where: { documentType: { startsWith: AI_TOOL_DOC_PREFIX }, status: AI_TOOL_NEEDS_CHECK } }),
    prisma.mcpCallLog.count({ where: { risk: { not: 'read' }, ...openCallsWhere(now) } }),
    prisma.airaEventOutbox.count({ where: { status: EVENT_WAITING } }),
    prisma.airaEventOutbox.count({ where: { status: EVENT_FAILED } }),
  ]);
  return {
    registry: registryState(),
    pending: { count, oldest },
    needsCheck,
    uncertain,
    pdfAvailable: existsSync(pdfBundlePath()),
    expiringTokens: await expiringTokens(now),
    surge: await surgeOf(businessToday(now), now),
    events: { state: getEventsConfig().state, waiting: eventsWaiting, failed: eventsFailed },
  };
}

/** `key` names the state: one notification each. */
interface Alert {
  key: string;
  title: string;
  message: string;
  link?: string;
  /** Text for Telegram when the message holds something a person typed. */
  telegramMessage?: string;
  /** Tokens the alert is about, each with its last day. */
  tokens?: string[];
}

function registryAlert({ loaded, skipped }: RegistryState): Alert[] {
  if (loaded === 0) {
    return [{ key: 'registry:empty', title: 'AIRA tidak bisa bekerja', message: 'Daftar tool AIRA kosong atau tidak terbaca di server, jadi agen tidak bisa menjalankan apa pun. Periksa pemasangan versi terakhir.' }];
  }
  if (!skipped.length) return [];
  const names = [...skipped].sort();
  const shown = names.slice(0, MAX_NAMES).join(', ');
  return [{
    key: `registry:skipped:${names.join(',')}`,
    title: `${names.length} tool AIRA tidak dimuat`,
    message: names.length > MAX_NAMES
      ? `Tool ini salah di daftar server dan tidak bisa dipakai agen: ${shown}, dan ${names.length - MAX_NAMES} lainnya. Tool lain tetap jalan.`
      : `Tool ini salah di daftar server dan tidak bisa dipakai agen: ${shown}. Tool lain tetap jalan.`,
  }];
}

/** After a restore of a backup older than token limits (services/airaTokenHold.ts). */
function heldTokensAlert(): Alert[] {
  const ids = heldTokenIds().sort();
  if (!ids.length) return [];
  return [{
    key: `held-tokens:${ids.join(',')}`,
    title: 'Token AIRA ditahan',
    message: `${ids.length} token AIRA ditahan sesudah pemulihan backup lama, karena batasnya tidak ada di backup itu. Semua panggilannya ditolak sampai super-admin mengonfirmasinya di Pengaturan > AIRA (MCP).`,
  }];
}

function surgeAlert({ today: count, average, high }: Surge, day: string, isToday: boolean): Alert[] {
  if (!high) return [];
  const usual = (average ?? 0).toLocaleString('id-ID', { maximumFractionDigits: 1 });
  return [{
    key: `surge:${day}`,
    title: 'Posting langsung AIRA melonjak',
    message: isToday
      ? `Agen sudah memposting langsung ${count} kali hari ini; biasanya ${usual} per hari. Tidak ada yang dihentikan. Periksa riwayat panggilan bila ini tidak Anda duga.`
      : `Agen memposting langsung ${count} kali pada ${dayText(day, true)}; biasanya ${usual} per hari. Tidak ada yang dihentikan. Periksa riwayat panggilan bila ini tidak Anda duga.`,
    link: `/settings?tab=agentic&posted=true&startDate=${day}&endDate=${day}`,
  }];
}

/** Names and last days of the tokens. Each of the three wordings has its own dictionary entry: words inside the list itself are not translated. */
function tokenText(tokens: { name: string; day: string }[]): string {
  if (tokens.length === 1) return `Token "${tokens[0].name}" berlaku sampai ${dayText(tokens[0].day, true)}`;
  const shown = tokens.slice(0, MAX_NAMES).map((t) => `"${t.name}" (${dayText(t.day, true)})`).join('; ');
  return `Token ini hampir habis: ${shown}${tokens.length > MAX_NAMES ? `; dan ${tokens.length - MAX_NAMES} token lainnya` : ''}`;
}

/**
 * One alert for all tokens not told yet with this last day, at most once a business day: anyone with
 * rbac.manage makes, names and extends tokens, so they decide neither how often the bot writes to
 * super-admins nor what it says on Telegram.
 */
async function tokenAlert(now: Date): Promise<Alert[]> {
  const expiring = (await expiringTokens(now)).map(({ id, name, expiresAt }) => ({ name, day: businessDayOf(expiresAt), tag: `${id}:${businessDayOf(expiresAt)}` }));
  if (!expiring.length) return [];
  const earlier = await prisma.notification.findMany({
    where: { type: AIRA_MONITOR_TYPE, createdAt: { gt: new Date(now.getTime() - REPEAT_DAYS * DAY_MS) }, metadata: { path: ['key'], string_starts_with: TOKENS_KEY } },
    distinct: ['metadata'],
    select: { metadata: true },
  });
  const told = new Set(earlier.flatMap((n) => (n.metadata as { tokens?: string[] } | null)?.tokens ?? []));
  const fresh = expiring.filter((t) => !told.has(t.tag));
  if (!fresh.length) return [];
  const advice = 'Sesudah itu semua panggilannya ditolak. Buat token baru di Pengaturan > AIRA (MCP), pasang di engine AIRA, lalu cabut yang lama.';
  const title = `${fresh.length > 1 ? `${fresh.length} token` : 'Token'} AIRA hampir habis`;
  return [{
    key: `${TOKENS_KEY}${businessToday(now)}`,
    title,
    message: `${tokenText(fresh)}. ${advice}`,
    telegramMessage: `${fresh.length} token AIRA habis dalam ${TOKEN_NOTICE_DAYS} hari, yang pertama pada ${dayText(fresh[0].day, true)}. ${advice}`,
    tokens: fresh.map((t) => t.tag),
  }];
}

/** Tells the super-admins what is new since the last run; returns how many alerts went out. The scheduler holds a lock around it. */
export async function runAiraMonitor(now: Date = new Date()): Promise<number> {
  const today = businessToday(now);
  const yesterday = addDays(today, -1);
  const alerts: Alert[] = [
    ...registryAlert(registryState()),
    ...heldTokensAlert(),
    ...(await tokenAlert(now)),
    // Yesterday too: no run saw what was posted between the last one and midnight.
    ...surgeAlert(await surgeOf(yesterday, now), yesterday, false),
    ...surgeAlert(await surgeOf(today, now), today, true),
  ];
  if (!alerts.length) return 0;
  const userIds = await activeSuperAdminIds();
  let sent = 0;
  for (const { key, title, message, link = '/settings?tab=agentic', telegramMessage, tokens } of alerts) {
    const told = await prisma.notification.findFirst({
      where: { type: AIRA_MONITOR_TYPE, createdAt: { gt: new Date(now.getTime() - REPEAT_DAYS * DAY_MS) }, metadata: { path: ['key'], equals: key } },
      select: { id: true },
    });
    if (told) continue;
    const metadata = { key, link, ...(tokens ? { tokens } : {}) };
    if ((await notifyUsers(prisma, { userIds, type: AIRA_MONITOR_TYPE, title, message, metadata }, { telegramMessage })) > 0) sent += 1;
  }
  return sent;
}
