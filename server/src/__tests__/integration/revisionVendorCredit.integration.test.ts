/**
 * Integration test: a price revision that lowers a purchase invoice by more than its outstanding
 * makes a Supplier credit (PR-8.P9, plan step 8 §2.4, owner decision #17;
 * services/purchaseInvoiceRevise.ts, services/purchaseRevisionCredit.ts).
 *
 * Fixture year 2312 (unique to this file). Every case runs in a rollback transaction built by
 * __tests__/helpers/paymentFlowFixture.ts, with the Date clock in 2312 (the revision and the credit
 * release journals are dated today), and ends with assertArApClean.
 * - PI 10 jt paid 8 jt, revised down 3 jt: outstanding 0 (Paid), grand total 7 jt, a 1 jt Supplier
 *   credit (VendorDeposit without journal, owned by the revision) and an allocation row of −1 jt of the
 *   credit on the PI, so the PI's active rows sum to grand total − outstanding; the revision journal
 *   debits AP 2 jt and Uang Muka Pembelian 1 jt with the Supplier; the 7.9e check
 *   (checkVendorDepositVsPayments) is clean.
 * - Cancelling the Pay while the credit is applied to another PI: 400 PI_REVISION_CREDIT_ACTIVE, and so
 *   is cancelling the PI; after the credit's application is cancelled the Pay cancel releases it (journal
 *   DR AP / CR Uang Muka, row cancelled) and the PI reopens at 7 jt; the PI cancel then goes through.
 *   This is the plan's acceptance line "batal Pay -> 400; lepas kredit lalu batal Pay -> jalan" as built:
 *   the refusal holds while the credit is used; an unused credit is released by the Pay cancel itself,
 *   as far as the grand total forces (no standalone release: the deposit menu refuses the credit).
 * - A credit cannot be cancelled from the deposit menu (DEPOSIT_FROM_PURCHASE_REVISION).
 * - Settled by a Supplier deposit instead of a Pay: cancelling the application releases the credit.
 * - A goods line on stock: the decrease goes to Persediaan by Revaluation, the credit is the same;
 *   seedStock + assertLedgerInvariant.
 * - A credit bigger than what each Pay cancel must give back: the cancels release it in parts (-REL,
 *   then -REL-2), only outstanding + reopening − grand total each time, the PI cancels after; a release
 *   exact to the cent leaves the 0.01 of the credit that is not needed.
 * - A Pay cancel that fits within the grand total (an upward revision after the credit) leaves the
 *   credit whole and reopens the PI by the whole Pay.
 * - A queued revision whose credit part changed since the preview (a Pay in between): 400
 *   REVISION_PREVIEW_CHANGED, though the total is the same.
 * - A revision credit the cancel did not lock (a revision between the credit lock and the PI lock) is
 *   refused PI_REVISION_CREDIT_RACE (409, run the cancel again); a VendorRefund of the Pay beyond grand total − outstanding is
 *   refused PI_REVISION_CREDIT_ACTIVE, within it goes through.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import {
  assertArApClean, createPaymentFlowWorld, pay, purchaseInvoice, vendorDeposit, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { invoiceReceipt, receiveGoods, type PurchaseFlowWorld } from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { BusinessError } from '../../utils/errors';
import { REVISION_PREVIEW_CHANGED, revisePurchaseInvoiceInTx } from '../../services/purchaseInvoiceRevise';
import { cancelPurchaseInvoiceInTx } from '../../services/invoiceCancellation';
import { PI_REVISION_CREDIT_ACTIVE, PI_REVISION_CREDIT_RACE, planRevisionCreditReleaseInTx } from '../../services/purchaseRevisionCredit';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import Decimal from 'decimal.js';
import { checkVendorDepositVsPayments } from '../../routes/health/purchaseChecks';
import paymentsRouter from '../../routes/payments';
import vendorDepositsRouter from '../../routes/vendorDeposits';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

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

const Y = 2312;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;

async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld) => Promise<void>) {
  // Only the Date clock moves; timers stay real so the transaction timeout keeps working.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day('03-20')}T03:00:00Z`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      try {
        await fn(tx, await createPaymentFlowWorld(tx, Y));
      } finally {
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 60000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    vi.useRealTimers();
  }
}

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof BusinessError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}

const revise = (tx: Tx, w: PaymentFlowWorld, invoiceId: string, itemId: string, newRate: number) =>
  revisePurchaseInvoiceInTx(tx, { invoiceId, lines: [{ itemId, newRate }], reason: 'Koreksi harga Supplier IT2312' }, w.userId);

const cancelPayment = (actor: { userId: string; role: string }, id: string) =>
  callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id }, body: { reason: 'IT2312' }, ...actor });

/** The party's balance on the account in the active ledger (debit − credit). */
async function glBalance(tx: Tx, partyId: string, accountId: string) {
  const agg = await tx.accountingLedgerEntry.aggregate({
    where: { partyId, accountId, isCancelled: false },
    _sum: { debit: true, credit: true },
  });
  return (agg._sum.debit?.toNumber() ?? 0) - (agg._sum.credit?.toNumber() ?? 0);
}

