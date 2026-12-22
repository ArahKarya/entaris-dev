/**
 * Integration test: the price revision preview route of PR-7.10c, POST
 * /purchase/invoices/:id/revise-price/preview, through the route harness on fixtures made here
 * inside a rollback transaction (helpers/purchaseFlowFixture.ts; goods go out through a delivery
 * order billed by a sales invoice):
 * - STT 1.000 kg @6.000, 400 kg sold, preview 6.000 -> 6.500: delta 500.000, 300.000 to stock and
 *   200.000 to 5.11, the new grand total and outstanding, the line's old/new terms; nothing is
 *   written (no revision row, Revaluation, journal or approval request; invoice, line, book and GL
 *   unchanged), also for a role that would queue the revision;
 * - the revision posted afterwards through POST /:id/revise-price has the previewed figures, and
 *   GET /:id returns it in the revision history;
 * - a refusal comes back as the revision raises it (cancelled invoice, a decrease beyond the
 *   outstanding with its code), invalid input is a 400 from the schema.
 * Every scenario ends with assertLedgerInvariant and a clean AP subledger. Fiscal year 2219.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { createCapUser } from '../helpers/rbacFixture';
import { bookOf, glBalance } from '../helpers/salesFlowFixture';
import { assertApClean, createPurchaseFlowWorld, invoiceReceipt, receiveGoods, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null, today: null as string | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../utils/businessDate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/businessDate')>();
  return { ...actual, businessToday: (...args: Parameters<typeof actual.businessToday>) => state.today ?? actual.businessToday(...args) };
});
vi.mock('../../services/notificationService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/notificationService')>()),
  notifyAdmins: vi.fn().mockResolvedValue(0),
  notifyUsers: vi.fn().mockResolvedValue(0),
}));

import purchaseRouter from '../../routes/purchase';
import { prisma as appPrisma } from '../../lib/prisma';
import { systemAccounts } from '../../services/systemAccounts';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2219;
const DAY = `${YEAR}-03-10`;
/** The revision clock: the journal is dated the day it is made (owner decision #14). */
const REVISION_AT = `${YEAR}-06-15T03:00:00Z`;
const REASON = 'Supplier mengoreksi harga final';
const PREVIEW = '/:id/revise-price/preview';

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

interface World extends PurchaseFlowWorld { customer: { id: string } }

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = DAY;
      try {
        const base = await createPurchaseFlowWorld(tx, YEAR);
        const customer = await tx.party.create({ data: { name: `IT-RVP Customer ${Date.now()}`, partyType: 'Customer', isActive: true } });
        const w = { ...base, customer: { id: customer.id } };
        // Only the Date clock moves; timers stay real so the transaction timeout keeps working.
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(REVISION_AT));
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
        await assertApClean(tx, [w.supplierA.id]);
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

const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);

/** STT 1.000 kg @6.000 billed in full, then 400 kg out through a delivery order billed by a sales invoice. */
async function invoicedAndPartlySold(tx: Tx, w: World) {
  const stt = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 1_000, lockedUnitCost: 6_000 }] });
  const pi = await invoiceReceipt(tx, w, { day: DAY, lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 6_000 }] });
  const doc = await submitDeliveryOrderInTx(tx, {
    date: DAY, partyId: w.customer.id,
    items: [{ inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, quantity: 400, unit: w.item.unit }],
  }, w.userId);
  await submitSalesInvoiceInTx(tx, {
    date: DAY, partyId: w.customer.id,
    items: doc.items.map((line) => ({
      itemName: w.item.name, itemType: 'product' as const, inventoryItemId: w.item.id, deliveryOrderItemId: line.id,
      quantity: Number(line.quantity), unit: w.item.unit, rate: 9_000,
    })),
  }, w.userId);
  const [line] = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
  return { pi, line: line! };
}

/** Everything a revision would write, to compare before and after a preview. */
async function footprint(tx: Tx, w: World, invoiceId: string, invoiceNumber: string) {
  const header = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { items: true } });
  return {
    revisions: await tx.purchaseInvoiceRevision.count({ where: { purchaseInvoiceId: invoiceId } }),
    revaluations: await tx.stockMovement.count({ where: { referenceId: invoiceId, referenceType: 'PurchaseRevision' } }),
    journals: await tx.journalEntry.count({ where: { entryNumber: { startsWith: `JV-${invoiceNumber}-REV-` } } }),
    approvals: await tx.approvalRequest.count({ where: { documentId: invoiceId } }),
    header: [header.status, money(header.grandTotal.toString()), money(header.outstanding.toString()), money(header.potongan.toString()), header.notes],
    lines: header.items.map((it) => [it.rate.toString(), it.taxPct.toString(), money(it.amount.toString())]),
    book: await bookOf(tx, w.item.id),
    gl: [money(await glBalance(tx, w.accounts.inventory.id)), money(await glBalance(tx, w.accounts.ppv.id))],
  };
}

