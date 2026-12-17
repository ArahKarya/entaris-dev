/**
 * Integration test: purchase return cancel and the cross-document guards (Retur Pembelian, E5-R15,
 * PR-7.12b, services/purchaseReturnCancel.ts, services/purchaseReturnGuard.ts), through the real
 * services, fiscal year 2208.
 *
 * Rollback transaction (helpers/purchaseFlowFixture.ts; routes through the transaction):
 * - cancelling an invoice return gives back the stock and its value, the outstanding, the Supplier
 *   credit and depositBalance, and voids JV-<RB>; a second cancel -> 400;
 * - cancelling an STT return gives back qty_returned_unbilled / accrual_returned, so the whole STT
 *   line can be billed again and Hutang Belum Ditagih ends at 0;
 * - a cancel after goods of the item went out again -> true-up against COGS (SYSTEM_DOC);
 * - a credit applied to another invoice, or refunded -> 400 VENDOR_CREDIT_APPLIED / _REFUNDED;
 * - with an active return: PI cancel and PI price revision -> 400 PI_HAS_ACTIVE_RETURNS, the credit's
 *   deposit cancel -> 400 DEPOSIT_FROM_PURCHASE_RETURN, the STT whose batch was returned -> refused
 *   naming the RB; all pass once the return is cancelled;
 * - lock order: the credit Payment before the invoice (plan §2.2, step 0 then 1a).
 * Every scenario ends with assertLedgerInvariant, a clean AP subledger and clean Hutang Belum
 * Ditagih / Uang Muka Pembelian checks (PR-7.9e) for the Supplier.
 *
 * Races (committed fixtures in the same year, deleted after; pattern of
 * sttPoOverReceipt.integration.test.ts): the return cancel and the application of its credit to the
 * same invoice at once, either first: the one that waits sees the other committed, no 40P01.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type RouteResult, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import { bookOf, glBalance } from '../helpers/salesFlowFixture';
import {
  assertApClean, createPurchaseFlowWorld, invoiceReceipt, payPurchaseInvoices, receiveGoods, type PurchaseFlowWorld,
} from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({
  client: null as PrismaClient | null,
  /** Set: route transactions run in this rollback transaction (savepoint per route). */
  tx: null as Tx | null,
  /** Runs once, at the end of the next committed transaction, before it commits. */
  beforeCommit: null as null | (() => Promise<void>),
  seq: 0,
}));

vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const tx = state.tx;
      if (tx) {
        if (key !== '$transaction') return (tx as unknown as Record<string, unknown>)[key];
        return async (fn: (t: Tx) => Promise<unknown>) => {
          const name = `pret_cancel_${++state.seq}`;
          await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
          try {
            const result = await fn(tx);
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
            return result;
          } catch (e) {
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
            throw e;
          }
        };
      }
      const client = state.client;
      if (!client) throw new Error('purchaseReturnCancel test: no client');
      if (key === '$transaction') {
        return (fn: (t: Tx) => Promise<unknown>, opts?: { timeout?: number }) =>
          client.$transaction(async (t) => {
            const result = await fn(t as Tx);
            const hook = state.beforeCommit;
            state.beforeCommit = null;
            if (hook) await hook();
            return result;
          }, opts);
      }
      const value = (client as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
    },
  }),
}));

