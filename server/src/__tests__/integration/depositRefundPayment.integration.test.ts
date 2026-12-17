/**
 * Integration test: the cash refund of a deposit as a Payment document (plan step 8 PR-8.D3a, E5-R6),
 * through POST /vendor-deposits/:id/refund and /customer-deposits/:id/refund and the refund cancel
 * routes (services/depositSettlement.ts refundDepositInTx, cancelDepositRefundInTx).
 * - Acceptance E5-R6, both sides: a 10 jt deposit, 4 jt refunded as a PAY document (type
 *   VendorDepositRefund / CustomerDepositRefund, parent = the deposit, journal JV-<PAY> with the
 *   deposit's DEPOSIT_REFUND key); cancelling the deposit is refused 400; cancelling the refund first
 *   takes the 4 jt back off cash, sets refundedAmount to 0, and then the deposit cancels and its
 *   deposit account ends at 0. Without the payment module right or without deposit.refund: 403 and
 *   nothing written; an offset alone needs neither (200).
 * - Dates (owner decision #21): a refund before the deposit or after today is refused with a code;
 *   more than the remaining deposit is refused.
 * - Owner decision #23: a refunded purchase return credit keeps its return from being cancelled
 *   (VENDOR_CREDIT_REFUNDED) until the refund is cancelled.
 * - Owner decision #20: a refund posted as a journal only (before this PR) is still listed and
 *   cancelled by journal id; the same route given a refund Payment's journal cancels the Payment.
 * - Offset and cash refund in one request (step 8 §2.2): the refund's PAY number is taken before the
 *   offset's JV numbers and before any journal locks an account, so AP / AR is never held while
 *   waiting for the PAY series that a Pay or Receive takes before AP / AR.
 * - /payments/cash-journals never lists the refund journal and /payments/ledger shows the refund
 *   once, as the Payment.
 * Every scenario runs in a rollback transaction on fixtures made here (paymentFlowFixture,
 * purchaseFlowFixture) and ends with assertArApClean; the purchase return one also with
 * assertLedgerInvariant. Fiscal year 2323 (plan step 8 §6.3).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import {
  assertArApClean, createPaymentFlowWorld, customerDeposit, purchaseInvoice, salesInvoice, vendorDeposit, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { createPurchaseFlowWorld, invoiceReceipt, payPurchaseInvoices, receiveGoods } from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));
/** Lock steps taken, in order: document number series (`number:PAY`, `number:JV`) and journal account locks. */
const lockLog = vi.hoisted(() => [] as string[]);
vi.mock('../../utils/documentNumber', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/documentNumber')>();
  return {
    ...actual,
    generateDocumentNumber: (...args: Parameters<typeof actual.generateDocumentNumber>) => {
      lockLog.push(`number:${args[1]}`);
      return actual.generateDocumentNumber(...args);
    },
  };
});
vi.mock('../../services/coa/accountStructure', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/coa/accountStructure')>();
  return {
    ...actual,
    lockAccounts: (...args: Parameters<typeof actual.lockAccounts>) => {
      lockLog.push('accounts');
      return actual.lockAccounts(...args);
    },
  };
});

import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { updateAccountBalance } from '../../utils/accountBalance';
import { STALE_STATUS } from '../../utils/cancelClaim';
import { DEPOSIT_CANCEL_REFUNDED } from '../../services/depositCancelGuard';
import { VENDOR_CREDIT_REFUNDED } from '../../services/depositCredit';
import { submitPurchaseReturnInTx } from '../../services/purchaseReturnSubmit';
import { cancelPurchaseReturnInTx } from '../../services/purchaseReturnCancel';
import {
  cancelDepositRefundJournalInTx, DEPOSIT_REFUND_IS_PAYMENT, DEPOSIT_REFUND_MISMATCH, depositRefundSourceKey,
} from '../../services/depositRefundCancel';
import {
  DEPOSIT_REFUND_BEFORE_DEPOSIT, DEPOSIT_REFUND_EXCEEDS_REMAINING, DEPOSIT_REFUND_FUTURE_DATE, refundDepositInTx,
} from '../../services/depositSettlement';
import vendorDepositsRouter from '../../routes/vendorDeposits';
import customerDepositsRouter from '../../routes/customerDeposits';
import paymentsRouter from '../../routes/payments';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const YEAR = 2323;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const JT = 1_000_000;
/** The day the user enters the refunds (business time zone). */
const TODAY = day('04-03');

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

