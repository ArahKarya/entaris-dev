/**
 * The month lock with the delivery accrual (step 12, lane L6; plan section 1.4 rule 9). Rollback transaction,
 * fiscal years 2694 and 2695:
 * - PUT /period-lock accrues every month it passes, oldest first, and lowers the accepted differences;
 * - a note without price, VAT answer or cost refuses it with the code and the list, and the lock stays;
 * - inside the lock's own transaction nothing is posted: a pair that is missing by then answers ACCRUAL_STALE;
 * - GET /period-lock/accruals shows amounts and refusals beforehand; the checks of month end and year close;
 * - the daily job: once a pair, without an Admin nothing, and the notice about a past year still open.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, inSavepoint, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import periodLockRouter from '../../routes/periodLock';
import { setNotePricesInTx } from '../../services/deliveryPrices';
import { closeChecks, runCloseCheck } from '../../services/fiscalYearClose';
import '../../services/closeCheckPlugins';
import { runMonthEndCheck } from '../../services/monthEndCheck';
import { notifyPastYearsOpen, PAST_YEAR_OPEN_NOTIFICATION } from '../../services/pastYearNotice';
import { setPeriodLockInTx } from '../../services/periodLock';
import { runRevenueAccrualJob } from '../../services/revenueAccrualJob';
import { fiscalYearRange } from '../../utils/periodGuard';
import { createCapUser } from '../helpers/rbacFixture';
import { activePairs, inAccrualWorld, pricedNote, setToday, type AccrualWorld } from '../helpers/accrualWorld';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2694;
const [NOV, DEC] = [`${Y}-11`, `${Y}-12`];

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

const inWorld = (fn: (tx: Tx, w: AccrualWorld) => Promise<void>, opts?: Parameters<typeof inAccrualWorld>[4]) => inAccrualWorld(prisma, state, Y, fn, opts);
const lock = async (tx: Tx, lockDate: string | null, reason?: string) =>
  callRoute(periodLockRouter, 'put', '/', { ...(await createCapUser(tx, ['period.lock'])), body: { lockDate, reason } });
const lockDate = async (tx: Tx) => (await tx.periodLock.findUniqueOrThrow({ where: { id: 1 } })).lockDate?.toISOString().slice(0, 10) ?? null;
/** A note made while its month still runs, so nothing is accrued yet. */
const earlyNote = async (tx: Tx, w: AccrualWorld, price: number | null = 90_000) => {
  setToday(`${NOV}-25`);
  const note = await pricedNote(tx, w, `${NOV}-20`, 40, price);
  setToday(`${Y + 1}-01-05`);
  return note;
};
const failing = async (tx: Tx, month: string) => (await runMonthEndCheck(tx, { month, today: `${Y + 1}-01-05` })).checks
  .filter((c) => c.status !== 'ok' && c.id.startsWith('delivery-')).map((c) => [c.id, c.severity, c.count]);

