import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { validUntilFloor } from '../services/quotationValidity';

const EXPIRY_NOTIFICATION_DAYS = 3;

/**
 * Quotations stored with a negative total before PR-8.V2 fail the NOT VALID
 * `quotations_grand_total_nonneg_check` on any UPDATE other than a cancel. One
 * such row inside a bulk UPDATE would fail the whole statement on every run, so
 * the sweeper leaves them out and logs them; they stay `Sent` until the
 * accountant cancels or corrects them (MIGRATION.md).
 */
const NON_NEGATIVE_TOTAL = { grandTotal: { gte: 0 } };

async function warnNegativeQuotations(where: Prisma.QuotationWhereInput, step: string): Promise<void> {
  const skipped = await prisma.quotation.findMany({
    where: { ...where, grandTotal: { lt: 0 } },
    select: { id: true, quotationNumber: true },
  });
  if (skipped.length > 0) {
    logger.warn(
      { step, quotations: skipped.map((q) => q.quotationNumber) },
      'Quotation sweeper skipped quotations with a negative total; cancel or correct them',
    );
  }
}

/**
 * Mark `Sent` quotations whose last valid day has passed as `Expired`.
 * Atomic UPDATE so it's safe against the accept endpoint racing with the
 * sweeper — accept also re-checks the last valid day inside its own
 * transaction.
 */
export async function expireOverdueQuotations(): Promise<number> {
  const overdue: Prisma.QuotationWhereInput = { status: 'Sent', validUntil: { lt: validUntilFloor() } };
  const result = await prisma.quotation.updateMany({
    where: { ...overdue, ...NON_NEGATIVE_TOTAL },
    data: { status: 'Expired', expiredAt: new Date() },
  });
  await warnNegativeQuotations(overdue, 'expire');
  return result.count;
}

/**
 * Notify creators when a `Sent` quotation is approaching expiry. Each row
 * gets a single notification ever — guarded by `expiry_notified_at IS NULL`.
 */
export async function notifyExpiringQuotations(): Promise<number> {
  const horizon = new Date();
  horizon.setDate(horizon.getDate() + EXPIRY_NOTIFICATION_DAYS);

  const expiring: Prisma.QuotationWhereInput = {
    status: 'Sent',
    validUntil: { gte: validUntilFloor(), lte: horizon },
    expiryNotifiedAt: null,
  };
  await warnNegativeQuotations(expiring, 'notify');
  const candidates = await prisma.quotation.findMany({
    where: { ...expiring, ...NON_NEGATIVE_TOTAL },
    select: {
      id: true,
      quotationNumber: true,
      validUntil: true,
      createdBy: true,
      customer: { select: { name: true } },
    },
  });

  let created = 0;
  for (const q of candidates) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.notification.create({
          data: {
            userId: q.createdBy,
            type: 'quotation_expiring',
            title: 'Penawaran akan kedaluwarsa',
            message: `Penawaran ${q.quotationNumber} untuk ${q.customer.name} akan kedaluwarsa pada ${q.validUntil.toISOString().slice(0, 10)}.`,
            metadata: { quotationId: q.id, quotationNumber: q.quotationNumber },
          },
        });
        await tx.quotation.update({
          where: { id: q.id },
          data: { expiryNotifiedAt: new Date() },
        });
      });
      created++;
    } catch (err) {
      logger.error({ err, quotationId: q.id }, 'Failed to create expiry notification');
    }
  }
  return created;
}

export async function runQuotationSweeper(): Promise<void> {
  try {
    const [expired, notified] = await Promise.all([
      expireOverdueQuotations(),
      notifyExpiringQuotations(),
    ]);
    if (expired > 0 || notified > 0) {
      logger.info({ expired, notified }, 'Quotation sweeper run');
    }
  } catch (err) {
    logger.error({ err }, 'Quotation sweeper failed');
  }
}

/**
 * Start an interval that runs the sweeper every hour. Caller is responsible
 * for keeping a reference if it needs to clear the interval (e.g. tests).
 */
export function startQuotationSweeper(intervalMs = 60 * 60 * 1000): NodeJS.Timeout {
  void runQuotationSweeper();
  return setInterval(() => void runQuotationSweeper(), intervalMs);
}
