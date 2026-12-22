/**
 * Integration test: purchase invoice price revision recomputed in full through postJournal (E5-R13,
 * PR-7.10b), through the real services on fixtures made here inside a rollback transaction
 * (helpers/purchaseFlowFixture.ts; goods go out through a delivery order billed by a sales invoice):
 * - PRD acceptance on the value ledger: STT 10.000 kg, refaksi to 9.800 kg, price 5.000 -> 5.500:
 *   delta 4,9 jt, a Revaluation on the STT movement (never rewritten), batch cost = (STT value +
 *   Σ Revaluation) / qty with the stock whole (owner decision #23); a second revision with PPN
 *   recomputes the amount; numbers JV-<PI>-REV-1, -REV-2; purchase_invoice_revisions rows; the
 *   inventory/GL audit has nothing to report (rev: grouping);
 * - a paid invoice revised down 1 jt: the 1 jt becomes a Supplier credit (PR-8.P9; the settlement
 *   side is covered by revisionVendorCredit.integration.test.ts), the stock side is unchanged;
 * - +5 jt with goods gone, then the invoice cancelled: symmetric, book = GL, revision Cancelled;
 * - two STT lines + a landed-cost line, only line A revised: no Revaluation for line B, landed
 *   shares kept, for a new invoice and for shares as the 7.7a1 backfill stored them;
 * - an old invoice that brought its own goods in: qty basis = its quantity, adjusting its own
 *   stock-in movement; without that movement -> PI_REVISE_NO_RECEIPT_MOVEMENT;
 * - a revision date in a locked month (2202) -> PERIOD_LOCKED;
 * - an unpaid invoice revised to Rp 0 is Paid without a payment and can still be cancelled;
 * - a line whose stored amount no longer matches its own terms (revised by the code before 7.10b,
 *   PPN left out) -> PI_REVISE_AMOUNT_DRIFT, nothing written;
 * - the approval queue stores previewTotalDelta (nothing written by the preview); approve posts at
 *   that total, refuses REVISION_PREVIEW_CHANGED when the invoice changed meanwhile and
 *   REVISION_PREVIEW_MISSING for a request queued without it.
 * Every scenario ends with assertLedgerInvariant and a clean AP subledger. Fiscal years 2201/2202.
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
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertApClean, createPurchaseLineAccount, createPurchaseFlowWorld, invoicePayload, invoiceReceipt, journalLinesByRole, piServiceLine,
  receiveGoods, type InvoiceLineInput, type PurchaseFlowWorld,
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
import { batchUnitCosts } from '../../services/inventory/inventoryLedger';
import { findInventoryGlAuditRows } from '../../services/inventory/inventoryGlAudit';
import {
  PI_REVISE_AMOUNT_DRIFT, PI_REVISE_NO_RECEIPT_MOVEMENT, REVISION_PREVIEW_CHANGED, REVISION_PREVIEW_MISSING,
  revisePurchaseInvoiceInTx, type ReviseLineInput,
} from '../../services/purchaseInvoiceRevise';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { postJournal } from '../../services/ledger/postJournal';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { queueEditApproval } from '../../services/approvalEditRequests';
import { decideApproval } from '../../services/approvalDecision';
import { PERIOD_LOCKED } from '../../utils/periodGuard';
import { BusinessError } from '../../utils/errors';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2201;
const LOCKED_YEAR = 2202;
const DAY = `${YEAR}-03-10`;
/** The revision clock: the journal is dated the day it is made (owner decision #14). */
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

interface World extends PurchaseFlowWorld { customer: { id: string }; itemCode: string }

