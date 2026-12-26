/**
 * Calibration status of an equipment asset (14.10): the newest calibration by date decides. A log
 * counts from its own day on, so one dated after today does not count yet; a later date typed in Data
 * Peralatan replaces it, up to today. The dates are copied
 * to ga_equipment_data on every write, and read again through currentCalibration, because rows
 * written before this rule may hold an older certificate.
 */
import type { GaCalibrationLog, GaCalibrationResult, Prisma } from '@prisma/client';
import { businessToday } from '../utils/businessDate';

interface StoredCalibration {
  lastCalibratedAt: Date | null;
  nextCalibrationDue: Date | null;
}

type NewestLog = Pick<GaCalibrationLog, 'tanggal' | 'validUntil' | 'hasil'> | null;

export interface CurrentCalibration extends StoredCalibration {
  /** Null when the date was typed by hand, without a log. */
  result: GaCalibrationResult | null;
}

const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** Calibration dates are stored as UTC midnight of their day. */
function startOfNextDay(day: string): Date {
  const next = new Date(`${day}T00:00:00.000Z`);
  return new Date(next.getTime() + 86_400_000);
}

const NO_DATES: StoredCalibration = { lastCalibratedAt: null, nextCalibrationDue: null };

export function newestCalibration(db: Pick<Prisma.TransactionClient, 'gaCalibrationLog'>, assetId: string): Promise<NewestLog> {
  return db.gaCalibrationLog.findFirst({
    where: { assetId, tanggal: { lt: startOfNextDay(businessToday()) } },
    orderBy: [{ tanggal: 'desc' }, { createdAt: 'desc' }],
    select: { tanggal: true, validUntil: true, hasil: true },
  });
}

/** Failed equipment has no next due date: it needs a new calibration now, whatever the certificate says. */
export function currentCalibration(row: StoredCalibration | null, newest: NewestLog): CurrentCalibration {
  const afterToday = !!row?.lastCalibratedAt && dayOf(row.lastCalibratedAt) > businessToday();
  const stored = afterToday ? NO_DATES : row;
  const typedLater = !!newest && !!stored?.lastCalibratedAt && dayOf(stored.lastCalibratedAt) > dayOf(newest.tanggal);
  if (!newest || typedLater) {
    return { lastCalibratedAt: stored?.lastCalibratedAt ?? null, nextCalibrationDue: stored?.nextCalibrationDue ?? null, result: null };
  }
  return { lastCalibratedAt: newest.tanggal, nextCalibrationDue: newest.hasil === 'FAIL' ? null : newest.validUntil, result: newest.hasil };
}

/** What ga_equipment_data stores of it. */
export function calibrationDates(stored: StoredCalibration | null, newest: NewestLog): StoredCalibration {
  const { lastCalibratedAt, nextCalibrationDue } = currentCalibration(stored, newest);
  return { lastCalibratedAt, nextCalibrationDue };
}

/** The dates to store after a log is deleted: those of the log before it, unless they were typed by hand. */
export function calibrationAfterDelete(stored: StoredCalibration, deletedOn: Date, newest: NewestLog): StoredCalibration {
  const cameFromDeleted = !!stored.lastCalibratedAt && dayOf(stored.lastCalibratedAt) === dayOf(deletedOn);
  return calibrationDates(cameFromDeleted ? null : stored, newest);
}
