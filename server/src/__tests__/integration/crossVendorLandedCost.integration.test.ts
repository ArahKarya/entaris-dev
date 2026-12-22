/**
 * Integration test: cross-Supplier landed-cost voucher (E5-R14, PR-7.11b), through the real
 * services on fixtures made here inside a rollback transaction (helpers/purchaseFlowFixture.ts;
 * goods go out through a delivery order billed by a sales invoice, so COGS moves the GL too):
 * - PRD acceptance on the value ledger with the stock whole: STT of paddy from farmer A 10.000 kg
 *   for 50 jt, a hauling invoice of transporter B for 3 jt on that STT -> DR Persediaan gabah 3 jt /
 *   CR Hutang Usaha B, batch cost 5.300/kg through batchUnitCosts, the STT movement unchanged, the
 *   average up, A's accrual untouched; the STT cannot be cancelled meanwhile; cancelling B's invoice
 *   -> batch cost back to 5.000, inventory = GL;
 * - a voucher after part of the batch was sold: the part for goods gone to 5.11, batch cost = book
 *   value (owner decision #23), not 5.300;
 * - voucher -> revision of A's invoice -> voucher cancelled: book = GL;
 * - a revision of the voucher is refused PI_REVISE_LANDED_EXTERNAL (service and approval queue);
 * - two targets of one item, stock below Σ qty: the stock is shared, not counted twice;
 * - voucher, sale, voucher cancelled: the true-up goes to COGS, book = GL;
 * - refused targets: customer-owned or cancelled STT, an STT received after the voucher, an STT the
 *   invoice bills itself (also when queued by a role without approval.bypass);
 * - the picker GET /goods-receipts/landed-targets lists every Supplier's STT lines up to the date.
 * Every scenario ends with assertLedgerInvariant and a clean AP subledger for every Supplier.
 * Fiscal year 2206.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { txPrismaProxy, callRoute, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { bookOf, glBalance } from '../helpers/salesFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertApClean, createPurchaseFlowWorld, createPurchaseLineAccount, invoiceReceipt, journalLinesByRole, piServiceLine, receiveGoods,
  type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null, today: null as string | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
// "Today" of a cancel's value true-up journal and of a revision: the fixture day.
vi.mock('../../utils/businessDate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/businessDate')>();
  return { ...actual, businessToday: (...args: Parameters<typeof actual.businessToday>) => state.today ?? actual.businessToday(...args) };
});
vi.mock('../../services/notificationService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/notificationService')>()),
  notifyAdmins: vi.fn().mockResolvedValue(0),
  notifyUsers: vi.fn().mockResolvedValue(0),
}));

import { prisma as appPrisma } from '../../lib/prisma';
import { systemAccounts } from '../../services/systemAccounts';
import { batchUnitCosts } from '../../services/inventory/inventoryLedger';
import { findInventoryGlDiffs } from '../../services/inventory/inventoryGlCheck';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { PI_REVISE_LANDED_EXTERNAL, revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { GR_LANDED_COST_ACTIVE, cancelGoodsReceiptInTx } from '../../services/goodsReceiptCancel';
import { PI_LANDED_TARGET_AFTER_INVOICE, PI_LANDED_TARGET_INVALID } from '../../services/purchaseLandedTargets';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { BusinessError } from '../../utils/errors';
import purchaseRouter from '../../routes/purchase';
import goodsReceiptsRouter from '../../routes/goodsReceipts';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2206;
const DAY = `${YEAR}-03-10`;
const LATER = `${YEAR}-03-20`;
/** The revision clock: the revision journal is dated the day it is made. */
const REVISION_AT = `${YEAR}-03-25T03:00:00Z`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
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
  /** A third Supplier, e.g. a second farmer. */
  supplierC: { id: string };
  hauling: { id: string };
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = DAY;
      try {
        const base = await createPurchaseFlowWorld(tx, YEAR);
        const customer = await tx.party.create({ data: { name: `IT-LCV Customer ${Date.now()}`, partyType: 'Customer', isActive: true } });
        const supplierC = await tx.party.create({ data: { name: `IT-LCV Supplier C ${Date.now()}`, partyType: 'Supplier', isActive: true } });
        const hauling = await createPurchaseLineAccount(tx);
        const w = { ...base, customer: { id: customer.id }, supplierC: { id: supplierC.id }, hauling };
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(REVISION_AT));
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
        await assertApClean(tx, [w.supplierA.id, w.supplierB.id, w.supplierC.id]);
      } finally {
        vi.useRealTimers();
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

const money = (v: Decimal.Value | { toString(): string }) => new Decimal(v.toString()).toFixed(2);
const trail = (w: World) => ({ cancelledById: w.userId, cancelReason: null });

/** The payload of transporter B's hauling invoice: one landed-cost line spread over `targets`. */
function voucherPayload(w: World, input: { amount: number; targets: string[]; basis?: 'DPP' | 'QTY'; day?: string }) {
  return {
    date: input.day ?? DAY,
    partyId: w.supplierB.id,
    items: [{
      ...piServiceLine(w.hauling.id, { itemName: 'Angkut gabah', rate: input.amount, isLandedCost: true }),
      landedTargets: input.targets.map((goodsReceiptItemId) => ({ goodsReceiptItemId })),
      ...(input.basis ? { landedBasis: input.basis } : {}),
    }],
  };
}

function voucher(tx: Tx, w: World, input: Parameters<typeof voucherPayload>[1]) {
  return submitPurchaseInvoiceInTx(tx, voucherPayload(w, input) as never, w.userId);
}

/** Book value of the item, which must agree with the GL of its inventory account and the GL check. */
async function bookAndGl(tx: Tx, w: World) {
  const book = await bookOf(tx, w.item.id);
  expect(money(await glBalance(tx, w.accounts.inventory.id))).toBe(book.value);
  const check = await findInventoryGlDiffs(tx, { accountIds: [w.accounts.inventory.id] });
  expect(check.accounts.map((a) => money(a.difference))).toEqual(['0.00']);
  return book;
}

async function pnl(tx: Tx, w: World) {
  return { cogs: money(await glBalance(tx, w.accounts.cogs.id)), ppv: money(await glBalance(tx, w.accounts.ppv.id)) };
}

async function batchCost(tx: Tx, movementId: string): Promise<string> {
  const row = await tx.stockMovement.findUniqueOrThrow({ where: { id: movementId } });
  return (await batchUnitCosts(tx, [row])).get(row.id)!.toFixed(2);
}

/** Σ debit and Σ credit of the live lines of JV-<invoice> on one account. */
async function journalOn(tx: Tx, invoiceNumber: string, accountId: string) {
  const sum = await tx.journalItem.aggregate({
    where: { journalEntry: { entryNumber: `JV-${invoiceNumber}` }, accountId }, _sum: { debit: true, credit: true },
  });
  return [money(sum._sum.debit?.toString() ?? 0), money(sum._sum.credit?.toString() ?? 0)];
}

async function revaluationsOf(tx: Tx, invoiceId: string) {
  const rows = await tx.stockMovement.findMany({
    where: { referenceId: invoiceId, movementType: 'Revaluation', isCancelled: false }, orderBy: { createdAt: 'asc' },
  });
  return rows.map((r) => [r.referenceType, money(r.valueDelta), r.adjustsMovementId] as const);
}

/** Goods out through a delivery order billed by a sales invoice (COGS journal at the average). */
async function sell(tx: Tx, w: World, qty: number) {
  const doc = await submitDeliveryOrderInTx(tx, {
    date: DAY, partyId: w.customer.id,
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

/** A row of `landedAllocations` on GET /purchase/invoices/:id. */
interface InvoiceAllocationBody {
  purchaseInvoiceItemId: string; basis: string; basisValue: string; amount: string; isCancelled: boolean;
  revision: { seq: number } | null;
  goodsReceiptItem: { id: string; goodsReceipt: { sttNumber: string; supplier: { id: string } } };
}

/** A row of `items[].landedAllocations` on GET /goods-receipts/:id. */
interface ReceiptAllocationBody {
  basis: string; amount: string; isCancelled: boolean;
  purchaseInvoice: { invoiceNumber: string; supplier: { id: string } };
  purchaseInvoiceItem: { itemName: string } | null;
}

/** Farmer A's STT of 10.000 kg paddy @5.000 (50 jt accrued to A). */
function paddyFromA(tx: Tx, w: World) {
  return receiveGoods(tx, w, { day: DAY, lines: [{ qty: 10_000, lockedUnitCost: 5_000 }] });
}

d('cross-Supplier landed-cost voucher (E5-R14, PR-7.11b)', () => {
  it('PRD acceptance: hauling 3 jt of B on A\'s 10.000 kg -> DR Persediaan 3 jt, batch 5.300/kg; cancel -> 5.000', async () => {
    await inWorld(async (tx, w) => {
      const stt = await paddyFromA(tx, w);
      const line = stt.lines[0];
      const accruedBefore = money(await glBalance(tx, (await systemAccounts.getAccount('ACCRUED_PAYABLE')).id));

      const pi = await voucher(tx, w, { amount: 3_000_000, targets: [line.id] });
      expect(pi.partyId).toBe(w.supplierB.id);
      expect(money(pi.grandTotal)).toBe('3000000.00');
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.inventory.id)).toEqual(['3000000.00', '0.00']);
      expect(money((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'AP')).credit)).toBe('3000000.00');
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.ppv.id)).toEqual(['0.00', '0.00']);
      // A's accrual is not touched.
      expect(money((await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'ACCRUED_PAYABLE')).debit)).toBe('0.00');
      expect(money(await glBalance(tx, (await systemAccounts.getAccount('ACCRUED_PAYABLE')).id))).toBe(accruedBefore);

      expect(await revaluationsOf(tx, pi.id)).toEqual([['PurchaseLandedCost', '3000000.00', line.stockMovementId]]);
      const sttRow = await tx.stockMovement.findUniqueOrThrow({ where: { id: line.stockMovementId! } });
      expect(money(sttRow.totalValue)).toBe('50000000.00');
      expect(await batchCost(tx, line.stockMovementId!)).toBe('5300.00');
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10000.000', value: '53000000.00', average: '5300.000000' });

      const [revaluation] = await tx.stockMovement.findMany({ where: { referenceId: pi.id, movementType: 'Revaluation' } });
      const rows = await tx.purchaseLandedCostAllocation.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect(rows.map((r) => [r.goodsReceiptItemId, r.basis, money(r.basisValue), money(r.amount), r.stockMovementId, r.revisionId, r.isCancelled]))
        .toEqual([[line.id, 'DPP', '50000000.00', '3000000.00', revaluation!.id, null, false]]);

      // A's STT cannot be cancelled while the voucher is active.
      expect(await codeOf(inRouteTx((t) => cancelGoodsReceiptInTx(t, stt.id, w.userId)))).toBe(`409 ${GR_LANDED_COST_ACTIVE}`);

      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      expect(await batchCost(tx, line.stockMovementId!)).toBe('5000.00');
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10000.000', value: '50000000.00', average: '5000.000000' });
      expect((await tx.purchaseLandedCostAllocation.findMany({ where: { purchaseInvoiceId: pi.id } })).every((r) => r.isCancelled)).toBe(true);
    });
  });

  it('a voucher after part of the batch was sold: the sold part to 5.11, batch cost = book value', async () => {
    await inWorld(async (tx, w) => {
      const stt = await paddyFromA(tx, w);
      await sell(tx, w, 4_000);
      const before = await pnl(tx, w);

      const pi = await voucher(tx, w, { amount: 3_000_000, targets: [stt.lines[0].id], basis: 'QTY' });
      // 6.000 of 10.000 kg left: 1,8 jt into stock, 1,2 jt to 5.11, nothing to COGS.
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.inventory.id)).toEqual(['1800000.00', '0.00']);
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.ppv.id)).toEqual(['1200000.00', '0.00']);
      expect(await pnl(tx, w)).toEqual({ cogs: before.cogs, ppv: money(new Decimal(before.ppv).plus(1_200_000)) });
      expect(await batchCost(tx, stt.lines[0].stockMovementId!)).toBe('5180.00');
      expect(await bookAndGl(tx, w)).toEqual({ stock: '6000.000', value: '31800000.00', average: '5300.000000' });
      const [row] = await tx.purchaseLandedCostAllocation.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect([row!.basis, money(row!.basisValue), money(row!.amount)]).toEqual(['QTY', '10000.00', '3000000.00']);
    });
  });

  it('voucher -> revision of A\'s invoice -> voucher cancelled: book = GL', async () => {
    await inWorld(async (tx, w) => {
      const stt = await paddyFromA(tx, w);
      const piA = await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 10_000, rate: 5_000 }] });
      const pi = await voucher(tx, w, { amount: 3_000_000, targets: [stt.lines[0].id] });
      const [lineA] = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: piA.id } });

      await inRouteTx((t) => revisePurchaseInvoiceInTx(t, {
        invoiceId: piA.id, lines: [{ itemId: lineA!.id, newRate: 5_100 }], reason: 'Harga final dari petani',
      }, w.userId));
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10000.000', value: '54000000.00', average: '5400.000000' });

      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10000.000', value: '51000000.00', average: '5100.000000' });
      expect(await batchCost(tx, stt.lines[0].stockMovementId!)).toBe('5100.00');
    });
  });

  it('a revision of the voucher is refused PI_REVISE_LANDED_EXTERNAL, also when queued', async () => {
    await inWorld(async (tx, w) => {
      const stt = await paddyFromA(tx, w);
      const pi = await voucher(tx, w, { amount: 3_000_000, targets: [stt.lines[0].id] });
      const [haul] = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
      const body = { lines: [{ itemId: haul!.id, newRate: 3_500_000 }], reason: 'Ongkos angkut naik dari transporter' };

      expect(await codeOf(inRouteTx((t) => revisePurchaseInvoiceInTx(t, { invoiceId: pi.id, ...body }, w.userId))))
        .toBe(`400 ${PI_REVISE_LANDED_EXTERNAL}`);
      const staff = await createCapUser(tx, [], { perms: { purchase_invoice: 'edit' } });
      const queued = await callRoute(purchaseRouter, 'post', '/:id/revise-price', { params: { id: pi.id }, body, ...staff });
      expect([queued.status, queued.body?.code]).toEqual([400, PI_REVISE_LANDED_EXTERNAL]);
      expect(await tx.approvalRequest.count({ where: { documentId: pi.id } })).toBe(0);

      // Cancelled, the voucher's rows no longer stand in the way of the target or a new voucher.
      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10000.000', value: '50000000.00', average: '5000.000000' });
    });
  });

  it('two targets of one item, stock below Σ qty: the stock is shared, not counted twice', async () => {
    await inWorld(async (tx, w) => {
      const fromA = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 1_000, lockedUnitCost: 5_000 }] });
      const fromC = await receiveGoods(tx, w, { day: DAY, partyId: w.supplierC.id, lines: [{ qty: 1_000, lockedUnitCost: 5_000 }] });
      await sell(tx, w, 1_500);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '500.000', value: '2500000.00', average: '5000.000000' });

      // 100.000 per target over 1.000 kg each; 500 kg left: 250 kg per target -> 25.000 each into stock.
      const pi = await voucher(tx, w, { amount: 200_000, targets: [fromA.lines[0].id, fromC.lines[0].id], basis: 'QTY' });
      expect((await revaluationsOf(tx, pi.id)).map(([, v]) => v)).toEqual(['25000.00', '25000.00']);
      expect(await journalOn(tx, pi.invoiceNumber, w.accounts.ppv.id)).toEqual(['150000.00', '0.00']);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '500.000', value: '2550000.00', average: '5100.000000' });
    });
  });

  it('voucher, sale, voucher cancelled: the true-up of the sold part goes to COGS', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 1_000, lockedUnitCost: 5_000 }] });
      const pi = await voucher(tx, w, { amount: 100_000, targets: [stt.lines[0].id] });
      await sell(tx, w, 400);
      expect(await pnl(tx, w)).toEqual({ cogs: '2040000.00', ppv: '0.00' });

      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      // The 400 kg took 40.000 of the voucher: given back to COGS; 600 kg left at 5.000.
      expect(await pnl(tx, w)).toEqual({ cogs: '2000000.00', ppv: '0.00' });
      expect(await bookAndGl(tx, w)).toEqual({ stock: '600.000', value: '3000000.00', average: '5000.000000' });
    });
  });

  it('refuses targets that cannot take landed cost', async () => {
    await inWorld(async (tx, w) => {
      const owned = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
      await tx.goodsReceipt.update({ where: { id: owned.id }, data: { isCustomerOwned: true } });
      const cancelled = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
      await inRouteTx((t) => cancelGoodsReceiptInTx(t, cancelled.id, w.userId));
      const late = await receiveGoods(tx, w, { day: LATER, lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
      const own = await receiveGoods(tx, w, { day: DAY, partyId: w.supplierB.id, lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
      const submit = (payload: unknown) => codeOf(inRouteTx((t) => submitPurchaseInvoiceInTx(t, payload as never, w.userId)));

      expect(await submit(voucherPayload(w, { amount: 50_000, targets: [owned.lines[0].id] }))).toBe(`400 ${PI_LANDED_TARGET_INVALID}`);
      expect(await submit(voucherPayload(w, { amount: 50_000, targets: [cancelled.lines[0].id] }))).toBe(`400 ${PI_LANDED_TARGET_INVALID}`);
      expect(await submit(voucherPayload(w, { amount: 50_000, targets: [late.lines[0].id] }))).toBe(`400 ${PI_LANDED_TARGET_AFTER_INVOICE}`);
      // Dated on the STT's day it is accepted.
      expect(await submit(voucherPayload(w, { amount: 50_000, targets: [late.lines[0].id], day: LATER }))).toBe('NO_ERROR');

      // An STT the invoice bills itself takes a landed-cost line without targets.
      const both = voucherPayload(w, { amount: 50_000, targets: [own.lines[0].id] });
      const withOwn = {
        ...both,
        items: [...both.items, {
          itemName: w.item.name, inventoryItemId: w.item.id, warehouseId: w.warehouse.id, quantity: 100, unit: w.item.unit,
          rate: 5_000, goodsReceiptItemId: own.lines[0].id,
        }],
      };
      expect(await submit(withOwn)).toBe(`400 ${PI_LANDED_TARGET_INVALID}`);

      // A role without approval.bypass is refused before the payload is queued.
      const staff = await createCapUser(tx, [], { perms: { purchase_invoice: 'edit' } });
      const queued = await callRoute(purchaseRouter, 'post', '/', {
        body: voucherPayload(w, { amount: 50_000, targets: [late.lines[0].id] }), ...staff,
      });
      expect([queued.status, queued.body?.code]).toEqual([400, PI_LANDED_TARGET_AFTER_INVOICE]);
      expect(await tx.approvalRequest.count({ where: { requestedBy: staff.userId } })).toBe(0);
      const ownedQueued = await callRoute(purchaseRouter, 'post', '/', {
        body: voucherPayload(w, { amount: 50_000, targets: [owned.lines[0].id] }), ...staff,
      });
      expect([ownedQueued.status, ownedQueued.body?.code]).toEqual([400, PI_LANDED_TARGET_INVALID]);
    });
  });

  it('GET /goods-receipts/landed-targets lists every Supplier\'s STT lines up to the date', async () => {
    await inWorld(async (tx, w) => {
      const fromA = await paddyFromA(tx, w);
      const fromC = await receiveGoods(tx, w, { day: DAY, partyId: w.supplierC.id, lines: [{ qty: 1_000, lockedUnitCost: 4_000 }] });
      const late = await receiveGoods(tx, w, { day: LATER, lines: [{ qty: 100, lockedUnitCost: 5_000 }] });
      await voucher(tx, w, { amount: 3_000_000, targets: [fromA.lines[0].id] });

      // The route also needs purchase_invoice view (the mount checks goods_receipt).
      const viewer = await createCapUser(tx, [], { perms: { purchase_invoice: 'view' } });
      const noRight = await createCapUser(tx, [], { perms: { goods_receipt: 'view' } });
      expect((await callRoute(goodsReceiptsRouter, 'get', '/landed-targets', { query: { date: DAY }, ...noRight })).status).toBe(403);
      const res = await callRoute(goodsReceiptsRouter, 'get', '/landed-targets', {
        query: { date: DAY, search: w.item.name, limit: '200' }, ...viewer,
      });
      expect(res.status).toBe(200);
      const mine = (res.body.data as Array<Record<string, unknown>>)
        .filter((r) => [fromA.id, fromC.id, late.id].includes(r.goodsReceiptId as string))
        .map((r) => [r.goodsReceiptItemId, (r.supplier as { id: string }).id, r.value, r.landedCarried])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      expect(mine).toEqual([
        [fromA.lines[0].id, w.supplierA.id, '50000000.00', '3000000.00'],
        [fromC.lines[0].id, w.supplierC.id, '4000000.00', '0.00'],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));

      const bad = await callRoute(goodsReceiptsRouter, 'get', '/landed-targets', { query: { date: '10-03-2206' }, ...viewer });
      expect(bad.status).toBe(400);
    });
  });

  it('the invoice and STT details show the allocations of a voucher (PR-7.11c)', async () => {
    await inWorld(async (tx, w) => {
      const stt = await paddyFromA(tx, w);
      const line = stt.lines[0];
      const pi = await voucher(tx, w, { amount: 3_000_000, targets: [line.id], basis: 'QTY' });
      const viewer = await createCapUser(tx, [], { perms: { purchase_invoice: 'view', goods_receipt: 'view' } });

      const [haul] = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
      const invoice = await callRoute(purchaseRouter, 'get', '/:id', { params: { id: pi.id }, ...viewer });
      expect(invoice.status).toBe(200);
      const rows = invoice.body.landedAllocations as InvoiceAllocationBody[];
      expect(rows.map((r) => [
        r.purchaseInvoiceItemId, r.basis, money(r.basisValue), money(r.amount), r.isCancelled, r.revision,
        r.goodsReceiptItem.id, r.goodsReceiptItem.goodsReceipt.sttNumber, r.goodsReceiptItem.goodsReceipt.supplier.id,
      ])).toEqual([[haul!.id, 'QTY', '10000.00', '3000000.00', false, null, line.id, stt.sttNumber, w.supplierA.id]]);

      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      const receipt = await callRoute(goodsReceiptsRouter, 'get', '/:id', { params: { id: stt.id }, ...viewer });
      expect(receipt.status).toBe(200);
      const taken = (receipt.body.items as Array<{ landedAllocations: ReceiptAllocationBody[] }>)[0]!.landedAllocations;
      expect(taken.map((r) => [r.basis, money(r.amount), r.isCancelled, r.purchaseInvoice.invoiceNumber, r.purchaseInvoice.supplier.id, r.purchaseInvoiceItem?.itemName]))
        .toEqual([['QTY', '3000000.00', true, pi.invoiceNumber, w.supplierB.id, 'Angkut gabah']]);
    });
  });
});