/** The active allocation rows of a purchase invoice as [payment id, amount], and their sum. */
async function activeRows(tx: Tx, invoiceId: string) {
  const rows = await tx.paymentAllocation.findMany({
    where: { invoiceType: 'PurchaseInvoice', invoiceId, isCancelled: false }, orderBy: { allocatedAmount: 'desc' },
  });
  return { rows: rows.map((r) => [r.paymentId, r.allocatedAmount.toNumber()] as const), sum: rows.reduce((s, r) => s + r.allocatedAmount.toNumber(), 0) };
}

/** A PI of 10 jt on one service line, paid 8 jt, then revised to 7 jt: 1 jt beyond the outstanding. */
async function paidThenRevisedDown(tx: Tx, w: PaymentFlowWorld) {
  const pi = await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
  const line = (await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } }));
  const { payment } = await pay(tx, w, { day: day('03-05'), amount: 8 * JT });
  const revised = await revise(tx, w, pi.id, line.id, 7 * JT);
  const revision = await tx.purchaseInvoiceRevision.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
  return { pi, line, paymentId: payment.id, revised, revision, creditId: revision.creditPaymentId! };
}

/**
 * The payment world as a purchase-flow world (receiveGoods / invoiceReceipt): an item in Kg on its own
 * leaf inventory account, a warehouse, and a leaf PURCHASE_PRICE_VARIANCE account mapped in the tx.
 */
async function goodsWorld(tx: Tx, w: PaymentFlowWorld): Promise<PurchaseFlowWorld> {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const leaf = (label: string, type: 'ASSET' | 'EXPENSE') => tx.account.create({
    data: { name: `IT-PY ${label} ${stamp}`, accountNumber: `IT-PY-${label}-${stamp}`, accountType: type, rootType: type },
  });
  const inventory = await leaf('INV', 'ASSET');
  const ppv = await leaf('PPV', 'EXPENSE');
  await tx.systemAccountMapping.deleteMany({ where: { role: 'PURCHASE_PRICE_VARIANCE' } });
  await tx.systemAccountMapping.create({ data: { role: 'PURCHASE_PRICE_VARIANCE', accountId: ppv.id } });
  systemAccounts.invalidateCache();
  const item = await tx.inventoryItem.create({ data: { code: `IT2312-${stamp}`, name: `Gabah ${stamp}`, unit: 'Kg', isActive: true, accountId: inventory.id } });
  const warehouse = await tx.warehouse.create({ data: { code: `IT2312-${stamp}`, name: `Gudang ${stamp}` } });
  return {
    year: w.year, fyId: w.fyId, userId: w.userId, warehouse, supplierA: w.supplierA, supplierB: w.supplierB,
    accounts: { inventory, cogs: w.accounts.cogs, ppv }, item: { id: item.id, name: item.name, unit: item.unit },
  };
}

