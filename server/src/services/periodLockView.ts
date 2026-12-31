// Reads the monthly period lock and its history. Apart from periodLock.ts, whose write needs the year-close
// checks, so a check may read the lock.
import type { Prisma, PrismaClient } from '@prisma/client';

type Db = Prisma.TransactionClient | PrismaClient;

const HISTORY_LIMIT = 50;

export interface PeriodLockLogView {
  id: string;
  oldDate: string | null;
  newDate: string | null;
  reason: string | null;
  createdAt: Date;
  user: { id: string; fullName: string } | null;
}

export interface PeriodLockView {
  /** YYYY-MM-DD, or null when nothing is locked. */
  lockDate: string | null;
  updatedAt: Date | null;
  updatedBy: { id: string; fullName: string } | null;
  logs: PeriodLockLogView[];
}

/** A DATE column read through Prisma (UTC midnight) as YYYY-MM-DD. */
const dayOf = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);

/** Current lock and the latest changes, newest first. */
export async function getPeriodLock(db: Db): Promise<PeriodLockView> {
  const [row, logs] = await Promise.all([
    db.periodLock.findUnique({ where: { id: 1 } }),
    db.periodLockLog.findMany({ orderBy: { createdAt: 'desc' }, take: HISTORY_LIMIT }),
  ]);
  const userIds = [...new Set([row?.updatedBy, ...logs.map((l) => l.userId)].filter((id): id is string => !!id))];
  const users = userIds.length
    ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true } })
    : [];
  const userOf = (id: string | null | undefined) => users.find((u) => u.id === id) ?? null;
  return {
    lockDate: dayOf(row?.lockDate ?? null),
    updatedAt: row?.updatedBy ? row.updatedAt : null,
    updatedBy: userOf(row?.updatedBy),
    logs: logs.map((l) => ({
      id: l.id,
      oldDate: dayOf(l.oldDate),
      newDate: dayOf(l.newDate),
      reason: l.reason,
      createdAt: l.createdAt,
      user: userOf(l.userId),
    })),
  };
}
