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
import { dayText } from './airaControlText';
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

/** Direct postings today against the average day before; `average` null = too little history. */
export interface Surge { today: number; average: number | null; high: boolean }

export interface AiraMonitor {
  registry: RegistryState;
  pending: { count: number; oldest: { id: string; createdAt: Date } | null };
  needsCheck: number;
  uncertain: number;
  pdfAvailable: boolean;
  expiringTokens: { id: string; name: string; expiresAt: Date }[];
  surge: Surge;
}

async function surgeOf(now: Date): Promise<Surge> {
  const today = businessToday(now);
  const direct = (createdAt: Prisma.DateTimeFilter) => prisma.mcpCallLog.count({ where: { AND: [POSTED, { decision: 'allowed', createdAt }] } });
  const count = await direct({ gte: startOfBusinessDay(today), lte: now });
  const first = (await prisma.mcpCallLog.aggregate({ _min: { createdAt: true } }))._min.createdAt;
  const days = first ? Math.min(SURGE_DAYS, daysBetween(businessDayOf(first), today)) : 0;
  if (days < SURGE_MIN_DAYS) return { today: count, average: null, high: false };
  const average = (await direct({ gte: startOfBusinessDay(addDays(today, -days)), lt: startOfBusinessDay(today) })) / days;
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
  const waiting: Prisma.ApprovalRequestWhereInput = { status: 'Pending', OR: [{ via: 'mcp' }, { documentType: { startsWith: AI_TOOL_DOC_PREFIX } }] };
  const [count, oldest, needsCheck, uncertain] = await Promise.all([
    prisma.approvalRequest.count({ where: waiting }),
    prisma.approvalRequest.findFirst({ where: waiting, orderBy: { createdAt: 'asc' }, select: { id: true, createdAt: true } }),
    prisma.approvalRequest.count({ where: { documentType: { startsWith: AI_TOOL_DOC_PREFIX }, status: AI_TOOL_NEEDS_CHECK } }),
    prisma.mcpCallLog.count({ where: { risk: { not: 'read' }, ...openCallsWhere(now) } }),
  ]);
  return {
    registry: registryState(),
    pending: { count, oldest },
    needsCheck,
    uncertain,
    pdfAvailable: existsSync(pdfBundlePath()),
    expiringTokens: await expiringTokens(now),
    surge: await surgeOf(now),
  };
}

/** `key` names the state: one notification each. */
interface Alert { key: string; title: string; message: string; link?: string }

function registryAlert({ loaded, skipped }: RegistryState): Alert[] {
  if (loaded === 0) {
    return [{ key: 'registry:empty', title: 'AIRA tidak bisa bekerja', message: 'Daftar tool AIRA kosong atau tidak terbaca di server, jadi agen tidak bisa menjalankan apa pun. Periksa pemasangan versi terakhir.' }];
  }
  if (!skipped.length) return [];
  const names = [...skipped].sort();
  return [{
    key: `registry:skipped:${names.join(',')}`,
    title: `${names.length} tool AIRA tidak dimuat`,
    message: `Tool ini salah di daftar server dan tidak bisa dipakai agen: ${names.slice(0, MAX_NAMES).join(', ')}${names.length > MAX_NAMES ? `, dan ${names.length - MAX_NAMES} lainnya` : ''}. Tool lain tetap jalan.`,
  }];
}

function surgeAlert({ today, average, high }: Surge, day: string): Alert[] {
  if (!high) return [];
  const usual = (average ?? 0).toLocaleString('id-ID', { maximumFractionDigits: 1 });
  return [{
    key: `surge:${day}`,
    title: 'Posting langsung AIRA melonjak',
    message: `Agen sudah memposting langsung ${today} kali hari ini; biasanya ${usual} per hari. Tidak ada yang dihentikan. Periksa riwayat panggilan bila ini tidak Anda duga.`,
    link: `/settings?tab=agentic&posted=true&startDate=${day}&endDate=${day}`,
  }];
}

/** Tells the super-admins what is new since the last run; returns how many alerts went out. The scheduler holds a lock around it. */
export async function runAiraMonitor(now: Date = new Date()): Promise<number> {
  const alerts: Alert[] = [
    ...registryAlert(registryState()),
    ...(await expiringTokens(now)).map((t) => ({
      key: `token:${t.id}:${t.expiresAt.toISOString()}`,
      title: 'Token AIRA hampir habis',
      message: `Token "${t.name}" berlaku sampai ${dayText(businessDayOf(t.expiresAt), true)}. Sesudah itu semua panggilannya ditolak. Buat token baru di Pengaturan > AIRA (MCP), pasang di engine AIRA, lalu cabut yang lama.`,
    })),
    ...surgeAlert(await surgeOf(now), businessToday(now)),
  ];
  if (!alerts.length) return 0;
  const userIds = await activeSuperAdminIds();
  let sent = 0;
  for (const { key, title, message, link = '/settings?tab=agentic' } of alerts) {
    const told = await prisma.notification.findFirst({
      where: { type: AIRA_MONITOR_TYPE, createdAt: { gt: new Date(now.getTime() - REPEAT_DAYS * DAY_MS) }, metadata: { path: ['key'], equals: key } },
      select: { id: true },
    });
    if (!told && (await notifyUsers(prisma, { userIds, type: AIRA_MONITOR_TYPE, title, message, metadata: { key, link } })) > 0) sent += 1;
  }
  return sent;
}
