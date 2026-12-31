/**
 * The month-end accrual next to other work (step 12, lane L6; plan section 1.4 rule 9), with real parallel
 * transactions on committed fixtures of fiscal years 2696 and 2697 that the test deletes again:
 * - an Invoice dated in the accrued month against the job and against the month lock, either first;
 * - the month lock and the year close, each against the edit and the cancel of a note, stopped once at every
 *   row lock the first of them takes: nobody gets 40P01, and whoever is late is refused by the period guard;
 * - 300 notes: the lock's own transaction stays far within the 15 seconds of the route.
 * Afterwards 1.2.6 holds exactly the pairs in force.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import '../../services/closeCheckPlugins';
import { prisma as appPrisma } from '../../lib/prisma';
import { cancelDeliveryOrderInTx } from '../../services/deliveryOrderCancel';
import { editDeliveryOrderInTx } from '../../services/deliveryOrderEdit';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { runCloseChecklist } from '../../services/fiscalYearClose';
import { setPeriodLockInTx } from '../../services/periodLock';
import { accrueForLock } from '../../services/periodLockAccrual';
import { checkMonthAccrual, runMonthAccrual } from '../../services/revenueAccrual';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { cancelSalesReturnInTx } from '../../services/salesReturnCancel';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { systemAccounts } from '../../services/systemAccounts';
import { isDeadlock } from '../../utils/errors';
import { setToday } from '../helpers/accrualWorld';
import { seedStock } from '../helpers/inventoryFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import type { Tx } from '../helpers/routeHarness';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2696;
const DEC = `${Y}-12`;
const MANY = 300;

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await appPrisma.$disconnect();
  await prisma?.$disconnect();
  await pool?.end();
});

type Work = (tx: Tx) => Promise<unknown>;

async function committedWorld() {
  const db = prisma as unknown as Tx;
  const tag = randomUUID().slice(0, 8);
  const balances = await prisma.account.findMany({ select: { id: true, balance: true } });
  const settings = await prisma.companySettings.findFirstOrThrow({ where: { slug: 'default' } });
  const { taxStatus, pkpSince, pkpUntil, defaultVatPct, deliveryAccrualFrom } = settings;
  const lockDate = (await prisma.periodLock.findUnique({ where: { id: 1 } }))?.lockDate ?? null;
  await prisma.companySettings.update({ where: { id: settings.id }, data: { taxStatus: 'PKP', pkpSince: new Date('2020-01-01'), pkpUntil: null, defaultVatPct: 11, deliveryAccrualFrom: new Date(`${DEC}-01`) } });
  await prisma.periodLock.updateMany({ data: { lockDate: null } });
  const years = [await createFiscalYear(db, { year: Y }), await createFiscalYear(db, { year: Y + 1 })];
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
  const inventory = await prisma.account.create({ data: { id: `ffffffff-ffff-4fff-bfff-ffff${tag}`, name: `IT-AKR ${tag}`, accountNumber: `IT-AKR-${tag}`, accountType: 'ASSET', rootType: 'ASSET' } });
  const revenue = await prisma.account.create({ data: { id: `ffffffff-fffe-4fff-bfff-ffff${tag}`, name: `IT-AKR-R ${tag}`, accountNumber: `IT-AKR-R-${tag}`, accountType: 'REVENUE', rootType: 'REVENUE' } });
  const warehouse = await prisma.warehouse.create({ data: { code: `IT-AKR-${tag}`, name: `Gudang ${tag}` } });
  const customer = await prisma.party.create({ data: { name: `IT-AKR ${tag}`, partyType: 'Customer', isActive: true } });
  const item = await prisma.inventoryItem.create({ data: { code: `IT-AKR-${tag}`, name: `beras ${tag}`, unit: 'kg', isActive: true, accountId: inventory.id, vatStatus: 'TAXABLE' } });
  await seedStock(db, { itemId: item.id, warehouseId: warehouse.id, qty: 5_000, avg: 1_000, fiscalYearId: years[0].id, userId: user.id, date: `${Y}-12-01` });

  const run = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => prisma.$transaction((tx) => fn(tx as Tx), { timeout: 60_000, maxWait: 10_000 });
  const line = (quantity: number) => ({ inventoryItemId: item.id, warehouseId: warehouse.id, itemName: item.name, quantity, unit: 'kg' });
  /** A note of 10 at 2.000 made while December still runs, so nothing is accrued yet. */
  const note = async (day = `${DEC}-20`) => {
    setToday(`${DEC}-28`);
    const saved = (await run((tx) => submitDeliveryOrderInTx(tx, { date: day, partyId: customer.id, items: [{ ...line(10), price: 2_000 }] }, user.id)))!;
    setToday(`${Y + 1}-01-05`);
    return saved;
  };
  const bill = (saved: Awaited<ReturnType<typeof note>>, accountId?: string) => (tx: Tx) => submitSalesInvoiceInTx(tx, {
    date: `${DEC}-31`, partyId: customer.id, items: saved.items.map((l) => ({ itemName: l.itemName, inventoryItemId: item.id, deliveryOrderItemId: l.id, quantity: 4, unit: 'kg', rate: 2_000, taxPct: 11, accountId })),
  }, user.id);
  const edit = (id: string): Work => (tx) => editDeliveryOrderInTx(tx, id, { date: `${DEC}-20`, partyId: customer.id, items: [line(6)] }, user.id);
  /** 4 of the 10 back before billing, dated in the accrued month. */
  const giveBack = (saved: Awaited<ReturnType<typeof note>>) => (tx: Tx) => submitSalesReturnInTx(tx, {
    deliveryOrderId: saved.id, date: `${DEC}-30`, items: saved.items.map((l) => ({ deliveryOrderItemId: l.id, quantity: 4 })),
  }, user.id);
  const cancelReturn = (id: string): Work => (tx) => cancelSalesReturnInTx(tx, id, { cancelledById: user.id, cancelReason: 'uji' });
  const cancel = (id: string): Work => (tx) => cancelDeliveryOrderInTx(tx, id, user.id);
  const accrue = (client = prisma) => runMonthAccrual(client, DEC, { actorId: user.id });
  const lock: Work = (tx) => setPeriodLockInTx(tx, { lockDate: `${DEC}-31`, userId: user.id });
  const close: Work = async (tx) => {
    await tx.$queryRaw`SELECT id FROM fiscal_years WHERE id = ${years[0].id} FOR UPDATE`;
    await runCloseChecklist(tx, await tx.fiscalYear.findUniqueOrThrow({ where: { id: years[0].id } }));
    await tx.fiscalYear.update({ where: { id: years[0].id }, data: { isClosed: true } });
  };
  const reopen = async () => {
    await prisma.fiscalYear.update({ where: { id: years[0].id }, data: { isClosed: false } });
    await prisma.periodLock.updateMany({ data: { lockDate: null } });
  };

  /** 1.2.6 at 31 Dec is the sum of the active pairs, and nothing is left on it after the reversals. */
  const expectPairsInLedger = async () => {
    const { id: accountId } = await systemAccounts.getAccount('UNBILLED_RECEIVABLE');
    const sum = async (fiscalYearId: string | { in: string[] }) => {
      const { _sum } = await prisma.accountingLedgerEntry.aggregate({ where: { accountId, isCancelled: false, fiscalYearId }, _sum: { debit: true, credit: true } });
      return Number(_sum.debit ?? 0) - Number(_sum.credit ?? 0);
    };
    const pairs = await prisma.deliveryAccrual.aggregate({ where: { partyId: customer.id, status: 'Active' }, _sum: { net: true, vat: true } });
    expect(await sum(years[0].id)).toBe(Number(pairs._sum.net ?? 0) + Number(pairs._sum.vat ?? 0));
    expect(await sum({ in: years.map((y) => y.id) })).toBe(0);
  };
  const cleanup = async () => {
    const where = { fiscalYearId: { in: years.map((y) => y.id) } };
    await prisma.deliveryAccrual.deleteMany({ where: { partyId: customer.id } });
    await prisma.salesReturnItem.deleteMany({ where: { salesReturn: where } });
    await prisma.salesReturn.deleteMany({ where });
    await prisma.salesInvoiceItem.deleteMany({ where: { salesInvoice: where } });
    await prisma.deliveryOrder.updateMany({ where, data: { invoiceId: null } });
    await prisma.salesInvoice.deleteMany({ where });
    await prisma.deliveryOrderItem.deleteMany({ where: { deliveryOrder: where } });
    await prisma.deliveryOrder.deleteMany({ where });
    await prisma.accountingLedgerEntry.deleteMany({ where });
    await prisma.stockMovement.deleteMany({ where });
    await prisma.journalItem.deleteMany({ where: { journalEntry: where } });
    await prisma.journalEntry.deleteMany({ where });
    await prisma.inventoryStock.deleteMany({ where: { itemId: item.id } });
    await prisma.inventoryItem.delete({ where: { id: item.id } });
    await prisma.warehouse.delete({ where: { id: warehouse.id } });
    await prisma.party.delete({ where: { id: customer.id } });
    await prisma.fiscalYear.deleteMany({ where: { id: { in: years.map((y) => y.id) } } });
    await prisma.account.deleteMany({ where: { id: { in: [inventory.id, revenue.id] } } });
    await prisma.periodLockLog.deleteMany({ where: { newDate: new Date(`${DEC}-31`) } });
    await prisma.periodLock.updateMany({ data: { lockDate } });
    await prisma.companySettings.update({ where: { id: settings.id }, data: { taxStatus, pkpSince, pkpUntil, defaultVatPct, deliveryAccrualFrom } });
    for (const { id, balance } of balances) await prisma.account.updateMany({ where: { id, balance: { not: balance } }, data: { balance } });
  };
  return { user, item, inventory, revenue, run, note, bill, giveBack, cancelReturn, edit, cancel, accrue, lock, close, reopen, expectPairsInLedger, cleanup };
}
type World = Awaited<ReturnType<typeof committedWorld>>;