/** Runs fn in a rollback transaction on a clock at 3 Apr; fn returns the parties to check clean. */
async function inTx(fn: (tx: Tx) => Promise<{ partyIds: string[]; itemId?: string }>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${TODAY}T10:00:00+07:00`));
      try {
        const check = await fn(tx);
        vi.useRealTimers();
        if (check.itemId) await assertLedgerInvariant(tx, [check.itemId], { warehouses: true });
        await assertArApClean(tx, check.partyIds);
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

type Side = 'vendor' | 'customer';
const SIDE = {
  vendor: {
    router: vendorDepositsRouter, module: 'vendor_deposit', refundType: 'VendorDepositRefund',
    deposit: vendorDeposit, party: (w: PaymentFlowWorld) => w.supplierA, depositAccount: (w: PaymentFlowWorld) => w.accounts.vendorDeposit,
    counter: 'depositBalance', narration: 'Refund UM Vendor',
  },
  customer: {
    router: customerDepositsRouter, module: 'customer_deposit', refundType: 'CustomerDepositRefund',
    deposit: customerDeposit, party: (w: PaymentFlowWorld) => w.customerA, depositAccount: (w: PaymentFlowWorld) => w.accounts.customerDeposit,
    counter: 'customerDepositBalance', narration: 'Refund UM Pelanggan',
  },
} as const;

interface Who { userId: string; role: string }

interface RefundBody {
  date: string;
  offsetAmount?: number;
  cashAmount?: number;
  cashAccountId?: string;
}

const settle = (side: Side, who: Who, depositId: string, body: RefundBody) =>
  callRoute(SIDE[side].router, 'post', '/:id/refund', { ...who, params: { id: depositId }, body });

const cancelRefundPayment = (side: Side, who: Who, refundId: string, reason?: string) =>
  callRoute(SIDE[side].router, 'post', '/refunds/:id/cancel', { ...who, params: { id: refundId }, body: reason ? { reason } : {} });

const cancelRefundJournal = (side: Side, who: Who, depositId: string, journalId: string) =>
  callRoute(SIDE[side].router, 'post', '/:id/refunds/:journalId/cancel', { ...who, params: { id: depositId, journalId }, body: {} });

const cancelDeposit = (side: Side, who: Who, depositId: string) =>
  callRoute(SIDE[side].router, 'patch', '/:id/cancel', { ...who, params: { id: depositId }, body: {} });

function expectCode(r: RouteResult, code: string) {
  expect(r.status, JSON.stringify(r.body)).toBe(400);
  expect(r.body.code).toBe(code);
}

const balanceOf = async (tx: Tx, accountId: string) =>
  money((await tx.account.findUniqueOrThrow({ where: { id: accountId } })).balance.toString());

const counterOf = async (tx: Tx, side: Side, partyId: string) => {
  const p = await tx.party.findUniqueOrThrow({ where: { id: partyId } });
  return money((side === 'vendor' ? p.depositBalance : p.customerDepositBalance).toString());
};

const refundedOf = async (tx: Tx, depositId: string) =>
  money((await tx.payment.findUniqueOrThrow({ where: { id: depositId } })).refundedAmount.toString());

/** A role with the deposit module, the payment module and deposit.refund (Accountant-like) plus doc.cancel. */
const refunder = (tx: Tx, side: Side) =>
  createCapUser(tx, ['deposit.refund', 'doc.cancel'], { perms: { [SIDE[side].module]: 'edit', payment: 'edit' } });

for (const side of ['vendor', 'customer'] as const) {
  d(`${side} deposit cash refund as a Payment (E5-R6)`, () => {
    it('refund 4 jt of 10 jt: PAY document with JV-<PAY>; deposit cancel 400 until the refund is cancelled; then the deposit account ends at 0', async () => {
      await inTx(async (tx) => {
        const w = await createPaymentFlowWorld(tx, YEAR);
        const s = SIDE[side];
        const party = s.party(w);
        const who = await refunder(tx, side);
        const dep = (await s.deposit(tx, w, { day: day('03-01'), amount: 10 * JT })).payment;
        const cashBefore = await balanceOf(tx, w.accounts.cash.id);

        const res = await settle(side, who, dep.id, { date: day('03-05'), cashAmount: 4 * JT, cashAccountId: w.accounts.cash.id });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const refund = await tx.payment.findUniqueOrThrow({ where: { id: res.body.refundPaymentId }, include: { journalEntry: { include: { items: true } } } });
        expect(refund).toMatchObject({
          paymentType: s.refundType, status: 'Submitted', partyId: party.id, accountId: w.accounts.cash.id,
          sourcePaymentId: dep.id, referenceNo: dep.paymentNumber, fiscalYearId: w.fyId, createdBy: who.userId,
        });
        expect(money(refund.amount.toString())).toBe('4000000.00');
        expect(refund.date.toISOString().slice(0, 10)).toBe(day('03-05'));
        expect(refund.paymentNumber).toMatch(/^PAY-/);
        expect(res.body).toMatchObject({ refundPaymentNumber: refund.paymentNumber, cashJournalId: refund.journalEntryId, cashRefunded: 4 * JT });
        const je = refund.journalEntry!;
        expect(je).toMatchObject({
          entryNumber: `JV-${refund.paymentNumber}`, status: 'Submitted', sourceType: 'DEPOSIT_REFUND',
          sourceKey: depositRefundSourceKey(dep.id), narration: `${s.narration}: ${dep.paymentNumber} - ${party.name}`,
        });
        const lines = je.items.map((i) => [i.accountId, i.partyId, money(i.debit.toString()), money(i.credit.toString())]);
        const cashLine = [w.accounts.cash.id, null, side === 'vendor' ? '4000000.00' : '0.00', side === 'vendor' ? '0.00' : '4000000.00'];
        const depositLine = [s.depositAccount(w).id, party.id, side === 'vendor' ? '0.00' : '4000000.00', side === 'vendor' ? '4000000.00' : '0.00'];
        expect(lines).toEqual(expect.arrayContaining([cashLine, depositLine]));
        expect(lines).toHaveLength(2);
        expect(await refundedOf(tx, dep.id)).toBe('4000000.00');
        expect(await counterOf(tx, side, party.id)).toBe('6000000.00');
        const cashAfterRefund = await balanceOf(tx, w.accounts.cash.id);
        expect(money(new Decimal(cashAfterRefund).minus(cashBefore))).toBe(side === 'vendor' ? '4000000.00' : '-4000000.00');

        // The deposit cannot be cancelled while refunded.
        expectCode(await cancelDeposit(side, who, dep.id), DEPOSIT_CANCEL_REFUNDED);

        // Cancel the refund first: the 4 jt leave cash again, refundedAmount back to 0.
        const cancelled = await cancelRefundPayment(side, who, refund.id, 'Salah input');
        expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
        expect(cancelled.body).toMatchObject({ id: refund.id, status: 'Cancelled', amount: 4 * JT, refundedAmount: 0 });
        expect(await tx.payment.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({
          status: 'Cancelled', cancelledById: who.userId, cancelReason: 'Salah input',
        });
        expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: je.id } })).status).toBe('Cancelled');
        expect(money(new Decimal(await balanceOf(tx, w.accounts.cash.id)).minus(cashAfterRefund)))
          .toBe(side === 'vendor' ? '-4000000.00' : '4000000.00');
        expect(await refundedOf(tx, dep.id)).toBe('0.00');
        expect(await counterOf(tx, side, party.id)).toBe('10000000.00');
        expectCode(await cancelRefundPayment(side, who, refund.id), STALE_STATUS);

        // Now the deposit cancels and its deposit account ends at 0.
        const depCancel = await cancelDeposit(side, who, dep.id);
        expect(depCancel.status, JSON.stringify(depCancel.body)).toBe(200);
        expect(await balanceOf(tx, s.depositAccount(w).id)).toBe('0.00');
        expect(await counterOf(tx, side, party.id)).toBe('0.00');
        return { partyIds: [party.id] };
      });
    });

    it('a cash refund without the payment module or without deposit.refund is 403 and writes nothing; an offset alone needs neither', async () => {
      await inTx(async (tx) => {
        const w = await createPaymentFlowWorld(tx, YEAR);
        const s = SIDE[side];
        const party = s.party(w);
        const dep = (await s.deposit(tx, w, { day: day('03-01'), amount: 10 * JT })).payment;
        const cash = { date: day('03-05'), cashAmount: 4 * JT, cashAccountId: w.accounts.cash.id };

        const noPayment = await createCapUser(tx, ['deposit.refund'], { perms: { [s.module]: 'edit', payment: 'view' } });
        expect((await settle(side, noPayment, dep.id, cash)).status).toBe(403);
        const noCap = await createCapUser(tx, [], { perms: { [s.module]: 'edit', payment: 'edit' } });
        expect((await settle(side, noCap, dep.id, cash)).status).toBe(403);
        expect(await refundedOf(tx, dep.id)).toBe('0.00');
        expect(await tx.payment.count({ where: { sourcePaymentId: dep.id } })).toBe(0);

        // Offset only: the deposit module right is enough.
        if (side === 'vendor') await purchaseInvoice(tx, w, { day: day('03-02'), amount: 3 * JT });
        else await salesInvoice(tx, w, { day: day('03-02'), amount: 3 * JT });
        const offsetOnly = await createCapUser(tx, [], { perms: { [s.module]: 'edit' } });
        const res = await settle(side, offsetOnly, dep.id, { date: day('03-05'), offsetAmount: 3 * JT, cashAmount: 0 });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toMatchObject({ offsetApplied: 3 * JT, cashRefunded: 0, refundPaymentId: null, cashJournalId: null });
        expect(res.body.applications).toHaveLength(1);
        expect(await counterOf(tx, side, party.id)).toBe('7000000.00');
        return { partyIds: [party.id] };
      });
    });

    it('offset + cash refund in one request: the refund PAY number before the offset JV numbers and any account lock', async () => {
      await inTx(async (tx) => {
        const w = await createPaymentFlowWorld(tx, YEAR);
        const s = SIDE[side];
        const party = s.party(w);
        const who = await refunder(tx, side);
        const dep = (await s.deposit(tx, w, { day: day('03-01'), amount: 10 * JT })).payment;
        if (side === 'vendor') await purchaseInvoice(tx, w, { day: day('03-02'), amount: 3 * JT });
        else await salesInvoice(tx, w, { day: day('03-02'), amount: 3 * JT });

        lockLog.length = 0;
        const res = await settle(side, who, dep.id, {
          date: day('03-05'), offsetAmount: 3 * JT, cashAmount: 4 * JT, cashAccountId: w.accounts.cash.id,
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toMatchObject({ offsetApplied: 3 * JT, cashRefunded: 4 * JT });
        expect(res.body.applications).toHaveLength(1);
        expect(lockLog[0], lockLog.join(' ')).toBe('number:PAY');
        expect(lockLog.filter((e) => e === 'number:PAY'), lockLog.join(' ')).toHaveLength(1);
        expect(lockLog, lockLog.join(' ')).toContain('number:JV');
        expect(lockLog, lockLog.join(' ')).toContain('accounts');

        const refund = await tx.payment.findUniqueOrThrow({ where: { id: res.body.refundPaymentId } });
        expect(refund.paymentNumber).toBe(res.body.refundPaymentNumber);
        expect(money(refund.amount.toString())).toBe('4000000.00');
        expect(await refundedOf(tx, dep.id)).toBe('4000000.00');
        expect(await counterOf(tx, side, party.id)).toBe('3000000.00');
        return { partyIds: [party.id] };
      });
    });

    it('refuses a refund dated before the deposit or after today, or more than the remaining deposit', async () => {
      await inTx(async (tx) => {
        const w = await createPaymentFlowWorld(tx, YEAR);
        const s = SIDE[side];
        const who = await refunder(tx, side);
        const dep = (await s.deposit(tx, w, { day: day('03-01'), amount: 10 * JT })).payment;
        const cash = (date: string, amount = 4 * JT) => ({ date, cashAmount: amount, cashAccountId: w.accounts.cash.id });

        expectCode(await settle(side, who, dep.id, cash(day('02-28'))), DEPOSIT_REFUND_BEFORE_DEPOSIT);
        expectCode(await settle(side, who, dep.id, cash(day('04-04'))), DEPOSIT_REFUND_FUTURE_DATE);
        await tx.$executeRawUnsafe('SAVEPOINT refund_over');
        await expect(refundDepositInTx(tx, {
          side: side === 'vendor' ? 'VENDOR' : 'CUSTOMER', depositId: dep.id, date: day('03-05'),
          cashAccountId: w.accounts.cash.id, amount: '10000000.01', userId: who.userId,
        })).rejects.toMatchObject({ code: DEPOSIT_REFUND_EXCEEDS_REMAINING });
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT refund_over');
        expect(await refundedOf(tx, dep.id)).toBe('0.00');
        expect(await tx.payment.count({ where: { sourcePaymentId: dep.id } })).toBe(0);
        return { partyIds: [s.party(w).id] };
      });
    });

    it('keeps cancelling a refund posted as a journal by journal id; given a refund Payment\'s journal it cancels the Payment', async () => {
      await inTx(async (tx) => {
        const w = await createPaymentFlowWorld(tx, YEAR);
        const s = SIDE[side];
        const party = s.party(w);
        const who = await refunder(tx, side);
        const dep = (await s.deposit(tx, w, { day: day('03-01'), amount: 10 * JT })).payment;
        const legacyId = await postLegacyRefund(tx, w, side, dep, 1 * JT, day('03-03'), who.userId);
        const res = await settle(side, who, dep.id, { date: day('03-05'), cashAmount: 2 * JT, cashAccountId: w.accounts.cash.id });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(await refundedOf(tx, dep.id)).toBe('3000000.00');

        const listed = await callRoute(s.router, 'get', '/:id/refunds', { ...who, params: { id: dep.id } });
        expect(listed.status).toBe(200);
        expect(listed.body.data.map((r: any) => [r.journalEntryId, r.refundPaymentId, r.amount])).toEqual([
          [res.body.cashJournalId, res.body.refundPaymentId, 2 * JT],
          [legacyId, null, 1 * JT],
        ]);

        // The journal cancel refuses a refund Payment's journal when not cancelling as that Payment.
        await tx.$executeRawUnsafe('SAVEPOINT refund_owner');
        await expect(cancelDepositRefundJournalInTx(tx, {
          side, depositId: dep.id, journalEntryId: res.body.cashJournalId, trail: { cancelledById: who.userId, cancelReason: null },
        })).rejects.toMatchObject({ code: DEPOSIT_REFUND_IS_PAYMENT });
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT refund_owner');

        // Old route, legacy journal: voided, refundedAmount down by 1 jt.
        const legacy = await cancelRefundJournal(side, who, dep.id, legacyId);
        expect(legacy.status, JSON.stringify(legacy.body)).toBe(200);
        expect(legacy.body).toMatchObject({ journalEntryId: legacyId, amount: 1 * JT, refundedAmount: 2 * JT });
        // Old route, refund Payment's journal under another deposit: refused; under its own: the Payment is cancelled.
        const other = (await s.deposit(tx, w, { day: day('03-01'), amount: 1 * JT })).payment;
        expectCode(await cancelRefundJournal(side, who, other.id, res.body.cashJournalId), DEPOSIT_REFUND_MISMATCH);
        const viaJournal = await cancelRefundJournal(side, who, dep.id, res.body.cashJournalId);
        expect(viaJournal.status, JSON.stringify(viaJournal.body)).toBe(200);
        expect(viaJournal.body).toMatchObject({ id: res.body.refundPaymentId, status: 'Cancelled', refundedAmount: 0 });
        expect((await tx.payment.findUniqueOrThrow({ where: { id: res.body.refundPaymentId } })).status).toBe('Cancelled');
        expect(await counterOf(tx, side, party.id)).toBe('11000000.00');
        return { partyIds: [party.id] };
      });
    });
  });
}

d('the refund in the cash book', () => {
  it('/payments/cash-journals never lists the refund journal; /payments/ledger shows the refund once, as the Payment', async () => {
    await inTx(async (tx) => {
      const w = await createPaymentFlowWorld(tx, YEAR);
      const who = await refunder(tx, 'customer');
      const dep = (await customerDeposit(tx, w, { day: day('03-01'), amount: 10 * JT })).payment;
      const res = await settle('customer', who, dep.id, { date: day('03-05'), cashAmount: 4 * JT, cashAccountId: w.accounts.cash.id });
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      const journals = await callRoute(paymentsRouter, 'get', '/cash-journals', { ...who });
      expect(journals.status).toBe(200);
      expect(JSON.stringify(journals.body)).not.toContain(res.body.cashJournalId);

      const ledger = await callRoute(paymentsRouter, 'get', '/ledger', {
        ...who, query: { accountId: w.accounts.cash.id, startDate: day('03-05'), endDate: day('03-05'), limit: '500' },
      });
      expect(ledger.status, JSON.stringify(ledger.body)).toBe(200);
      const rows = ledger.body.data.filter((r: any) => r.number === res.body.refundPaymentNumber || r.number === `JV-${res.body.refundPaymentNumber}`);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source: 'payment', kind: 'CustomerDepositRefund', direction: 'out' });
      return { partyIds: [w.customerA.id] };
    });
  });
});

d('refund of a purchase return credit (owner decision #23)', () => {
  it('a refunded credit keeps its return from being cancelled until the refund is cancelled', async () => {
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
      const cashAccountId = (await tx.account.findFirstOrThrow({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } })).id;
      const who = await refunder(tx, 'vendor');

      const res = await settle('vendor', who, rb.vendorDepositId!, { date: day('03-12'), cashAmount: 500_000, cashAccountId });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await tx.$executeRawUnsafe('SAVEPOINT return_cancel');
      await expect(cancelPurchaseReturnInTx(tx, rb.id, w.userId, { cancelledById: w.userId, cancelReason: 'Salah input' }))
        .rejects.toMatchObject({ code: VENDOR_CREDIT_REFUNDED });
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT return_cancel');

      expect((await cancelRefundPayment('vendor', who, res.body.refundPaymentId)).status).toBe(200);
      await cancelPurchaseReturnInTx(tx, rb.id, w.userId, { cancelledById: w.userId, cancelReason: 'Salah input' });
      expect((await tx.payment.findUniqueOrThrow({ where: { id: rb.vendorDepositId! } })).status).toBe('Cancelled');
      return { partyIds: [w.supplierA.id], itemId: w.item.id };
    });
  });
});

/**
 * A refund posted the way the routes did before PR-8.D3a: a JV of the monthly series (no Payment),
 * tagged DEPOSIT_REFUND with the deposit's key, refundedAmount up and the party counter down.
 */
async function postLegacyRefund(
  tx: Tx, w: PaymentFlowWorld, side: Side, dep: { id: string; paymentNumber: string; partyId: string }, amount: number, date: string, userId: string,
): Promise<string> {
  const s = SIDE[side];
  const party = await tx.party.findUniqueOrThrow({ where: { id: dep.partyId } });
  const description = `${s.narration}: ${dep.paymentNumber}`;
  const depositAccountId = s.depositAccount(w).id;
  const lines = side === 'vendor'
    ? [{ accountId: w.accounts.cash.id, partyId: null, debit: amount, credit: 0 }, { accountId: depositAccountId, partyId: dep.partyId, debit: 0, credit: amount }]
    : [{ accountId: depositAccountId, partyId: dep.partyId, debit: amount, credit: 0 }, { accountId: w.accounts.cash.id, partyId: null, debit: 0, credit: amount }];
  const je = await tx.journalEntry.create({
    data: {
      entryNumber: `JV-IT-LEGACY-${Date.now().toString(36)}`, date: new Date(`${date}T00:00:00.000Z`), narration: `${description} - ${party.name}`,
      status: 'Submitted', fiscalYearId: w.fyId, createdBy: userId, submittedAt: new Date(), sourceType: 'DEPOSIT_REFUND',
      sourceKey: depositRefundSourceKey(dep.id), items: { create: lines.map((l) => ({ ...l, description })) },
    },
  });
  await tx.accountingLedgerEntry.createMany({
    data: lines.map((l) => ({
      ...l, date: new Date(`${date}T00:00:00.000Z`), referenceType: 'JournalEntry', referenceId: je.id, description, fiscalYearId: w.fyId,
    })),
  });
  for (const l of lines) await updateAccountBalance(tx, l.accountId, l.debit, l.credit);
  await tx.party.update({ where: { id: dep.partyId }, data: { [s.counter]: { decrement: amount } } });
  await tx.payment.update({ where: { id: dep.id }, data: { refundedAmount: { increment: amount } } });
  return je.id;
}