/** Only the Date clock moves; timers stay real so the transaction timeout keeps working. */
function clockAt(iso: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      state.today = DAY;
      try {
        const base = await createPurchaseFlowWorld(tx, YEAR);
        const customer = await tx.party.create({ data: { name: `IT-REV Customer ${Date.now()}`, partyType: 'Customer', isActive: true } });
        const { code } = await tx.inventoryItem.findUniqueOrThrow({ where: { id: base.item.id } });
        const w = { ...base, customer: { id: customer.id }, itemCode: code };
        clockAt(REVISION_AT);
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

const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const trail = (w: World) => ({ cancelledById: w.userId, cancelReason: null });
const REASON = 'Supplier mengoreksi harga final';

function revise(tx: Tx, w: World, invoiceId: string, lines: ReviseLineInput[]) {
  return inRouteTx((t) => revisePurchaseInvoiceInTx(t, { invoiceId, lines, reason: REASON }, w.userId));
}

async function bookAndGl(tx: Tx, w: World) {
  const book = await bookOf(tx, w.item.id);
  expect(money(await glBalance(tx, w.accounts.inventory.id))).toBe(book.value);
  return book;
}

function receive(tx: Tx, w: World, qtys: number[], cost: number) {
  return receiveGoods(tx, w, { day: DAY, lines: qtys.map((qty) => ({ qty, lockedUnitCost: cost })) });
}

function invoice(tx: Tx, w: World, lines: InvoiceLineInput[]) {
  return invoiceReceipt(tx, w, { day: DAY, lines });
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

/** value_delta of the active price-revision Revaluation rows of an invoice, with the movement each adjusts. */
async function revisionRows(tx: Tx, invoiceId: string) {
  const rows = await tx.stockMovement.findMany({
    where: { referenceId: invoiceId, referenceType: 'PurchaseRevision', isCancelled: false }, orderBy: { createdAt: 'asc' },
  });
  return rows.map((r) => [money(r.valueDelta.toString()), r.adjustsMovementId]);
}

const linesOf = (tx: Tx, invoiceId: string) => tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: invoiceId }, orderBy: { amount: 'desc' } });

