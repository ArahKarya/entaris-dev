/**
 * Integration test: landed-cost allocations of a purchase invoice (E5-R14, PR-7.11a), through the
 * real services on fixtures made here inside a rollback transaction (helpers/purchaseFlowFixture.ts,
 * opening stock through seedStock):
 * - an invoice with two STT lines, a hauling line marked landed cost and biayaLain without account:
 *   the posted numbers of PR-7.7a2 are unchanged (shares by DPP, one Revaluation per STT line, the
 *   JV), and purchase_landed_cost_allocations holds one row per source and STT line, adding up per
 *   line to its landed share, naming the Revaluation that carried it;
 * - the hauling line revised 300.000 -> 450.000: the +150.000 is spread by DPP onto the STT lines
 *   (PurchaseRevision Revaluation rows, new landed shares) and recorded as rows under the revision;
 *   book = GL; then the invoice cancelled: every Revaluation reversed, every row is_cancelled, book
 *   and GL back to where they were;
 * - an active row onto another STT (as a cross-Supplier voucher of PR-7.11b will write) blocks that
 *   STT's cancel with GR_LANDED_COST_ACTIVE (409) until the invoice is cancelled; an allocation whose
 *   Revaluation is not a live row of the invoice blocks the invoice cancel (REVERSAL_NEEDS_TRUE_UP);
 * - the movement reference audit maps PurchaseRevision rows to their invoice: none reported for a
 *   live revision, one (list d) when the row names no invoice.
 * Every scenario ends with assertLedgerInvariant and a clean AP subledger. Fiscal year 2205.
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
  assertApClean, createPurchaseLineAccount, createPurchaseFlowWorld, invoicePayload, journalLinesByRole, piServiceLine, receiveGoods,
  type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';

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

import { prisma as appPrisma } from '../../lib/prisma';
import { systemAccounts } from '../../services/systemAccounts';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { GR_LANDED_COST_ACTIVE, cancelGoodsReceiptInTx } from '../../services/goodsReceiptCancel';
import { REVERSAL_NEEDS_TRUE_UP } from '../../services/inventory/inventoryLedger';
import { findMovementReferenceIssues } from '../../services/inventory/movementReferenceAudit';
import { BusinessError } from '../../utils/errors';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2205;
const DAY = `${YEAR}-03-10`;
/** The revision clock: the revision journal is dated the day it is made. */
const REVISION_AT = `${YEAR}-06-15T03:00:00Z`;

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

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = DAY;
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        // Opening stock without a journal: book and GL differ by its value from here on (gap()).
        await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty: 2_000, avg: 6_000, date: DAY, fiscalYearId: w.fyId, userId: w.userId });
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
const trail = (w: PurchaseFlowWorld) => ({ cancelledById: w.userId, cancelReason: null });

/** Book value minus the GL of the item's inventory account: the opening stock's value while posting keeps book = GL. */
async function gap(tx: Tx, w: PurchaseFlowWorld): Promise<string> {
  const book = await bookOf(tx, w.item.id);
  return money(new Decimal(book.value).minus(await glBalance(tx, w.accounts.inventory.id)));
}

/**
 * STT 1.000 kg + 500 kg @6.000, invoiced at the STT price with hauling 300.000 (landed) and
 * biayaLain 30.000 without account: pool 330.000 by DPP 6 jt / 3 jt -> 220.000 / 110.000.
 */
async function invoiceWithHauling(tx: Tx, w: PurchaseFlowWorld) {
  const stt = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 1_000, lockedUnitCost: 6_000 }, { qty: 500, lockedUnitCost: 6_000 }] });
  const hauling = await createPurchaseLineAccount(tx);
  const payload = invoicePayload(w, { day: DAY, lines: stt.lines.map((l) => ({ goodsReceiptItemId: l.id, qty: Number(l.quantity), rate: 6_000 })) });
  const pi = await submitPurchaseInvoiceInTx(tx, {
    ...payload, biayaLain: 30_000,
    items: [...payload.items, piServiceLine(hauling.id, { itemName: 'Angkut', rate: 300_000, isLandedCost: true })],
  } as never, w.userId);
  const lines = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id } });
  const a = lines.find((l) => l.goodsReceiptItemId === stt.lines[0].id)!;
  const b = lines.find((l) => l.goodsReceiptItemId === stt.lines[1].id)!;
  const haul = lines.find((l) => l.isLandedCost)!;
  return { stt, pi, a, b, haul };
}

async function allocationsOf(tx: Tx, invoiceId: string) {
  const rows = await tx.purchaseLandedCostAllocation.findMany({ where: { purchaseInvoiceId: invoiceId }, orderBy: [{ createdAt: 'asc' }, { amount: 'desc' }] });
  return rows.map((r) => ({
    source: r.purchaseInvoiceItemId, target: r.goodsReceiptItemId, revisionId: r.revisionId, movementId: r.stockMovementId,
    basis: r.basis, basisValue: money(r.basisValue), amount: money(r.amount), isCancelled: r.isCancelled,
  }));
}

