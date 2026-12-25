import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { recalculateAccountBalances } from '../../utils/accountBalance';
import { OPENING_ONLY_SIDES_SET_SQL } from '../ledger/partySides';
import { DATA_TABLES, DEMO_MASTER_TABLES } from './tables';

export interface WipeResult {
  dataTables: number;
  masters: Record<string, number>;
  auditRows: number;
  notifications: number;
}

/**
 * Delete demo data in exclusive mode: empty every data table, delete the masters the demo created,
 * drop the demo's audit and notification rows, then reset the balances that were derived from the
 * transactions and clear the cut-over date. Settings, users, chart of accounts, pre-existing masters
 * and CRM activities logged before the demo started are kept.
 */
export async function wipeDemoData(): Promise<WipeResult> {
  return prisma.$transaction(
    async (tx) => {
      const batches = await tx.demoDataBatch.findMany({ select: { id: true, startedAt: true } });
      const since = batches.reduce<Date | null>((min, b) => (min && min < b.startedAt ? min : b.startedAt), null);

      // Older versions let a demo start beside existing CRM activities. Those are real data on the
      // user's own Customers, so they are put back after the TRUNCATE. A follow-up completed since the
      // demo started is open again: logging an activity completes the due ones (createActivityInTx),
      // and that activity is deleted here. One completed by hand reopens too; the row cannot tell.
      const activitiesBeforeDemo = await tx.crmActivity.findMany({ where: since ? { createdAt: { lt: since } } : {} });

      // No CASCADE: if a table outside DATA_TABLES references one of them, Postgres refuses instead of
      // silently emptying a kept table.
      await tx.$executeRawUnsafe(`TRUNCATE TABLE ${DATA_TABLES.map((t) => `"${t}"`).join(', ')}`);
      if (activitiesBeforeDemo.length) {
        // Every Inquiry is gone: clear the link, as deleting one Inquiry does (ON DELETE SET NULL).
        await tx.crmActivity.createMany({
          data: activitiesBeforeDemo.map((a) => ({
            ...a,
            inquiryId: null,
            followUpDoneAt: since && a.followUpDoneAt && a.followUpDoneAt >= since ? null : a.followUpDoneAt,
          })),
        });
      }

      const masters: Record<string, number> = {};
      for (const table of DEMO_MASTER_TABLES) {
        const ids = (await tx.demoDataRecord.findMany({ where: { model: table }, select: { recordId: true } })).map((r) => r.recordId);
        if (ids.length === 0) continue;
        masters[table] = await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE id = ANY($1::text[])`, ids);
      }
      const fiscalYearIds = (await tx.demoDataRecord.findMany({ where: { model: 'fiscal_years' }, select: { recordId: true } })).map((r) => r.recordId);
      if (fiscalYearIds.length) masters.fiscal_years = (await tx.fiscalYear.deleteMany({ where: { id: { in: fiscalYearIds } } })).count;

      // audit_trail is append-only; its trigger lets DELETE through only for via = 'demo' rows (E7-R11).
      const auditRows = (await tx.auditLog.deleteMany({ where: { via: 'demo' } })).count;
      const notifications = since ? (await tx.notification.deleteMany({ where: { createdAt: { gte: since } } })).count : 0;

      await resetDerivedBalances(tx);
      await tx.demoDataBatch.deleteMany({});

      return { dataTables: DATA_TABLES.length, masters, auditRows, notifications };
    },
    { timeout: 120_000 },
  );
}

/**
 * With every transaction gone, derived balances return to their opening values and the cut-over
 * date is cleared. Exported for the cut-over integration test (the TRUNCATE above needs a database
 * without business data).
 */
export async function resetDerivedBalances(tx: Prisma.TransactionClient): Promise<void> {
  await recalculateAccountBalances(tx);
  await tx.$executeRawUnsafe(
    `UPDATE "parties" SET ${OPENING_ONLY_SIDES_SET_SQL}, "deposit_balance" = 0, "customer_deposit_balance" = 0`,
  );
  // Stock, book value and average together (value ledger, E3-R6): the movements are gone.
  await tx.$executeRawUnsafe('UPDATE "inventory_items" SET "current_stock" = 0, "stock_value" = 0, "average_cost" = 0');
  // The demo's opening balances are gone with its journals, so the cut-over date they fixed goes too
  // (E2-R11); company_settings itself is kept (KEEP_TABLES).
  await tx.$executeRawUnsafe('UPDATE "company_settings" SET "cutover_date" = NULL');
}
