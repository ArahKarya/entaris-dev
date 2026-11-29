/**
 * Integration test: purchase price variance on purchase invoice submit, revision and cancel (E3-R10,
 * PR-7.P2), through the real services on fixtures made here inside a rollback transaction
 * (helpers/purchaseFlowFixture.ts: leaf COGS and PURCHASE_PRICE_VARIANCE mapped inside the tx; goods
 * go out through a delivery order billed by a sales invoice, so COGS moves the GL too):
 * - PRD acceptance: STT 1.000 kg @6.000, 990 kg gone, PI @5.500 -> CR Persediaan 5.000, CR 5.11
 *   495.000, average 5.500;
 * - cancel and create again @5.500 with no goods out in between -> book and GL as one posting; with
 *   goods out in between -> the cancel's true-up goes to COGS, COGS + 5.11 is the same total;
 * - a revision +100/kg with the stock whole (stock >= qtyBasis, owner decision #23) -> batch cost =
 *   effective cost + 100/kg, the STT movement unchanged;
 * - two STT lines of one item on one PI, stock below Σ qty -> the stock is shared, not counted twice;
 *   revising one of them shares the stock with the unchanged line too, as a resubmit would;
 * - partial billing 600 then 400: each PI splits over the quantity it covers;
 * - two PIs over one STT line, goods out, then the first PI cancelled -> its Revaluation is taken
 *   back with the true-up of its share, the second stays;
 * - stock below zero -> the whole delta to 5.11, no Revaluation;
 * - a PI with an active price revision journal without source key (both narration formats) refuses
 *   the cancel with PI_LEGACY_REVISION_ACTIVE (409); a voided one or a keyed revision does not.
 * Every step checks book = GL of the item's inventory account; every scenario ends with
 * assertLedgerInvariant and a clean AP subledger. Fiscal year 2138.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import { bookOf, glBalance } from '../helpers/salesFlowFixture';
import {
  assertApClean, createPurchaseFlowWorld, invoiceReceipt, receiveGoods, type InvoiceLineInput, type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null, today: null as string | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
// "Today" of a cancel's value true-up journal (owner decision #3): the fixture day.
vi.mock('../../utils/businessDate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/businessDate')>();
  return { ...actual, businessToday: (...args: Parameters<typeof actual.businessToday>) => state.today ?? actual.businessToday(...args) };
});

import { prisma as appPrisma } from '../../lib/prisma';
import { systemAccounts } from '../../services/systemAccounts';
import { batchUnitCosts } from '../../services/inventory/inventoryLedger';
import { revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';
import { cancelPurchaseInvoiceInTx, PI_LEGACY_REVISION_ACTIVE } from '../../services/invoiceCancellation';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { postJournal } from '../../services/ledger/postJournal';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { voidJournalInTx } from '../../utils/journalCancel';
import { BusinessError } from '../../utils/errors';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2138;
const DAY = `${YEAR}-03-10`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends PurchaseFlowWorld {
  customer: { id: string };
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = DAY;
      try {
        const base = await createPurchaseFlowWorld(tx, YEAR);
        const customer = await tx.party.create({ data: { name: `IT-PPV Customer ${Date.now()}`, partyType: 'Customer', isActive: true } });
        const w = { ...base, customer: { id: customer.id } };
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
        await assertApClean(tx, [w.supplierA.id]);
      } finally {
        state.tx = null;
        state.today = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** Runs fn in a savepoint of the test transaction: a refusal leaves no partial writes. */
function inRouteTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return appPrisma.$transaction(fn as (tx: unknown) => Promise<T>) as Promise<T>;
}

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof BusinessError) return `${e.status} ${e.code}`;
    throw e;
  }
  return 'NO_ERROR';
}

const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const trail = (w: World) => ({ cancelledById: w.userId, cancelReason: null });

/** Book value and the GL balance of the item's inventory account, which must agree. */
async function bookAndGl(tx: Tx, w: World) {
  const book = await bookOf(tx, w.item.id);
  expect(money(await glBalance(tx, w.accounts.inventory.id))).toBe(book.value);
  return book;
}

/** GL of COGS and PURCHASE_PRICE_VARIANCE (both leaves of this world). */
async function pnl(tx: Tx, w: World) {
  const [cogs, ppv] = [await glBalance(tx, w.accounts.cogs.id), await glBalance(tx, w.accounts.ppv.id)];
  return { cogs: money(cogs), ppv: money(ppv), total: money(cogs.plus(ppv)) };
}

