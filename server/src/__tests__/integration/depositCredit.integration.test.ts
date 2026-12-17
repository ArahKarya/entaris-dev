/**
 * Integration test: the two-sided credit helper (plan step 8 §2.4, PR-8.F2, services/depositCredit.ts).
 * - A purchase return credit (through the vendorCredit.ts wrapper) and a sales return credit (now
 *   through the helper) keep the rows, counters and journal lines they had before the refactor: a
 *   Submitted deposit Payment on the side's deposit account without a journal, the counter up by
 *   the credit, the return journal posting the deposit account with the party, the return linking it.
 * - A return cancel releases the credit (Payment cancelled with who and why, counter down).
 * - The helper refuses to release a credit that is applied, refunded or already released, or a
 *   Payment that is no credit of that side; a sales return credit that is refunded is still released
 *   by the return cancel (checkRefunded false: today's behavior until PR-8.D4), and a legacy credit
 *   already cancelled from the deposit menu does not lock its return (allowReleased).
 * Every scenario runs in a rollback transaction on fixtures made here (purchaseFlowFixture,
 * salesFlowFixture), fiscal year 2304, and ends with assertLedgerInvariant and assertArApClean; the
 * refunded sales credit scenario instead asserts that its Customer deposit gap is the only difference.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { seedStock } from '../helpers/inventoryFixture';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { createPurchaseFlowWorld, invoiceReceipt, payPurchaseInvoices, receiveGoods } from '../helpers/purchaseFlowFixture';
import { createSalesFlowWorld, deliver, invoiceDelivery, type SalesFlowWorld } from '../helpers/salesFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

import { systemAccounts, mappedAccount } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { submitPurchaseReturnInTx } from '../../services/purchaseReturnSubmit';
import { cancelPurchaseReturnInTx } from '../../services/purchaseReturnCancel';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { cancelSalesReturnInTx } from '../../services/salesReturnCancel';
import { PARTY_TYPE_MISMATCH } from '../../services/ledger/partyRules';
import { findApSubledgerDiffs, findArSubledgerDiffs, findCustomerDepositDiffs } from '../../services/ledger/arSubledgerCheck';
import { findVendorDepositCounterDiffs, findVendorDepositDiffs } from '../../services/purchasing/purchaseSubledgerCheck';
import {
  CUSTOMER_CREDIT_AMOUNT, CUSTOMER_CREDIT_APPLIED, CUSTOMER_CREDIT_NOT_CREDIT, CUSTOMER_CREDIT_REFUNDED, CUSTOMER_CREDIT_RELEASED,
  VENDOR_CREDIT_NOT_CREDIT, createDepositCreditInTx, releaseDepositCreditInTx,
} from '../../services/depositCredit';
import customerDepositsRouter from '../../routes/customerDeposits';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const YEAR = 2304;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const JT = 1_000_000;
const trail = (userId: string) => ({ cancelledById: userId, cancelReason: 'Salah input retur' });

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

interface ClosingCheck {
  itemId: string;
  partyIds: string[];
  /**
   * The Customer deposit GL minus subledger the scenario leaves on purpose: a refunded sales return
   * credit released by the return cancel (today's behavior, closed by PR-8.D4). Every other
   * subledger is still checked clean.
   */
  knownCustomerDepositGap?: string;
}

/** Fails unless the only subledger difference of the parties is the Customer deposit gap given. */
async function assertOnlyCustomerDepositGap(tx: Tx, partyIds: string[], gap: string): Promise<void> {
  const scope = { partyIds };
  expect(await findArSubledgerDiffs(tx, scope)).toEqual([]);
  expect(await findApSubledgerDiffs(tx, scope)).toEqual([]);
  expect(await findVendorDepositDiffs(tx, scope)).toEqual([]);
  expect(await findVendorDepositCounterDiffs(tx, scope)).toEqual([]);
  expect((await findCustomerDepositDiffs(tx, scope)).map((r) => money(r.difference.toString()))).toEqual([gap]);
}

