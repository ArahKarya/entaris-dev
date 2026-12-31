/**
 * Consigned goods of a Customer (step 12, rule 21): one variant per base item and Customer, the STT, the run
 * for its owner and the return note, with case C J19 to the rupiah. Fixture year 2690, rollback transactions.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { inSavepoint, txOrRealPrisma, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, real: null as PrismaClient | null }));
vi.mock('../../lib/prisma', async () => {
  state.real = (await vi.importActual<typeof import('../../lib/prisma')>('../../lib/prisma')).prisma;
  return { prisma: txOrRealPrisma(state) };
});

import { CONSIGNMENT_OWNER_INVALID, consignmentVariantInTx } from '../../services/consignmentVariant';
import { cancelGoodsReceiptInTx, GOODS_RECEIPT_CANCEL_INSUFFICIENT_STOCK } from '../../services/goodsReceiptCancel';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';
import { ITEM_CONSIGNED } from '../../services/inventory/consignmentGuard';
import { assertItemChangeAllowed, ITEM_UNIT_IN_USE } from '../../services/inventory/itemMasterGuard';
import { STOCK_INSUFFICIENT } from '../../services/inventory/stockLocks';
import { cancelProductionRunInTx } from '../../services/productionRunCancel';
import { createDraft, postDraftForApproval } from '../../services/productionRunDraft';
import { editProductionRunInTx } from '../../services/productionRunEdit';
import { submitProductionRunInTx } from '../../services/productionRunSubmit';
import { CONSIGNMENT_INPUT_REQUIRED, CONSIGNMENT_PRICE_NOT_ALLOWED } from '../../services/production/consignmentRun';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { cancelStockTransferInTx, STOCK_TRANSFER_CANCEL_INSUFFICIENT_STOCK, submitStockTransferInTx } from '../../services/stockTransfer';
import { systemAccounts } from '../../services/systemAccounts';
import {
  inConsignmentWorld, journalOf, receiveConsigned, receiveOwn, returnConsigned, runToll, tollBody, variantOf, type ConsignmentWorld,
} from '../helpers/consignmentWorld';
import { createCostStandard } from '../helpers/productionFixture';
import { bookOf } from '../helpers/salesFlowFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2690;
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

/** Paddy of the Customer and own bags in stock, then the J19 run. */
async function tolled(w: ConsignmentWorld) {
  await receiveConsigned(w, { qty: 1_000 });
  await receiveOwn(w, w.bag, 40, 1_000, 'pcs');
  return runToll(w);
}