/** An STT from Supplier A at `cost` per kg, one line per quantity. */
function receive(tx: Tx, w: World, qtys: number[], cost = 6_000) {
  return receiveGoods(tx, w, { day: DAY, lines: qtys.map((qty) => ({ qty, lockedUnitCost: cost })) });
}

function invoice(tx: Tx, w: World, lines: InvoiceLineInput[]) {
  return invoiceReceipt(tx, w, { day: DAY, lines });
}

/** Goods out through a delivery order billed by a sales invoice (COGS journal at the average). */
async function sell(tx: Tx, w: World, qty: number, opts: { negative?: boolean } = {}) {
  const doc = await submitDeliveryOrderInTx(tx, {
    date: DAY, partyId: w.customer.id,
    ...(opts.negative ? { allowNegativeStock: true, negativeStockReason: 'Barang sudah dikirim, STT menyusul' } : {}),
    items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, quantity: qty, unit: w.item.unit }],
  }, w.userId);
  await submitSalesInvoiceInTx(tx, {
    date: DAY, partyId: w.customer.id,
    items: doc.items.map((line) => ({
      itemName: w.item.name, itemType: 'product' as const, inventoryItemId: w.item.id, deliveryOrderItemId: line.id,
      quantity: Number(line.quantity), unit: w.item.unit, rate: 9_000,
    })),
  }, w.userId);
}

/** Σ value_delta of the active Revaluation rows a document owns. */
async function revaluedBy(tx: Tx, referenceId: string): Promise<string[]> {
  const rows = await tx.stockMovement.findMany({
    where: { referenceId, movementType: 'Revaluation', isCancelled: false }, orderBy: { createdAt: 'asc' },
  });
  return rows.map((r) => money(r.valueDelta.toString()));
}

/** Σ debit and Σ credit of the live lines of JV-<invoice> on one account. */
async function journalOn(tx: Tx, invoiceNumber: string, accountId: string) {
  const sum = await tx.journalItem.aggregate({
    where: { journalEntry: { entryNumber: `JV-${invoiceNumber}` }, accountId }, _sum: { debit: true, credit: true },
  });
  return [money(sum._sum.debit?.toString() ?? 0), money(sum._sum.credit?.toString() ?? 0)];
}