/** Runs fn in a rollback transaction; the returned check names the item and parties the closing invariants cover. */
async function inTx(fn: (tx: Tx) => Promise<ClosingCheck>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      try {
        const check = await fn(tx);
        vi.useRealTimers();
        await assertLedgerInvariant(tx, [check.itemId], { warehouses: true });
        if (check.knownCustomerDepositGap) await assertOnlyCustomerDepositGap(tx, check.partyIds, check.knownCustomerDepositGap);
        else await assertArApClean(tx, check.partyIds);
      } finally {
        state.tx = null;
        vi.useRealTimers();
        systemAccounts.invalidateCache();
        invalidatePermissionCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** Only the Date clock moves; timers stay real so the transaction timeout keeps working. */
function clockAt(iso: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

/**
 * Refunds 100.000 of a Customer credit in cash on 15 Mar, as a role with the payment module and
 * deposit.refund (PR-8.D3a), on a clock at that day (a refund may not be after today).
 */
async function refundCredit(tx: Tx, creditId: string, cashAccountId: string) {
  const refunder = await createCapUser(tx, ['deposit.refund'], { perms: { payment: 'edit' } });
  clockAt(`${YEAR}-03-15T03:00:00.000Z`);
  return callRoute(customerDepositsRouter, 'post', '/:id/refund', {
    ...refunder, params: { id: creditId }, body: { date: day('03-15'), cashAmount: 100_000, cashAccountId },
  }).finally(() => vi.useRealTimers());
}

/** Runs fn in a savepoint, so a refusal leaves the test transaction usable. */
async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<{ code?: string; message: string }> {
  await tx.$executeRawUnsafe('SAVEPOINT deposit_credit_refusal');
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT deposit_credit_refusal');
    return { code: (e as { code?: string }).code, message: (e as Error).message };
  }
  throw new Error('expected a refusal');
}

async function cashAccountId(tx: Tx): Promise<string> {
  return (await tx.account.findFirstOrThrow({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } })).id;
}

/** The party's live ledger lines on an account in one journal: Σ debit and Σ credit. */
async function journalParty(tx: Tx, entryNumber: string, accountId: string, partyId: string) {
  const s = await tx.journalItem.aggregate({
    where: { journalEntry: { entryNumber }, accountId, partyId }, _sum: { debit: true, credit: true },
  });
  return { debit: money(s._sum.debit?.toString() ?? 0), credit: money(s._sum.credit?.toString() ?? 0) };
}

async function counters(tx: Tx, partyId: string) {
  const p = await tx.party.findUniqueOrThrow({ where: { id: partyId } });
  return { vendor: money(p.depositBalance.toString()), customer: money(p.customerDepositBalance.toString()) };
}

d('purchase return credit through the helper', () => {
  it('keeps the credit row, counter and journal line, and the return cancel releases it', async () => {
    await inTx(async (tx) => {
      const w = await createPurchaseFlowWorld(tx, YEAR);
      const stt = await receiveGoods(tx, w, { day: day('03-02'), lines: [{ qty: 1_000, lockedUnitCost: 5_000 }] });
      const pi = await invoiceReceipt(tx, w, { day: day('03-05'), lines: [{ goodsReceiptItemId: stt.lines[0].id, qty: 1_000, rate: 5_000 }] });
      const piLine = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      await payPurchaseInvoices(tx, w, { day: day('03-06'), amount: 4.5 * JT });

      // 200 kg = 1 jt: 0,5 jt lowers the outstanding, 0,5 jt becomes the Supplier credit.
      const rb = await submitPurchaseReturnInTx(tx, {
        date: day('03-10'), purchaseInvoiceId: pi.id, items: [{ purchaseInvoiceItemId: piLine.id, quantity: 200 }], reason: 'Barang rusak',
      }, w.userId);
      const depositAccount = await mappedAccount(tx, 'VENDOR_DEPOSIT');
      const credit = await tx.payment.findUniqueOrThrow({ where: { id: rb.vendorDepositId! } });
      expect(credit).toMatchObject({
        paymentType: 'VendorDeposit', status: 'Submitted', partyId: w.supplierA.id, accountId: depositAccount.id,
        journalEntryId: null, referenceNo: rb.returnNumber, fiscalYearId: w.fyId, createdBy: w.userId,
        notes: `Kredit dari Retur Pembelian ${rb.returnNumber} (Invoice ${pi.invoiceNumber})`,
      });
      expect(credit.paymentNumber).toMatch(new RegExp(`^PAY-${YEAR}03-\\d{4}$`));
      expect(money(credit.amount.toString())).toBe('500000.00');
      expect(credit.date.toISOString().slice(0, 10)).toBe(day('03-10'));
      expect((await counters(tx, w.supplierA.id)).vendor).toBe('500000.00');
      expect(await journalParty(tx, `JV-${rb.returnNumber}`, depositAccount.id, w.supplierA.id)).toEqual({ debit: '500000.00', credit: '0.00' });
      expect(money((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } })).outstanding.toString())).toBe('0.00');

      await cancelPurchaseReturnInTx(tx, rb.id, w.userId, trail(w.userId));
      const released = await tx.payment.findUniqueOrThrow({ where: { id: credit.id } });
      expect(released).toMatchObject({ status: 'Cancelled', cancelledById: w.userId, cancelReason: 'Salah input retur' });
      expect(released.cancelledAt).not.toBeNull();
      expect((await counters(tx, w.supplierA.id)).vendor).toBe('0.00');
      return { itemId: w.item.id, partyIds: [w.supplierA.id] };
    });
  });
});