async function inWorld(fn: (w: World) => Promise<void>) {
  setToday(`${Y + 1}-01-05`);
  systemAccounts.invalidateCache();
  const w = await committedWorld();
  try {
    await fn(w);
    await w.expectPairsInLedger();
  } finally {
    await w.cleanup();
    vi.useRealTimers();
  }
}

/** Runs `fn`, stopping once right after its `nth` row lock until `resume`; `count` tells how many it took. */
function pausedAtLock(nth: number, fn: Work) {
  let reached!: () => void;
  let resume!: () => void;
  const paused = new Promise<void>((r) => { reached = r; });
  const go = new Promise<void>((r) => { resume = r; });
  const seen = { count: 0 };
  const wrapped: Work = (tx) => fn(new Proxy(tx, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if ((key !== '$queryRaw' && key !== '$executeRaw') || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return async (sql: TemplateStringsArray, ...rest: unknown[]) => {
        const result = await value.call(target, sql, ...rest);
        if (/FOR (UPDATE|SHARE)|pg_advisory/.test(Array.isArray(sql) ? sql.join('?') : String(sql))) {
          seen.count += 1;
          if (seen.count === nth) {
            reached();
            await go;
          }
        }
        return result;
      };
    },
  }));
  return { wrapped, paused, resume, seen };
}

