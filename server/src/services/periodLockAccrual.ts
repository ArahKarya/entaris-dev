// The month-end accrual as a step of the period lock (plan section 1.4 rule 9). It is posted before the lock's
// transaction, which then only reads: accruing inside it would hold the period row while waiting for a note
// whose edit waits for that row.
import type { Prisma, PrismaClient } from '@prisma/client';
import { startOfBusinessDay } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';
import { fiscalYearOn } from '../utils/periodGuard';
import { accrualScope, endedMonths, monthEnd } from './accrual/accrualMonths';
import { checkMonthAccrual, previewMonthAccrual, runMonthAccrual, type AccrualRefusal, type MonthAccrualState } from './revenueAccrual';

type Tx = Prisma.TransactionClient;

/** The most notes an answer lists; the number of all of them goes with it. */
const REFUSAL_LIMIT = 200;

/** A month that cannot be locked yet, with every note that stands in the way; `code` is the first reason. */
export class AccrualRefusedError extends BusinessError {
  readonly refusals: AccrualRefusal[];
  readonly count: number;
  constructor(refusals: readonly AccrualRefusal[]) {
    const [first, ...others] = refusals;
    super(
      others.length === 0 ? `Periode belum bisa dikunci. ${first.message}` : `Periode belum bisa dikunci. ${first.message} Masih ada ${others.length} lagi.`,
      first.code,
    );
    this.refusals = refusals.slice(0, REFUSAL_LIMIT);
    this.count = refusals.length;
  }
}

/** A note without cost holds up every month after it: named once. */
const unique = (refusals: readonly AccrualRefusal[]): AccrualRefusal[] =>
  [...new Map(refusals.map((r) => [`${r.code}:${r.deliveryOrderId ?? r.message}`, r])).values()];

/** The accrued months whose last day the lock passes when it moves from `previous` to `next`, oldest first; none in a closed year. */
async function monthsPassed(tx: Tx, previous: string | null, next: string): Promise<string[]> {
  const scope = await accrualScope(tx);
  if (!scope) return [];
  const months = endedMonths(scope, previous ?? `${scope.firstMonth}-01`, next).filter((m) => previous === null || monthEnd(m) > previous);
  const open: string[] = [];
  for (const month of months) {
    const year = await fiscalYearOn(tx, startOfBusinessDay(monthEnd(month)));
    if (year && !year.isClosed) open.push(month);
  }
  return open;
}

/** The lock date without a row lock: the lock's own transaction reads it again. */
async function currentLock(db: Tx): Promise<string | null> {
  const row = await db.periodLock.findUnique({ where: { id: 1 }, select: { lockDate: true } });
  return row?.lockDate?.toISOString().slice(0, 10) ?? null;
}

/** Accrues every month the new lock date passes; refused with the full list when a note cannot be accrued. */
export async function accrueForLock(prisma: PrismaClient, { lockDate, userId }: { lockDate: string; userId: string }): Promise<void> {
  const refused: AccrualRefusal[] = [];
  for (const month of await monthsPassed(prisma, await currentLock(prisma), lockDate)) {
    refused.push(...(await runMonthAccrual(prisma, month, { actorId: userId, byPerson: true })).refused);
  }
  if (refused.length > 0) throw new AccrualRefusedError(unique(refused));
}

/** Inside the lock's transaction, under the period row: refuses when a month it passes is not accrued as of now. */
export async function assertMonthsAccrued(tx: Tx, previous: string | null, next: string): Promise<void> {
  const refused: AccrualRefusal[] = [];
  for (const month of await monthsPassed(tx, previous, next)) refused.push(...(await checkMonthAccrual(tx, month)));
  if (refused.length > 0) throw new AccrualRefusedError(unique(refused));
}

export interface LockPreview {
  /** False while the accrual is off: a lock then accrues nothing. */
  enabled: boolean;
  months: MonthAccrualState[];
}

/** What moving the lock to `lockDate` would accrue, and what would refuse it. */
export async function previewLock(prisma: PrismaClient, lockDate: string): Promise<LockPreview> {
  if (!(await accrualScope(prisma))) return { enabled: false, months: [] };
  const states: MonthAccrualState[] = [];
  for (const month of await monthsPassed(prisma, await currentLock(prisma), lockDate)) {
    const state = await previewMonthAccrual(prisma, month);
    if (state) states.push(state);
  }
  return { enabled: true, months: states };
}