interface SalesWorld extends SalesFlowWorld {
  customerDeposit: { id: string };
  cashId: string;
}

/** Sales-flow world with a leaf mapped to CUSTOMER_DEPOSIT (a database may map it to a group account). */
async function salesWorld(tx: Tx): Promise<SalesWorld> {
  const base = await createSalesFlowWorld(tx, YEAR);
  const customerDeposit = await tx.account.create({
    data: { name: 'IT-DC Uang Muka Customer', accountNumber: `IT-DC-CDEP-${Date.now().toString(36)}`, accountType: 'LIABILITY', rootType: 'LIABILITY' },
  });
  await tx.systemAccountMapping.deleteMany({ where: { role: 'CUSTOMER_DEPOSIT' } });
  await tx.systemAccountMapping.create({ data: { role: 'CUSTOMER_DEPOSIT', accountId: customerDeposit.id } });
  systemAccounts.invalidateCache();
  await seedStock(tx, { itemId: base.item.id, warehouseId: base.warehouseA.id, qty: 1_000, avg: 10_000, date: day('03-01') });
  return { ...base, customerDeposit, cashId: await cashAccountId(tx) };
}

/** 100 kg delivered and invoiced @15.000 (1,5 jt), 1,2 jt received: 0,3 jt left on the invoice. */
async function soldAndPaid(tx: Tx, w: SalesWorld) {
  const doc = await deliver(tx, w, day('03-02'), [{ qty: 100 }]);
  const invoice = await invoiceDelivery(tx, w, day('03-02'), doc, { rate: 15_000 });
  const line = await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: invoice.id } });
  await submitPaymentInTx(tx, {
    date: day('03-03'), partyId: w.customer.id, paymentType: 'Receive', accountId: w.cashId, amount: 1.2 * JT,
  }, w.userId);
  return { invoice, line };
}

