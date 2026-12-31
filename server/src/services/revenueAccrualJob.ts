// The daily accrual of every month that is over and still open (services/revenueAccrual.ts), oldest first.
import type { PrismaClient } from '@prisma/client';
import { logger } from '../lib/logger';
import { accrualScope, endedMonths } from './accrual/accrualMonths';
import { schedulerUserId } from './recurringRunner';
import { runMonthAccrual } from './revenueAccrual';

export interface AccrualJobResult {
  posted: number;
  refused: number;
  /** False without an active Admin to post as: nothing is posted and the month-end check warns. */
  ran: boolean;
}

export async function runRevenueAccrualJob(prisma: PrismaClient): Promise<AccrualJobResult> {
  const scope = await accrualScope(prisma);
  if (!scope) return { posted: 0, refused: 0, ran: true };
  const actorId = await schedulerUserId();
  if (!actorId) {
    logger.warn('Delivery accrual: no active Admin user to post as, nothing accrued');
    return { posted: 0, refused: 0, ran: false };
  }
  let [posted, refused] = [0, 0];
  for (const month of endedMonths(scope, `${scope.firstMonth}-01`)) {
    const result = await runMonthAccrual(prisma, month, { actorId });
    posted += result.posted;
    refused += result.refused.length;
    if (result.refused.length > 0) logger.info({ month, refused: result.refused.map((r) => `${r.code} ${r.doNumber ?? ''}`.trim()) }, 'Delivery accrual: notes left out');
  }
  return { posted, refused, ran: true };
}
