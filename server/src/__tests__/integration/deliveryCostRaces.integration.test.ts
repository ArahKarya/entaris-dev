/**
 * Account locks of the documents that post at the same time as a Surat Jalan (step 12, lock order in
 * services/inventory/stockLocks.ts), on committed fixtures of fiscal year 2688 that the test deletes again:
 * - an Invoice of a service and an Invoice of a note in one month, either first: both take AR before the SI
 *   series, so neither gets 40P01;
 * - a sales return, a note, an edit and a cancel of either take the accounts of all their journals once, in id
 *   order: while one waits for the first account it holds no other, so a note that posts cost / inventory without AR cannot wait for
 *   it in a circle;
 * - a return before billing against an Invoice, a cancel and a second return of the same note: the second sees what the first left;
 * - a note of one item against the return of another, both on one inventory account, in two months (one month
 *   would share the SM series), either first.
 * Goods cost 1.000 and are billed at 2.000, so every step posts. Afterwards the ledger equals the book.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool, type PoolClient } from 'pg';
import type { Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { editDeliveryOrderInTx } from '../../services/deliveryOrderEdit';
import { cancelDeliveryOrderInTx } from '../../services/deliveryOrderCancel';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { cancelSalesReturnInTx } from '../../services/salesReturnCancel';
import { systemAccounts } from '../../services/systemAccounts';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2688;
const COST = 1_000;
const RATE = 2_000;
const SEEDED = 100;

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

/** An id before or after every generated one, so the inventory account is the first or the last lock. */
const edgeId = (edge: 'first' | 'last') => `${edge === 'first' ? '00000000' : 'ffffffff'}${randomUUID().slice(8)}`;

