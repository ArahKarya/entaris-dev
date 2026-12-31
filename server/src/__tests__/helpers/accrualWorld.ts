/**
 * World of the month-end accrual tests (step 12, lane L6): the delivery cost world with its own accounts for
 * AR, revenue, output VAT and Piutang Belum Ditagih, a PKP company of 11% and the accrual on from November.
 * The clock is set by the test, because only months that are over are accrued.
 */
import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { businessDay } from '../../utils/periodGuard';
import { setNotePricesInTx } from '../../services/deliveryPrices';
import { systemAccounts } from '../../services/systemAccounts';
import { inCostWorld, type CostWorld } from './deliveryCostWorld';
import type { Tx } from './routeHarness';
import { deliver, glBalance, receiveStock } from './salesFlowFixture';

export interface AccrualWorld extends CostWorld {
  ar: string;
  sales: string;
  unbilled: string;
}

type RootType = 'ASSET' | 'REVENUE';

export async function mapOwn(tx: Tx, role: string, rootType: RootType): Promise<string> {
  const account = await tx.account.create({ data: { name: `IT ${role}`, accountNumber: `IT-${role}-${randomUUID().slice(0, 8)}`, accountType: rootType, rootType } });
  await tx.systemAccountMapping.deleteMany({ where: { role } });
  await tx.systemAccountMapping.create({ data: { role, accountId: account.id } });
  systemAccounts.invalidateCache();
  return account.id;
}

/** Only Date is replaced: timers and the database driver run as always. */
export const setToday = (day: string): void => { vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T10:00:00.000+07:00`) }); };

/** Runs `fn` on `day` of a world with 1.000 kg at 60.000 on hand and always puts the clock back. */
export async function inAccrualWorld(
  prisma: PrismaClient, state: { tx: Tx | null }, year: number, fn: (tx: Tx, w: AccrualWorld) => Promise<void>,
  opts: { today?: string; from?: string; taxStatus?: 'PKP' | 'NON_PKP' | null; nextYear?: boolean } = {},
): Promise<void> {
  setToday(opts.today ?? `${year}-12-05`);
  try {
    await inCostWorld(prisma, year, async (tx, base) => {
      state.tx = tx;
      await tx.periodLock.updateMany({ data: { lockDate: null } });
      await tx.companySettings.updateMany({
        data: {
          deliveryAccrualFrom: new Date(opts.from ?? `${year}-11-01`), taxStatus: opts.taxStatus === undefined ? 'PKP' : opts.taxStatus, pkpSince: new Date('2020-01-01'), pkpUntil: null, defaultVatPct: 11,
        },
      });
      await tx.inventoryItem.update({ where: { id: base.item.id }, data: { vatStatus: 'TAXABLE' } });
      const w: AccrualWorld = {
        ...base, ar: await mapOwn(tx, 'AR', 'ASSET'), sales: await mapOwn(tx, 'SALES', 'REVENUE'), unbilled: await mapOwn(tx, 'UNBILLED_RECEIVABLE', 'ASSET'),
      };
      await receiveStock(tx, w, { warehouseId: w.warehouseA.id, qty: 1_000, avg: 60_000, day: `${year}-11-02` });
      await fn(tx, w);
    }, { nextYear: opts.nextYear ?? true });
  } finally {
    state.tx = null;
    vi.useRealTimers();
    systemAccounts.invalidateCache();
  }
}

/** A sales note of `qty` priced on the note itself; without `price` it has none. */
export async function pricedNote(tx: Tx, w: AccrualWorld, day: string, qty: number, price: number | null = 90_000) {
  const note = (await deliver(tx, w, day, [{ qty }]))!;
  if (price !== null) await setNotePricesInTx(tx, note.id, note.items.map((l) => ({ deliveryOrderItemId: l.id, price })), w.userId);
  return note;
}

/** Movement of an account in a month, debit less credit, in whole rupiah. */
export async function movement(tx: Tx, accountId: string, month: string): Promise<number> {
  const rows = await tx.accountingLedgerEntry.findMany({ where: { accountId, isCancelled: false }, select: { date: true, debit: true, credit: true } });
  return rows.filter((r) => businessDay(r.date).startsWith(month)).reduce((sum, r) => sum + Number(r.debit) - Number(r.credit), 0);
}

/** Revenue, output VAT and COGS of a month as the reports show them, and the balance of 1.2.6 at its end. */
export async function monthFigures(tx: Tx, w: AccrualWorld, month: string) {
  const upTo = await tx.accountingLedgerEntry.findMany({ where: { accountId: w.unbilled, isCancelled: false }, select: { date: true, debit: true, credit: true } });
  return {
    // 0 - x, so an empty month is 0 and not -0.
    revenue: 0 - (await movement(tx, w.sales, month)), vat: 0 - (await movement(tx, w.taxOutput, month)), cogs: await movement(tx, w.accounts.cogs.id, month),
    unbilled: upTo.filter((r) => businessDay(r.date).slice(0, 7) <= month).reduce((sum, r) => sum + Number(r.debit) - Number(r.credit), 0),
  };
}

export const pairsOf = (tx: Tx, deliveryOrderId: string) => tx.deliveryAccrual.findMany({
  where: { deliveryOrderId }, orderBy: [{ month: 'asc' }, { seq: 'asc' }],
  select: { month: true, seq: true, status: true, net: true, vat: true, accrualJournal: true, reversalJournal: true, lines: true },
});

/** Active pairs, short: month, number, net, VAT. */
export const activePairs = async (tx: Tx, deliveryOrderId: string) => (await pairsOf(tx, deliveryOrderId))
  .filter((p) => p.status === 'Active').map((p) => `${p.month.toISOString().slice(0, 7)} #${p.seq} ${Number(p.net)} ${Number(p.vat)}`);

export async function expectNothingUnbilled(tx: Tx, w: AccrualWorld): Promise<void> {
  expect((await glBalance(tx, w.unbilled)).toFixed(2)).toBe('0.00');
}
