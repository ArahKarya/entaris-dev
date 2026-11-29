/**
 * Integration test: the provisional cost of an STT from the net PO price (E5-R8, PR-7.6a), through
 * the real PO / STT / PI services on a fixture made inside a rollback transaction
 * (helpers/purchaseFlowFixture.ts). Order: price typed on the line -> net price of the linked PO
 * line (estimatedRate x (1 - discount/100), before PPN) -> the item's average.
 * - PRD acceptance: average 4.000, PO 6.000 less 5%, 10.000 kg received without a price ->
 *   lockedUnitCost 5.700 and an accrual of 57.000.000; a receipt without a PO stays at 4.000;
 * - STT -> PI at 5.700 (6.000 less 5%): no Revaluation, accrual cleared, AP clean;
 * - STT -> cancel STT: the book is back where it was;
 * - a receipt from the PO into stock below 0 settles the window at 5.700 (PR-6.6);
 * - the PO price applies only in the PO line's unit and to its item (or a PO line without one); since
 *   PR-7.6b a PO in ton received in kg, or a PO line of another item, is refused outright.
 * Every scenario ends with assertLedgerInvariant (warehouses included). Fiscal year 2132.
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
  assertApClean, createPurchaseFlowWorld, invoiceReceipt, journalLinesByRole, orderPurchase, receiveGoods,
  type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';
import { systemAccounts } from '../../services/systemAccounts';
import { NEGATIVE_STOCK_SETTLE_REFERENCE } from '../../services/inventory/inventoryValueMath';
import { GR_PO_ITEM_MISMATCH, GR_PO_UNIT_MISMATCH } from '../../services/purchasing/receiptPoCheck';

const state = vi.hoisted(() => ({ tx: null as Tx | null, today: null as string | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../utils/businessDate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/businessDate')>();
  return { ...actual, businessToday: (...args: Parameters<typeof actual.businessToday>) => state.today ?? actual.businessToday(...args) };
});

import { prisma as appPrisma } from '../../lib/prisma';
import { cancelGoodsReceiptInTx } from '../../services/goodsReceiptCancel';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2132;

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

async function inWorld(today: string, fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<string[] | void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = today;
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        const extraItems = (await fn(tx, w)) ?? [];
        await assertLedgerInvariant(tx, [w.item.id, ...extraItems], { warehouses: true });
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

/** Runs fn in a savepoint of the test transaction, the way a route's own $transaction would. */
function inRouteTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return appPrisma.$transaction(fn as (tx: unknown) => Promise<T>) as Promise<T>;
}

const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const cost = (v: Decimal.Value) => new Decimal(v).toFixed(6);
const day = (md: string) => `${YEAR}-${md}`;

/** 1.000 kg at 4.000 already in stock: the item's average is 4.000. */
const seedAverage = (tx: Tx, w: PurchaseFlowWorld, qty = 1_000) =>
  seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty, avg: 4_000, date: day('01-02'), fiscalYearId: w.fyId, userId: w.userId });

/** The acceptance PO: 10.000 kg at 6.000 less 5%. */
const acceptancePo = (tx: Tx, w: PurchaseFlowWorld) =>
  orderPurchase(tx, w, { day: day('01-03'), lines: [{ qty: 10_000, rate: 6_000, discount: 5 }] });