/** 40 kg back to stock = 0,6 jt: 0,3 jt lowers the outstanding, 0,3 jt becomes the Customer credit. */
async function salesReturn(tx: Tx, w: SalesWorld, sale: Awaited<ReturnType<typeof soldAndPaid>>) {
  const rn = await submitSalesReturnInTx(tx, {
    salesInvoiceId: sale.invoice.id, date: day('03-10'),
    items: [{ salesInvoiceItemId: sale.line.id, quantity: 40, restock: true, warehouseId: w.warehouseA.id }],
  }, w.userId);
  if (!rn) throw new Error('sales return not created');
  return rn;
}

async function creditOf(tx: Tx, returnId: string) {
  const ret = await tx.salesReturn.findUniqueOrThrow({ where: { id: returnId } });
  return tx.payment.findUniqueOrThrow({ where: { id: ret.customerDepositId! } });
}

d('sales return credit through the helper', () => {
  it('keeps the credit row, counter and journal line, and the return cancel releases it', async () => {
    await inTx(async (tx) => {
      const w = await salesWorld(tx);
      const sale = await soldAndPaid(tx, w);
      const rn = await salesReturn(tx, w, sale);

      const credit = await creditOf(tx, rn.id);
      expect(credit).toMatchObject({
        paymentType: 'CustomerDeposit', status: 'Submitted', partyId: w.customer.id, accountId: w.customerDeposit.id,
        journalEntryId: null, referenceNo: rn.returnNumber, fiscalYearId: w.fyId, createdBy: w.userId,
        notes: `Kredit dari Retur Penjualan ${rn.returnNumber} (invoice ${sale.invoice.invoiceNumber})`,
      });
      expect(credit.paymentNumber).toMatch(new RegExp(`^PAY-${YEAR}03-\\d{4}$`));
      expect(money(credit.amount.toString())).toBe('300000.00');
      expect(credit.date.toISOString().slice(0, 10)).toBe(day('03-10'));
      expect(money(rn.creditCreatedAmount.toString())).toBe('300000.00');
      expect((await counters(tx, w.customer.id)).customer).toBe('300000.00');
      expect(await journalParty(tx, `JV-${rn.returnNumber}`, w.customerDeposit.id, w.customer.id)).toEqual({ debit: '0.00', credit: '300000.00' });
      expect(money((await tx.salesInvoice.findUniqueOrThrow({ where: { id: sale.invoice.id } })).outstanding.toString())).toBe('0.00');

      await cancelSalesReturnInTx(tx, rn.id, trail(w.userId));
      const released = await tx.payment.findUniqueOrThrow({ where: { id: credit.id } });
      expect(released).toMatchObject({ status: 'Cancelled', cancelledById: w.userId, cancelReason: 'Salah input retur' });
      expect(released.cancelledAt).not.toBeNull();
      expect((await counters(tx, w.customer.id)).customer).toBe('0.00');
      expect(money((await tx.salesInvoice.findUniqueOrThrow({ where: { id: sale.invoice.id } })).outstanding.toString())).toBe('300000.00');
      return { itemId: w.item.id, partyIds: [w.customer.id] };
    });
  });

  it('refuses to cancel a return whose credit is applied, with the message of before, until the application is cancelled', async () => {
    await inTx(async (tx) => {
      const w = await salesWorld(tx);
      const rn = await salesReturn(tx, w, await soldAndPaid(tx, w));
      const credit = await creditOf(tx, rn.id);
      const doc = await deliver(tx, w, day('03-11'), [{ qty: 10 }]);
      const other = await invoiceDelivery(tx, w, day('03-11'), doc, { rate: 15_000 });

      clockAt(`${YEAR}-03-12T03:00:00.000Z`);
      const applied = await callRoute(customerDepositsRouter, 'post', '/apply', {
        userId: w.userId, body: { depositPaymentId: credit.id, salesInvoiceId: other.id, amount: 100_000 },
      });
      vi.useRealTimers();
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);

      const r = await refusal(tx, () => cancelSalesReturnInTx(tx, rn.id, trail(w.userId)));
      expect(r).toEqual({
        code: CUSTOMER_CREDIT_APPLIED,
        message: 'Kredit customer dari retur ini sudah dipakai di invoice lain. Batalkan penggunaan kredit terlebih dahulu.',
      });
      expect((await tx.salesReturn.findUniqueOrThrow({ where: { id: rn.id } })).status).toBe('Submitted');
      expect((await refusal(tx, () => releaseDepositCreditInTx(tx, credit.id, { side: 'CUSTOMER' }))).code).toBe(CUSTOMER_CREDIT_APPLIED);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: credit.id } })).status).toBe('Submitted');
      expect((await counters(tx, w.customer.id)).customer).toBe('200000.00');

      clockAt(`${YEAR}-03-13T03:00:00.000Z`);
      const actor = await createCapUser(tx, ['doc.cancel']);
      const cancelled = await callRoute(customerDepositsRouter, 'post', '/apply/:id/cancel', {
        ...actor, params: { id: applied.body.id }, body: { reason: 'Salah pilih' },
      });
      vi.useRealTimers();
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      await cancelSalesReturnInTx(tx, rn.id, trail(w.userId));
      expect((await tx.payment.findUniqueOrThrow({ where: { id: credit.id } })).status).toBe('Cancelled');
      expect((await counters(tx, w.customer.id)).customer).toBe('0.00');
      return { itemId: w.item.id, partyIds: [w.customer.id] };
    });
  });

  it('refuses a refunded credit, a bad amount, a party without the side and a Payment that is no credit of the side', async () => {
    await inTx(async (tx) => {
      const w = await salesWorld(tx);
      const rn = await salesReturn(tx, w, await soldAndPaid(tx, w));
      const credit = await creditOf(tx, rn.id);

      const refund = await refundCredit(tx, credit.id, w.cashId);
      expect(refund.status, JSON.stringify(refund.body)).toBe(200);
      expect((await refusal(tx, () => releaseDepositCreditInTx(tx, credit.id, { side: 'CUSTOMER' }))).code).toBe(CUSTOMER_CREDIT_REFUNDED);
      // The wrong side: a Customer credit is no Supplier credit.
      expect((await refusal(tx, () => releaseDepositCreditInTx(tx, credit.id, { side: 'VENDOR' }))).code).toBe(VENDOR_CREDIT_NOT_CREDIT);

      const { payment: cashDeposit } = await submitPaymentInTx(tx, {
        date: day('03-08'), partyId: w.customer.id, paymentType: 'CustomerDeposit', accountId: w.cashId, amount: 2 * JT,
      }, w.userId);
      expect((await refusal(tx, () => releaseDepositCreditInTx(tx, cashDeposit.id, { side: 'CUSTOMER' }))).code).toBe(CUSTOMER_CREDIT_NOT_CREDIT);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: cashDeposit.id } })).status).toBe('Submitted');

      const second = await createDepositCreditInTx(tx, {
        side: 'CUSTOMER', source: { kind: 'SalesReturn' }, partyId: w.customer.id, amount: 50_000, date: new Date(day('03-16')),
        fiscalYearId: w.fyId, referenceNo: rn.returnNumber, notes: 'Kredit uji', userId: w.userId,
      });
      // Not owned by a return yet: no credit until its source links it.
      expect((await refusal(tx, () => releaseDepositCreditInTx(tx, second.id, { side: 'CUSTOMER' }))).code).toBe(CUSTOMER_CREDIT_NOT_CREDIT);
      for (const amount of [0, -1, '1000.005']) {
        const r = await refusal(tx, () => createDepositCreditInTx(tx, {
          side: 'CUSTOMER', source: { kind: 'SalesReturn' }, partyId: w.customer.id, amount, date: new Date(day('03-16')),
          fiscalYearId: w.fyId, referenceNo: rn.returnNumber, notes: 'Kredit uji', userId: w.userId,
        }));
        expect(r.code).toBe(CUSTOMER_CREDIT_AMOUNT);
      }
      const mismatch = await refusal(tx, () => createDepositCreditInTx(tx, {
        side: 'CUSTOMER', source: { kind: 'SalesReturn' }, partyId: w.supplier.id, amount: 1_000, date: new Date(day('03-16')),
        fiscalYearId: w.fyId, referenceNo: rn.returnNumber, notes: 'Kredit uji', userId: w.userId,
      }));
      expect(mismatch.code).toBe(PARTY_TYPE_MISMATCH);
      // No source journal posts the unowned credit: take it and its counter back so the closing checks hold.
      await tx.payment.update({ where: { id: second.id }, data: { status: 'Cancelled', cancelledAt: new Date() } });
      await tx.party.update({ where: { id: w.customer.id }, data: { customerDepositBalance: { decrement: '50000.00' } } });

      return { itemId: w.item.id, partyIds: [w.customer.id] };
    });
  });

  it('the return cancel still releases a refunded credit (checkRefunded false, today\'s behavior until PR-8.D4)', async () => {
    await inTx(async (tx) => {
      const w = await salesWorld(tx);
      const rn = await salesReturn(tx, w, await soldAndPaid(tx, w));
      const credit = await creditOf(tx, rn.id);
      const refund = await refundCredit(tx, credit.id, w.cashId);
      expect(refund.status, JSON.stringify(refund.body)).toBe(200);
      expect((await counters(tx, w.customer.id)).customer).toBe('200000.00');

      await cancelSalesReturnInTx(tx, rn.id, trail(w.userId));
      expect((await tx.payment.findUniqueOrThrow({ where: { id: credit.id } })).status).toBe('Cancelled');
      // As before the helper: the counter goes down by the whole credit, and the refund stays posted.
      expect((await counters(tx, w.customer.id)).customer).toBe('-100000.00');
      expect((await refusal(tx, () => releaseDepositCreditInTx(tx, credit.id, { side: 'CUSTOMER', checkRefunded: false }))).code)
        .toBe(CUSTOMER_CREDIT_RELEASED);
      return { itemId: w.item.id, partyIds: [w.customer.id], knownCustomerDepositGap: '-100000.00' };
    });
  });

  it('the return cancel still goes when its credit was cancelled from the deposit menu (legacy data), without lowering the counter again', async () => {
    await inTx(async (tx) => {
      const w = await salesWorld(tx);
      const sale = await soldAndPaid(tx, w);
      const rn = await salesReturn(tx, w, sale);
      const credit = await creditOf(tx, rn.id);
      // The legacy shape: before DEPOSIT_FROM_SALES_RETURN (Oct 2026) the deposit menu cancelled the
      // journal-less credit on its own, Payment Cancelled and counter down.
      await tx.payment.update({ where: { id: credit.id }, data: { status: 'Cancelled', cancelledAt: new Date(day('03-12')) } });
      await tx.party.update({ where: { id: w.customer.id }, data: { customerDepositBalance: { decrement: '300000.00' } } });
      expect((await refusal(tx, () => releaseDepositCreditInTx(tx, credit.id, { side: 'CUSTOMER', checkRefunded: false }))).code)
        .toBe(CUSTOMER_CREDIT_RELEASED);

      await cancelSalesReturnInTx(tx, rn.id, trail(w.userId));
      expect((await tx.salesReturn.findUniqueOrThrow({ where: { id: rn.id } })).status).toBe('Cancelled');
      const left = await tx.payment.findUniqueOrThrow({ where: { id: credit.id } });
      // Left as the deposit menu cancelled it: no second cancel trail, no second counter decrement.
      expect(left).toMatchObject({ status: 'Cancelled', cancelledById: null, cancelReason: null });
      expect((await counters(tx, w.customer.id)).customer).toBe('0.00');
      expect(money((await tx.salesInvoice.findUniqueOrThrow({ where: { id: sale.invoice.id } })).outstanding.toString())).toBe('300000.00');
      return { itemId: w.item.id, partyIds: [w.customer.id] };
    });
  });
});