import { prisma as appPrisma } from '../../lib/prisma';
import vendorDepositsRouter from '../../routes/vendorDeposits';
import paymentsRouter from '../../routes/payments';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts, mappedAccount } from '../../services/systemAccounts';
import { submitGoodsReceiptInTx } from '../../services/goodsReceiptSubmit';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { cancelGoodsReceiptInTx } from '../../services/goodsReceiptCancel';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';
import { cancelDepositPaymentInTx } from '../../services/depositCancel';
import { DEPOSIT_CANCEL_PURCHASE_RETURN } from '../../services/depositCancelGuard';
import { postOutbound } from '../../services/inventory/inventoryLedger';
import { sourceKeys } from '../../services/ledger/journalSource';
import { findAccruedPayableDiffs, findVendorDepositCounterDiffs, findVendorDepositDiffs } from '../../services/purchasing/purchaseSubledgerCheck';
import { VENDOR_CREDIT_APPLIED, VENDOR_CREDIT_REFUNDED } from '../../services/vendorCredit';
import { PI_HAS_ACTIVE_RETURNS } from '../../services/purchaseReturnGuard';
import { submitPurchaseReturnInTx } from '../../services/purchaseReturnSubmit';
import { PURCHASE_RETURN_CANCELLED, cancelPurchaseReturnInTx } from '../../services/purchaseReturnCancel';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 7 §6.3). */
const YEAR = 2208;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  state.client = prisma;
});

afterAll(async () => {
  state.client = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function assertPurchaseChecksClean(tx: Tx, partyId: string): Promise<void> {
  await assertApClean(tx, [partyId]);
  const scope = { partyIds: [partyId] };
  expect(await findAccruedPayableDiffs(tx, scope)).toEqual([]);
  expect(await findVendorDepositDiffs(tx, scope)).toEqual([]);
  expect(await findVendorDepositCounterDiffs(tx, scope)).toEqual([]);
}

async function inWorld(fn: (tx: Tx, w: PurchaseFlowWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createPurchaseFlowWorld(tx, YEAR);
        await fn(tx, w);
        await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
        await assertPurchaseChecksClean(tx, w.supplierA.id);
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** Runs fn in a savepoint, so a refusal leaves the test transaction usable. */
async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<{ code?: string; status?: number; message: string }> {
  await tx.$executeRawUnsafe('SAVEPOINT purchase_return_cancel_refusal');
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT purchase_return_cancel_refusal');
    const err = e as { code?: string; status?: number; message: string };
    return { code: err.code, status: err.status, message: err.message };
  }
  throw new Error('expected a refusal');
}

const trailOf = (userId: string) => ({ cancelledById: userId, cancelReason: 'Salah input retur' });

async function receive(tx: Tx, w: PurchaseFlowWorld, qty: number, cost = 5_000, md = '03-02') {
  const stt = await receiveGoods(tx, w, { day: day(md), lines: [{ qty, lockedUnitCost: cost }] });
  return { ...stt, lineId: stt.lines[0].id };
}

/** STT of `qty` kg @5.000 billed in full by one PI; returns the PI and its line. */
async function billedReceipt(tx: Tx, w: PurchaseFlowWorld, qty: number) {
  const stt = await receive(tx, w, qty);
  const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lineId, qty, rate: 5_000 }] });
  const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
  return { stt, pi, line };
}

function returnFromInvoice(tx: Tx, w: PurchaseFlowWorld, invoiceId: string, lineId: string, qty: number, md = '03-10') {
  return submitPurchaseReturnInTx(tx, {
    date: day(md), purchaseInvoiceId: invoiceId, items: [{ purchaseInvoiceItemId: lineId, quantity: qty }], reason: 'Barang rusak',
  }, w.userId);
}

async function invoiceState(tx: Tx, id: string) {
  const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id } });
  return { outstanding: money(pi.outstanding.toString()), status: pi.status };
}

async function depositBalanceOf(tx: Tx, partyId: string): Promise<string> {
  return money((await tx.party.findUniqueOrThrow({ where: { id: partyId } })).depositBalance.toString());
}

/** Ledger credit − debit of the Supplier on the ACCRUED_PAYABLE account. */
async function accruedOf(tx: Tx, partyId: string): Promise<string> {
  const account = await mappedAccount(tx, 'ACCRUED_PAYABLE');
  const s = await tx.accountingLedgerEntry.aggregate({ where: { accountId: account.id, partyId, isCancelled: false }, _sum: { debit: true, credit: true } });
  return money(new Decimal(s._sum.credit?.toString() ?? 0).minus(s._sum.debit?.toString() ?? 0));
}

