// Checks of lane L3 (step 12): reopened years, corrections and the baseline.
import type { Prisma } from '@prisma/client';
import { businessDayOf, businessMonthRange, businessToday, businessYearMonth, startOfBusinessDay } from '../../utils/businessDate';
import { fiscalYearRange } from '../../utils/periodGuard';
import type { CloseCheck, CloseCheckYear } from '../fiscalYearCloseTypes';
import { lastReopenDay } from '../fiscalYearReopen';
import { UNCONFIRMED_UPGRADE } from '../repair/repairApprovalRequests';
import type { LaneChecks } from './types';

/** Repairs the upgrade did before the approval screen existed: a Super Admin still has to confirm them. */
const upgradeRepairsUnconfirmed: CloseCheck = {
  id: 'repairs-unconfirmed',
  severity: 'warn',
  async run(tx) {
    const rows = await tx.repairApproval.findMany({
      where: UNCONFIRMED_UPGRADE,
      select: { id: true, script: true, memoNumber: true, requestedAt: true },
      orderBy: [{ requestedAt: 'asc' }, { id: 'asc' }],
    });
    const items = rows.map((r) => ({
      key: r.id, kind: 'RepairApproval', label: [r.script, r.memoNumber].filter(Boolean).join(' '), date: businessDayOf(r.requestedAt),
    }));
    return { count: items.length, items };
  },
};

/** The first day of the month a deadline falls in: from then on an open past year is reported. */
function noticeFrom(deadline: string): string {
  const { year, month } = businessYearMonth(startOfBusinessDay(deadline));
  return businessMonthRange(year, month).firstDay;
}

/** Past years still open in the month of their deadline or after it, reopened or never closed. */
export async function pastYearsToClose(db: Pick<Prisma.TransactionClient, 'fiscalYear'>): Promise<{ id: string; name: string; deadline: string }[]> {
  const today = businessToday();
  const open = await db.fiscalYear.findMany({ where: { isClosed: false }, orderBy: { startDate: 'asc' } });
  return open
    .filter((fy) => fiscalYearRange(fy).endDay < today && noticeFrom(lastReopenDay(fy)) <= today)
    .map((fy) => ({ id: fy.id, name: fy.name, deadline: lastReopenDay(fy) }));
}

/** `date` is the deadline. */
const pastYearsOpen: CloseCheck = {
  id: 'past-year-open',
  severity: 'warn',
  async run(tx, year: CloseCheckYear) {
    const items = (await pastYearsToClose(tx)).filter((fy) => fy.id !== year.id)
      .map((fy) => ({ key: fy.id, kind: 'FiscalYear', label: fy.name, date: fy.deadline }));
    return { count: items.length, items };
  },
};

export const yearCorrectionChecks: LaneChecks = { yearClose: [upgradeRepairsUnconfirmed], monthEnd: [pastYearsOpen] };
