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

import productionRunsRouter from '../../routes/inventory/productionRuns';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { ITEM_CONSIGNED } from '../../services/inventory/consignmentGuard';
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

d('month-end check: return notes without a fee Invoice', () => {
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
      date: w.day('04-02'), partyId: w.customer.id, items: [{ itemName: 'Jasa giling', itemType: 'service', quantity: 1, rate: 500_000 }],
    }, w.userId);
    await w.tx.salesInvoice.update({ where: { id: fee.id }, data: { consignmentReturnId: note.id } });
    expect(await feeCheck(w, '03')).toMatchObject({ status: 'ok', count: 0 });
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