d('purchase price variance on invoice submit (E3-R10, PR-7.P2)', () => {
  it('PRD acceptance: 990 of 1.000 kg gone, PI @5.500 -> CR Persediaan 5.000, CR 5.11 495.000, average 5.500', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000]);
      await sell(tx, w, 990);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10.000', value: '60000.00', average: '6000.000000' });

      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 5_500 }]);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10.000', value: '55000.00', average: '5500.000000' });
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.inventory.id)).toEqual(['0.00', '5000.00']);
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.ppv.id)).toEqual(['0.00', '495000.00']);
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.cogs.id)).toEqual(['0.00', '0.00']);
      expect(await revaluedBy(tx, pi.id)).toEqual(['-5000.00']);
      const row = await tx.stockMovement.findFirstOrThrow({ where: { referenceId: pi.id, movementType: 'Revaluation' } });
      expect(row.adjustsMovementId).toBe(stt.lines[0].stockMovementId);
      // The STT movement is never rewritten; its batch carries the book value (owner decision #23).
      expect(money(stt.lines[0].stockMovement!.totalValue.toString())).toBe('6000000.00');
      const sttRow = await tx.stockMovement.findUniqueOrThrow({ where: { id: stt.lines[0].stockMovementId! } });
      expect(money(sttRow.totalValue.toString())).toBe('6000000.00');
      expect((await batchUnitCosts(tx, [sttRow])).get(sttRow.id)!.toFixed(6)).toBe('5995.000000');
    });
  });

  it('cancel and create again with no goods out in between: book and GL as one posting', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000]);
      await sell(tx, w, 990);
      const line = [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 5_500 }];
      const first = await invoice(tx, w, line);
      const once = { book: await bookAndGl(tx, w), pnl: await pnl(tx, w) };

      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, first.id, trail(w)));
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10.000', value: '60000.00', average: '6000.000000' });
      expect((await pnl(tx, w)).ppv).toBe('0.00');

      await invoice(tx, w, line);
      expect({ book: await bookAndGl(tx, w), pnl: await pnl(tx, w) }).toEqual(once);
    });
  });

  it('cancel and create again with goods out in between: the true-up goes to COGS, COGS + 5.11 is unchanged', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000]);
      await sell(tx, w, 990);
      const line = [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 5_500 }];
      const first = await invoice(tx, w, line);
      await sell(tx, w, 5);
      // One posting then 5 kg out at 5.500: COGS 5.940.000 + 27.500, 5.11 −495.000.
      expect(await bookAndGl(tx, w)).toEqual({ stock: '5.000', value: '27500.00', average: '5500.000000' });
      const once = await pnl(tx, w);
      expect(once).toEqual({ cogs: '5967500.00', ppv: '-495000.00', total: '5472500.00' });

      // The 5 kg took 2.500 less than without the invoice: the true-up gives it back to COGS.
      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, first.id, trail(w)));
      expect(await bookAndGl(tx, w)).toEqual({ stock: '5.000', value: '30000.00', average: '6000.000000' });
      expect(await pnl(tx, w)).toEqual({ cogs: '5970000.00', ppv: '0.00', total: '5970000.00' });

      // Again @5.500 on the 5 kg left: −2.500 into stock, −497.500 to 5.11; the total is the same.
      const again = await invoice(tx, w, line);
      expect(await revaluedBy(tx, again.id)).toEqual(['-2500.00']);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '5.000', value: '27500.00', average: '5500.000000' });
      expect(await pnl(tx, w)).toEqual({ cogs: '5970000.00', ppv: '-497500.00', total: once.total });
    });
  });

  it('two STT lines of one item, stock below Σ qty: the stock is shared, not counted twice', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000, 1_000]);
      await sell(tx, w, 1_500);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '500.000', value: '3000000.00', average: '6000.000000' });

      // −500.000 per line over 1.000 kg each; 500 kg left: 250 kg per line -> −125.000 each into stock.
      const pi = await invoice(tx, w, stt.lines.map((l) => ({ goodsReceiptItemId: l.id, qty: 1_000, rate: 5_500 })));
      expect(await revaluedBy(tx, pi.id)).toEqual(['-125000.00', '-125000.00']);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '500.000', value: '2750000.00', average: '5500.000000' });
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.ppv.id)).toEqual(['0.00', '750000.00']);
    });
  });

  it('partial billing 600 then 400: each PI splits over the quantity it covers', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000]);
      await sell(tx, w, 500);
      const lineId = stt.lines[0].id;

      // −300.000 over 600 kg, 500 kg left: −250.000 into stock, −50.000 to 5.11.
      const first = await invoice(tx, w, [{ goodsReceiptItemId: lineId, qty: 600, rate: 5_500, billingMode: 'partial' }]);
      expect(await revaluedBy(tx, first.id)).toEqual(['-250000.00']);
      expect(await journalOn(tx, first.invoiceNumber, w.accounts.ppv.id)).toEqual(['0.00', '50000.00']);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '500.000', value: '2750000.00', average: '5500.000000' });

      // −200.000 over 400 kg, 500 kg on hand: all into stock. The two documents both read the same
      // 500 kg (known limit of the formula on a global average, owner decision #12).
      const second = await invoice(tx, w, [{ goodsReceiptItemId: lineId, qty: 400, rate: 5_500, billingMode: 'final' }]);
      expect(await revaluedBy(tx, second.id)).toEqual(['-200000.00']);
      expect(await journalOn(tx, second.invoiceNumber, w.accounts.ppv.id)).toEqual(['0.00', '0.00']);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '500.000', value: '2550000.00', average: '5100.000000' });
      const gri = await tx.goodsReceiptItem.findUniqueOrThrow({ where: { id: lineId } });
      expect(gri.qtyInvoiced.toFixed(3)).toBe('1000.000');
    });
  });

  it('two PIs over one STT line, goods out, then the first cancelled: its share comes back with the true-up', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000]);
      const lineId = stt.lines[0].id;
      const first = await invoice(tx, w, [{ goodsReceiptItemId: lineId, qty: 600, rate: 6_500, billingMode: 'partial' }]);
      const second = await invoice(tx, w, [{ goodsReceiptItemId: lineId, qty: 400, rate: 6_200, billingMode: 'final' }]);
      // +300.000 and +80.000, all in stock.
      expect(await bookAndGl(tx, w)).toEqual({ stock: '1000.000', value: '6380000.00', average: '6380.000000' });
      await sell(tx, w, 100);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '900.000', value: '5742000.00', average: '6380.000000' });

      // −300.000, and the 100 kg out took 30.000 of it: that true-up goes back to COGS.
      const cogsBefore = await glBalance(tx, w.accounts.cogs.id);
      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, first.id, trail(w)));
      expect(await bookAndGl(tx, w)).toEqual({ stock: '900.000', value: '5472000.00', average: '6080.000000' });
      expect(money((await glBalance(tx, w.accounts.cogs.id)).minus(cogsBefore))).toBe('-30000.00');
      // What stays on the first PI is the true-up row of the cancel (its journal moved COGS).
      expect(await revaluedBy(tx, first.id)).toEqual(['30000.00']);
      expect(await revaluedBy(tx, second.id)).toEqual(['80000.00']);
      const gri = await tx.goodsReceiptItem.findUniqueOrThrow({ where: { id: lineId }, include: { goodsReceipt: true } });
      expect([gri.qtyInvoiced.toFixed(3), gri.goodsReceipt.billingStatus]).toEqual(['400.000', 'Partial']);
      expect((await pnl(tx, w)).ppv).toBe('0.00');
    });
  });

  it('stock below zero: the whole delta goes to 5.11, no Revaluation, the book is untouched', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [100]);
      await sell(tx, w, 150, { negative: true });
      const before = await bookAndGl(tx, w);
      expect(before.stock).toBe('-50.000');

      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 100, rate: 5_500 }]);
      expect(await revaluedBy(tx, pi.id)).toEqual([]);
      expect(await bookAndGl(tx, w)).toEqual(before);
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.ppv.id)).toEqual(['0.00', '50000.00']);
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.inventory.id)).toEqual(['0.00', '0.00']);

      // Cancelling voids the journal: 5.11 back to 0, the book still untouched.
      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      expect(await bookAndGl(tx, w)).toEqual(before);
      expect((await pnl(tx, w)).ppv).toBe('0.00');
      // The oversold 50 kg are put back, so the invariant replays from a stock that is not negative.
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty: 50, avg: 6_000, date: DAY, fiscalYearId: w.fyId, userId: w.userId });
    });
  });
});