d('purchase invoice revision recomputed in full (E5-R13, PR-7.10b)', () => {
  it('PRD acceptance: 10.000 kg refaksi 9.800, 5.000 -> 5.500 is +4,9 jt on the STT batch; then PPN 11% -> -REV-2', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [10_000], 5_000);
      const sttMovementId = stt.lines[0].stockMovementId!;
      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 9_800, rate: 5_000, refaksi: 200, billingMode: 'final' }]);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10000.000', value: '49000000.00', average: '4900.000000' });
      const [line] = await linesOf(tx, pi.id);

      const first = await revise(tx, w, pi.id, [{ itemId: line!.id, newRate: 5_500 }]);
      expect(first.revision).toMatchObject({ seq: 1, entryNumber: `JV-${pi.invoiceNumber}-REV-1`, totalDelta: '4900000.00', toStock: '4900000.00', toVariance: '0.00' });
      expect(await revisionRows(tx, pi.id)).toEqual([['4900000.00', sttMovementId]]);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10000.000', value: '53900000.00', average: '5390.000000' });
      // The STT movement is never rewritten; the batch carries STT value + Σ Revaluation (decision #23).
      const sttRow = await tx.stockMovement.findUniqueOrThrow({ where: { id: sttMovementId } });
      expect(money(sttRow.totalValue.toString())).toBe('50000000.00');
      expect((await batchUnitCosts(tx, [sttRow])).get(sttMovementId)!.toFixed(6)).toBe('5390.000000');
      const ap1 = await journalLinesByRole(tx, `JV-${pi.invoiceNumber}-REV-1`, 'AP');
      expect([money(ap1.debit), money(ap1.credit)]).toEqual(['0.00', '4900000.00']);
      const je1 = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${pi.invoiceNumber}-REV-1` } });
      expect([je1.sourceType, je1.status, je1.fiscalYearId]).toEqual(['SYSTEM_DOC', 'Submitted', w.fyId]);
      expect(je1.sourceKey).toMatch(/^PURCHASE_REVISION:/);
      expect(je1.narration).toBe(`Revisi harga ${pi.invoiceNumber} (${w.supplierA.name}): ${REASON}`);

      const [rev1] = await tx.purchaseInvoiceRevision.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect(rev1).toMatchObject({ seq: 1, journalEntryId: je1.id, reason: REASON, status: 'Active', isLegacy: false });
      expect(money(rev1!.totalDelta.toString())).toBe('4900000.00');
      expect(rev1!.lines).toEqual([expect.objectContaining({
        itemId: line!.id, kind: 'receipt', revised: true, delta: '4900000.00', qtyBasis: '10000', toStock: '4900000.00',
        varianceAmount: '0.00', adjustsMovementId: sttMovementId, bookUnitCost: '5390', averageCost: '5390',
        old: expect.objectContaining({ rate: '5000', amount: '49000000.00' }), new: expect.objectContaining({ rate: '5500', amount: '53900000.00' }),
      })]);

      // PPN 11% recomputed on the new DPP: 53,9 jt x 1,11 = 59.829.000, +5.929.000.
      const second = await revise(tx, w, pi.id, [{ itemId: line!.id, newRate: 5_500, taxPct: 11 }]);
      expect(second.revision).toMatchObject({ seq: 2, entryNumber: `JV-${pi.invoiceNumber}-REV-2`, totalDelta: '5929000.00' });
      const [after] = await linesOf(tx, pi.id);
      expect([money(after!.amount.toString()), after!.taxPct.toString()]).toEqual(['59829000.00', '11']);
      const header = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([money(header.grandTotal.toString()), money(header.outstanding.toString()), header.status]).toEqual(['59829000.00', '59829000.00', 'Submitted']);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '10000.000', value: '59829000.00', average: '5982.900000' });

      // The revision journals group with their Revaluation rows (rev:): nothing to report for this item.
      const audit = await findInventoryGlAuditRows(tx);
      expect(audit.filter((r) => r.itemCode === w.itemCode || r.reference.includes(pi.invoiceNumber))).toEqual([]);
    });
  });

  it('a paid invoice revised down 1 jt makes a 1 jt Supplier credit; the stock side is the same as without it', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000], 6_000);
      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 6_000 }]);
      const [line] = await linesOf(tx, pi.id);
      await tx.$executeRawUnsafe('SAVEPOINT rev_paid');
      await tx.purchaseInvoice.update({ where: { id: pi.id }, data: { outstanding: 0, status: 'Paid' } });
      const revised = await revise(tx, w, pi.id, [{ itemId: line!.id, newRate: 5_000 }]);
      expect(revised.revision).toMatchObject({ totalDelta: '-1000000.00', toStock: '-1000000.00', toCredit: '1000000.00', outstanding: '0.00' });
      const rev = await tx.purchaseInvoiceRevision.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id }, include: { creditPayment: true } });
      expect([rev.creditPayment?.paymentType, Number(rev.creditPayment?.amount)]).toEqual(['VendorDeposit', 1_000_000]);
      expect(await revisionRows(tx, pi.id)).toEqual([['-1000000.00', stt.lines[0].stockMovementId]]);
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT rev_paid');
    });
  });

  it('+5 jt with 400 kg gone, then the invoice cancelled: symmetric, book = GL, revision Cancelled', async () => {
    await inWorld(async (tx, w) => {
      const ppvBefore = money(await glBalance(tx, w.accounts.ppv.id));
      const stt = await receive(tx, w, [1_000], 6_000);
      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 6_000 }]);
      await sell(tx, w, 400);
      const before = await bookAndGl(tx, w);
      const [line] = await linesOf(tx, pi.id);

      // +5.000/kg x 1.000 kg: 600 kg in stock -> +3 jt, 400 kg gone -> +2 jt to 5.11.
      const revised = await revise(tx, w, pi.id, [{ itemId: line!.id, newRate: 11_000 }]);
      expect(revised.revision).toMatchObject({ totalDelta: '5000000.00', toStock: '3000000.00', toVariance: '2000000.00' });
      expect(await bookAndGl(tx, w)).toEqual({ stock: '600.000', value: '6600000.00', average: '11000.000000' });
      expect(money(await glBalance(tx, w.accounts.ppv.id))).toBe(money(new Decimal(ppvBefore).plus(2_000_000)));

      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      expect(await bookAndGl(tx, w)).toEqual(before);
      expect(money(await glBalance(tx, w.accounts.ppv.id))).toBe(ppvBefore);
      const je = await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${pi.invoiceNumber}-REV-1` } });
      expect(je.status).toBe('Cancelled');
      const [rev] = await tx.purchaseInvoiceRevision.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect(rev!.status).toBe('Cancelled');
      expect(rev!.cancelledAt).not.toBeNull();
    });
  });

  /** Two STT lines (1.000 + 500 kg @6.000) and hauling 300.000 as landed cost: shares by DPP 200.000 / 100.000. */
  async function twoLinesWithHauling(tx: Tx, w: World) {
    const stt = await receive(tx, w, [1_000, 500], 6_000);
    const hauling = await createPurchaseLineAccount(tx);
    const payload = invoicePayload(w, { day: DAY, lines: stt.lines.map((l) => ({ goodsReceiptItemId: l.id, qty: Number(l.quantity), rate: 6_000 })) });
    const pi = await submitPurchaseInvoiceInTx(tx, {
      ...payload, items: [...payload.items, piServiceLine(hauling.id, { itemName: 'Angkut', rate: 300_000, isLandedCost: true })],
    } as never, w.userId);
    const lines = await tx.purchaseInvoiceItem.findMany({ where: { purchaseInvoiceId: pi.id, goodsReceiptItemId: { not: null } } });
    const a = lines.find((l) => l.goodsReceiptItemId === stt.lines[0].id)!;
    const b = lines.find((l) => l.goodsReceiptItemId === stt.lines[1].id)!;
    return { stt, pi, a, b };
  }

  it('two STT lines + hauling, only line A revised: no Revaluation for line B, landed shares kept', async () => {
    await inWorld(async (tx, w) => {
      const { stt, pi, a, b } = await twoLinesWithHauling(tx, w);
      expect([money(a.landedShare!.toString()), money(b.landedShare!.toString())]).toEqual(['200000.00', '100000.00']);

      const revised = await revise(tx, w, pi.id, [{ itemId: a.id, newRate: 6_500 }]);
      expect(revised.revision.totalDelta).toBe('500000.00');
      expect(await revisionRows(tx, pi.id)).toEqual([['500000.00', stt.lines[0].stockMovementId]]);
      const after = await tx.purchaseInvoiceItem.findMany({ where: { id: { in: [a.id, b.id] } } });
      expect(after.map((l) => [l.id, money(l.landedShare!.toString())]).sort()).toEqual([[a.id, '200000.00'], [b.id, '100000.00']].sort());
      await bookAndGl(tx, w);
    });
  });

  it('the same on shares as the 7.7a1 backfill stored them (pool spread by amount): line B still untouched', async () => {
    await inWorld(async (tx, w) => {
      const { stt, pi, a, b } = await twoLinesWithHauling(tx, w);
      // An invoice from before PR-7.7a2: the stored shares differ from today's DPP weights.
      await tx.purchaseInvoiceItem.update({ where: { id: a.id }, data: { landedShare: 180_000 } });
      await tx.purchaseInvoiceItem.update({ where: { id: b.id }, data: { landedShare: 120_000 } });

      const revised = await revise(tx, w, pi.id, [{ itemId: a.id, newRate: 6_500 }]);
      expect(revised.revision.totalDelta).toBe('500000.00');
      expect(await revisionRows(tx, pi.id)).toEqual([['500000.00', stt.lines[0].stockMovementId]]);
      const after = await tx.purchaseInvoiceItem.findUniqueOrThrow({ where: { id: b.id } });
      expect([money(after.landedShare!.toString()), money(after.amount.toString())]).toEqual(['120000.00', '3000000.00']);
      await bookAndGl(tx, w);
    });
  });

  /** An invoice of the old flow that brought 100 kg @10.000 in itself: JV DR inventory / CR AP, its own In movement. */
  async function ownGoodsInvoice(tx: Tx, w: World, opts: { ownMovement: boolean }) {
    const pi = await tx.purchaseInvoice.create({
      data: {
        invoiceNumber: `PI-IT710B-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase(), date: new Date(DAY),
        partyId: w.supplierA.id, status: 'Submitted', grandTotal: 1_000_000, outstanding: 1_000_000, fiscalYearId: w.fyId, createdBy: w.userId,
        items: {
          create: [{
            itemType: 'product', inventoryItemId: w.item.id, warehouseId: w.warehouse.id, itemName: w.item.name, quantity: 100,
            unit: w.item.unit, rate: 10_000, amount: 1_000_000, accountId: w.accounts.inventory.id, landedShare: 0,
          }],
        },
      },
      include: { items: true },
    });
    const { movementId } = await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty: 100, avg: 10_000, date: DAY, fiscalYearId: w.fyId, userId: w.userId });
    if (opts.ownMovement) {
      await tx.stockMovement.update({ where: { id: movementId }, data: { referenceType: 'PurchaseInvoice', referenceId: pi.id, referenceNumber: pi.invoiceNumber } });
    }
    const ap = await systemAccounts.getAccount('AP');
    await postJournal(tx, {
      date: new Date(DAY), narration: `Pembelian: ${pi.invoiceNumber}`, entryNumber: `JV-${pi.invoiceNumber}`, sourceType: 'SYSTEM_DOC',
      lines: [
        { accountId: w.accounts.inventory.id, debit: '1000000', credit: 0 },
        { accountId: ap.id, debit: 0, credit: '1000000', partyId: w.supplierA.id },
      ],
      createdBy: w.userId, accountRule: DOCUMENT_RULE, partyRule: 'strict',
    });
    return { pi, line: pi.items[0]!, movementId };
  }

  it('an old invoice with its own goods: qty basis = its quantity, adjusting its own stock-in movement', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line, movementId } = await ownGoodsInvoice(tx, w, { ownMovement: true });
      expect(await bookAndGl(tx, w)).toEqual({ stock: '100.000', value: '1000000.00', average: '10000.000000' });

      const revised = await revise(tx, w, pi.id, [{ itemId: line.id, newRate: 11_000 }]);
      expect(revised.revision).toMatchObject({ totalDelta: '100000.00', toStock: '100000.00' });
      expect(await revisionRows(tx, pi.id)).toEqual([['100000.00', movementId]]);
      const [rev] = await tx.purchaseInvoiceRevision.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect(rev!.lines).toEqual([expect.objectContaining({ kind: 'inventory', qtyBasis: '100', adjustsMovementId: movementId })]);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '100.000', value: '1100000.00', average: '11000.000000' });
    });
  });

  it('an old invoice whose own stock-in movement is gone is PI_REVISE_NO_RECEIPT_MOVEMENT (400)', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await ownGoodsInvoice(tx, w, { ownMovement: false });
      expect(await codeOf(revise(tx, w, pi.id, [{ itemId: line.id, newRate: 11_000 }]))).toBe(`400 ${PI_REVISE_NO_RECEIPT_MOVEMENT}`);
      expect(await tx.purchaseInvoiceRevision.count({ where: { purchaseInvoiceId: pi.id } })).toBe(0);
      expect(await bookAndGl(tx, w)).toEqual({ stock: '100.000', value: '1000000.00', average: '10000.000000' });
    });
  });

  it('a revision date in a locked month is PERIOD_LOCKED and nothing is written', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000], 6_000);
      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 6_000 }]);
      const [line] = await linesOf(tx, pi.id);
      await createFiscalYear(tx, { year: LOCKED_YEAR });
      expect(await tx.$executeRaw`UPDATE period_lock SET lock_date = ${`${LOCKED_YEAR}-02-28`}::date WHERE id = 1`).toBe(1);
      clockAt(`${LOCKED_YEAR}-02-10T03:00:00Z`);

      expect(await codeOf(revise(tx, w, pi.id, [{ itemId: line!.id, newRate: 6_500 }]))).toMatch(new RegExp(`${PERIOD_LOCKED}$`));
      expect(await tx.purchaseInvoiceRevision.count({ where: { purchaseInvoiceId: pi.id } })).toBe(0);
      expect(await revisionRows(tx, pi.id)).toEqual([]);
      clockAt(REVISION_AT);
    });
  });

  it('an unpaid invoice revised to Rp 0 is Paid without a payment and can still be cancelled: book = GL', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [1_000], 5_000);
      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 5_000 }]);
      const before = await bookAndGl(tx, w);
      const [line] = await linesOf(tx, pi.id);

      // The Supplier writes the goods off: −5 jt, exactly the outstanding.
      const revised = await revise(tx, w, pi.id, [{ itemId: line!.id, newRate: 0 }]);
      expect(revised.revision).toMatchObject({ totalDelta: '-5000000.00', grandTotal: '0.00', outstanding: '0.00' });
      expect(revised.status).toBe('Paid');

      await inRouteTx((t) => cancelPurchaseInvoiceInTx(t, pi.id, trail(w)));
      expect((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } })).status).toBe('Cancelled');
      expect(await bookAndGl(tx, w)).toEqual(before);
      const [rev] = await tx.purchaseInvoiceRevision.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect(rev!.status).toBe('Cancelled');
    });
  });

  it('a line whose stored amount left out its own PPN (old revision code) is PI_REVISE_AMOUNT_DRIFT (400), nothing written', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, [10_000], 5_000);
      const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 10_000, rate: 5_000 }]);
      const [line] = await linesOf(tx, pi.id);
      // PPN 11% on the line, but the amount still 50 jt: what the pre-7.10b revision code left behind.
      await tx.purchaseInvoiceItem.update({ where: { id: line!.id }, data: { taxPct: 11 } });
      const before = await bookAndGl(tx, w);

      expect(await codeOf(revise(tx, w, pi.id, [{ itemId: line!.id, newRate: 5_000, pphPct: 2 }]))).toBe(`400 ${PI_REVISE_AMOUNT_DRIFT}`);
      expect(await tx.purchaseInvoiceRevision.count({ where: { purchaseInvoiceId: pi.id } })).toBe(0);
      expect(await revisionRows(tx, pi.id)).toEqual([]);
      const header = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect(money(header.grandTotal.toString())).toBe('50000000.00');
      expect(await bookAndGl(tx, w)).toEqual(before);
    });
  });
});

d('queued price revisions post at the previewed total (owner decision #14)', () => {
  async function queued(tx: Tx, w: World) {
    const stt = await receive(tx, w, [1_000], 6_000);
    const pi = await invoice(tx, w, [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 6_000 }]);
    const [line] = await linesOf(tx, pi.id);
    const body = { lines: [{ itemId: line!.id, newRate: 6_500 }], reason: REASON };
    const q = await queueEditApproval(appPrisma, { documentType: 'PurchaseInvoiceRevisePrice', targetId: pi.id, body, rawBody: body, userId: w.userId });
    expect(q.ok).toBe(true);
    const request = await tx.approvalRequest.findFirstOrThrow({ where: { documentType: 'PurchaseInvoiceRevisePrice', documentId: pi.id, status: 'Pending' } });
    // Someone other than the requester decides (E7-R2).
    const decider = await createCapUser(tx, ['approval.decide'], { perms: { approvals: 'edit' } });
    return { pi, line: line!, request, decider };
  }

  it('the queue stores previewTotalDelta and writes nothing; approve posts at that total', async () => {
    await inWorld(async (tx, w) => {
      const { pi, request, decider } = await queued(tx, w);
      expect((request.payload as Record<string, unknown>).previewTotalDelta).toBe(500_000);
      // The approver sees the recomputed terms per line, not rate x qty (previewLines).
      expect((request.payload as Record<string, unknown>).previewLines).toEqual([expect.objectContaining({
        old: expect.objectContaining({ rate: '6000', amount: '6000000.00' }), new: expect.objectContaining({ rate: '6500', amount: '6500000.00' }), delta: '500000.00',
      })]);
      expect(Number(request.amount)).toBe(6_500_000);
      expect(await tx.purchaseInvoiceRevision.count({ where: { purchaseInvoiceId: pi.id } })).toBe(0);
      expect(await revisionRows(tx, pi.id)).toEqual([]);
      expect(await tx.journalEntry.count({ where: { entryNumber: { startsWith: `JV-${pi.invoiceNumber}-REV-` } } })).toBe(0);

      const decided = await decideApproval({ requestId: request.id, action: 'approve', actorUserId: decider.userId });
      expect(decided).toMatchObject({ ok: true, status: 'Approved' });
      const [rev] = await tx.purchaseInvoiceRevision.findMany({ where: { purchaseInvoiceId: pi.id } });
      expect([rev!.seq, money(rev!.totalDelta.toString())]).toEqual([1, '500000.00']);
      await bookAndGl(tx, w);
    });
  });

  it('the invoice revised meanwhile: approve is REVISION_PREVIEW_CHANGED and the request stays Pending', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line, request, decider } = await queued(tx, w);
      await revise(tx, w, pi.id, [{ itemId: line.id, newRate: 6_200 }]);

      const decided = await decideApproval({ requestId: request.id, action: 'approve', actorUserId: decider.userId });
      expect(decided).toMatchObject({ ok: false, code: REVISION_PREVIEW_CHANGED });
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('Pending');
      expect(await tx.purchaseInvoiceRevision.count({ where: { purchaseInvoiceId: pi.id } })).toBe(1);
    });
  });

  it('a request queued before the preview existed is REVISION_PREVIEW_MISSING (send again)', async () => {
    await inWorld(async (tx, w) => {
      const { pi, request, decider } = await queued(tx, w);
      const { previewTotalDelta: _dropped, ...oldPayload } = request.payload as Record<string, unknown>;
      await tx.approvalRequest.update({ where: { id: request.id }, data: { payload: oldPayload as never } });

      const decided = await decideApproval({ requestId: request.id, action: 'approve', actorUserId: decider.userId });
      expect(decided).toMatchObject({ ok: false, code: REVISION_PREVIEW_MISSING });
      expect(await tx.purchaseInvoiceRevision.count({ where: { purchaseInvoiceId: pi.id } })).toBe(0);
    });
  });
});