d('price revision preview route (E5-R13, PR-7.10c)', () => {
  it('previews +500/kg with 400 of 1.000 kg gone: 300.000 to stock, 200.000 to 5.11, and writes nothing', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await invoicedAndPartlySold(tx, w);
      const before = await footprint(tx, w, pi.id, pi.invoiceNumber);

      const res = await callRoute(purchaseRouter, 'post', PREVIEW, {
        params: { id: pi.id }, userId: w.userId, body: { lines: [{ itemId: line.id, newRate: 6_500 }], reason: REASON },
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        seq: 1, entryNumber: `JV-${pi.invoiceNumber}-REV-1`, totalDelta: '500000.00', toStock: '300000.00', toVariance: '200000.00',
        toLineAccounts: '0.00', grandTotal: '6500000.00', outstanding: '6500000.00',
      });
      expect(res.body.lines).toEqual([expect.objectContaining({
        itemId: line.id, delta: '500000.00',
        old: expect.objectContaining({ rate: '6000', amount: '6000000.00' }), new: expect.objectContaining({ rate: '6500', amount: '6500000.00' }),
      })]);
      expect(await footprint(tx, w, pi.id, pi.invoiceNumber)).toEqual(before);

      // Without a reason yet (the user is still typing), and for a role that would queue: still nothing written.
      const noReason = await callRoute(purchaseRouter, 'post', PREVIEW, {
        params: { id: pi.id }, userId: w.userId, role: 'StaffProduksi', body: { lines: [{ itemId: line.id, newRate: 6_500, taxPct: 11 }] },
      });
      expect(noReason.status).toBe(200);
      // PPN 11% on the new DPP: 6,5 jt x 1,11 = 7.215.000, +1.215.000.
      expect([noReason.body.totalDelta, noReason.body.grandTotal]).toEqual(['1215000.00', '7215000.00']);
      expect(await footprint(tx, w, pi.id, pi.invoiceNumber)).toEqual(before);
    });
  });

  it('the revision posted afterwards has the previewed figures and shows in the invoice revision history', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await invoicedAndPartlySold(tx, w);
      const body = { lines: [{ itemId: line.id, newRate: 6_500 }], reason: REASON };
      const preview = await callRoute(purchaseRouter, 'post', PREVIEW, { params: { id: pi.id }, userId: w.userId, body });
      expect(preview.status).toBe(200);

      // The built-in Admin role is not in a seeded database; a role holding the bypass cap posts directly.
      const poster = await createCapUser(tx, ['approval.bypass']);
      const posted = await callRoute(purchaseRouter, 'post', '/:id/revise-price', {
        params: { id: pi.id }, userId: poster.userId, role: poster.role, body: { ...body, previewTotalDelta: Number(preview.body.totalDelta) },
      });
      expect(posted.status).toBe(200);
      expect(posted.body.revision).toEqual(preview.body);

      const detail = await callRoute(purchaseRouter, 'get', '/:id', { params: { id: pi.id }, userId: w.userId });
      expect(detail.status).toBe(200);
      expect(detail.body.revisions).toHaveLength(1);
      const [rev] = detail.body.revisions;
      expect(rev).toMatchObject({
        seq: 1, reason: REASON, status: 'Active', isLegacy: false, cancelledAt: null,
        journalEntry: expect.objectContaining({ entryNumber: `JV-${pi.invoiceNumber}-REV-1` }),
        user: { fullName: expect.any(String) },
      });
      expect(money(rev.totalDelta.toString())).toBe('500000.00');
      expect(rev.lines).toEqual([expect.objectContaining({ itemId: line.id, delta: '500000.00', toStock: '300000.00', varianceAmount: '200000.00' })]);
    });
  });

  it('refusals come back as the revision raises them, a credit is only previewed, and nothing is written', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await invoicedAndPartlySold(tx, w);
      const before = await footprint(tx, w, pi.id, pi.invoiceNumber);

      const invalid = await callRoute(purchaseRouter, 'post', PREVIEW, {
        params: { id: pi.id }, userId: w.userId, body: { lines: [{ itemId: line.id, newRate: -1 }] },
      });
      expect(invalid.status).toBe(400);

      // Paid 1 jt of 6 jt, so a decrease to Rp 0 (-6 jt) exceeds the 5 jt still owed: the preview shows
      // the 1 jt Supplier credit it would make (PR-8.P9) and writes nothing, the credit Payment included.
      await tx.purchaseInvoice.update({ where: { id: pi.id }, data: { outstanding: 5_000_000, status: 'PartiallyPaid' } });
      const payments = await tx.payment.count();
      const beyond = await callRoute(purchaseRouter, 'post', PREVIEW, {
        params: { id: pi.id }, userId: w.userId, body: { lines: [{ itemId: line.id, newRate: 0 }] },
      });
      expect(beyond.status, JSON.stringify(beyond.body)).toBe(200);
      expect(beyond.body).toMatchObject({ totalDelta: '-6000000.00', toCredit: '1000000.00', outstanding: '0.00', grandTotal: '0.00' });
      expect(beyond.body.creditPaymentNumber).toEqual(expect.any(String));
      expect(await tx.payment.count()).toBe(payments);
      await tx.purchaseInvoice.update({ where: { id: pi.id }, data: { outstanding: 6_000_000, status: 'Submitted' } });
      expect(await footprint(tx, w, pi.id, pi.invoiceNumber)).toEqual(before);

      await appPrisma.$transaction((t) => cancelPurchaseInvoiceInTx(t as Tx, pi.id, { cancelledById: w.userId, cancelReason: null }));
      const cancelled = await callRoute(purchaseRouter, 'post', PREVIEW, {
        params: { id: pi.id }, userId: w.userId, body: { lines: [{ itemId: line.id, newRate: 6_500 }] },
      });
      expect(cancelled.status).toBe(400);
      expect(cancelled.body.error).toMatch(/dibatalkan/);
      expect(await tx.purchaseInvoiceRevision.count({ where: { purchaseInvoiceId: pi.id } })).toBe(0);
    });
  });
});