d('purchase price variance on price revision (E3-R10, PR-7.P2)', () => {
  it('revision +100/kg with the stock whole: batch cost = effective cost + 100/kg, the STT movement unchanged', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000]);
      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 6_000 }]);
      expect(await revaluedBy(tx, pi.id)).toEqual([]);
      const ppvBefore = (await pnl(tx, w)).ppv;

      const piLine = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      await revisePurchaseInvoiceInTx(tx, { invoiceId: pi.id, lines: [{ itemId: piLine.id, newRate: 6_100 }], reason: 'Harga final dari Supplier naik' }, w.userId);
      expect(await revaluedBy(tx, pi.id)).toEqual(['100000.00']);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '1000.000', value: '6100000.00', average: '6100.000000' });
      expect((await pnl(tx, w)).ppv).toBe(ppvBefore);
      const sttRow = await tx.stockMovement.findUniqueOrThrow({ where: { id: stt.lines[0].stockMovementId! } });
      expect([money(sttRow.totalValue.toString()), sttRow.unitCost.toFixed(6)]).toEqual(['6000000.00', '6000.000000']);
      expect((await batchUnitCosts(tx, [sttRow])).get(sttRow.id)!.toFixed(6)).toBe('6100.000000');
    });
  });

  it('revision with goods gone: the stock share is a Revaluation, the rest goes to 5.11, never COGS', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000]);
      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 6_000 }]);
      await sell(tx, w, 990);
      const before = await pnl(tx, w);

      // −500/kg over 1.000 kg, 10 kg left: −5.000 into stock, −495.000 to 5.11.
      const piLine = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      await revisePurchaseInvoiceInTx(tx, { invoiceId: pi.id, lines: [{ itemId: piLine.id, newRate: 5_500 }], reason: 'Harga final dari Supplier turun' }, w.userId);
      expect(await revaluedBy(tx, pi.id)).toEqual(['-5000.00']);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10.000', value: '55000.00', average: '5500.000000' });
      expect(await pnl(tx, w)).toEqual({ cogs: before.cogs, ppv: money(new Decimal(before.ppv).minus(495_000)), total: money(new Decimal(before.total).minus(495_000)) });

      // Cancelling the PI takes the revision back (keyed): book and 5.11 as before the revision.
      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10.000', value: '60000.00', average: '6000.000000' });
      expect((await pnl(tx, w)).ppv).toBe(before.ppv);
    });
  });
  it('revision of one of two STT lines of one item, stock below Σ qty: the unchanged line keeps its share, as submit splits', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [500, 500]);
      const pi = await invoice(tx, w, stt.lines.map((l) => ({ goodsReceiptItemId: l.id, qty: 500, rate: 6_000 })));
      expect(await revaluedBy(tx, pi.id)).toEqual([]);
      await sell(tx, w, 400);
      const before = await pnl(tx, w);

      // +100/kg on line B = +50.000 over 500 kg. Both lines of the item share the 600 kg left
      // (300 kg each), as a resubmit at these prices would: +30.000 into stock, +20.000 to 5.11.
      const lineB = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id, goodsReceiptItemId: stt.lines[1].id } });
      await revisePurchaseInvoiceInTx(tx, { invoiceId: pi.id, lines: [{ itemId: lineB.id, newRate: 6_100 }], reason: 'Harga final baris B naik' }, w.userId);
      expect(await revaluedBy(tx, pi.id)).toEqual(['30000.00']);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '600.000', value: '3630000.00', average: '6050.000000' });
      expect(await pnl(tx, w)).toEqual({ cogs: before.cogs, ppv: money(new Decimal(before.ppv).plus(20_000)), total: money(new Decimal(before.total).plus(20_000)) });
    });
  });
});