/** `first` stops at its `nth` lock, `second` runs until it is done or waits, then both finish. */
async function raceAt(w: World, nth: number, first: Work, second: () => Promise<unknown>) {
  const { wrapped, paused, resume, seen } = pausedAtLock(nth, first);
  const a = w.run(wrapped);
  await Promise.race([paused, a.catch(() => undefined)]);
  const b = second();
  await Promise.race([b.catch(() => undefined), new Promise((r) => setTimeout(r, 250))]);
  resume();
  const results = await Promise.allSettled([a, b]);
  const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as { code?: string }] : []));
  expect(errors.filter((e) => isDeadlock(e) || !e.code), JSON.stringify(errors.map(String))).toEqual([]);
  return { reached: seen.count >= nth, codes: errors.map((e) => e.code) };
}

/** Repeats the race at each lock `first` takes, on a new note each time. */
async function raceEverywhere(w: World, first: (noteId: string) => Work, second: (noteId: string) => () => Promise<unknown>, allowed: readonly string[]) {
  let reached = true;
  for (let nth = 1; reached && nth < 60; nth += 1) {
    const { id } = await w.note();
    const outcome = await raceAt(w, nth, first(id), second(id));
    reached = outcome.reached;
    expect(allowed).toEqual(expect.arrayContaining(outcome.codes));
    await w.reopen();
  }
}

/** Holds the accrual account and checks that `fn` waits for it without holding `laterAccountId`, which sorts after it. */
async function expectAccrualLockedInOrder<T>(w: World, laterAccountId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const [holder, probe] = [await pool.connect(), await pool.connect()];
  const { id } = await systemAccounts.getAccount('UNBILLED_RECEIVABLE');
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [id]);
    const work = w.run(fn);
    const settled = work.catch(() => undefined);
    try {
      await vi.waitFor(async () => {
        const { rowCount } = await probe.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        expect(rowCount).toBeGreaterThan(0);
      }, 5_000);
      await probe.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE NOWAIT', [laterAccountId]);
    } finally {
      await holder.query('ROLLBACK');
      await settled;
    }
    return await work;
  } finally {
    holder.release();
    probe.release();
  }
}