d('downward price revision beyond the outstanding makes a Supplier credit (PR-8.P9)', () => {
  it('PI 10 jt paid 8 jt, revised down 3 jt: outstanding 0, a 1 jt credit and a −1 jt allocation row', async () => {
    await inRollback(async (tx, w) => {
      const { pi, paymentId, revised, revision, creditId } = await paidThenRevisedDown(tx, w);
      const ap = await systemAccounts.getAccount('AP');

      expect(revised.revision).toMatchObject({ totalDelta: '-3000000.00', toCredit: '1000000.00', outstanding: '0.00', grandTotal: '7000000.00' });
      const inv = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([inv.status, inv.grandTotal.toNumber(), inv.outstanding.toNumber()]).toEqual(['Paid', 7 * JT, 0]);

      const credit = await tx.payment.findUniqueOrThrow({ where: { id: creditId } });
      expect(credit).toMatchObject({
        paymentType: 'VendorDeposit', status: 'Submitted', partyId: w.supplierA.id, accountId: w.accounts.vendorDeposit.id,
        journalEntryId: null, referenceNo: pi.invoiceNumber, paymentNumber: revised.revision.creditPaymentNumber,
      });
      expect(credit.amount.toNumber()).toBe(1 * JT);
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).depositBalance.toNumber()).toBe(1 * JT);

      const journal = await tx.journalItem.findMany({ where: { journalEntryId: revision.journalEntryId! } });
      expect(journal.map((i) => [i.accountId, i.partyId, i.debit.toNumber(), i.credit.toNumber()]).sort((a, b) => Number(b[2]) - Number(a[2]) || Number(b[3]) - Number(a[3]))).toEqual([
        [ap.id, w.supplierA.id, 2 * JT, 0],
        [w.accounts.vendorDeposit.id, w.supplierA.id, 1 * JT, 0],
        [w.accounts.expense.id, null, 0, 3 * JT],
      ]);

      // Σ active rows = grand total − outstanding.
      expect(await activeRows(tx, pi.id)).toEqual({ rows: [[paymentId, 8 * JT], [creditId, -1 * JT]], sum: 7 * JT });
      expect(await glBalance(tx, w.supplierA.id, ap.id)).toBe(0);
      expect(await glBalance(tx, w.supplierA.id, w.accounts.vendorDeposit.id)).toBe(1 * JT);
      expect(await checkVendorDepositVsPayments({ partyIds: [w.supplierA.id] })).toMatchObject({ status: 'ok', count: 0 });
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('Pay cancel and PI cancel are 400 PI_REVISION_CREDIT_ACTIVE while the credit is applied; freed, the Pay cancel releases it', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const { pi, paymentId, revision, creditId } = await paidThenRevisedDown(tx, w);
      const ap = await systemAccounts.getAccount('AP');
      const other = await purchaseInvoice(tx, w, { day: day('03-10'), amount: 5 * JT });
      const applied = await callRoute(vendorDepositsRouter, 'post', '/apply', {
        body: { depositPaymentId: creditId, purchaseInvoiceId: other.id, amount: 1 * JT }, userId: w.userId,
      });
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      await assertArApClean(tx, [w.supplierA.id]);

      const refused = await cancelPayment(actor, paymentId);
      expect([refused.status, refused.body.code]).toEqual([400, PI_REVISION_CREDIT_ACTIVE]);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: paymentId } })).status).toBe('Submitted');
      await tx.$executeRawUnsafe('SAVEPOINT pi_cancel');
      expect(await codeOf(cancelPurchaseInvoiceInTx(tx, pi.id, { cancelledById: actor.userId, cancelReason: null }))).toBe(PI_REVISION_CREDIT_ACTIVE);
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT pi_cancel');

      const applicationId = (await tx.vendorDepositApplication.findFirstOrThrow({ where: { depositPaymentId: creditId } })).id;
      const unapplied = await callRoute(vendorDepositsRouter, 'post', '/apply/:id/cancel', { params: { id: applicationId }, body: { reason: 'IT2312' }, ...actor });
      expect(unapplied.status, JSON.stringify(unapplied.body)).toBe(200);

      const cancelled = await cancelPayment(actor, paymentId);
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      const inv = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([inv.status, inv.grandTotal.toNumber(), inv.outstanding.toNumber()]).toEqual(['Submitted', 7 * JT, 7 * JT]);
      const credit = await tx.payment.findUniqueOrThrow({ where: { id: creditId } });
      expect([credit.status, credit.cancelledById]).toEqual(['Cancelled', actor.userId]);
      expect(await activeRows(tx, pi.id)).toEqual({ rows: [], sum: 0 });

      const release = await tx.journalEntry.findUniqueOrThrow({
        where: { entryNumber: `JV-${pi.invoiceNumber}-REV-${revision.seq}-REL` }, include: { items: true },
      });
      expect(release.items.map((i) => [i.accountId, i.partyId, i.debit.toNumber(), i.credit.toNumber()]).sort((a, b) => Number(b[2]) - Number(a[2]))).toEqual([
        [ap.id, w.supplierA.id, 1 * JT, 0],
        [w.accounts.vendorDeposit.id, w.supplierA.id, 0, 1 * JT],
      ]);
      expect(await glBalance(tx, w.supplierA.id, w.accounts.vendorDeposit.id)).toBe(0);
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).depositBalance.toNumber()).toBe(0);
      await assertArApClean(tx, [w.supplierA.id]);

      // Free of the credit, the PI cancels; its revision and release journals are voided with it.
      await cancelPurchaseInvoiceInTx(tx, pi.id, { cancelledById: actor.userId, cancelReason: null });
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: release.id } })).status).toBe('Cancelled');
      expect(await glBalance(tx, w.supplierA.id, ap.id)).toBe(-5 * JT);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('the deposit menu refuses to cancel the credit: 400 DEPOSIT_FROM_PURCHASE_REVISION', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const { creditId } = await paidThenRevisedDown(tx, w);
      const res = await callRoute(vendorDepositsRouter, 'patch', '/:id/cancel', { params: { id: creditId }, body: { reason: 'IT2312' }, ...actor });
      expect([res.status, res.body.code]).toEqual([400, 'DEPOSIT_FROM_PURCHASE_REVISION']);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: creditId } })).status).toBe('Submitted');
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('settled by a Supplier deposit: cancelling the application releases the credit and reopens the PI at its new total', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const pi = await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      const { payment: deposit } = await vendorDeposit(tx, w, { day: day('03-02'), amount: 10 * JT });
      const applied = await callRoute(vendorDepositsRouter, 'post', '/apply', {
        body: { depositPaymentId: deposit.id, purchaseInvoiceId: pi.id, amount: 10 * JT }, userId: w.userId,
      });
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);

      const revised = await revise(tx, w, pi.id, line.id, 6 * JT);
      expect(revised.revision).toMatchObject({ toCredit: '4000000.00', outstanding: '0.00' });
      const creditId = (await tx.purchaseInvoiceRevision.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } })).creditPaymentId!;
      await assertArApClean(tx, [w.supplierA.id]);

      const applicationId = (await tx.vendorDepositApplication.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } })).id;
      const unapplied = await callRoute(vendorDepositsRouter, 'post', '/apply/:id/cancel', { params: { id: applicationId }, body: { reason: 'IT2312' }, ...actor });
      expect(unapplied.status, JSON.stringify(unapplied.body)).toBe(200);
      const inv = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([inv.status, inv.outstanding.toNumber()]).toEqual(['Submitted', 6 * JT]);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: creditId } })).status).toBe('Cancelled');
      // The cash deposit is whole again; the credit is gone from the counter.
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).depositBalance.toNumber()).toBe(10 * JT);
      expect(await glBalance(tx, w.supplierA.id, w.accounts.vendorDeposit.id)).toBe(10 * JT);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a goods line on stock: the decrease is a Revaluation of Persediaan, the rest beyond the outstanding the same credit', async () => {
    await inRollback(async (tx, w) => {
      const goods = await goodsWorld(tx, w);
      const { item, warehouse } = goods;
      await seedStock(tx, { itemId: item.id, warehouseId: warehouse.id, qty: 1_000, avg: 10_000, date: day('02-01'), fiscalYearId: w.fyId, userId: w.userId });
      const stt = await receiveGoods(tx, goods, { day: day('02-20'), lines: [{ qty: 1_000, lockedUnitCost: 10_000 }] });
      const pi = await invoiceReceipt(tx, goods, { day: day('03-01'), lines: [{ goodsReceiptItemId: stt.lines[0]!.id, qty: 1_000, rate: 10_000 }] });
      const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      await pay(tx, w, { day: day('03-05'), amount: 8 * JT });

      const revised = await revise(tx, w, pi.id, line.id, 7_000);
      expect(revised.revision).toMatchObject({ totalDelta: '-3000000.00', toStock: '-3000000.00', toCredit: '1000000.00', outstanding: '0.00' });
      expect(await glBalance(tx, w.supplierA.id, w.accounts.vendorDeposit.id)).toBe(1 * JT);
      await assertLedgerInvariant(tx, [item.id]);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });
  it('a credit bigger than what each Pay cancel must give back is released in parts, then the PI cancels', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const ap = await systemAccounts.getAccount('AP');
      const pi = await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      const { payment: payA } = await pay(tx, w, { day: day('03-05'), amount: 5 * JT });
      const { payment: payB } = await pay(tx, w, { day: day('03-06'), amount: 3 * JT });
      const revised = await revise(tx, w, pi.id, line.id, 2 * JT);
      expect(revised.revision).toMatchObject({ toCredit: '6000000.00', outstanding: '0.00', grandTotal: '2000000.00' });
      const revision = await tx.purchaseInvoiceRevision.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      const creditId = revision.creditPaymentId!;

      // Pay B (3 jt) would reopen the PI to 3 jt over a 2 jt total: 1 jt of the credit is released,
      // the PI reopens by the other 2 jt.
      const first = await cancelPayment(actor, payB.id);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      let inv = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([inv.status, inv.outstanding.toNumber()]).toEqual(['Submitted', 2 * JT]);
      let credit = await tx.payment.findUniqueOrThrow({ where: { id: creditId } });
      expect([credit.status, credit.amount.toNumber()]).toEqual(['Submitted', 5 * JT]);
      expect((await activeRows(tx, pi.id)).sum).toBe(0);
      const part = await tx.journalEntry.findUniqueOrThrow({
        where: { entryNumber: `JV-${pi.invoiceNumber}-REV-${revision.seq}-REL` }, include: { items: true },
      });
      expect(part.items.map((i) => [i.accountId, i.debit.toNumber(), i.credit.toNumber()]).sort((a, b) => Number(b[1]) - Number(a[1]))).toEqual([
        [ap.id, 1 * JT, 0],
        [w.accounts.vendorDeposit.id, 0, 1 * JT],
      ]);
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).depositBalance.toNumber()).toBe(5 * JT);
      expect(await glBalance(tx, w.supplierA.id, w.accounts.vendorDeposit.id)).toBe(5 * JT);
      expect(await checkVendorDepositVsPayments({ partyIds: [w.supplierA.id] })).toMatchObject({ status: 'ok', count: 0 });
      await assertArApClean(tx, [w.supplierA.id]);

      // Pay A (5 jt) takes the rest of the credit; the PI stays at its whole new total.
      const second = await cancelPayment(actor, payA.id);
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      inv = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([inv.status, inv.outstanding.toNumber()]).toEqual(['Submitted', 2 * JT]);
      credit = await tx.payment.findUniqueOrThrow({ where: { id: creditId } });
      expect(credit.status).toBe('Cancelled');
      expect(await activeRows(tx, pi.id)).toEqual({ rows: [], sum: 0 });
      const rest = await tx.journalEntry.findUniqueOrThrow({
        where: { entryNumber: `JV-${pi.invoiceNumber}-REV-${revision.seq}-REL-2` }, include: { items: true },
      });
      expect(rest.items.reduce((s, i) => s + i.debit.toNumber(), 0)).toBe(5 * JT);
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).depositBalance.toNumber()).toBe(0);
      expect(await glBalance(tx, w.supplierA.id, w.accounts.vendorDeposit.id)).toBe(0);
      await assertArApClean(tx, [w.supplierA.id]);

      await cancelPurchaseInvoiceInTx(tx, pi.id, { cancelledById: actor.userId, cancelReason: null });
      expect(await glBalance(tx, w.supplierA.id, ap.id)).toBe(0);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a release exact to the cent: only the 0.01 the grand total forces, the rest stays a credit', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const pi = await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      const { payment: payA } = await pay(tx, w, { day: day('03-05'), amount: 7_000_000.01 });
      await pay(tx, w, { day: day('03-06'), amount: 2_999_999.99 });
      const revised = await revise(tx, w, pi.id, line.id, 7 * JT);
      expect(revised.revision).toMatchObject({ toCredit: '3000000.00', outstanding: '0.00', grandTotal: '7000000.00' });
      const revision = await tx.purchaseInvoiceRevision.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      const creditId = revision.creditPaymentId!;

      // need = 0 + 7,000,000.01 − 7,000,000 = 0.01 of the 3 jt credit.
      const res = await cancelPayment(actor, payA.id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const inv = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([inv.status, inv.outstanding.toFixed(2)]).toEqual(['Submitted', '7000000.00']);
      const credit = await tx.payment.findUniqueOrThrow({ where: { id: creditId } });
      expect([credit.status, credit.amount.toFixed(2)]).toEqual(['Submitted', '2999999.99']);
      const part = await tx.journalEntry.findUniqueOrThrow({
        where: { entryNumber: `JV-${pi.invoiceNumber}-REV-${revision.seq}-REL` }, include: { items: true },
      });
      expect(part.items.reduce((s, i) => s + i.debit.toNumber(), 0)).toBe(0.01);
      expect((await activeRows(tx, pi.id)).sum).toBeCloseTo(0, 2);
      expect(await glBalance(tx, w.supplierA.id, w.accounts.vendorDeposit.id)).toBeCloseTo(2_999_999.99, 2);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a Pay cancel within the grand total leaves the credit whole and reopens the PI by the whole Pay', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const pi = await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      await pay(tx, w, { day: day('03-05'), amount: 8 * JT });
      const { payment: payB } = await pay(tx, w, { day: day('03-06'), amount: 2 * JT });
      const down = await revise(tx, w, pi.id, line.id, 4 * JT);
      expect(down.revision).toMatchObject({ toCredit: '6000000.00', outstanding: '0.00', grandTotal: '4000000.00' });
      const revision = await tx.purchaseInvoiceRevision.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      const creditId = revision.creditPaymentId!;
      const up = await revise(tx, w, pi.id, line.id, 9 * JT);
      expect(up.revision).toMatchObject({ toCredit: '0.00', outstanding: '5000000.00', grandTotal: '9000000.00' });

      // 5 + 2 = 7 stays within 9: nothing of the credit is offset against the payable.
      const res = await cancelPayment(actor, payB.id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const inv = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([inv.status, inv.outstanding.toNumber()]).toEqual(['PartiallyPaid', 7 * JT]);
      const credit = await tx.payment.findUniqueOrThrow({ where: { id: creditId } });
      expect([credit.status, credit.amount.toNumber()]).toEqual(['Submitted', 6 * JT]);
      expect(await tx.journalEntry.count({ where: { entryNumber: { startsWith: `JV-${pi.invoiceNumber}-REV-${revision.seq}-REL` } } })).toBe(0);
      expect((await activeRows(tx, pi.id)).sum).toBe(2 * JT);
      expect((await tx.party.findUniqueOrThrow({ where: { id: w.supplierA.id } })).depositBalance.toNumber()).toBe(6 * JT);
      expect(await glBalance(tx, w.supplierA.id, w.accounts.vendorDeposit.id)).toBe(6 * JT);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a queued revision whose credit part changed since the preview is refused REVISION_PREVIEW_CHANGED', async () => {
    await inRollback(async (tx, w) => {
      const pi = await purchaseInvoice(tx, w, { day: day('03-01'), amount: 10 * JT });
      const line = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      await pay(tx, w, { day: day('03-05'), amount: 5 * JT });
      // Previewed at outstanding 5 jt: −3 jt, no credit. A Pay of 5 jt settles the PI before approval.
      await pay(tx, w, { day: day('03-06'), amount: 5 * JT });
      const input = { invoiceId: pi.id, lines: [{ itemId: line.id, newRate: 7 * JT }], reason: 'Koreksi harga Supplier IT2312' };
      await tx.$executeRawUnsafe('SAVEPOINT preview_changed');
      expect(await codeOf(revisePurchaseInvoiceInTx(tx, { ...input, expectedTotalDelta: -3 * JT, expectedToCredit: 0 }, w.userId))).toBe(REVISION_PREVIEW_CHANGED);
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT preview_changed');
      expect(await tx.purchaseInvoiceRevision.count({ where: { purchaseInvoiceId: pi.id } })).toBe(0);

      // With the credit the approver saw, it posts.
      const revised = await revisePurchaseInvoiceInTx(tx, { ...input, expectedTotalDelta: -3 * JT, expectedToCredit: 3 * JT }, w.userId);
      expect(revised.revision).toMatchObject({ toCredit: '3000000.00', outstanding: '0.00' });
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a credit the cancel did not lock is refused PI_REVISION_CREDIT_RACE, 409 (run the cancel again)', async () => {
    await inRollback(async (tx, w) => {
      const { pi } = await paidThenRevisedDown(tx, w);
      // As a cancel that locked the credits before the revision committed: it holds none of them.
      await tx.$executeRawUnsafe('SAVEPOINT stale_plan');
      const refusal = await planRevisionCreditReleaseInTx(tx, [], new Map([[pi.id, new Decimal(8 * JT)]])).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(BusinessError);
      expect([(refusal as BusinessError).code, (refusal as BusinessError).status]).toEqual([PI_REVISION_CREDIT_RACE, 409]);
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT stale_plan');
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a VendorRefund of the Pay beyond grand total − outstanding is refused PI_REVISION_CREDIT_ACTIVE; within it goes through', async () => {
    await inRollback(async (tx, w) => {
      const { pi, paymentId } = await paidThenRevisedDown(tx, w);
      const refund = (amount: number) => submitPaymentInTx(tx, {
        date: day('03-21'), partyId: w.supplierA.id, paymentType: 'VendorRefund', accountId: w.accounts.cash.id,
        amount, refundSourcePaymentId: paymentId,
      }, w.userId);
      await tx.$executeRawUnsafe('SAVEPOINT refund_all');
      expect(await codeOf(refund(8 * JT))).toBe(PI_REVISION_CREDIT_ACTIVE);
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT refund_all');

      await refund(7 * JT);
      const inv = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([inv.status, inv.outstanding.toNumber()]).toEqual(['Submitted', 7 * JT]);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });
});
