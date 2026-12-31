// PPN of deliveries without an Invoice that the month end has not booked yet (C1: it is due at the delivery). The
// report counts what the ledger holds, so a month that is not over is only complete with this figure beside it.
import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { addDays, businessToday, monthKeys, startOfBusinessDay } from '../../utils/businessDate';
import { fiscalYearOn } from '../../utils/periodGuard';
import { accrualScope, monthEnd, monthOf } from '../accrual/accrualMonths';
import { planNotes, type NoteAccrual } from '../accrual/accrualPlan';

type Tx = Prisma.TransactionClient;

export interface PendingDeliveryVat {
  month: string;
  /** Surat Jalan whose PPN is still to be booked or corrected. */
  notes: number;
  vat: Decimal;
  /** Surat Jalan without a price or a PPN answer: their PPN is not known. */
  unknown: number;
}

const ZERO = new Decimal(0);

const openVat = ({ expected, active }: NoteAccrual): Decimal =>
  expected.reduce((sum, l) => sum.plus(l.vat), ZERO).minus(active.reduce((sum, pair) => pair.lines.reduce((s, l) => s.plus(l.vatAmount.toString()), sum), ZERO));

/** Whether the month end can still be booked. Reads without a lock: a report must not wait for a posting. */
async function monthIsOpen(tx: Tx, month: string): Promise<boolean> {
  const lock = await tx.periodLock.findUnique({ where: { id: 1 }, select: { lockDate: true } });
  if (lock?.lockDate && lock.lockDate.toISOString().slice(0, 10) >= monthEnd(month)) return false;
  const year = await fiscalYearOn(tx, startOfBusinessDay(monthEnd(month)));
  return year !== null && !year.isClosed;
}

/** The running month, and the one before it while its accrual is still to be posted; locked months are final. */
export async function pendingDeliveryVat(tx: Tx, { startDay, endDay }: { startDay: string; endDay: string }): Promise<PendingDeliveryVat[]> {
  const scope = await accrualScope(tx);
  if (!scope) return [];
  const running = monthOf(businessToday());
  const months = [monthOf(addDays(`${running}-01`, -1)), running]
    .filter((m) => m >= scope.firstMonth && monthKeys(startDay, endDay).includes(m));
  const pending: PendingDeliveryVat[] = [];
  for (const month of months) {
    if (!(await monthIsOpen(tx, month))) continue;
    const notes = await planNotes(tx, scope, month);
    const open = notes.filter((n) => !n.problem).map(openVat).filter((vat) => !vat.isZero());
    const unknown = notes.filter((n) => n.problem).length;
    if (open.length > 0 || unknown > 0) pending.push({ month, notes: open.length, vat: open.reduce((sum, v) => sum.plus(v), ZERO), unknown });
  }
  return pending;
}
