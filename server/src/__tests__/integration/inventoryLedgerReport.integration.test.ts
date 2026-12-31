/**
 * Laporan > Persediaan vs Buku Besar and its list Surat Jalan Belum Ditagih (step 12, lane L11; rule 24): the
 * columns today and at a past date, and what the list shows. Years 2655 to 2657, rolled back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { deliveryCostTransitionScript } from '../../scripts/repair/e12-delivery-cost-transition';
import { inventoryVsLedger } from '../../services/reports/inventoryVsLedger';
import { unbilledDeliveries } from '../../services/reports/unbilledDeliveries';
import { asOfBound } from '../../utils/businessDate';
import { legacyJournal } from '../helpers/repairFixture';
import { bookOn, inTransitionWorld, oldBill, oldNote, repair, type TransitionWorld } from '../helpers/transitionFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

const inWorld = (fn: (tx: Tx, w: TransitionWorld) => Promise<void>) => inTransitionWorld(prisma, state, 2656, fn);

d('Persediaan vs Buku Besar', () => {
  it('keeps the cost of notes without a journal, the lines an old Invoice left out and other differences apart, on any day', () => inWorld(async (tx, w) => {
    const columns = async (day: string) => {
      const bound = asOfBound(day);
      if (!bound.ok) throw new Error(bound.error);
      const { accounts: [row], total, asOf } = await inventoryVsLedger(tx, bound, [w.accounts.inventory.id]);
      expect([asOf, total.other, row.gl - row.bookValue]).toEqual([day, row.other, row.notJournaled + row.other]);
      return { notJournaled: row.notJournaled, leftOut: row.leftOut, other: row.other };
    };
    const waiting = await oldNote(tx, w, `${w.T}-03-10`, 10);
    const partly = await oldNote(tx, w, `${w.T}-03-11`, 10, 4);
    await oldBill(tx, w, `${w.T}-03-20`, partly.id, [partly.lines[0].id]);
    await legacyJournal(tx, bookOn(w, `${w.T}-04-01`), { day: `${w.T}-04-01`, lines: [{ accountId: w.sales.inventory, debit: 777 }, { accountId: w.accounts.receiptOffset.id, credit: 777 }] });

    expect(await columns(`${w.T}-03-09`)).toEqual({ notJournaled: 0, leftOut: 0, other: 0 });
    expect(await columns(`${w.T}-03-10`)).toEqual({ notJournaled: 10_000, leftOut: 0, other: 0 });
    // Before the Invoice, the line it left out only waited like the rest of the note.
    expect(await columns(`${w.T}-03-15`)).toEqual({ notJournaled: 24_000, leftOut: 0, other: 0 });
    expect(await columns(`${w.T}-03-31`)).toEqual({ notJournaled: 14_000, leftOut: 4000, other: 0 });
    expect(await columns(`${w.T}-04-01`)).toEqual({ notJournaled: 14_000, leftOut: 4000, other: 777 });

    await repair(tx, deliveryCostTransitionScript({ accountIds: [w.accounts.inventory.id], deliveryOrderIds: [waiting.id], accrual: false }), w.now);
    expect(await columns(`${w.T}-12-31`)).toEqual({ notJournaled: 4000, leftOut: 4000, other: 777 });
  }), 180_000);
});

d('Surat Jalan Belum Ditagih', () => {
  it('lists the open rest of each note on a day: quantity, price and its source, value, cost, age and accrual', () => inWorld(async (tx, w) => {
    const own = async (day: string) => {
      const report = await unbilledDeliveries(tx, day);
      expect(report.totals.count).toBe(report.rows.length);
      return report.rows.filter((r) => ids.includes(r.id));
    };
    const waiting = await oldNote(tx, w, `${w.T}-03-10`, 10);
    const partly = await oldNote(tx, w, `${w.T}-03-11`, 10, 4);
    const billed = await oldNote(tx, w, `${w.T}-03-12`, 5);
    const ids = [waiting.id, partly.id, billed.id];
    await tx.deliveryOrderItem.update({ where: { id: waiting.lines[0].id }, data: { price: 1500 } });
    await oldBill(tx, w, `${w.T}-03-20`, partly.id, [partly.lines[0].id]);
    await oldBill(tx, w, `${w.T}-04-02`, billed.id);
    await tx.deliveryOrder.update({ where: { id: partly.id }, data: { billingStatus: 'Partial' } });

    const customer = await tx.party.findUniqueOrThrow({ where: { id: w.customer.id }, select: { name: true } });
    const [first, second, ...none] = await own(`${w.T}-04-10`);
    expect(none).toEqual([]);
    expect(first).toMatchObject({
      id: waiting.id, doNumber: waiting.number, deliveryDay: `${w.T}-03-10`, customerName: customer.name, ageDays: 31, net: 15_000, cost: 10_000, problem: null,
      accrual: 'OFF', accruedMonth: null, lines: [{ open: 10, priceSource: 'NOTE', net: 15_000, cost: 10_000 }],
    });
    expect(second).toMatchObject({ id: partly.id, net: 0, cost: 4000, problem: 'DO_PRICE_MISSING', lines: [{ open: 4, priceSource: null }] });

    // On an earlier day the documents of later days do not count; before the delivery there is no note.
    expect((await own(`${w.T}-04-01`)).map((r) => [r.id, r.cost])).toEqual([[waiting.id, 10_000], [partly.id, 4000], [billed.id, 5000]]);
    expect((await own(`${w.T}-03-19`)).map((r) => [r.id, r.cost])).toEqual([[waiting.id, 10_000], [partly.id, 14_000], [billed.id, 5000]]);
    expect((await own(`${w.T}-03-10`)).map((r) => r.id)).toEqual([waiting.id]);

    const accrual = async (from: string) => {
      await tx.companySettings.updateMany({ where: { slug: 'default' }, data: { deliveryAccrualFrom: new Date(`${from}T00:00:00Z`) } });
      return (await own(`${w.T}-04-10`)).map((r) => r.accrual);
    };
    expect(await accrual(`${w.T}-03-01`)).toEqual(['WAITING', 'PROBLEM']);
    expect(await accrual(`${w.N}-01-01`)).toEqual(['BEFORE_START', 'BEFORE_START']);

    const lines = [{ accountId: w.sales.receivable, debit: 15_000 }, { accountId: w.sales.revenue, credit: 15_000 }];
    const [posted, reversed] = [
      await legacyJournal(tx, bookOn(w, `${w.T}-03-31`), { day: `${w.T}-03-31`, lines }),
      await legacyJournal(tx, bookOn(w, `${w.T}-04-05`), { day: `${w.T}-04-05`, lines: lines.map((l) => ({ accountId: l.accountId, debit: l.credit, credit: l.debit })) }),
    ];
    await tx.deliveryAccrual.create({
      data: { deliveryOrderId: waiting.id, month: new Date(`${w.T}-03-01T00:00:00Z`), partyId: w.customer.id, net: 15_000, accrualJournalId: posted.id, reversalJournalId: reversed.id },
    });
    const status = async (day: string) => (await own(day)).slice(0, 1).map((r) => `${r.accrual} ${r.accruedMonth}`);
    expect([await status(`${w.T}-04-04`), await status(`${w.T}-04-05`)]).toEqual([[`ACCRUED ${w.T}-03`], ['BEFORE_START null']]);
  }), 180_000);
});
