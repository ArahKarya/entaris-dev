// Notices of recurring runs (services/recurringExecute.ts) to Admin and Accountant: a run that did
// not post, and journals that posted on another day than their due day. Both are written after the
// run's own transaction and never throw.

import type { PostedJournal } from './ledger/postJournal';
import type { PostingDay } from './ledger/postingDay';
import { PERIOD_CLOSED } from '../utils/periodGuard';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { BusinessError } from '../utils/errors';
import { businessToday } from '../utils/businessDate';
import { RECURRING_BACKLOG } from '../utils/recurringRules';
import { notifyUsers } from './notificationService';
import { PEOPLE_ONLY } from './serviceAccount';

/** Notification types (client labels: shell notifications.types). */
export const RECURRING_FAILED_NOTIFICATION = 'recurring_failed';
export const RECURRING_MOVED_NOTIFICATION = 'recurring_moved';

/** One due day that got its journal. */
export interface PostedDueDay {
  dueDay: string;
  /** The day the journal is dated on, and why it is not the due day when it moved. */
  posting: PostingDay;
  journal: PostedJournal['journal'];
}

async function financeUserIds(): Promise<string[]> {
  const users = await prisma.user.findMany({
    where: { ...PEOPLE_ONLY, isActive: true, role: { in: ['Admin', 'Accountant'] } },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

/**
 * Stores the reason on the template and notifies Admin and Accountant, at most once per template
 * per business day. Never throws: the run already failed, and its caller reports that.
 */
export async function recordTemplateFailure(templateId: string, message: string, now: Date, error: unknown): Promise<void> {
  if (error instanceof BusinessError) logger.warn({ templateId, code: error.code, message }, 'Recurring template not posted');
  else logger.error({ err: error, templateId }, 'Recurring template execution failed');
  try {
    const template = await prisma.recurringTemplate.update({
      where: { id: templateId },
      data: { lastError: message, lastErrorAt: now },
      select: { id: true, name: true },
    });
    const today = businessToday(now);
    // Keyed on the run's business day in the metadata, not on createdAt, so the day is the run's own.
    const already = await prisma.notification.count({
      where: {
        type: RECURRING_FAILED_NOTIFICATION,
        AND: [{ metadata: { path: ['templateId'], equals: template.id } }, { metadata: { path: ['day'], equals: today } }],
      },
    });
    if (already > 0) return;
    const backlog = error instanceof BusinessError && error.code === RECURRING_BACKLOG;
    await notifyUsers(prisma, {
      userIds: await financeUserIds(),
      type: RECURRING_FAILED_NOTIFICATION,
      title: 'Transaksi Berulang Gagal',
      message: backlog
        ? `Template "${template.name}" menunggu konfirmasi: ${message}`
        : `Template "${template.name}" tidak diposting: ${message} Jadwalnya tidak maju sampai template diperbaiki.`,
      metadata: { templateId: template.id, day: today, link: '/recurring' },
    });
  } catch (err) {
    // A template that no longer exists (or a failing write) leaves nothing to record.
    logger.error({ err, templateId }, 'Recording a recurring template failure failed');
  }
}

const REOPENED_ADVICE = 'bila jurnalnya harus masuk tahun itu, batalkan jurnalnya, lalu catat jurnal manual bertanggal di masa koreksinya.';
const OPEN_ADVICE = 'bila jurnalnya harus masuk tahun itu, batalkan jurnalnya, mundurkan kunci periode, lalu jalankan ulang jatuh temponya.';

/**
 * The way back for journals that left a year still open or reopened for corrections. A run never posts in a
 * reopened year, whatever the lock, so there the journal is recorded by hand; one run may move journals of both.
 */
function withAdvice(message: string, otherYear: readonly PostedDueDay[]): string {
  const reopened = otherYear.filter((p) => p.posting.reason === PERIOD_CLOSED);
  const open = otherYear.filter((p) => p.posting.reason !== PERIOD_CLOSED);
  if (reopened.length > 0 && open.length > 0) {
    const entries = (list: readonly PostedDueDay[]) => list.map((p) => p.journal.entryNumber).join(', ');
    return `${message} Jurnal ${entries(reopened)} berasal dari tahun buku yang sedang dibuka kembali untuk koreksi, tempat transaksi berulang tidak pernah masuk: ${REOPENED_ADVICE} Jurnal ${entries(open)} berasal dari tahun buku yang masih terbuka: ${OPEN_ADVICE}`;
  }
  if (reopened.length > 0) {
    return `${message} Tahun buku asalnya sedang dibuka kembali untuk koreksi, tetapi transaksi berulang tidak pernah masuk ke sana: ${REOPENED_ADVICE}`;
  }
  return open.length > 0 ? `${message} Tahun buku asalnya masih terbuka: ${OPEN_ADVICE}` : message;
}

/**
 * One notice per run for the journals dated on the first day of the open period because their due
 * day is locked or closed (open question #10). When the due day's own year is still open, or reopened for
 * corrections, the notice says how to put the journal back in that year (withAdvice).
 */
export async function notifyMovedJournals(templateId: string, posted: readonly PostedDueDay[]): Promise<void> {
  const moved = posted.filter((p) => p.posting.moved);
  if (moved.length === 0) return;
  try {
    const template = await prisma.recurringTemplate.findUniqueOrThrow({ where: { id: templateId }, select: { name: true } });
    const list = moved.map((p) => `${p.dueDay} -> ${p.posting.day} (${p.journal.entryNumber})`).join(', ');
    const message = `Template "${template.name}": ${moved.length} jurnal diposting di hari pertama periode terbuka karena periode jatuh temponya sudah dikunci atau ditutup: ${list}.`;
    await notifyUsers(prisma, {
      userIds: await financeUserIds(),
      type: RECURRING_MOVED_NOTIFICATION,
      title: 'Jurnal Berulang Pindah Tanggal',
      message: withAdvice(message, moved.filter((p) => p.posting.crossesOpenYear)),
      metadata: { templateId, link: '/recurring' },
    });
  } catch (err) {
    logger.error({ err, templateId }, 'Notifying moved recurring journals failed');
  }
}
