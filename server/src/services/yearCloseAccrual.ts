// The accrual of a reopened year as a step of its close. The daily job never posts into such a year, and the
// document that brought a note into the correction window may have come before its price or VAT answer, so the
// close posts the pairs that are missing. Like the month lock it does so before its own transaction, which then
// only reads (periodLockAccrual.ts). A pair posted before the reopening stays as it is (plan section 1.4 rule 7).
import type { Prisma, PrismaClient } from '@prisma/client';
import { BusinessError } from '../utils/errors';
import { reopenWindowOf } from '../utils/periodGuard';
import { accrualScope, dayIsOpen, endedMonths, monthEnd } from './accrual/accrualMonths';
import { notesWithPair } from './accrual/accrualPlan';
import { checkMonthAccrual, runMonthAccrual } from './revenueAccrual';

type Tx = Prisma.TransactionClient;

/** The accrued months whose last day the reopened year takes; none for a year that was not reopened for corrections. */
async function windowMonths(tx: Tx, fiscalYearId: string): Promise<string[]> {
  const [scope, year] = [await accrualScope(tx), await tx.fiscalYear.findUnique({ where: { id: fiscalYearId } })];
  if (!scope || !year || year.isClosed) return [];
  const { from, until } = reopenWindowOf(year);
  if (from === null || until === null) return [];
  const open: string[] = [];
  for (const month of endedMonths(scope, from, until)) if (await dayIsOpen(tx, monthEnd(month), true)) open.push(month);
  return open;
}

/** Posts what is missing. A note without cost, price or VAT answer is left to the closing checks, which name it. */
export async function accrueForYearClose(prisma: PrismaClient, { fiscalYearId, userId }: { fiscalYearId: string; userId: string }): Promise<void> {
  for (const month of await prisma.$transaction((tx) => windowMonths(tx, fiscalYearId))) {
    await runMonthAccrual(prisma, month, { actorId: userId, byPerson: true, missingOnly: true });
  }
}

/** Inside the close, under the year row: refuses when a pair is missing that accrueForYearClose could have posted. */
export async function assertYearAccrued(tx: Tx, fiscalYearId: string): Promise<void> {
  for (const month of await windowMonths(tx, fiscalYearId)) {
    const accrued = await notesWithPair(tx, month);
    const missing = (await checkMonthAccrual(tx, month)).find((r) => r.code === 'ACCRUAL_STALE' && !accrued.has(r.deliveryOrderId!));
    if (missing) throw new BusinessError(missing.message, missing.code);
  }
}
