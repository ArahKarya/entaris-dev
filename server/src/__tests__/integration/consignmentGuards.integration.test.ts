/**
 * What consigned goods are kept out of, what the month-end check says about the fee, and the Customer on the
 * answers of a run (step 12, rule 21, fixture year 2692). Rollback transactions.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { callRoute, inSavepoint, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import deliveryOrdersRouter from '../../routes/deliveryOrders';
import itemsRouter from '../../routes/inventory/items';
import productionRunsRouter from '../../routes/inventory/productionRuns';
import salesOrdersRouter from '../../routes/salesOrders';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { ITEM_CONSIGNED } from '../../services/inventory/consignmentGuard';
import { ITEM_HAS_CONSIGNED } from '../../services/inventory/itemMasterGuard';
import { createManualMovementInTx, editManualMovementInTx, type ManualMovementType } from '../../services/inventory/manualMovement';
import { postOpeningStockInTx } from '../../services/openingStockImport';
import { runMonthEndCheck } from '../../services/monthEndCheck';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { submitPurchaseOrderInTx } from '../../services/purchaseOrderSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { CONSIGNMENT_FEE_UNBILLED } from '../../services/step12Checks/consignmentChecks';
import { inConsignmentWorld, receiveConsigned, receiveOwn, returnConsigned, runToll, variantOf, type ConsignmentWorld } from '../helpers/consignmentWorld';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2692;
const TIMEOUT = 180_000;
const inWorld = (fn: (w: ConsignmentWorld) => Promise<void>) => () => inConsignmentWorld(state, Y, fn);

async function codeOf(w: ConsignmentWorld, fn: (tx: Tx) => Promise<unknown>): Promise<string | undefined> {
  try {
    await inSavepoint(w.tx, fn);
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).message;
  }
  throw new Error('expected a refusal');
}

const feeCheck = async (w: ConsignmentWorld, month: string) =>
  (await runMonthEndCheck(w.tx, { month: `${Y}-${month}`, today: w.day('12-31'), checkId: CONSIGNMENT_FEE_UNBILLED })).checks[0];

d('consigned goods on other documents', () => {
  it('are refused on sales notes, purchase Invoices and Purchase Orders, own goods are not', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_000 });
    await receiveOwn(w, w.item, 100, 6_000);
    const paddy = await variantOf(w, w.item);
    const date = w.day('03-10');
    const note = (item: { id: string; name: string }, noteType: string) => (tx: Tx) => submitDeliveryOrderInTx(tx, {
      date, partyId: w.customer.id, noteType, items: [{ inventoryItemId: item.id, warehouseId: w.warehouseA.id, itemName: item.name, quantity: 10, unit: 'kg' }],
    } as Parameters<typeof submitDeliveryOrderInTx>[1], w.userId);
    for (const noteType of ['SALES', 'SAMPLE', 'DONATION']) expect(await codeOf(w, note(paddy, noteType))).toBe(ITEM_CONSIGNED);
    expect((await note(w.item, 'SALES')(w.tx)).doNumber).toBeTruthy();

    const items = [{ inventoryItemId: paddy.id, itemName: paddy.name, quantity: 10, unit: 'kg', rate: 5_000, unitPrice: 5_000 }];
    expect(await codeOf(w, (tx) => submitPurchaseInvoiceInTx(tx, { date, partyId: w.supplier.id, items } as Parameters<typeof submitPurchaseInvoiceInTx>[1], w.userId))).toBe(ITEM_CONSIGNED);
    expect(await codeOf(w, (tx) => submitPurchaseOrderInTx(tx, { date, partyId: w.supplier.id, items } as unknown as Parameters<typeof submitPurchaseOrderInTx>[1], w.userId))).toBe(ITEM_CONSIGNED);
  }), TIMEOUT);
});

d('a Sales Order', () => {
  it('is refused with the goods of a Customer, made and edited', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_000 });
    const paddy = await variantOf(w, w.item);
    const body = (item: { id: string; name: string }) => ({
      date: w.day('03-10'), partyId: w.customer.id, items: [{ inventoryItemId: item.id, itemName: item.name, quantity: 10, unit: 'kg', rate: 5_000 }],
    });
    const refused = await callRoute(salesOrdersRouter, 'post', '/', { userId: w.userId, body: body(paddy) });
    expect([refused.status, refused.body.code]).toEqual([400, ITEM_CONSIGNED]);
    const own = await callRoute(salesOrdersRouter, 'post', '/', { userId: w.userId, body: body(w.item) });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    const edited = await callRoute(salesOrdersRouter, 'put', '/:id', { userId: w.userId, params: { id: own.body.id }, body: body(paddy) });
    expect([edited.status, edited.body.code]).toEqual([400, ITEM_CONSIGNED]);
  }), TIMEOUT);
});

d('stock of a Customer entered by hand', () => {
  const movement = (w: ConsignmentWorld, movementType: ManualMovementType) => ({
    movementType, quantity: 50, unitCost: 5_000, date: w.day('03-12'), offsetAccountId: w.accounts.cogs.id,
  });

  it('is refused for every type of manual movement, also as an edit; own goods are not', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_000 });
    await receiveOwn(w, w.item, 1_000, 6_000);
    const paddy = await variantOf(w, w.item);
    const enter = (itemId: string, type: ManualMovementType) => (tx: Tx) =>
      createManualMovementInTx(tx, { ...movement(w, type), itemId, warehouseId: w.warehouseA.id }, w.userId);
    for (const type of ['In', 'Out', 'AdjustmentIn', 'AdjustmentOut'] as const) {
      expect(await codeOf(w, enter(paddy.id, type)), type).toBe(ITEM_CONSIGNED);
      expect((await enter(w.item.id, type)(w.tx)).movementNumber).toBeTruthy();
    }
    // A row from before the guard.
    const old = await enter(w.item.id, 'In')(w.tx);
    expect(await codeOf(w, async (tx) => {
      await tx.stockMovement.update({ where: { id: old.id }, data: { itemId: paddy.id } });
      await editManualMovementInTx(tx, old.id, movement(w, 'In'), w.userId);
    })).toBe(ITEM_CONSIGNED);
  }), TIMEOUT);

  it('is refused as opening stock', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_000 });
    const paddy = await variantOf(w, w.item);
    expect(await codeOf(w, (tx) => postOpeningStockInTx(tx, {
      item: paddy, quantity: 10, unitCost: 5_000, totalValue: 50_000, userId: w.userId, now: new Date(w.day('03-12')),
    }))).toBe(ITEM_CONSIGNED);
  }), TIMEOUT);
});

d('the item master', () => {
  it('keeps an item that the goods of a Customer are based on, with a reason', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 10 });
    const refused = await callRoute(itemsRouter, 'delete', '/:id', { userId: w.userId, params: { id: w.item.id } });
    expect([refused.status, refused.body.code]).toEqual([400, ITEM_HAS_CONSIGNED]);
  }), TIMEOUT);

  it('lists own goods, those of one Customer, or all', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 10 });
    await receiveConsigned(w, { qty: 10, owner: w.customerB });
    const [x, b] = [await variantOf(w, w.item), await variantOf(w, w.item, w.customerB)];
    const listed = async (query: Record<string, string>) => {
      const { status, body } = await callRoute(itemsRouter, 'get', '/', { query: { search: w.item.name, ...query } });
      expect(status, JSON.stringify(body)).toBe(200);
      return body.data.map((i: { id: string }) => i.id).sort() as string[];
    };
    for (const mode of [{}, { sort: 'code' }] as Record<string, string>[]) {
      expect(await listed({ ...mode, ownerId: 'own' })).toEqual([w.item.id]);
      expect(await listed({ ...mode, ownerId: w.customer.id })).toEqual([x.id]);
      expect(await listed(mode)).toEqual([w.item.id, x.id, b.id].sort());
    }
    expect((await callRoute(itemsRouter, 'get', '/', { query: { ownerId: 'x' } })).status).toBe(400);
  }), TIMEOUT);
});

d('month-end check: return notes without a fee Invoice', () => {
  it('also lists processed goods that carry no cost: a run without own materials and cost lines, and by-products', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_500 });
    const paddy = await variantOf(w, w.item);
    const run = await runToll(w, {
      inputs: [{ itemId: paddy.id, quantity: 1_000 }], costs: [],
      outputs: [{ itemId: w.rice.id, quantity: 650 }, { itemId: w.bran.id, quantity: 100, unitPrice: 0, isByProduct: true }],
    });
    await returnConsigned(w, paddy, 500);
    expect(await feeCheck(w, '03')).toMatchObject({ status: 'ok', count: 0 });
    const notes = [await returnConsigned(w, await variantOf(w, w.rice), 650), await returnConsigned(w, await variantOf(w, w.bran), 100)];
    const check = await feeCheck(w, '03');
    expect(check).toMatchObject({ severity: 'warn', count: 2 });
    expect(check.items.map((i) => [i.key, i.amount]).sort()).toEqual(notes.map((n) => [`DeliveryOrder:${n.id}`, '0.00']).sort());
    // A cancelled run made nothing.
    await w.tx.productionRun.update({ where: { id: run.id }, data: { isCancelled: true } });
    expect(await feeCheck(w, '03')).toMatchObject({ status: 'ok', count: 0 });
    await w.tx.productionRun.update({ where: { id: run.id }, data: { isCancelled: false } });
  }), TIMEOUT);

  it('lists the note of processed goods with its cost until an active Invoice names it; raw goods are not listed', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_500 });
    await receiveOwn(w, w.bag, 40, 1_000, 'pcs');
    await runToll(w);
    await returnConsigned(w, await variantOf(w, w.item), 500);
    expect(await feeCheck(w, '03')).toMatchObject({ status: 'ok', count: 0 });

    const note = await returnConsigned(w, await variantOf(w, w.rice), 650);
    expect(await feeCheck(w, '03')).toMatchObject({
      severity: 'warn', count: 1, items: [{ key: `DeliveryOrder:${note.id}`, label: `${note.doNumber} ${w.customer.name}`, date: w.day('03-10'), amount: '400000.00' }],
    });
    expect(await feeCheck(w, '04')).toMatchObject({ status: 'ok', count: 0 });

    const fee = await submitSalesInvoiceInTx(w.tx, {
      date: w.day('04-02'), partyId: w.customer.id, consignmentReturnId: note.id, items: [{ itemName: 'Jasa giling', itemType: 'service', quantity: 1, rate: 500_000 }],
    }, w.userId);
    expect(await feeCheck(w, '03')).toMatchObject({ status: 'ok', count: 0 });
    // The Invoice form offers the note with the Invoices that name it.
    const listed = await callRoute(deliveryOrdersRouter, 'get', '/', { query: { partyId: w.customer.id, status: 'NotBillable' } });
    expect(listed.body.data.find((n: { id: string }) => n.id === note.id)).toMatchObject({ noteType: 'CONSIGNMENT_RETURN', consignmentFeeInvoices: [{ invoiceNumber: fee.invoiceNumber }] });
    for (const status of ['Draft', 'Cancelled'] as const) {
      await w.tx.salesInvoice.update({ where: { id: fee.id }, data: { status } });
      expect((await feeCheck(w, '03')).count).toBe(1);
    }
    await w.tx.salesInvoice.update({ where: { id: fee.id }, data: { status: 'Submitted' } });
  }), TIMEOUT);
});

d('the Customer of a run', () => {
  it('is on the list and the detail', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_000 });
    await receiveOwn(w, w.bag, 40, 1_000, 'pcs');
    const run = await runToll(w);
    const list = await callRoute(productionRunsRouter, 'get', '/', { query: { search: run.runNumber } });
    expect(list.body.data[0].consignmentOwner).toEqual(w.customer);
    const detail = await callRoute(productionRunsRouter, 'get', '/:id', { params: { id: run.id } });
    expect(detail.body.consignmentOwner).toEqual(w.customer);
  }), TIMEOUT);
});