d('purchase invoice cancel with an unkeyed price revision (owner decision #15, PR-7.P2)', () => {
  /** A price revision journal the way the code before the value ledger posted it: no source key. */
  async function legacyRevision(tx: Tx, w: World, narration: string) {
    const [dr, cr] = [
      await tx.account.create({ data: { name: 'IT-PPV legacy DR', accountNumber: `IT-PPV-DR-${Date.now()}${Math.random().toString(36).slice(2, 6)}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } }),
      await tx.account.create({ data: { name: 'IT-PPV legacy CR', accountNumber: `IT-PPV-CR-${Date.now()}${Math.random().toString(36).slice(2, 6)}`, accountType: 'LIABILITY', rootType: 'LIABILITY' } }),
    ];
    const posted = await postJournal(tx, {
      date: new Date(DAY), narration, entryNumber: `JV-IT-PPV-${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
      lines: [
        { accountId: dr.id, debit: '3000', credit: 0, description: 'revisi lama' },
        { accountId: cr.id, debit: 0, credit: '3000', description: 'revisi lama' },
      ],
      sourceType: 'SYSTEM_DOC', createdBy: w.userId, accountRule: DOCUMENT_RULE, partyRule: 'off',
    });
    expect(posted.journal.sourceKey).toBeNull();
    return posted.journal;
  }

  it('an active unkeyed revision journal (either narration format) refuses the cancel with 409; voided, the cancel goes through', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [100]);
      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 100, rate: 6_000 }]);
      const dash = await legacyRevision(tx, w, `Revisi harga ${pi.invoiceNumber} — ${w.supplierA.name}: harga naik`);
      const paren = await legacyRevision(tx, w, `Revisi harga ${pi.invoiceNumber} (${w.supplierA.name}): harga naik`);
      // Another invoice number that only starts the same does not count.
      await legacyRevision(tx, w, `Revisi harga ${pi.invoiceNumber}1 (${w.supplierA.name}): bukan invoice ini`);

      expect(await codeOf(inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w))))).toBe(`409 ${PI_LEGACY_REVISION_ACTIVE}`);
      expect((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } })).status).toBe('Submitted');

      // The paren journal voided first, so the dash format alone must still refuse the cancel.
      await inRouteTx((t) => voidJournalInTx(t, paren, 'jurnal', trail(w)));
      expect(await codeOf(inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w))))).toBe(`409 ${PI_LEGACY_REVISION_ACTIVE}`);

      await inRouteTx((t) => voidJournalInTx(t, dash, 'jurnal', trail(w)));
      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      expect((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } })).status).toBe('Cancelled');
      await bookAndGl(tx, w);
    });
  });
});