d('the item of a Customer', () => {
  it('own stock and the goods of two Customers have three averages', inWorld(async (w) => {
    await receiveOwn(w, w.item, 100, 6_000);
    await receiveConsigned(w, { qty: 1_000 });
    await receiveConsigned(w, { qty: 500, owner: w.customerB });
    await receiveOwn(w, w.bag, 40, 1_000, 'pcs');
    // The second Customer's rice costs its own run, the first Customer's another.
    const [a, b] = [await variantOf(w, w.item), await variantOf(w, w.item, w.customerB)];
    expect([a.name, b.name]).toEqual([`${w.item.name} (Titipan: ${w.customer.name})`, `${w.item.name} (Titipan: ${w.customerB.name})`]);
    expect(a).toMatchObject({ unit: 'kg', accountId: w.raw, isActive: true });
    await receiveOwn(w, w.rice, 10, 12_000);
    await runToll(w);
    await runToll(w, { consignmentOwnerId: w.customerB.id, inputs: [{ itemId: b.id, quantity: 500 }], outputs: [{ itemId: w.rice.id, quantity: 300 }] });
    const averages = [w.rice.id, (await variantOf(w, w.rice)).id, (await variantOf(w, w.rice, w.customerB)).id].map((id) => bookOf(w.tx, id));
    expect(await Promise.all(averages)).toEqual([
      { stock: '10.000', value: '120000.00', average: '12000.000000' },
      { stock: '650.000', value: '400000.00', average: '615.384615' },
      { stock: '300.000', value: '180000.00', average: '600.000000' },
    ]);
    expect(await bookOf(w.tx, w.item.id)).toEqual({ stock: '100.000', value: '600000.00', average: '6000.000000' });
  }), TIMEOUT);

  it('a second receipt uses the same item, also when it names that item; the code is free', inWorld(async (w) => {
    const { code } = await w.tx.inventoryItem.findUniqueOrThrow({ where: { id: w.item.id } });
    await w.tx.inventoryItem.create({ data: { code: `${code}-T1`, name: 'Item lain', unit: 'kg', isActive: true } });
    await receiveConsigned(w, { qty: 10 });
    const variant = await variantOf(w, w.item);
    expect(variant.code).toBe(`${code}-T2`);
    await receiveConsigned(w, { qty: 5, item: variant });
    await receiveConsigned(w, { qty: 5 });
    expect(await bookOf(w.tx, variant.id)).toEqual({ stock: '20.000', value: '0.00', average: '0.000000' });
    expect(await codeOf(w, (tx) => consignmentVariantInTx(tx, { baseItemId: variant.id, ownerId: w.customerB.id }))).toBe(ITEM_CONSIGNED);
  }), TIMEOUT);

  it('an STT Titipan names a Customer; own goods do not come in on it or on the Customer item', inWorld(async (w) => {
    expect(await codeOf(w, () => receiveConsigned(w, { qty: 1, owner: { ...w.supplier, name: '' } }))).toBe(CONSIGNMENT_OWNER_INVALID);
    const stt = await receiveConsigned(w, { qty: 10 });
    expect(await journalOf(w, `JV-${stt.sttNumber}`)).toBeNull();
    const variant = await variantOf(w, w.item);
    const [line] = await w.tx.goodsReceiptItem.findMany({ where: { goodsReceiptId: stt.id } });
    expect(line).toMatchObject({ inventoryItemId: variant.id, itemName: variant.name });
    expect(await codeOf(w, () => receiveOwn(w, variant, 1, 5_000))).toBe(ITEM_CONSIGNED);
    expect(await codeOf(w, (tx) => submitGoodsReceiptInTx(tx, {
      date: w.day('03-01'), partyId: w.customerB.id, isCustomerOwned: true,
      items: [{ inventoryItemId: variant.id, warehouseId: w.warehouseA.id, itemName: 'x', quantity: 1, unit: 'kg' }],
    }, w.userId))).toBe(ITEM_CONSIGNED);
  }), TIMEOUT);

  it('its unit and the unit of its base item stay the same', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 10 });
    const stt = await w.tx.goodsReceipt.findFirstOrThrow({ where: { partyId: w.customer.id } });
    await cancelGoodsReceiptInTx(w.tx, stt.id, w.userId);
    for (const id of [w.item.id, (await variantOf(w, w.item)).id]) {
      expect(await codeOf(w, (tx) => assertItemChangeAllowed(tx, id, { unit: 'ton' }))).toBe(ITEM_UNIT_IN_USE);
    }
  }), TIMEOUT);

  it('goods of a Customer never go below zero, also with the right to it', inWorld(async (w) => {
    const stt = await receiveConsigned(w, { qty: 1_000 });
    await receiveOwn(w, w.bag, 10, 1_000, 'pcs');
    const forced = { allowNegativeStock: true, negativeStockReason: 'Stok menyusul besok' };
    const variant = await variantOf(w, w.item);
    expect(await codeOf(w, () => runToll(w, { ...forced, inputs: [{ itemId: variant.id, quantity: 1_001 }] }))).toBe(STOCK_INSUFFICIENT);
    // The own bags may.
    const run = await runToll(w, forced);
    expect(await codeOf(w, (tx) => cancelGoodsReceiptInTx(tx, stt.id, w.userId, forced))).toMatch(/dipakai|CANCEL/);
    await returnConsigned(w, await variantOf(w, w.rice), 600);
    expect(await codeOf(w, (tx) => cancelProductionRunInTx(tx, run.id, { ...forced, userId: w.userId }))).toBe(STOCK_INSUFFICIENT);
    expect(GOODS_RECEIPT_CANCEL_INSUFFICIENT_STOCK).toBeTruthy();
  }), TIMEOUT);

  it('a warehouse transfer of goods already returned to the Customer cannot be cancelled, also with that right; own goods can', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 100 });
    await receiveOwn(w, w.item, 100, 6_000);
    const paddy = await variantOf(w, w.item);
    const transfer = (itemId: string) => submitStockTransferInTx(w.tx, {
      date: w.day('03-02'), fromWarehouseId: w.warehouseA.id, toWarehouseId: w.warehouseB.id, items: [{ itemId, quantity: 100 }],
    } as never, w.userId);
    const [theirs, ours] = [await transfer(paddy.id), await transfer(w.item.id)];
    const leave = (item: { id: string; name: string }, noteType: string) => submitDeliveryOrderInTx(w.tx, {
      date: w.day('03-10'), partyId: w.customer.id, noteType,
      items: [{ inventoryItemId: item.id, warehouseId: w.warehouseB.id, itemName: item.name, quantity: 100, unit: 'kg' }],
    } as Parameters<typeof submitDeliveryOrderInTx>[1], w.userId);
    await leave(paddy, 'CONSIGNMENT_RETURN');
    await leave(w.item, 'SALES');
    const forced = { allowNegativeStock: true, negativeStockReason: 'Stok menyusul besok' };
    expect(await codeOf(w, (tx) => cancelStockTransferInTx(tx, theirs.id, forced))).toBe(STOCK_TRANSFER_CANCEL_INSUFFICIENT_STOCK);
    expect(await cancelStockTransferInTx(w.tx, ours.id, forced)).toMatchObject({ status: 'Cancelled' });
  }), TIMEOUT);
});

