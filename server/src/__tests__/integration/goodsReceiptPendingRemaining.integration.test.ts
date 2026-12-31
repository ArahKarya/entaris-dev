/**
 * Integration test: the read paths show what an STT line has left to bill (E5-R12, PR-7.9c).
 *
 * Rollback transaction (helpers/purchaseFlowFixture.ts, stock seeded through seedStock). PO 1.000 kg
 * @ 5.000, STT 1.000 kg on it, PI-1 bills 600 kg partial @ 5.000:
 * - /pending lists the STT with the line's unbilledQty 400 and billingStatus Partial;
 * - the approval context of a queued closing invoice for 400 shows the remainder, the other active
 *   invoice and no double-billing warning; its match compares 400 with the 400 left (Sesuai);
 * - PI-2 closes 400 kg @ 5.100: the same context now shows nothing left and the warning, /pending
 *   drops the STT, the invoice details match each line against the remainder plus what it covered;
 * - the Supplier performance report sums both invoice lines (price variance 400 x 100 = 40.000;
 *   with only the first active line it read 0).
 * STT of two lines, line 1 billed in full: /pending lists the STT with line 2 only.
 * Every scenario ends with assertLedgerInvariant and a clean AP subledger.
 *
 * Fixture year 2213 (unique per file, plan §6.3).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import {
  assertApClean, createPurchaseFlowWorld, invoicePayload, invoiceReceipt, orderPurchase, receiveGoods,
  type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import goodsReceiptsRouter from '../../routes/goodsReceipts';
import approvalsRouter from '../../routes/approvals';
import purchaseRouter from '../../routes/purchase';
import purchasingReportsRouter from '../../routes/reports/purchasing';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 7 §6.3). */
const YEAR = 2213;
const day = (md: string) => `${YEAR}-${md}`;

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

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty: 500, avg: 4_800, date: day('01-02'), fiscalYearId: w.fyId, userId: w.userId });
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
        await assertApClean(tx, [w.supplierA.id]);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** A route's JSON as the client receives it (decimals become strings). */