d('month lock and accrual', () => {
  it('accrues each month it passes, and none again when it moves back and forth', () => inWorld(async (tx, w) => {
    const note = await earlyNote(tx, w);
    const preview = await callRoute(periodLockRouter, 'get', '/accruals', { userId: w.userId, query: { lockDate: `${DEC}-31` } });
    expect(preview.body).toEqual({ enabled: true, months: [NOV, DEC].map((month) => ({ month, notes: 1, net: '3600000.00', vat: '396000.00', refusals: [] })) });
    expect(await activePairs(tx, note.id)).toEqual([]);

    expect(await lock(tx, `${DEC}-31`)).toMatchObject({ status: 200, body: { changed: true, lockDate: `${DEC}-31` } });
    const pairs = [`${NOV} #1 3600000 396000`, `${DEC} #1 3600000 396000`];
    expect(await activePairs(tx, note.id)).toEqual(pairs);
    expect((await lock(tx, `${NOV}-30`, 'koreksi Desember')).status).toBe(200);
    expect((await lock(tx, `${DEC}-31`)).status).toBe(200);
    expect(await activePairs(tx, note.id)).toEqual(pairs);
  }));

  it('is refused with the list, and the lock stays', () => inWorld(async (tx, w) => {
    const [bare, ready] = [await earlyNote(tx, w, null), await earlyNote(tx, w)];
    const refused = await lock(tx, `${NOV}-30`);
    expect(refused).toMatchObject({ status: 400, body: { code: 'DO_PRICE_MISSING', refusalCount: 1, details: [{ code: 'DO_PRICE_MISSING', deliveryOrderId: bare.id, doNumber: bare.doNumber }] } });
    expect(await lockDate(tx)).toBeNull();
    expect(await activePairs(tx, ready.id)).toHaveLength(1);

    await tx.inventoryItem.update({ where: { id: w.item.id }, data: { vatStatus: null } });
    await setNotePricesInTx(tx, bare.id, [{ deliveryOrderItemId: bare.items[0].id, price: 90_000 }], w.userId);
    expect((await lock(tx, `${NOV}-30`)).body).toMatchObject({ code: 'DO_VAT_MISSING', refusalCount: 2 });
    await tx.inventoryItem.update({ where: { id: w.item.id }, data: { vatStatus: 'TAXABLE' } });
    await tx.deliveryOrder.update({ where: { id: bare.id }, data: { costPostedBy: null, cogsJournalId: null } });
    // Named once although it holds up both months.
    expect((await lock(tx, `${DEC}-31`)).body).toMatchObject({ code: 'DO_COST_PENDING', refusalCount: 1 });
    expect(await lockDate(tx)).toBeNull();
  }));

  it('posts nothing inside its own transaction', () => inWorld(async (tx, w) => {
    const note = await earlyNote(tx, w);
    await expect(inSavepoint(tx, (t) => setPeriodLockInTx(t, { lockDate: `${NOV}-30`, userId: w.userId }))).rejects.toMatchObject({ code: 'ACCRUAL_STALE' });
    expect(await activePairs(tx, note.id)).toEqual([]);
  }));

  it('needs the next year for December only when something is accrued', () => inWorld(async (tx, w) => {
    expect((await lock(tx, `${DEC}-15`)).status).toBe(200);
    expect((await lock(tx, `${DEC}-31`)).status).toBe(200);
    await lock(tx, null, 'buka lagi semua');
    await earlyNote(tx, w);
    expect((await lock(tx, `${DEC}-31`)).body).toMatchObject({ code: 'FISCAL_YEAR_MISSING', details: [{ deliveryOrderId: null }] });
  }, { nextYear: false, today: `${Y + 1}-01-05` }));

  it('month-end and year-close checks: missing blocks, a change after the lock only warns', () => inWorld(async (tx, w) => {
    const note = await earlyNote(tx, w);
    expect(await failing(tx, DEC)).toEqual([['delivery-accrual', 'block', 1]]);
    await lock(tx, `${DEC}-31`);
    expect(await failing(tx, DEC)).toEqual([]);
    await tx.deliveryOrderItem.updateMany({ where: { deliveryOrderId: note.id }, data: { price: 95_000 } });
    expect(await failing(tx, DEC)).toEqual([['delivery-accrual-changed', 'warn', 1]]);
    const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id: w.fyId } });
    const results = await Promise.all(closeChecks().filter((c) => c.id.startsWith('delivery-')).map((c) => runCloseCheck(tx, c, { ...fy, ...fiscalYearRange(fy) })));
    expect(results.filter((r) => r.status !== 'ok').map((r) => [r.id, r.severity])).toEqual([['delivery-accrual-changed', 'warn']]);
  }));

  it('warns of a missing price while the month still runs', () => inWorld(async (tx, w) => {
    await pricedNote(tx, w, `${NOV}-20`, 1, null);
    const { checks } = await runMonthEndCheck(tx, { month: NOV, today: `${NOV}-25` });
    expect(checks.filter((c) => c.status !== 'ok' && c.id.startsWith('delivery-')).map((c) => c.id)).toEqual(['delivery-price-missing']);
  }, { today: `${NOV}-25` }));
});

d('daily accrual job', () => {
  it('accrues every open month once', () => inWorld(async (tx, w) => {
    const note = await earlyNote(tx, w);
    expect(await runRevenueAccrualJob(txPrismaProxy(state))).toEqual({ posted: 2, refused: 0, ran: true });
    expect(await runRevenueAccrualJob(txPrismaProxy(state))).toEqual({ posted: 0, refused: 0, ran: true });
    expect(await activePairs(tx, note.id)).toHaveLength(2);
  }));

  it('posts nothing without an active Admin, and the month-end check says so', () => inWorld(async (tx, w) => {
    const note = await earlyNote(tx, w);
    await tx.user.updateMany({ where: { role: 'Admin' }, data: { isActive: false } });
    expect(await runRevenueAccrualJob(txPrismaProxy(state))).toEqual({ posted: 0, refused: 0, ran: false });
    expect(await activePairs(tx, note.id)).toEqual([]);
    expect(await failing(tx, DEC)).toContainEqual(['delivery-accrual-no-admin', 'warn', 1]);
  }));

  it('tells daily from the 1st of April that the past year is still open', () => inWorld(async (tx, w) => {
    const ours = () => tx.notification.count({ where: { type: PAST_YEAR_OPEN_NOTIFICATION, metadata: { path: ['fiscalYearId'], equals: w.fyId } } });
    setToday(`${Y + 1}-03-31`);
    await notifyPastYearsOpen(txPrismaProxy(state));
    expect(await ours()).toBe(0);
    setToday(`${Y + 1}-04-01`);
    await notifyPastYearsOpen(txPrismaProxy(state));
    const first = await ours();
    expect(first).toBeGreaterThan(0);
    await notifyPastYearsOpen(txPrismaProxy(state));
    expect(await ours()).toBe(first);
    setToday(`${Y + 1}-04-02`);
    await notifyPastYearsOpen(txPrismaProxy(state));
    expect(await ours()).toBe(2 * first);
  }));
});