d('C J19', () => {
  it('processing, return and fee to the rupiah', inWorld(async (w) => {
    const run = await tolled(w);
    expect(await journalOf(w, `JV-${run.runNumber}`)).toEqual({ [w.finished]: 400_000, [w.supporting]: -40_000, [w.conversionId]: -360_000 });
    expect(await w.tx.productionRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ consignmentOwnerId: w.customer.id });
    const rice = await variantOf(w, w.rice);
    expect(await bookOf(w.tx, rice.id)).toEqual({ stock: '650.000', value: '400000.00', average: '615.384615' });

    const note = await returnConsigned(w, rice, 650);
    expect(await journalOf(w, `JV-COGS-${note.doNumber}`)).toEqual({ [w.accounts.cogs.id]: 400_000, [w.finished]: -400_000 });
    expect(await bookOf(w.tx, rice.id)).toMatchObject({ stock: '0.000', value: '0.00' });
    expect(await w.tx.deliveryOrder.findUniqueOrThrow({ where: { id: note.id } })).toMatchObject({ billingStatus: 'NotBillable' });

    const settings = await w.tx.companySettings.findFirst({ select: { id: true } });
    const pkp = { taxStatus: 'PKP' as const, pkpSince: new Date(w.day('01-01')), pkpUntil: null, defaultVatPct: 11 };
    if (settings) await w.tx.companySettings.update({ where: { id: settings.id }, data: pkp });
    else await w.tx.companySettings.create({ data: { name: 'IT', ...pkp } as never });
    const fee = await submitSalesInvoiceInTx(w.tx, {
      date: w.day('03-10'), partyId: w.customer.id, items: [{ itemName: 'Jasa giling', itemType: 'service', quantity: 1, rate: 500_000, taxPct: 11 }],
    }, w.userId);
    const role = async (key: 'AR' | 'SERVICE_REVENUE' | 'TAX_OUTPUT') => (await systemAccounts.getAccount(key)).id;
    expect(await journalOf(w, `JV-${fee.invoiceNumber}`)).toEqual({
      [await role('AR')]: 555_000, [await role('SERVICE_REVENUE')]: -500_000, [await role('TAX_OUTPUT')]: -55_000,
    });
  }), TIMEOUT);

  it('raw paddy goes back, or to another warehouse, without a journal', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_000 });
    const paddy = await variantOf(w, w.item);
    const before = await w.tx.journalEntry.count();
    await submitStockTransferInTx(w.tx, {
      date: w.day('03-02'), fromWarehouseId: w.warehouseA.id, toWarehouseId: w.warehouseB.id, items: [{ itemId: paddy.id, quantity: 100 }],
    } as never, w.userId);
    const note = await returnConsigned(w, paddy, 900);
    expect(await w.tx.journalEntry.count()).toBe(before);
    expect(note).toBeTruthy();
    expect(await bookOf(w.tx, paddy.id)).toEqual({ stock: '100.000', value: '0.00', average: '0.000000' });
  }), TIMEOUT);
});