async function get(router: Parameters<typeof callRoute>[0], path: string, w: PurchaseFlowWorld, opts: { query?: Record<string, string>; params?: Record<string, string> }) {
  const res = await callRoute(router, 'get', path, { ...opts, userId: w.userId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return JSON.parse(JSON.stringify(res.body));
}

const pending = async (w: PurchaseFlowWorld) =>
  (await get(goodsReceiptsRouter, '/pending', w, { query: { partyId: w.supplierA.id } })).data as Array<{
    id: string;
    items: Array<{ id: string; quantity: string; qtyInvoiced: string; unbilledQty: string; billingStatus: string }>;
  }>;

d('read paths show the unbilled remainder (E5-R12)', () => {
  it('STT billed 600 of 1.000 shows 400 left in /pending, the approval context, the match and the Supplier report', async () => {
    await inWorld(async (tx, w) => {
      const po = await orderPurchase(tx, w, { day: day('03-01'), lines: [{ qty: 1_000, rate: 5_000 }] });
      const stt = await receiveGoods(tx, w, {
        day: day('03-02'), purchaseOrderId: po.id, lines: [{ qty: 1_000, purchaseOrderItemId: po.items[0].id }],
      });
      const gri = stt.lines[0].id;
      expect(stt.lines[0].lockedUnitCost.toString()).toBe('5000');

      const pi1 = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: gri, qty: 600, rate: 5_000, billingMode: 'partial' }] });

      const open = (await pending(w)).find((g) => g.id === stt.id);
      expect(open?.items).toHaveLength(1);
      expect(open?.items[0]).toMatchObject({ id: gri, quantity: '1000', qtyInvoiced: '600', unbilledQty: '400', billingStatus: 'Partial' });

      const closing = invoicePayload(w, { day: day('03-06'), lines: [{ goodsReceiptItemId: gri, qty: 400, rate: 5_100, billingMode: 'final' }] });
      const request = await tx.approvalRequest.create({
        data: { documentType: 'PurchaseInvoice', status: 'Pending', amount: 2_040_000, payload: closing, requestedBy: w.userId },
      });
      const ctx1 = await get(approvalsRouter, '/requests/:id/context', w, { params: { id: request.id } });
      expect(ctx1.sttLines[gri]).toMatchObject({
        quantity: 1_000, qtyInvoiced: 600, qtyReturnedUnbilled: 0, unbilledQty: 400, billingStatus: 'Partial',
        invoiceNumbers: [pi1.invoiceNumber], alreadyInvoiced: null,
      });
      expect(ctx1.piMatch.match.lines[0]).toMatchObject({ receiptQty: 400, qtyDiff: 0, status: 'match' });
      expect(ctx1.piMatch.noteRequired).toBe(false);

      const pi2 = await invoiceReceipt(tx, w, { day: day('03-06'), lines: [{ goodsReceiptItemId: gri, qty: 400, rate: 5_100, billingMode: 'final' }] });

      const ctx2 = await get(approvalsRouter, '/requests/:id/context', w, { params: { id: request.id } });
      expect(ctx2.sttLines[gri]).toMatchObject({
        qtyInvoiced: 1_000, unbilledQty: 0, billingStatus: 'Billed',
        invoiceNumbers: [pi1.invoiceNumber, pi2.invoiceNumber].sort(), alreadyInvoiced: [pi1.invoiceNumber, pi2.invoiceNumber].sort()[0],
      });
      expect((await pending(w)).map((g) => g.id)).not.toContain(stt.id);

      // Each stored invoice: the remainder (0) plus what the invoice itself covered.
      const detail1 = await get(purchaseRouter, '/:id', w, { params: { id: pi1.id } });
      expect(detail1.match.lines[0]).toMatchObject({ receiptQty: 600, invoiceQty: 600, status: 'match' });
      const detail2 = await get(purchaseRouter, '/:id', w, { params: { id: pi2.id } });
      expect(detail2.match.lines[0]).toMatchObject({ receiptQty: 400, invoiceQty: 400, status: 'match' });

      const report = await get(purchasingReportsRouter, '/supplier-performance', w, {
        query: { startDate: day('01-01'), endDate: day('12-31'), partyId: w.supplierA.id },
      });
      expect(report.rows).toHaveLength(1);
      expect(report.rows[0]).toMatchObject({ poCount: 1, priceVarianceAmount: 40_000, priceVariancePct: 0.8 });
    });
  });

  it('a Partial STT of two lines lists only the line that still has something to bill', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: day('04-02'), lines: [{ qty: 300, lockedUnitCost: 5_000 }, { qty: 200, lockedUnitCost: 5_000 }] });
      const [line1, line2] = stt.lines;
      await invoiceReceipt(tx, w, { day: day('04-05'), lines: [{ goodsReceiptItemId: line1.id, qty: 300, rate: 5_000 }] });
      expect((await tx.goodsReceipt.findUniqueOrThrow({ where: { id: stt.id } })).billingStatus).toBe('Partial');

      const open = (await pending(w)).find((g) => g.id === stt.id);
      expect(open?.items.map((l) => [l.id, l.unbilledQty, l.billingStatus])).toEqual([[line2.id, '200', 'Unbilled']]);
    });
  });

  it('a line carries the net price and PPN of its PO, and the invoice request that waits with it (S14 #52, #75)', async () => {
    await inWorld(async (tx, w) => {
      const po = await orderPurchase(tx, w, { day: day('05-01'), lines: [{ qty: 1_000, rate: 6_800, discount: 10, taxPct: 11 }] });
      const stt = await receiveGoods(tx, w, { day: day('05-02'), purchaseOrderId: po.id, lines: [{ qty: 600, purchaseOrderItemId: po.items[0].id }] });
      const loose = await receiveGoods(tx, w, { day: day('05-03'), lines: [{ qty: 50, lockedUnitCost: 5_000 }] });
      const gri = stt.lines[0].id;
      const lineOf = async (id: string) => (await pending(w)).find((g) => g.id === id)?.items[0];

      expect(await lineOf(stt.id)).toMatchObject({ poTerms: { poNumber: po.poNumber, poDate: day('05-01'), unitPrice: 6_120, taxPct: 11 }, waitingRequest: null });
      expect(await lineOf(loose.id)).toMatchObject({ poTerms: null, waitingRequest: null });

      const payload = invoicePayload(w, { day: day('05-05'), lines: [{ goodsReceiptItemId: gri, qty: 600, rate: 6_120 }] });
      const request = await tx.approvalRequest.create({
        data: { documentType: 'PurchaseInvoice', status: 'Pending', amount: 3_672_000, payload, requestedBy: w.userId },
      });
      expect(await lineOf(stt.id)).toMatchObject({ unbilledQty: '600', waitingRequest: { id: request.id } });
      expect(await lineOf(loose.id)).toMatchObject({ waitingRequest: null });
      const context = await get(approvalsRouter, '/requests/:id/context', w, { params: { id: request.id } });
      expect(context.piMatch).toMatchObject({ noteRequired: false, match: { lines: [{ status: 'tax', poTaxPct: 11, invoiceTaxPct: 0 }] } });

      await tx.approvalRequest.update({ where: { id: request.id }, data: { status: 'Rejected' } });
      expect(await lineOf(stt.id)).toMatchObject({ waitingRequest: null });
    });
  });
});