async function expectBookIsGl(tx: Tx, w: PurchaseFlowWorld, seededValue = 0) {
  const book = await bookOf(tx, w.item.id);
  expect(money(await glBalance(tx, w.accounts.inventory.id))).toBe(money(new Decimal(book.value).minus(seededValue)));
  return book;
}

async function cashAccountId(tx: Tx): Promise<string> {
  return (await tx.account.findFirstOrThrow({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } })).id;
}

d('purchase return cancel', () => {
  it('an invoice return: stock, value, outstanding, Supplier credit and depositBalance come back; JV-<RB> is voided', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await billedReceipt(tx, w, 10_000);
      await payPurchaseInvoices(tx, w, { day: day('03-06'), amount: 30 * JT });
      const rb1 = await returnFromInvoice(tx, w, pi.id, line.id, 500);
      await payPurchaseInvoices(tx, w, { day: day('03-11'), amount: 17.5 * JT });
      const rb2 = await returnFromInvoice(tx, w, pi.id, line.id, 500, '03-12');
      expect(await depositBalanceOf(tx, w.supplierA.id)).toBe('2500000.00');
      expect((await bookOf(tx, w.item.id)).stock).toBe('9000.000');

      // The credit return first: the credit goes, the invoice stays paid.
      const c2 = await cancelPurchaseReturnInTx(tx, rb2.id, w.userId, trailOf(w.userId));
      expect(c2.status).toBe('Cancelled');
      const credit = await tx.payment.findUniqueOrThrow({ where: { id: rb2.vendorDepositId! } });
      expect([credit.status, credit.cancelReason]).toEqual(['Cancelled', 'Salah input retur']);
      expect(await depositBalanceOf(tx, w.supplierA.id)).toBe('0.00');
      expect(await invoiceState(tx, pi.id)).toEqual({ outstanding: '0.00', status: 'Paid' });
      expect((await bookOf(tx, w.item.id)).stock).toBe('9500.000');

      // Then the return that lowered the outstanding: the invoice owes 2,5 jt again.
      await cancelPurchaseReturnInTx(tx, rb1.id, w.userId, trailOf(w.userId));
      expect(await invoiceState(tx, pi.id)).toEqual({ outstanding: '2500000.00', status: 'PartiallyPaid' });
      const book = await expectBookIsGl(tx, w);
      expect([book.stock, money(book.value)]).toEqual(['10000.000', '50000000.00']);
      for (const rb of [rb1, rb2]) {
        const saved = await tx.purchaseReturn.findUniqueOrThrow({ where: { id: rb.id }, include: { items: { include: { stockMovement: true } } } });
        expect([saved.status, saved.cancelledById, saved.cancelReason]).toEqual(['Cancelled', w.userId, 'Salah input retur']);
        expect(saved.items[0].stockMovement?.isCancelled).toBe(true);
        expect((await tx.journalEntry.findUniqueOrThrow({ where: { entryNumber: `JV-${rb.returnNumber}` } })).status).toBe('Cancelled');
      }
      const again = await refusal(tx, () => cancelPurchaseReturnInTx(tx, rb1.id, w.userId));
      expect([again.status, again.code]).toEqual([400, PURCHASE_RETURN_CANCELLED]);
    });
  });

  it('an STT return: qty_returned_unbilled and accrual_returned come back, so the whole line can be billed', async () => {
    await inWorld(async (tx, w) => {
      const stt = await receive(tx, w, 1_000);
      const rb = await submitPurchaseReturnInTx(tx, {
        date: day('03-04'), goodsReceiptId: stt.id, items: [{ goodsReceiptItemId: stt.lineId, quantity: 100 }],
      }, w.userId);
      expect(await accruedOf(tx, w.supplierA.id)).toBe('4500000.00');

      await cancelPurchaseReturnInTx(tx, rb.id, w.userId, trailOf(w.userId));
      const line = await tx.goodsReceiptItem.findUniqueOrThrow({ where: { id: stt.lineId }, include: { goodsReceipt: true } });
      expect([line.qtyReturnedUnbilled.toFixed(3), money(line.accrualReturned.toString()), line.goodsReceipt.billingStatus])
        .toEqual(['0.000', '0.00', 'Unbilled']);
      expect(await accruedOf(tx, w.supplierA.id)).toBe('5000000.00');
      expect((await bookOf(tx, w.item.id)).stock).toBe('1000.000');

      await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lineId, qty: 1_000, rate: 5_000 }] });
      expect(await accruedOf(tx, w.supplierA.id)).toBe('0.00');
      expect((await tx.goodsReceipt.findUniqueOrThrow({ where: { id: stt.id } })).billingStatus).toBe('Billed');
      await expectBookIsGl(tx, w);
    });
  });

  it('a cancel after goods of the item went out again: the difference comes back as a true-up against COGS', async () => {
    await inWorld(async (tx, w) => {
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouse.id, qty: 1_000, avg: 5_400, date: day('01-02'), fiscalYearId: w.fyId, userId: w.userId });
      const { pi, line } = await billedReceipt(tx, w, 1_000);
      const rb = await returnFromInvoice(tx, w, pi.id, line.id, 100);
      // 100 kg left at 5.200; then 1.000 kg in at 6.000 and 500 kg out at the new average.
      await receive(tx, w, 1_000, 6_000, '03-11');
      const later = await postOutbound(tx, {
        movementType: 'AdjustmentOut', itemId: w.item.id, warehouseId: w.warehouse.id, quantity: 500,
        date: new Date(day('03-12')), fiscalYearId: w.fyId, createdById: w.userId,
      });

      await cancelPurchaseReturnInTx(tx, rb.id, w.userId, trailOf(w.userId));
      // Without the return the 500 kg would have left at (2.000 x 5.200 + 6.000.000) / 3.000.
      const replayed = new Decimal(500).times(new Decimal(16_400_000).div(3_000)).toDecimalPlaces(2);
      const trueUp = later.valueDelta.neg().minus(replayed);
      expect(trueUp.isZero()).toBe(false);
      const journal = await tx.journalEntry.findFirstOrThrow({
        where: { sourceKey: sourceKeys.inventoryTrueUp(rb.items[0].stockMovementId!) }, include: { items: true },
      });
      expect(journal.sourceType).toBe('SYSTEM_DOC');
      const cogs = journal.items.find((i) => i.accountId === w.accounts.cogs.id)!;
      expect(money(new Decimal(cogs.credit.toString()).minus(cogs.debit.toString()))).toBe(money(trueUp));
      // The seeded stock and the manual out carry no journal.
      await expectBookIsGl(tx, w, new Decimal(5_400_000).minus(later.valueDelta.neg()).toNumber());
    });
  });

  it('a credit applied to another invoice or refunded cannot be released: 400', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await billedReceipt(tx, w, 1_000);
      await payPurchaseInvoices(tx, w, { day: day('03-06'), amount: 5 * JT });
      const applied = await returnFromInvoice(tx, w, pi.id, line.id, 100);
      const refunded = await returnFromInvoice(tx, w, pi.id, line.id, 100, '03-11');
      const other = await billedReceipt(tx, w, 1_000);

      // A dated apply may not be after today (PR-8.D1a): the clock moves to the fixture year.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${day('03-20')}T12:00:00+07:00`));
      const apply = await callRoute(vendorDepositsRouter, 'post', '/apply', {
        userId: w.userId, body: { depositPaymentId: applied.vendorDepositId, purchaseInvoiceId: other.pi.id, amount: 200_000, date: day('03-12') },
      }).finally(() => vi.useRealTimers());
      expect(apply.status, JSON.stringify(apply.body)).toBe(201);
      // A cash refund needs the payment module and deposit.refund and may not be after today (PR-8.D3a).
      const refunder = await createCapUser(tx, ['deposit.refund'], { perms: { payment: 'edit' } });
      const cashId = await cashAccountId(tx);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${day('03-20')}T12:00:00+07:00`));
      const refund = await callRoute(vendorDepositsRouter, 'post', '/:id/refund', {
        ...refunder, params: { id: refunded.vendorDepositId! },
        body: { date: day('03-12'), cashAmount: 100_000, cashAccountId: cashId },
      }).finally(() => vi.useRealTimers());
      expect(refund.status, JSON.stringify(refund.body)).toBeLessThan(300);

      const a = await refusal(tx, () => cancelPurchaseReturnInTx(tx, applied.id, w.userId));
      expect([a.status, a.code]).toEqual([400, VENDOR_CREDIT_APPLIED]);
      const r = await refusal(tx, () => cancelPurchaseReturnInTx(tx, refunded.id, w.userId));
      expect([r.status, r.code]).toEqual([400, VENDOR_CREDIT_REFUNDED]);
      expect((await tx.purchaseReturn.findUniqueOrThrow({ where: { id: applied.id } })).status).toBe('Submitted');
    });
  });

  it('with an active return: PI cancel, PI price revision, the credit deposit cancel and the STT cancel are refused', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await billedReceipt(tx, w, 1_000);
      const rb = await returnFromInvoice(tx, w, pi.id, line.id, 100);

      const cancel = await refusal(tx, () => cancelPurchaseInvoiceInTx(tx, pi.id, trailOf(w.userId)));
      expect([cancel.status, cancel.code]).toEqual([400, PI_HAS_ACTIVE_RETURNS]);
      expect(cancel.message).toContain(rb.returnNumber);
      const revise = await refusal(tx, () => revisePurchaseInvoiceInTx(tx, {
        invoiceId: pi.id, lines: [{ itemId: line.id, newRate: 5_100 }], reason: 'Harga naik dari Supplier',
      }, w.userId));
      expect([revise.status, revise.code]).toEqual([400, PI_HAS_ACTIVE_RETURNS]);

      // The rest returned and paid: the credit is a deposit the deposit cancel refuses; the paid PI
      // gets the returns answer, not "already paid".
      await payPurchaseInvoices(tx, w, { day: day('03-11'), amount: 4.5 * JT });
      const creditRb = await returnFromInvoice(tx, w, pi.id, line.id, 900, '03-12');
      expect(await invoiceState(tx, pi.id)).toEqual({ outstanding: '0.00', status: 'Paid' });
      const deposit = await refusal(tx, () => cancelDepositPaymentInTx(tx, creditRb.vendorDepositId!, 'VENDOR', trailOf(w.userId)));
      expect([deposit.status, deposit.code]).toEqual([400, DEPOSIT_CANCEL_PURCHASE_RETURN]);
      expect(deposit.message).toContain(creditRb.returnNumber);
      expect((await refusal(tx, () => cancelPurchaseInvoiceInTx(tx, pi.id, trailOf(w.userId)))).code).toBe(PI_HAS_ACTIVE_RETURNS);

      // An STT return holds the batch: the STT cancel names the RB.
      const stt = await receive(tx, w, 500, 5_000, '03-13');
      const sttRb = await submitPurchaseReturnInTx(tx, {
        date: day('03-14'), goodsReceiptId: stt.id, items: [{ goodsReceiptItemId: stt.lineId, quantity: 50 }],
      }, w.userId);
      const sttCancel = await refusal(tx, () => cancelGoodsReceiptInTx(tx, stt.id, w.userId));
      expect(sttCancel.message).toContain(sttRb.returnNumber);

      // Once the returns are cancelled, each of them goes through.
      for (const r of [creditRb, rb, sttRb]) await cancelPurchaseReturnInTx(tx, r.id, w.userId, trailOf(w.userId));
      expect((await cancelGoodsReceiptInTx(tx, stt.id, w.userId)).status).toBe('Cancelled');
      expect(await invoiceState(tx, pi.id)).toEqual({ outstanding: '500000.00', status: 'PartiallyPaid' });
      expect(await depositBalanceOf(tx, w.supplierA.id)).toBe('0.00');
      // 100 per kg on 1.000 kg, all of it still in stock.
      await revisePurchaseInvoiceInTx(tx, {
        invoiceId: pi.id, lines: [{ itemId: line.id, newRate: 5_100 }], reason: 'Harga naik dari Supplier',
      }, w.userId);
      expect(await invoiceState(tx, pi.id)).toEqual({ outstanding: '600000.00', status: 'PartiallyPaid' });
      await expectBookIsGl(tx, w);
    });
  });

  it('locks the credit Payment before the invoice (lock order step 0, then 1a)', async () => {
    await inWorld(async (tx, w) => {
      const { pi, line } = await billedReceipt(tx, w, 1_000);
      await payPurchaseInvoices(tx, w, { day: day('03-06'), amount: 5 * JT });
      const rb = await returnFromInvoice(tx, w, pi.id, line.id, 100);
      const events: string[] = [];
      const recorded = new Proxy(tx, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key === '$queryRaw' && typeof value === 'function') {
            return (sql: unknown, ...rest: unknown[]) => {
              const text = Array.isArray(sql) ? sql.join('?') : String(sql);
              if (/FROM payments[\s\S]*FOR UPDATE/.test(text)) events.push('payment');
              else if (/FROM purchase_invoices[\s\S]*FOR UPDATE/.test(text)) events.push('invoice');
              else if (/FOR (NO KEY )?UPDATE/.test(text) && /inventory_items/.test(text)) events.push('items');
              return value.call(target, sql, ...rest);
            };
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await cancelPurchaseReturnInTx(recorded, rb.id, w.userId, trailOf(w.userId));
      expect(events.indexOf('payment')).toBe(0);
      expect(events.indexOf('invoice')).toBe(1);
      expect(events.indexOf('items')).toBeGreaterThan(1);
      expect(await depositBalanceOf(tx, w.supplierA.id)).toBe('0.00');
    });
  });
});

// ── Races (committed) ──

/** Starts `p` and reports whether it is still pending after `ms`; the racing request must be waiting. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

/** Holds the next committed transaction before its commit until `release` runs. */
function holdNextCommit() {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let reachedNow!: () => void;
  const reached = new Promise<void>((r) => { reachedNow = r; });
  state.beforeCommit = async () => {
    reachedNow();
    await held;
  };
  return { reached, release };
}

async function race<A, B>(first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  const hold = holdNextCommit();
  const a = first();
  await hold.reached;
  const b = second();
  expect(await stillPending(b)).toBe(true);
  hold.release();
  return Promise.all([a, b]);
}

type Outcome = { ok: true } | { ok: false; code?: string; message: string };

/**
 * Committed fixture, year 2208: a Supplier, an item on its own leaf account, an actor with
 * doc.cancel; an STT of 1.000 kg @5.000 billed by one PI, paid in full, 100 kg returned (a Supplier
 * credit of 500.000), then the Pay cancelled so the invoice owes 5 jt again and the credit can be
 * applied to it. Shared account balances are restored at cleanup.
 */
async function committedSetup() {
  const db = prisma as unknown as Tx;
  const roles = ['AP', 'ACCRUED_PAYABLE', 'VENDOR_DEPOSIT', 'PURCHASE_PRICE_VARIANCE'] as const;
  const shared = await Promise.all(roles.map((r) => systemAccounts.getAccount(r)));
  const cash = await cashAccountId(db);
  const sharedIds = [...shared.map((a) => a.id), cash];
  const balances = await prisma.account.findMany({ where: { id: { in: sharedIds } }, select: { id: true, balance: true } });
  const fy = await createFiscalYear(db, { year: YEAR });
  const t = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const account = await prisma.account.create({
    data: { name: `IT-E5R15 Persediaan ${t}`, accountNumber: `IT-E5R15-${t}`, accountType: 'ASSET', rootType: 'ASSET' },
  });
  const warehouse = await prisma.warehouse.create({ data: { code: `IT-E5R15-${t}`, name: `Gudang uji retur ${t}` } });
  const supplier = await prisma.party.create({ data: { name: `IT-E5R15 Supplier ${t}`, partyType: 'Supplier', isActive: true } });
  const item = await prisma.inventoryItem.create({ data: { code: `IT-E5R15-${t}`, name: `Gabah uji retur ${t}`, unit: 'Kg', isActive: true, accountId: account.id } });
  const actor = await createCapUser(db, ['doc.cancel']);

  /** Deletes by the Supplier and item; runs as well when the setup itself fails halfway. */
  const cleanup = async () => {
    state.beforeCommit = null;
    const partyId = supplier.id;
    const journalWhere = { OR: [{ fiscalYearId: fy.id }, { items: { some: { partyId } } }, { items: { some: { accountId: account.id } } }] };
    const journalIds = (await prisma.journalEntry.findMany({ where: journalWhere, select: { id: true } })).map((j) => j.id);
    await prisma.vendorDepositApplication.deleteMany({ where: { depositPayment: { partyId } } });
    await prisma.purchaseReturn.deleteMany({ where: { partyId } });
    await prisma.paymentAllocation.deleteMany({ where: { payment: { partyId } } });
    await prisma.payment.deleteMany({ where: { partyId } });
    await prisma.goodsReceipt.updateMany({ where: { partyId }, data: { invoiceId: null } });
    await prisma.purchaseInvoiceItem.deleteMany({ where: { purchaseInvoice: { partyId } } });
    await prisma.purchaseInvoice.deleteMany({ where: { partyId } });
    await prisma.stockMovement.deleteMany({ where: { itemId: item.id } });
    await prisma.goodsReceiptItem.deleteMany({ where: { goodsReceipt: { partyId } } });
    await prisma.goodsReceipt.deleteMany({ where: { partyId } });
    await prisma.accountingLedgerEntry.deleteMany({ where: { OR: [{ fiscalYearId: fy.id }, { partyId }, { accountId: account.id }, { referenceId: { in: journalIds } }] } });
    await prisma.journalItem.deleteMany({ where: { journalEntryId: { in: journalIds } } });
    await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    await prisma.inventoryStock.deleteMany({ where: { itemId: item.id } });
    await prisma.inventoryItem.delete({ where: { id: item.id } });
    await prisma.account.delete({ where: { id: account.id } });
    await prisma.warehouse.delete({ where: { id: warehouse.id } });
    await prisma.party.delete({ where: { id: partyId } });
    // Net zero when the test passes; restores the shared accounts when it fails halfway.
    for (const b of balances) await prisma.account.update({ where: { id: b.id }, data: { balance: b.balance } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
    await prisma.$transaction(async (t2) => {
      await t2.$executeRaw`SELECT set_config('entaris.audit_purge', 'on', true)`;
      await t2.auditLog.deleteMany({ where: { userId: actor.userId } });
    });
    await prisma.user.delete({ where: { id: actor.userId } });
    await prisma.role.delete({ where: { key: actor.role } });
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  };

  const build = async () => {
    const committed = <T>(fn: (tx: Tx) => Promise<T>) => prisma.$transaction((tx) => fn(tx as Tx), { timeout: 30000 });
    const stt = await committed((tx) => submitGoodsReceiptInTx(tx, {
      date: day('03-02'), partyId: supplier.id,
      items: [{ inventoryItemId: item.id, warehouseId: warehouse.id, itemName: item.name, quantity: 1_000, unit: 'Kg', lockedUnitCost: 5_000 }],
    }, actor.userId));
    const sttLine = await prisma.goodsReceiptItem.findFirstOrThrow({ where: { goodsReceiptId: stt.id } });
    const pi = await committed((tx) => submitPurchaseInvoiceInTx(tx, {
      date: day('03-05'), partyId: supplier.id,
      items: [{
        itemName: item.name, inventoryItemId: item.id, warehouseId: warehouse.id, quantity: 1_000, unit: 'Kg', rate: 5_000,
        discount: 0, taxPct: 0, pphPct: 0, goodsReceiptItemId: sttLine.id,
      }],
    }, actor.userId));
    const piLine = await prisma.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
    const pay = await committed((tx) => submitPaymentInTx(tx, {
      date: day('03-06'), partyId: supplier.id, paymentType: 'Pay', accountId: cash, amount: 5 * JT,
    }, actor.userId));
    const rb = await committed((tx) => submitPurchaseReturnInTx(tx, {
      date: day('03-10'), purchaseInvoiceId: pi.id, items: [{ purchaseInvoiceItemId: piLine.id, quantity: 100 }],
    }, actor.userId));
    const payCancel = await callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: pay.payment.id }, ...actor, body: {} });
    if (payCancel.status !== 200) throw new Error(`fixture Pay cancel: ${payCancel.status} ${JSON.stringify(payCancel.body)}`);
    return { pi, rb };
  };
  let built: Awaited<ReturnType<typeof build>>;
  try {
    built = await build();
  } catch (e) {
    await cleanup();
    throw e;
  }
  const { pi, rb } = built;

  const cancelReturn = (): Promise<Outcome> => appPrisma.$transaction(
    (tx: Tx) => cancelPurchaseReturnInTx(tx, rb.id, actor.userId, trailOf(actor.userId)), { timeout: 30000 },
  ).then(() => ({ ok: true as const }), (e: { code?: string; message: string }) => ({ ok: false as const, code: e.code, message: e.message }));
  const applyCredit = (): Promise<RouteResult> => callRoute(vendorDepositsRouter, 'post', '/apply', {
    ...actor, body: { depositPaymentId: rb.vendorDepositId, purchaseInvoiceId: pi.id, amount: 500_000, date: day('03-10') },
  });

  return { db, item, pi, rb, cancelReturn, applyCredit, cleanup, partyId: supplier.id };
}

d('purchase return cancel against the application of its credit (committed fixtures)', () => {
  it('cancel first: the application waits, then sees the credit released', async () => {
    const f = await committedSetup();
    // A dated apply may not be after today (PR-8.D1a): only the Date clock moves to the fixture year.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${day('03-20')}T12:00:00+07:00`));
    try {
      expect(await invoiceState(f.db, f.pi.id)).toEqual({ outstanding: '5000000.00', status: 'Submitted' });
      const [cancelled, applied] = await race(f.cancelReturn, f.applyCredit);
      expect(cancelled).toEqual({ ok: true });
      expect(applied.status, JSON.stringify(applied.body)).toBe(400);
      expect(applied.body.error).toBe('Deposit sudah dibatalkan.');
      expect(await invoiceState(f.db, f.pi.id)).toEqual({ outstanding: '5000000.00', status: 'Submitted' });
      expect(await depositBalanceOf(f.db, f.partyId)).toBe('0.00');
      await assertLedgerInvariant(f.db, [f.item.id], { warehouses: true });
      await assertPurchaseChecksClean(f.db, f.partyId);
    } finally {
      vi.useRealTimers();
      await f.cleanup();
    }
  });

  it('application first: the cancel waits on the credit Payment, then is refused as applied', async () => {
    const f = await committedSetup();
    // A dated apply may not be after today (PR-8.D1a): only the Date clock moves to the fixture year.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${day('03-20')}T12:00:00+07:00`));
    try {
      const [applied, cancelled] = await race(f.applyCredit, f.cancelReturn);
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      expect(cancelled).toMatchObject({ ok: false, code: VENDOR_CREDIT_APPLIED });
      expect(await invoiceState(f.db, f.pi.id)).toEqual({ outstanding: '4500000.00', status: 'PartiallyPaid' });
      expect((await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: f.rb.id } })).status).toBe('Submitted');
      await assertLedgerInvariant(f.db, [f.item.id], { warehouses: true });
      await assertPurchaseChecksClean(f.db, f.partyId);
    } finally {
      vi.useRealTimers();
      await f.cleanup();
    }
  });
});