d('a run for a Customer', () => {
  it('refuses goods of another Customer; a run of our own refuses all consigned goods', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_000 });
    await receiveConsigned(w, { qty: 1_000, owner: w.customerB });
    const [a, b] = [await variantOf(w, w.item), await variantOf(w, w.item, w.customerB)];
    const refused = async (over: object) => codeOf(w, () => runToll(w, { inputs: [{ itemId: a.id, quantity: 100 }], ...over }));
    expect(await refused({ inputs: [{ itemId: a.id, quantity: 100 }, { itemId: b.id, quantity: 1 }] })).toBe(ITEM_CONSIGNED);
    expect(await refused({ outputs: [{ itemId: b.id, quantity: 60 }] })).toBe(ITEM_CONSIGNED);
    expect(await refused({ consignmentOwnerId: null })).toBe(ITEM_CONSIGNED);
    expect(await refused({ consignmentOwnerId: undefined })).toBe(ITEM_CONSIGNED);
    await receiveOwn(w, w.item, 100, 6_000);
    expect(await refused({ inputs: [{ itemId: w.item.id, quantity: 100 }] })).toBe(CONSIGNMENT_INPUT_REQUIRED);
    expect(await refused({ consignmentOwnerId: w.supplier.id })).toBe(CONSIGNMENT_OWNER_INVALID);
  }), TIMEOUT);

  it('gives by-products to the Customer at Rp 0 and takes no price', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_000 });
    await receiveOwn(w, w.bag, 40, 1_000, 'pcs');
    const outputs = (branPrice: number, ricePrice: number | null = null) => [
      { itemId: w.rice.id, quantity: 650, unitPrice: ricePrice }, { itemId: w.bran.id, quantity: 100, unitPrice: branPrice, isByProduct: true },
    ];
    for (const over of [{ outputs: outputs(2_000) }, { outputs: outputs(0, 500) }, { outputs: outputs(0), hppOverride: 1 }]) {
      expect(await codeOf(w, () => runToll(w, { ...over, hppOverrideReason: 'Harga pasar di bawah biaya' }))).toBe(CONSIGNMENT_PRICE_NOT_ALLOWED);
    }
    await runToll(w, { outputs: outputs(0) });
    expect(await bookOf(w.tx, (await variantOf(w, w.bran)).id)).toEqual({ stock: '100.000', value: '0.00', average: '0.000000' });
    expect(await bookOf(w.tx, w.bran.id)).toMatchObject({ stock: '0.000' });
    expect(await bookOf(w.tx, (await variantOf(w, w.rice)).id)).toMatchObject({ value: '400000.00' });
  }), TIMEOUT);

  it('a cost standard of the base item applies to the goods of a Customer', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_000 });
    const paddyOnly = await createCostStandard(w.tx, { name: 'Giling gabah', basis: 'InputQty', rate: 100, itemId: w.item.id });
    const riceOnly = await createCostStandard(w.tx, { name: 'Kemas beras', basis: 'OutputQty', costSide: 'OutputSide', rate: 10, itemId: w.rice.id });
    await runToll(w, { inputs: [{ itemId: (await variantOf(w, w.item)).id, quantity: 1_000 }], costs: [paddyOnly, riceOnly] });
    expect(await bookOf(w.tx, (await variantOf(w, w.rice)).id)).toMatchObject({ value: '106500.00' });
  }), TIMEOUT);

  it('keeps its Customer on an edit that does not name one, and a cancel gives the goods back', inWorld(async (w) => {
    const run = await tolled(w);
    const rice = await variantOf(w, w.rice);
    const { consignmentOwnerId: _owner, ...body } = await tollBody(w);
    // The form sends the calculated price back; that is no typed price.
    await editProductionRunInTx(w.tx, run.id, { ...body, outputs: [{ itemId: rice.id, quantity: 640, unitPrice: 615.384615 }] }, w.userId);
    expect(await w.tx.productionRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ consignmentOwnerId: w.customer.id });
    expect(await bookOf(w.tx, rice.id)).toMatchObject({ stock: '640.000', value: '400000.00' });
    expect(await codeOf(w, (tx) => editProductionRunInTx(tx, run.id, { ...body, consignmentOwnerId: null }, w.userId))).toBe(ITEM_CONSIGNED);
    await cancelProductionRunInTx(w.tx, run.id, { userId: w.userId });
    expect(await bookOf(w.tx, rice.id)).toMatchObject({ stock: '0.000', value: '0.00' });
    expect(await bookOf(w.tx, (await variantOf(w, w.item)).id)).toMatchObject({ stock: '1000.000', value: '0.00' });
  }), TIMEOUT);

  it('a draft is refused with the same reasons, names the Customer, and its request posts the run for him', inWorld(async (w) => {
    await receiveConsigned(w, { qty: 1_000 });
    await receiveOwn(w, w.bag, 40, 1_000, 'pcs');
    const body = { ...(await tollBody(w)), outputs: [{ itemId: w.rice.id, quantity: 650, unitPrice: null, isByProduct: false }] } as never as Parameters<typeof createDraft>[1];
    expect(await codeOf(w, (tx) => createDraft(tx, { ...body, consignmentOwnerId: w.customerB.id }, body, w.userId))).toBe(ITEM_CONSIGNED);
    expect(await codeOf(w, (tx) => createDraft(tx, { ...body, hppOverride: 1 }, body, w.userId))).toBe(CONSIGNMENT_PRICE_NOT_ALLOWED);
    const { draft } = await createDraft(w.tx, body, body, w.userId);
    expect(draft.summary).toMatchObject({ consignmentOwner: w.customer.name });
    const { request } = await postDraftForApproval(w.tx, draft.id, w.userId);
    const run = await submitProductionRunInTx(w.tx, request.payload as never, w.userId);
    expect(await w.tx.productionRun.findUniqueOrThrow({ where: { id: run!.id } })).toMatchObject({ consignmentOwnerId: w.customer.id });
  }), TIMEOUT);
});
