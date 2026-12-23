// Journals cancelled after their fiscal year had been closed: the core of
// scripts/repair/e1-closed-period-audit.ts, also read by the closed-year-changes section of the audit
// of old ledger data (legacyClosedYears.ts). Read only.
//
// Only years that are closed now count: reopening a year clears its closedAt, so a cancel made
// while a year was reopened is not reported.

import type { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';

const PAGE = 500;

export interface ClosedYearCancel {
  id: string;
  entryNumber: string;
  date: Date;
  fiscalYearId: string;
  fiscalYear: string;
  closedAt: Date;
  cancelledAt: Date;
  sourceType: string | null;
  narration: string | null;
  totalDebit: string;
}

export async function findCancelsAfterClose(
  db: Pick<Prisma.TransactionClient, 'fiscalYear' | 'journalEntry'>,
): Promise<{ closedYears: number; rows: ClosedYearCancel[] }> {
  const closedYears = await db.fiscalYear.findMany({
    where: { isClosed: true, closedAt: { not: null } },
    select: { id: true, name: true, closedAt: true },
    orderBy: { startDate: 'asc' },
  });

  const rows: ClosedYearCancel[] = [];
  for (const fy of closedYears) {
    const closedAt = fy.closedAt!;
    let cursor: string | undefined;
    for (;;) {
      const page = await db.journalEntry.findMany({
        where: { fiscalYearId: fy.id, status: 'Cancelled', cancelledAt: { gt: closedAt }, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: {
          id: true, entryNumber: true, date: true, cancelledAt: true, sourceType: true, narration: true,
          items: { select: { debit: true } },
        },
        orderBy: { id: 'asc' },
        take: PAGE,
      });
      if (page.length === 0) break;
      cursor = page[page.length - 1]!.id;
      for (const { items, cancelledAt, ...j } of page) {
        const totalDebit = items.reduce((s, i) => s.plus(i.debit.toString()), new Decimal(0));
        rows.push({ ...j, cancelledAt: cancelledAt!, fiscalYearId: fy.id, fiscalYear: fy.name, closedAt, totalDebit: totalDebit.toFixed(2) });
      }
    }
  }
  return { closedYears: closedYears.length, rows };
}