d('STT provisional cost from the net PO price (E5-R8)', () => {
  it('acceptance: average 4.000, PO 6.000 less 5% -> 10.000 kg at 5.700, accrual 57.000.000; no PO stays 4.000', async () => {
    await inWorld(day('01-20'), async (tx, w) => {
      await seedAverage(tx, w);
      const loose = await receiveGoods(tx, w, { day: day('01-04'), lines: [{ qty: 100 }] });
      expect(cost(loose.lines[0].lockedUnitCost.toString())).toBe('4000.000000');

      const po = await acceptancePo(tx, w);
      const glBefore = await glBalance(tx, w.accounts.inventory.id);
      const stt = await receiveGoods(tx, w, {
        day: day('01-05'), purchaseOrderId: po.id, lines: [{ qty: 10_000, purchaseOrderItemId: po.items[0].id }],
      });
      const [line] = stt.lines;
      expect(cost(line.lockedUnitCost.toString())).toBe('5700.000000');
      expect(money(line.stockMovement!.valueDelta.toString())).toBe('57000000.00');

      const accrual = await journalLinesByRole(tx, `JV-${stt.sttNumber}`, 'ACCRUED_PAYABLE');
      expect(money(accrual.credit)).toBe('57000000.00');
      expect(money(accrual.debit)).toBe('0.00');
      expect(money((await glBalance(tx, w.accounts.inventory.id)).minus(glBefore))).toBe('57000000.00');
      // 1.100 kg at 4.000 + 10.000 kg at 5.700 = 61.400.000
      expect(await bookOf(tx, w.item.id)).toMatchObject({ stock: '11100.000', value: '61400000.00' });
    });
  });

  it('a price typed on the line still wins over the PO price', async () => {
    await inWorld(day('01-20'), async (tx, w) => {
      await seedAverage(tx, w);
      const po = await acceptancePo(tx, w);
      const stt = await receiveGoods(tx, w, {
        day: day('01-05'), purchaseOrderId: po.id, lines: [{ qty: 10_000, lockedUnitCost: 5_900, purchaseOrderItemId: po.items[0].id }],
      });
      expect(cost(stt.lines[0].lockedUnitCost.toString())).toBe('5900.000000');
    });
  });

  it('STT -> PI at 6.000 less 5%: no Revaluation, accrual cleared, AP = 57.000.000 and clean', async () => {
    await inWorld(day('02-20'), async (tx, w) => {
      await seedAverage(tx, w);
      const po = await acceptancePo(tx, w);
      const stt = await receiveGoods(tx, w, {
        day: day('02-05'), purchaseOrderId: po.id, lines: [{ qty: 10_000, purchaseOrderItemId: po.items[0].id }],
      });
      const pi = await invoiceReceipt(tx, w, {
        day: day('02-06'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 10_000, rate: 6_000, discount: 5 }],
      });

      expect(await tx.stockMovement.count({ where: { movementType: 'Revaluation', itemId: w.item.id, isCancelled: false } })).toBe(0);
      const sttAccrual = await journalLinesByRole(tx, `JV-${stt.sttNumber}`, 'ACCRUED_PAYABLE');
      const piAccrual = await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'ACCRUED_PAYABLE');
      expect(money(piAccrual.debit)).toBe('57000000.00');
      expect(money(sttAccrual.credit.minus(piAccrual.debit))).toBe('0.00');
      expect(money((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'AP')).credit)).toBe('57000000.00');
      expect(await bookOf(tx, w.item.id)).toMatchObject({ stock: '11000.000', value: '61000000.00' });
      await assertApClean(tx, [w.supplierA.id]);
    });
  });

  it('STT -> cancel STT: stock and value back to the seed', async () => {
    await inWorld(day('03-20'), async (tx, w) => {
      await seedAverage(tx, w);
      const po = await acceptancePo(tx, w);
      const stt = await receiveGoods(tx, w, {
        day: day('03-05'), purchaseOrderId: po.id, lines: [{ qty: 10_000, purchaseOrderItemId: po.items[0].id }],
      });
      await inRouteTx((t) => cancelGoodsReceiptInTx(t, stt.id, w.userId));
      expect(await bookOf(tx, w.item.id)).toEqual({ stock: '1000.000', value: '4000000.00', average: '4000.000000' });
      const poLine = await tx.purchaseOrderItem.findUniqueOrThrow({ where: { id: po.items[0].id } });
      expect(poLine.qtyReceived.toFixed(3)).toBe('0.000');
    });
  });

  it('into stock below 0: the receipt settles the window at 5.700 (PR-6.6)', async () => {
    await inWorld(day('04-20'), async (tx, w) => {
      await seedAverage(tx, w, 100);
      const customer = await tx.party.create({ data: { name: `IT-PF Customer ${w.item.id}`, partyType: 'Customer', isActive: true } });
      await submitDeliveryOrderInTx(tx, {
        date: day('04-03'), partyId: customer.id, allowNegativeStock: true, negativeStockReason: 'uji stok minus',
        items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, quantity: 150, unit: 'Kg' }],
      } as Parameters<typeof submitDeliveryOrderInTx>[1], w.userId);
      expect(await bookOf(tx, w.item.id)).toMatchObject({ stock: '-50.000', value: '-200000.00' });

      const po = await orderPurchase(tx, w, { day: day('04-04'), lines: [{ qty: 1_000, rate: 6_000, discount: 5 }] });
      const cogsBefore = await glBalance(tx, w.accounts.cogs.id);
      const stt = await receiveGoods(tx, w, {
        day: day('04-05'), purchaseOrderId: po.id, lines: [{ qty: 1_000, purchaseOrderItemId: po.items[0].id }],
      });
      expect(cost(stt.lines[0].lockedUnitCost.toString())).toBe('5700.000000');

      // The 50 kg short, held at -200.000, re-valued at 5.700: 285.000 - 200.000 = 85.000 to COGS.
      const settle = await tx.stockMovement.findFirstOrThrow({
        where: { referenceType: NEGATIVE_STOCK_SETTLE_REFERENCE, adjustsMovementId: stt.lines[0].stockMovementId!, isCancelled: false },
      });
      expect(money(settle.valueDelta.toString())).toBe('-85000.00');
      expect(money((await glBalance(tx, w.accounts.cogs.id)).minus(cogsBefore))).toBe('85000.00');
      expect(await bookOf(tx, w.item.id)).toEqual({ stock: '950.000', value: '5415000.00', average: '5700.000000' });
    });
  });

  it('a PO in ton received in kg, or a PO line of another item, is refused (PR-7.6b); a PO line without an item applies', async () => {
    await inWorld(day('05-20'), async (tx, w) => {
      await seedAverage(tx, w);
      const other = await tx.inventoryItem.create({ data: { code: `PF-OTHER-${w.item.id}`, name: 'Gabah lain', unit: 'Kg', isActive: true } });
      const po = await orderPurchase(tx, w, {
        day: day('05-03'),
        lines: [
          { qty: 10, unit: 'Ton', rate: 6_000_000, discount: 5 },
          { qty: 1_000, itemId: other.id, rate: 6_000, discount: 5 },
          { qty: 1_000, itemId: null, rate: 6_000, discount: 5 },
        ],
      });
      const byUnitOrItem = (unit: string, itemId: string | null) =>
        po.items.find((i) => i.unit === unit && i.inventoryItemId === itemId)!.id;

      // Before PR-7.6b these came in at the average (4.000), never at the PO price; now they are refused.
      await expect(inRouteTx((t) => receiveGoods(t, w, {
        day: day('05-04'), purchaseOrderId: po.id, lines: [{ qty: 10_000, unit: 'Kg', purchaseOrderItemId: byUnitOrItem('Ton', w.item.id) }],
      }))).rejects.toMatchObject({ code: GR_PO_UNIT_MISMATCH });
      await expect(inRouteTx((t) => receiveGoods(t, w, {
        day: day('05-05'), purchaseOrderId: po.id, lines: [{ qty: 100, purchaseOrderItemId: byUnitOrItem('Kg', other.id) }],
      }))).rejects.toMatchObject({ code: GR_PO_ITEM_MISMATCH });

      const noItem = await receiveGoods(tx, w, {
        day: day('05-06'), purchaseOrderId: po.id, lines: [{ qty: 100, purchaseOrderItemId: byUnitOrItem('Kg', null) }],
      });
      expect(cost(noItem.lines[0].lockedUnitCost.toString())).toBe('5700.000000');
      expect(await bookOf(tx, w.item.id)).toMatchObject({ stock: '1100.000' });
      return [other.id];
    });
  });

  it('a new item (average 0) on a PO line in ton received in kg is refused, not valued at 0', async () => {
    await inWorld(day('06-20'), async (tx, w) => {
      const po = await orderPurchase(tx, w, {
        day: day('06-03'),
        lines: [{ qty: 10, unit: 'Ton', rate: 6_000_000, discount: 5 }, { qty: 1_000, rate: 6_000, discount: 5 }],
      });
      const tonLine = po.items.find((i) => i.unit === 'Ton')!.id;
      const kgLine = po.items.find((i) => i.unit === 'Kg')!.id;

      await expect(inRouteTx((t) => receiveGoods(t, w, {
        day: day('06-04'), purchaseOrderId: po.id, lines: [{ qty: 10_000, unit: 'Kg', purchaseOrderItemId: tonLine }],
      }))).rejects.toMatchObject({ code: GR_PO_UNIT_MISMATCH });
      expect(await tx.goodsReceipt.count({ where: { purchaseOrderId: po.id } })).toBe(0);
      expect(await bookOf(tx, w.item.id)).toMatchObject({ stock: '0.000', value: '0.00' });
      const ton = await tx.purchaseOrderItem.findUniqueOrThrow({ where: { id: tonLine } });
      expect(ton.qtyReceived.toFixed(3)).toBe('0.000');

      // The same new item on the PO line in its own unit takes the net PO price.
      const stt = await receiveGoods(tx, w, {
        day: day('06-05'), purchaseOrderId: po.id, lines: [{ qty: 1_000, purchaseOrderItemId: kgLine }],
      });
      expect(cost(stt.lines[0].lockedUnitCost.toString())).toBe('5700.000000');
    });
  });
});
