// The daily notice about a past fiscal year that is still open in the month of its deadline (rule 23): from
// 1 April for a calendar year, to whoever can close it.
import type { PrismaClient } from '@prisma/client';
import { businessToday } from '../utils/businessDate';
import { notifyUsers } from './notificationService';
import { PEOPLE_ONLY } from './serviceAccount';
import { pastYearsToClose } from './step12Checks/yearCorrectionChecks';

/** Notification type (client label: shell notifications.types). */
export const PAST_YEAR_OPEN_NOTIFICATION = 'past_year_open';

async function readers(prisma: PrismaClient): Promise<string[]> {
  const superAdmins = await prisma.role.findMany({ where: { isSuperAdmin: true }, select: { key: true } });
  const users = await prisma.user.findMany({
    where: { ...PEOPLE_ONLY, isActive: true, role: { in: [...superAdmins.map((r) => r.key), 'Accountant'] } }, select: { id: true },
  });
  return users.map((u) => u.id);
}

/** One notice per open past year and business day; returns how many were written. */
export async function notifyPastYearsOpen(prisma: PrismaClient): Promise<number> {
  const today = businessToday();
  let created = 0;
  for (const { id, name, deadline } of await pastYearsToClose(prisma)) {
    const told = await prisma.notification.count({
      where: { type: PAST_YEAR_OPEN_NOTIFICATION, AND: [{ metadata: { path: ['fiscalYearId'], equals: id } }, { metadata: { path: ['day'], equals: today } }] },
    });
    if (told > 0) continue;
    created += await notifyUsers(prisma, {
      userIds: await readers(prisma),
      type: PAST_YEAR_OPEN_NOTIFICATION,
      title: 'Tahun Buku Lalu Masih Terbuka',
      message: today <= deadline
        ? `Tahun buku ${name} belum ditutup. Koreksi bisa dicatat sampai ${deadline}; tutup tahun buku itu sebelum lewat.`
        : `Tahun buku ${name} belum ditutup dan batas koreksinya, ${deadline}, sudah lewat. Tutup tahun buku itu.`,
      metadata: { fiscalYearId: id, day: today, link: '/settings?tab=fiscal' },
    });
  }
  return created;
}