async function committedWorld(edge: 'first' | 'last') {
  const balances = await prisma.account.findMany({ select: { id: true, balance: true } });
  const db = prisma as unknown as Tx;
  const tag = randomUUID().slice(0, 8);
  const fy = await createFiscalYear(db, { year: Y });
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
  const inventory = await prisma.account.create({ data: { id: edgeId(edge), name: `IT-RACE ${tag}`, accountNumber: `IT-RACE-${tag}`, accountType: 'ASSET', rootType: 'ASSET' } });
  const revenue = await prisma.account.create({ data: { id: edgeId('last'), name: `IT-RACE Jasa ${tag}`, accountNumber: `IT-RACE-4-${tag}`, accountType: 'REVENUE', rootType: 'REVENUE' } });
  const warehouse = await prisma.warehouse.create({ data: { code: `IT-RACE-${tag}`, name: `Gudang ${tag}` } });
  const customer = await prisma.party.create({ data: { name: `IT-RACE ${tag}`, partyType: 'Customer', isActive: true } });
  const items: { id: string; name: string }[] = [];
  for (const name of ['beras', 'katul']) {
    const item = await prisma.inventoryItem.create({ data: { code: `IT-RACE-${name}-${tag}`, name: `${name} ${tag}`, unit: 'kg', isActive: true, accountId: inventory.id } });
    await seedStock(db, { itemId: item.id, warehouseId: warehouse.id, qty: SEEDED, avg: COST, fiscalYearId: fy.id, userId: user.id, date: `${Y}-01-05` });
    items.push(item);
  }
  const itemIds = items.map((i) => i.id);

  const run = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => prisma.$transaction((tx) => fn(tx as Tx), { timeout: 30_000, maxWait: 10_000 });
  const note = (item: { id: string; name: string }, day: string, noteType?: 'SAMPLE') => (tx: Tx) => submitDeliveryOrderInTx(tx, {
    date: day, partyId: customer.id, noteType, items: [{ inventoryItemId: item.id, warehouseId: warehouse.id, itemName: item.name, quantity: 10, unit: 'kg' }],
  }, user.id);
  const edit = (id: string, day: string, quantity: number) => (tx: Tx) => editDeliveryOrderInTx(tx, id, {
    date: day, partyId: customer.id, items: [{ inventoryItemId: items[0].id, warehouseId: warehouse.id, itemName: items[0].name, quantity, unit: 'kg' }],
  }, user.id);
  const billNote = (saved: Awaited<ReturnType<ReturnType<typeof note>>>, day: string) => (tx: Tx) => submitSalesInvoiceInTx(tx, {
    date: day, partyId: customer.id,
    items: saved.items.map((l) => ({ itemName: l.itemName, inventoryItemId: l.inventoryItemId, deliveryOrderItemId: l.id, quantity: 10, unit: 'kg', rate: RATE })),
  }, user.id);
  const billService = (day: string, line: { accountId?: string; taxPct?: number } = {}) => (tx: Tx) => submitSalesInvoiceInTx(tx, {
    date: day, partyId: customer.id, items: [{ itemName: 'Jasa giling', itemType: 'service', quantity: 1, rate: 50_000, ...line }],
  }, user.id);
  const returnOf = (invoice: { id: string; items: { id: string }[] }, day: string) => (tx: Tx) => submitSalesReturnInTx(tx, {
    salesInvoiceId: invoice.id, date: day, items: invoice.items.map((l) => ({ salesInvoiceItemId: l.id, quantity: 4 })),
  }, user.id);

  const expectBookInLedger = async () => {
    const { _sum } = await prisma.accountingLedgerEntry.aggregate({ where: { accountId: inventory.id, isCancelled: false }, _sum: { debit: true, credit: true } });
    const ledger = Number(_sum.debit ?? 0) - Number(_sum.credit ?? 0);
    const book = await prisma.inventoryItem.aggregate({ where: { id: { in: itemIds } }, _sum: { stockValue: true } });
    // The seeded stock has no journal.
    expect(ledger + 2 * SEEDED * COST).toBe(Number(book._sum.stockValue));
    expect(Number((await prisma.account.findUniqueOrThrow({ where: { id: inventory.id } })).balance)).toBe(ledger);
  };
  const cleanup = async () => {
    const where = { fiscalYearId: fy.id };
    await prisma.salesReturn.deleteMany({ where });
    await prisma.salesInvoiceItem.deleteMany({ where: { salesInvoice: where } });
    await prisma.salesInvoice.deleteMany({ where });
    await prisma.deliveryOrderItem.deleteMany({ where: { deliveryOrder: where } });
    await prisma.deliveryOrder.deleteMany({ where });
    await prisma.accountingLedgerEntry.deleteMany({ where });
    await prisma.stockMovement.deleteMany({ where });
    await prisma.journalItem.deleteMany({ where: { journalEntry: where } });
    await prisma.journalEntry.deleteMany({ where });
    await prisma.inventoryStock.deleteMany({ where: { itemId: { in: itemIds } } });
    await prisma.inventoryItem.deleteMany({ where: { id: { in: itemIds } } });
    await prisma.warehouse.delete({ where: { id: warehouse.id } });
    await prisma.party.delete({ where: { id: customer.id } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
    await prisma.account.deleteMany({ where: { id: { in: [inventory.id, revenue.id] } } });
    for (const { id, balance } of balances) await prisma.account.updateMany({ where: { id, balance: { not: balance } }, data: { balance } });
  };
  const returnOfNote = (saved: { id: string; items: { id: string }[] }, day: string) => (tx: Tx) => submitSalesReturnInTx(tx, {
    deliveryOrderId: saved.id, date: day, items: saved.items.map((l) => ({ deliveryOrderItemId: l.id, quantity: 4 })),
  }, user.id);
  return { items, inventory, revenue, user, run, note, edit, billNote, billService, returnOf, returnOfNote, expectBookInLedger, cleanup };
}
type World = Awaited<ReturnType<typeof committedWorld>>;

async function inWorld(edge: 'first' | 'last', fn: (w: World) => Promise<void>) {
  systemAccounts.invalidateCache();
  const w = await committedWorld(edge);
  try {
    await fn(w);
    await w.expectBookInLedger();
  } finally {
    await w.cleanup();
  }
}

/** Runs `fn`, stopping once right after its first query that matches `at` until `resume`. */
function pausedAt<T>(at: RegExp, fn: (tx: Tx) => Promise<T>) {
  let reached!: () => void;
  let resume!: () => void;
  const paused = new Promise<void>((r) => { reached = r; });
  const go = new Promise<void>((r) => { resume = r; });
  let armed = true;
  const wrapped = (tx: Tx) => fn(new Proxy(tx, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if ((key !== '$queryRaw' && key !== '$executeRaw') || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return async (sql: TemplateStringsArray, ...rest: unknown[]) => {
        const result = await value.call(target, sql, ...rest);
        if (armed && at.test(Array.isArray(sql) ? sql.join('?') : String(sql))) {
          armed = false;
          reached();
          await go;
        }
        return result;
      };
    },
  }));
  return { wrapped, paused, resume };
}

type Work = (tx: Tx) => Promise<unknown>;

/** `first` stops at its first lock of `at`, `second` runs until it waits, then both finish. */
async function race(w: World, at: RegExp, first: Work, second: Work, expected: unknown[] = ['ok', 'ok']) {
  const { wrapped, paused, resume } = pausedAt(at, first);
  const a = w.run(wrapped);
  await Promise.race([paused, a]);
  const b = w.run(second);
  await Promise.race([b.catch(() => undefined), new Promise((r) => setTimeout(r, 500))]);
  resume();
  const results = await Promise.allSettled([a, b]);
  expect(results.map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok'))).toEqual(expected);
}

const FIRST_LOCK = /pg_advisory_xact_lock|FROM accounts WHERE id = .* FOR UPDATE/s;
const ACCOUNT_LOCK = /FROM accounts WHERE id = ANY.* FOR UPDATE/s;

/** Waits until a session of this database waits for a lock, and fails when none does. */
async function untilBlocked(probe: PoolClient) {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await probe.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('nothing waits for a lock');
}

/** Holds account `held` and checks that `fn` waits for it without another of `free` (all but AR by default), share locks included. */
async function expectNoAccountHeld(fn: Work, w: World, held = w.inventory.id, free?: string) {
  const [holder, probe] = [await pool.connect(), await pool.connect()];
  const ar = await systemAccounts.getAccount('AR');
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [held]);
    const work = w.run(fn);
    const settled = work.catch(() => undefined);
    try {
      await untilBlocked(probe);
      if (free) await probe.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE NOWAIT', [free]);
      else await probe.query('SELECT id FROM accounts WHERE id <> ALL($1) FOR UPDATE NOWAIT', [[held, ar.id]]);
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

d('documents posting next to a Surat Jalan', () => {
  for (const first of ['service', 'note'] as const) {
    it(`an Invoice of a service and one of a note in one month, the ${first} first`, () => inWorld('last', async (w) => {
      const saved = await w.run(w.note(w.items[0], `${Y}-03-10`));
      const [service, note] = [w.billService(`${Y}-03-11`), w.billNote(saved, `${Y}-03-11`)];
      await race(w, FIRST_LOCK, first === 'service' ? service : note, first === 'service' ? note : service);
    }));
  }

  it('a sales return and its cancel wait for the first account without holding another', () => inWorld('first', async (w) => {
    const saved = await w.run(w.note(w.items[0], `${Y}-03-10`));
    const invoice = await w.run(w.billNote(saved, `${Y}-03-11`));
    const ret = await expectNoAccountHeld(w.returnOf(invoice, `${Y}-03-12`), w) as { id: string };
    await expectNoAccountHeld((tx) => cancelSalesReturnInTx(tx, ret.id, { cancelledById: w.user.id, cancelReason: 'uji' }), w);
  }));

  it('a return before billing and its cancel do the same', () => inWorld('first', async (w) => {
    const saved = await w.run(w.note(w.items[0], `${Y}-03-10`));
    const ret = await expectNoAccountHeld(w.returnOfNote(saved, `${Y}-03-12`), w) as { id: string };
    await expectNoAccountHeld((tx) => cancelSalesReturnInTx(tx, ret.id, { cancelledById: w.user.id, cancelReason: 'uji' }), w);
  }));

  for (const [other, first] of [['Invoice', 'return'], ['Invoice', 'other'], ['cancel', 'return'], ['cancel', 'other'], ['second return', 'return']] as const) {
    it(`a return before billing against ${other} of the same note, the ${first === 'return' ? 'return' : other} first: the second is refused`, () => inWorld('last', async (w) => {
      const saved = await w.run(w.note(w.items[0], `${Y}-03-10`));
      const takeBack = w.returnOfNote(saved, `${Y}-03-12`);
      const work: Work = other === 'Invoice' ? w.billNote(saved, `${Y}-03-11`)
        : other === 'cancel' ? (tx) => cancelDeliveryOrderInTx(tx, saved.id, w.user.id)
          : (tx) => submitSalesReturnInTx(tx, { deliveryOrderId: saved.id, date: `${Y}-03-12`, items: [{ deliveryOrderItemId: saved.items[0].id, quantity: 7 }] }, w.user.id);
      const refused = expect.stringMatching(/^BusinessError: (Sisa|Qty retur|Surat Jalan) /);
      await race(w, ACCOUNT_LOCK, first === 'return' ? takeBack : work, first === 'return' ? work : takeBack, ['ok', refused]);
    }));
  }

  it('a note, its edit and its cancel do the same, share locks of the stock rows included', () => inWorld('first', async (w) => {
    const saved = await expectNoAccountHeld(w.note(w.items[0], `${Y}-03-10`), w) as { id: string };
    for (const quantity of [15, 5]) await expectNoAccountHeld(w.edit(saved.id, `${Y}-03-10`, quantity), w);
    await expectNoAccountHeld((tx) => cancelDeliveryOrderInTx(tx, saved.id, w.user.id), w);
  }));

  it('an Invoice locks its revenue account with the others, not when its lines are written', () => inWorld('last', async (w) => {
    const tax = await systemAccounts.getAccount('TAX_OUTPUT');
    await expectNoAccountHeld(w.billService(`${Y}-03-11`, { accountId: w.revenue.id, taxPct: 11 }), w, tax.id, w.revenue.id);
  }));

  for (const [first, noteType] of [['note', undefined], ['return', undefined], ['note', 'SAMPLE']] as const) {
    it(`a ${noteType ?? 'SALES'} note of one item against the return of another, the ${first} first`, () => inWorld('last', async (w) => {
      const saved = await w.run(w.note(w.items[0], `${Y}-03-10`));
      const invoice = await w.run(w.billNote(saved, `${Y}-03-11`));
      const [ship, takeBack] = [w.note(w.items[1], `${Y}-04-10`, noteType), w.returnOf(invoice, `${Y}-05-12`)];
      await race(w, ACCOUNT_LOCK, first === 'note' ? ship : takeBack, first === 'note' ? takeBack : ship);
    }));
  }
});