/** The client of the job, whose every transaction stops 200 ms at its `nth` row lock. */
const slowedAtLock = (nth: number): PrismaClient => new Proxy(prisma, {
  get(target, key) {
    const value = Reflect.get(target, key);
    if (key !== '$transaction') return typeof value === 'function' ? value.bind(target) : value;
    return (fn: Work, opts: object) => target.$transaction((tx) => {
      const { wrapped, paused, resume } = pausedAtLock(nth, fn);
      void paused.then(() => setTimeout(resume, 200));
      return wrapped(tx as Tx);
    }, opts);
  },
});

d('accrual next to other transactions', () => {
  it('an Invoice of the accrued month against the job, either first', () => inWorld(async (w) => {
    for (const nth of [1, 3, 6]) {
      const saved = await w.note();
      expect((await raceAt(w, nth, w.bill(saved), () => w.accrue())).codes).toEqual([]);
      const again = await w.note();
      const results = await Promise.allSettled([w.accrue(slowedAtLock(nth)), w.run(w.bill(again))]);
      expect(results.map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok'))).toEqual(['ok', 'ok']);
    }
    await w.accrue();
    expect(await w.run((tx) => checkMonthAccrual(tx, DEC))).toEqual([]);
  }), 120_000);

  it('an Invoice of the accrued month against the month lock: one of them is told, and a locked month is complete', () => inWorld(async (w) => {
    for (const nth of [1, 3, 6]) {
      const saved = await w.note();
      await accrueForLock(prisma, { lockDate: `${DEC}-31`, userId: w.user.id });
      const { codes } = await raceAt(w, nth, w.bill(saved), () => w.run(w.lock));
      expect(['PERIOD_LOCKED', 'ACCRUAL_STALE']).toEqual(expect.arrayContaining(codes));
      expect(await w.run((tx) => checkMonthAccrual(tx, DEC))).toEqual([]);
      await w.reopen();
    }
  }), 120_000);

  it('a return before billing and its cancel lock the accounts of the pair with their own', () => inWorld(async (w) => {
    const saved = await w.note();
    await w.accrue();
    const ret = (await expectAccrualLockedInOrder(w, w.inventory.id, w.giveBack(saved))) as { id: string };
    await w.expectPairsInLedger();
    await expectAccrualLockedInOrder(w, w.inventory.id, w.cancelReturn(ret.id));
    expect(await w.run((tx) => checkMonthAccrual(tx, DEC))).toEqual([]);
  }), 60_000);

  it('an Invoice dated in an accrued month locks the accounts of the pair with its own', () => inWorld(async (w) => {
    const saved = await w.note();
    await w.accrue();
    await expectAccrualLockedInOrder(w, w.revenue.id, w.bill(saved, w.revenue.id));
    expect(await w.run((tx) => checkMonthAccrual(tx, DEC))).toEqual([]);
  }), 60_000);

  const lockWithAccrual = (w: World) => async () => {
    await accrueForLock(prisma, { lockDate: `${DEC}-31`, userId: w.user.id });
    await w.run(w.lock);
  };
  for (const change of ['edit', 'cancel'] as const) {
    it(`no deadlock: ${change} of a note against the month lock, either first`, () => inWorld(async (w) => {
      await raceEverywhere(w, (id) => w[change](id), () => lockWithAccrual(w), ['ACCRUAL_STALE', 'PERIOD_LOCKED']);
      await raceEverywhere(w, () => w.lock, (id) => () => w.run(w[change](id)), ['ACCRUAL_STALE', 'PERIOD_LOCKED']);
    }), 240_000);

    it(`no deadlock: ${change} of a note against the year close, either first`, () => inWorld(async (w) => {
      await raceEverywhere(w, (id) => w[change](id), () => () => w.run(w.close), ['PERIOD_BUSY', 'PERIOD_CLOSED']);
      await raceEverywhere(w, () => w.close, (id) => () => w.run(w[change](id)), ['PERIOD_BUSY', 'PERIOD_CLOSED']);
    }), 240_000);
  }

  it(`${MANY} notes: the transaction of the lock takes a fraction of its 15 seconds`, () => inWorld(async (w) => {
    const ids: string[] = [];
    for (let i = 0; i < MANY; i += 1) ids.push((await w.note()).id);
    let start = performance.now();
    await accrueForLock(prisma, { lockDate: `${DEC}-31`, userId: w.user.id });
    const accrual = performance.now() - start;
    start = performance.now();
    await w.run(w.lock);
    const lock = performance.now() - start;
    console.info(`accrual of ${MANY} notes ${Math.round(accrual)} ms, lock ${Math.round(lock)} ms`);
    expect(await prisma.deliveryAccrual.count({ where: { deliveryOrderId: { in: ids }, status: 'Active' } })).toBe(MANY);
    expect(lock).toBeLessThan(7_500);
  }), 240_000);
});