/** Active Revaluation rows of the invoice of one type, as [value_delta, adjusted movement, id]. */
async function revaluations(tx: Tx, invoiceId: string, referenceType: string) {
  const rows = await tx.stockMovement.findMany({
    where: { referenceId: invoiceId, referenceType, movementType: 'Revaluation', isCancelled: false }, orderBy: { valueDelta: 'desc' },
  });
  return rows.map((r) => [money(r.valueDelta), r.adjustsMovementId, r.id] as const);
}

d('landed-cost allocations (E5-R14, PR-7.11a)', () => {
  it('records one row per source and STT line; the posted numbers of 7.7a2 do not change', async () => {
    await inWorld(async (tx, w) => {
      const openingGap = await gap(tx, w);
      const { stt, pi, a, b, haul } = await invoiceWithHauling(tx, w);

      // 7.7a2: shares by DPP, the STT lines' price delta = their landed share, one Revaluation each.
      expect([money(a.landedShare!), money(b.landedShare!)]).toEqual(['220000.00', '110000.00']);
      const revs = await revaluations(tx, pi.id, 'PurchaseInvoice');
      expect(revs.map(([v, m]) => [v, m])).toEqual([['220000.00', stt.lines[0].stockMovementId], ['110000.00', stt.lines[1].stockMovementId]]);
      expect(money(pi.grandTotal)).toBe('9330000.00');
      const accrued = await journalLinesByRole(tx, `JV-${pi.invoiceNumber}`, 'ACCRUED_PAYABLE');
      expect(money(accrued.debit)).toBe('9000000.00');
      expect(await gap(tx, w)).toBe(openingGap);

      const [revA, revB] = [revs[0]![2], revs[1]![2]];
      expect(await allocationsOf(tx, pi.id)).toEqual([
        { source: haul.id, target: stt.lines[0].id, revisionId: null, movementId: revA, basis: 'DPP', basisValue: '6000000.00', amount: '200000.00', isCancelled: false },
        { source: haul.id, target: stt.lines[1].id, revisionId: null, movementId: revB, basis: 'DPP', basisValue: '3000000.00', amount: '100000.00', isCancelled: false },
        { source: null, target: stt.lines[0].id, revisionId: null, movementId: revA, basis: 'DPP', basisValue: '6000000.00', amount: '20000.00', isCancelled: false },
        { source: null, target: stt.lines[1].id, revisionId: null, movementId: revB, basis: 'DPP', basisValue: '3000000.00', amount: '10000.00', isCancelled: false },
      ]);
    });
  });

  it('a revised hauling line spreads its change by DPP and records it under the revision; cancelling the invoice reverses all', async () => {
    await inWorld(async (tx, w) => {
      const openingGap = await gap(tx, w);
      const before = await bookOf(tx, w.item.id);
      const ppvBefore = money(await glBalance(tx, w.accounts.ppv.id));
      const { stt, pi, a, b, haul } = await invoiceWithHauling(tx, w);

      const revised = await inRouteTx((t) => revisePurchaseInvoiceInTx(t, {
        invoiceId: pi.id, lines: [{ itemId: haul.id, newRate: 450_000 }], reason: 'Ongkos angkut final dari Supplier',
      }, w.userId));
      expect(revised.revision).toMatchObject({ seq: 1, totalDelta: '150000.00', toStock: '150000.00', toVariance: '0.00', grandTotal: '9480000.00' });
      const revRows = await revaluations(tx, pi.id, 'PurchaseRevision');
      expect(revRows.map(([v, m]) => [v, m])).toEqual([['100000.00', stt.lines[0].stockMovementId], ['50000.00', stt.lines[1].stockMovementId]]);
      const after = await tx.purchaseInvoiceItem.findMany({ where: { id: { in: [a.id, b.id, haul.id] } } });
      const byId = new Map(after.map((l) => [l.id, l]));
      expect([money(byId.get(a.id)!.landedShare!), money(byId.get(b.id)!.landedShare!), money(byId.get(haul.id)!.amount)])
        .toEqual(['320000.00', '160000.00', '450000.00']);
      const [record] = await tx.purchaseInvoiceRevision.findMany({ where: { purchaseInvoiceId: pi.id } });
      const rows = await allocationsOf(tx, pi.id);
      expect(rows.filter((r) => r.revisionId === record!.id)).toEqual([
        { source: haul.id, target: stt.lines[0].id, revisionId: record!.id, movementId: revRows[0]![2], basis: 'DPP', basisValue: '6000000.00', amount: '100000.00', isCancelled: false },
        { source: haul.id, target: stt.lines[1].id, revisionId: record!.id, movementId: revRows[1]![2], basis: 'DPP', basisValue: '3000000.00', amount: '50000.00', isCancelled: false },
      ]);
      // The submit's rows are never rewritten.
      expect(rows.filter((r) => r.revisionId === null).map((r) => r.amount)).toEqual(['200000.00', '100000.00', '20000.00', '10000.00']);
      expect(await gap(tx, w)).toBe(openingGap);

      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      expect(await revaluations(tx, pi.id, 'PurchaseInvoice')).toEqual([]);
      expect(await revaluations(tx, pi.id, 'PurchaseRevision')).toEqual([]);
      const cancelled = await allocationsOf(tx, pi.id);
      expect(cancelled).toHaveLength(6);
      expect(cancelled.every((r) => r.isCancelled)).toBe(true);
      expect(await gap(tx, w)).toBe(openingGap);
      // Back to the opening stock plus the STT at its own cost.
      expect(await bookOf(tx, w.item.id)).toEqual({ stock: '3500.000', value: money(new Decimal(before.value).plus(9_000_000)), average: '6000.000000' });
      expect(money(await glBalance(tx, w.accounts.ppv.id))).toBe(ppvBefore);
    });
  });

  it('an active row onto an STT blocks its cancel (GR_LANDED_COST_ACTIVE 409) until the invoice is cancelled', async () => {
    await inWorld(async (tx, w) => {
      const { pi, haul } = await invoiceWithHauling(tx, w);
      const other = await receiveGoods(tx, w, { day: DAY, lines: [{ qty: 200, lockedUnitCost: 6_000 }] });
      // The kind of row a cross-Supplier voucher (PR-7.11b) writes: landed cost onto an STT the invoice does not bill.
      await tx.purchaseLandedCostAllocation.create({
        data: { purchaseInvoiceId: pi.id, purchaseInvoiceItemId: haul.id, goodsReceiptItemId: other.lines[0].id, basis: 'QTY', basisValue: 200, amount: 0.01 },
      });
      expect(await codeOf(inRouteTx((t) => cancelGoodsReceiptInTx(t, other.id, w.userId)))).toBe(`409 ${GR_LANDED_COST_ACTIVE}`);
      expect((await tx.goodsReceipt.findUniqueOrThrow({ where: { id: other.id } })).status).toBe('Submitted');

      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      await inRouteTx((t) => cancelGoodsReceiptInTx(t, other.id, w.userId));
      expect((await tx.goodsReceipt.findUniqueOrThrow({ where: { id: other.id } })).status).toBe('Cancelled');
    });
  });

  it('an allocation whose Revaluation is not a live row of the invoice blocks the invoice cancel (REVERSAL_NEEDS_TRUE_UP 409)', async () => {
    await inWorld(async (tx, w) => {
      const { stt, pi } = await invoiceWithHauling(tx, w);
      const [row] = await tx.purchaseLandedCostAllocation.findMany({ where: { purchaseInvoiceId: pi.id }, take: 1 });
      // Pointed at the STT's own stock-in: not a Revaluation of this invoice.
      await tx.purchaseLandedCostAllocation.update({ where: { id: row!.id }, data: { stockMovementId: stt.lines[0].stockMovementId } });
      expect(await codeOf(inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w))))).toBe(`409 ${REVERSAL_NEEDS_TRUE_UP}`);
      expect((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } })).status).toBe('Submitted');
    });
  });

  it('the movement reference audit maps PurchaseRevision rows to their invoice', async () => {
    await inWorld(async (tx, w) => {
      const { pi, haul } = await invoiceWithHauling(tx, w);
      await inRouteTx((t) => revisePurchaseInvoiceInTx(t, {
        invoiceId: pi.id, lines: [{ itemId: haul.id, newRate: 360_000 }], reason: 'Ongkos angkut final dari Supplier',
      }, w.userId));
      const ids = new Set((await revaluations(tx, pi.id, 'PurchaseRevision')).map(([, , id]) => id));
      expect(ids.size).toBe(2);
      const mine = async () => (await findMovementReferenceIssues(tx)).filter((r) => ids.has(r.id)).map((r) => [r.list, r.note]);
      expect(await mine()).toEqual([]);

      // Control: a revision row naming no invoice is reported (list d), so the mapping is read.
      await tx.$executeRawUnsafe('SAVEPOINT orphan_revision');
      const [first] = [...ids];
      await tx.stockMovement.update({ where: { id: first! }, data: { referenceId: '00000000-0000-4000-8000-000000000000' } });
      expect(await mine()).toEqual([['d', 'no PurchaseRevision with this id']]);
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT orphan_revision');
    });
  });
});
