/**
 * Integration test: the rest of E4-R7 (plan step 8, PR-8.D4): safe cancels around Customer deposits,
 * the proforma counting refunds, and the Customer deposit counter check.
 * - A sales return credit of 11,1 jt cannot be cancelled from the deposit menu
 *   (DEPOSIT_FROM_SALES_RETURN); once part of it is refunded the return cancel refuses it too
 *   (CUSTOMER_CREDIT_REFUNDED) until the refund is cancelled.
 * - DP 10 jt, refund 4 jt: its cancel is refused (DEPOSIT_REFUNDED); applying 10 jt is refused,
 *   6 jt goes.
 * - Proforma 20 jt, DP 20 jt, refund 15 jt: PartiallyPaid at 25% (owner decision #23).
 * - A legacy deposit without any journal is refused by the deposit menu on both sides
 *   (DEPOSIT_LEGACY_NO_JOURNAL, owner decision #22), balances untouched.
 * - The Customer deposit counter check reports a stored balance off from what is left.
 * These run in rollback transactions on fixtures made here (paymentFlowFixture), fiscal year 2324,
 * and end with assertArApClean. No stock is moved (service lines only).
 * - Race on committed fixtures of the same year that the test deletes again: a deposit apply of a
 *   return credit against the return cancel, either first. The cancel locks the credit Payment
 *   before AR (plan §2.2), so neither gets 40P01; the later one is refused with a business error.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Decimal from 'decimal.js';
import { PrismaClient, type SystemAccountMapping } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { purgePayments } from '../helpers/paymentPurge';
import {
  assertArApClean, createPaymentFlowWorld, customerDeposit, receive, salesInvoice, vendorDeposit, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';

const state = vi.hoisted(() => ({
  /** Rollback scenarios: the app's prisma is this transaction. */
  tx: null as Tx | null,
  /** Race scenarios: committed transactions on this client, with the pause hook on $queryRaw. */
  client: null as PrismaClient | null,
  /** Set: the next raw query matching `pattern` (a row lock) runs `hook` right after it. */
  pause: null as null | { pattern: RegExp; hook: () => Promise<void> },
}));

vi.mock('../../lib/prisma', async () => {
  const { txPrismaProxy } = await import('../helpers/routeHarness');
  const inTx = txPrismaProxy(state);
  return {
    prisma: new Proxy({} as PrismaClient, {
      get: (_target, key: string) => {
        if (state.tx) return (inTx as unknown as Record<string, unknown>)[key];
        const client = state.client;
        if (!client) throw new Error('depositSafeCancel test: no transaction and no client');
        if (key === '$transaction') {
          return (fn: (t: Tx) => Promise<unknown>, opts?: { timeout?: number }) => client.$transaction((t) => fn(withPause(t as Tx)), opts);
        }
        const value = (client as unknown as Record<string, unknown>)[key];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
      },
    }),
  };
});
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

function withPause(tx: Tx): Tx {
  return new Proxy(tx, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key === '$queryRaw' && typeof value === 'function') {
        return async (sql: unknown, ...rest: unknown[]) => {
          const result = await value.call(target, sql, ...rest);
          const text = Array.isArray(sql) ? sql.join('?') : String(sql);
          const pause = state.pause;
          if (pause && pause.pattern.test(text)) {
            state.pause = null;
            await pause.hook();
          }
          return result;
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

import { prisma as appPrisma } from '../../lib/prisma';
import { systemAccounts, mappedAccount } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { cancelSalesReturnInTx } from '../../services/salesReturnCancel';
import { applyDepositInTx } from '../../services/depositSettlement';
import { CUSTOMER_CREDIT_APPLIED, CUSTOMER_CREDIT_REFUNDED } from '../../services/depositCredit';
import { DEPOSIT_CANCEL_REFUNDED, DEPOSIT_CANCEL_SALES_RETURN, DEPOSIT_LEGACY_NO_JOURNAL } from '../../services/depositCancelGuard';
import { findCustomerDepositCounterDiffs } from '../../services/ledger/arSubledgerCheck';
import { DEPOSIT_REFUND_PROFORMA_CANCELLED } from '../../services/depositRefundCancel';
import { cancelTrail } from '../../utils/cancelClaim';
import customerDepositsRouter from '../../routes/customerDeposits';
import vendorDepositsRouter from '../../routes/vendorDeposits';
import proformaInvoicesRouter from '../../routes/proformaInvoices';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3). */
const YEAR = 2324;
const day = (md: string) => `${YEAR}-${md}`;
const money = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  state.client = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

/** Runs fn in a rollback transaction on a fresh payment-flow world; the parties it returns are checked clean. */
async function inTx(fn: (tx: Tx, w: PaymentFlowWorld) => Promise<string[]>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx as Tx;
      invalidatePermissionCache();
      try {
        const w = await createPaymentFlowWorld(tx as Tx, YEAR);
        const partyIds = await fn(tx as Tx, w);
        vi.useRealTimers();
        await assertArApClean(tx as Tx, partyIds);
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
function clockAt(md: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day(md)}T12:00:00+07:00`));
}

/** Runs fn in a savepoint, so a refusal leaves the test transaction usable. */
async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<{ code?: string; message: string }> {
  await tx.$executeRawUnsafe('SAVEPOINT deposit_safe_cancel_refusal');
  try {
    await fn();
  } catch (e) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT deposit_safe_cancel_refusal');
    return { code: (e as { code?: string }).code, message: (e as Error).message };
  }
  throw new Error('expected a refusal');
}

/** A cash refund of a Customer deposit on `md`, as a role with the payment module and deposit.refund. */
async function refundCash(tx: Tx, w: PaymentFlowWorld, depositId: string, amount: number, md: string) {
  const refunder = await createCapUser(tx, ['deposit.refund'], { perms: { payment: 'edit' } });
  clockAt(md);
  const r = await callRoute(customerDepositsRouter, 'post', '/:id/refund', {
    ...refunder, params: { id: depositId }, body: { date: day(md), cashAmount: amount, cashAccountId: w.accounts.cash.id },
  }).finally(() => vi.useRealTimers());
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { refundPaymentId: string };
}

/** Invoice of 10 units @1,11 jt (service), fully received, then all 10 returned: an 11,1 jt Customer credit. */
async function returnCredit(tx: Tx, w: PaymentFlowWorld) {
  const invoice = await submitSalesInvoiceInTx(tx, {
    date: day('03-02'), partyId: w.customerA.id,
    items: [{ itemName: 'IT-SC jasa', itemType: 'service', quantity: 10, rate: 1_110_000 }],
  }, w.userId);
  await receive(tx, w, { day: day('03-03'), amount: 11.1 * JT });
  const line = await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: invoice.id } });
  const rn = await submitSalesReturnInTx(tx, {
    salesInvoiceId: invoice.id, date: day('03-10'), items: [{ salesInvoiceItemId: line.id, quantity: 10, restock: false }],
  }, w.userId);
  if (!rn?.customerDepositId) throw new Error('sales return credit not created');
  return { rn, creditId: rn.customerDepositId };
}

const counter = async (tx: Tx, partyId: string) =>
  money((await tx.party.findUniqueOrThrow({ where: { id: partyId } })).customerDepositBalance.toString());

d('sales return credit (E4-R7)', () => {
  it('a credit of 11,1 jt cannot be cancelled from the deposit menu; a refunded one blocks its return until the refund is cancelled', async () => {
    await inTx(async (tx, w) => {
      const { rn, creditId } = await returnCredit(tx, w);
      const credit = await tx.payment.findUniqueOrThrow({ where: { id: creditId } });
      expect(money(credit.amount.toString())).toBe('11100000.00');
      expect(await counter(tx, w.customerA.id)).toBe('11100000.00');

      const canceller = await createCapUser(tx, ['doc.cancel']);
      const menu = await callRoute(customerDepositsRouter, 'patch', '/:id/cancel', { ...canceller, params: { id: creditId }, body: {} });
      expect(menu.status).toBe(400);
      expect(menu.body.code).toBe(DEPOSIT_CANCEL_SALES_RETURN);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: creditId } })).status).toBe('Submitted');

      const { refundPaymentId } = await refundCash(tx, w, creditId, JT, '03-15');
      const blocked = await refusal(tx, () => cancelSalesReturnInTx(tx, rn.id, cancelTrail(w.userId, 'Salah input retur')));
      expect(blocked).toEqual({
        code: CUSTOMER_CREDIT_REFUNDED,
        message: `Kredit Customer ${credit.paymentNumber} sudah di-refund. Batalkan refund-nya terlebih dahulu.`,
      });
      expect((await tx.salesReturn.findUniqueOrThrow({ where: { id: rn.id } })).status).toBe('Submitted');
      expect(await counter(tx, w.customerA.id)).toBe('10100000.00');

      clockAt('03-16');
      const undone = await callRoute(customerDepositsRouter, 'post', '/refunds/:id/cancel', {
        ...canceller, params: { id: refundPaymentId }, body: { reason: 'Salah refund' },
      });
      vi.useRealTimers();
      expect(undone.status, JSON.stringify(undone.body)).toBe(200);
      await cancelSalesReturnInTx(tx, rn.id, cancelTrail(w.userId, 'Salah input retur'));
      expect((await tx.payment.findUniqueOrThrow({ where: { id: creditId } })).status).toBe('Cancelled');
      expect(await counter(tx, w.customerA.id)).toBe('0.00');
      return [w.customerA.id];
    });
  });
});

d('deposit cancel and apply after a refund (E4-R7)', () => {
  it('DP 10 jt, refund 4 jt: cancel refused, apply 10 jt refused, 6 jt goes', async () => {
    await inTx(async (tx, w) => {
      const invoice = await salesInvoice(tx, w, { day: day('03-02'), amount: 12 * JT });
      const { payment: dp } = await customerDeposit(tx, w, { day: day('03-01'), amount: 10 * JT });
      await refundCash(tx, w, dp.id, 4 * JT, '03-05');

      const canceller = await createCapUser(tx, ['doc.cancel']);
      const cancel = await callRoute(customerDepositsRouter, 'patch', '/:id/cancel', { ...canceller, params: { id: dp.id }, body: {} });
      expect(cancel.status).toBe(400);
      expect(cancel.body.code).toBe(DEPOSIT_CANCEL_REFUNDED);

      clockAt('03-06');
      const apply = (amount: number) => callRoute(customerDepositsRouter, 'post', '/apply', {
        userId: w.userId, body: { depositPaymentId: dp.id, salesInvoiceId: invoice.id, amount, date: day('03-06') },
      });
      const tooMuch = await apply(10 * JT);
      expect(tooMuch.status).toBe(400);
      const fits = await apply(6 * JT);
      vi.useRealTimers();
      expect(fits.status, JSON.stringify(fits.body)).toBe(201);
      expect(money((await tx.salesInvoice.findUniqueOrThrow({ where: { id: invoice.id } })).outstanding.toString())).toBe('6000000.00');
      expect(await counter(tx, w.customerA.id)).toBe('0.00');
      return [w.customerA.id];
    });
  });
});

d('proforma counts deposits net of refunds (owner decision #23)', () => {
  it('proforma 20 jt, DP 20 jt, refund 15 jt: PartiallyPaid at 25%', async () => {
    await inTx(async (tx, w) => {
      const pf = await tx.proformaInvoice.create({
        data: {
          proformaNumber: `PRO-IT-SC-${Date.now().toString(36)}`, date: new Date(day('03-01')), validUntil: new Date(day('12-31')),
          partyId: w.customerA.id, status: 'Sent', subtotal: 20 * JT, grandTotal: 20 * JT, fiscalYearId: w.fyId, createdBy: w.userId,
        },
      });
      const { payment: dp } = await submitPaymentInTx(tx, {
        date: day('03-02'), partyId: w.customerA.id, paymentType: 'CustomerDeposit', accountId: w.accounts.cash.id,
        amount: 20 * JT, proformaInvoiceId: pf.id,
      }, w.userId);
      const read = async () => {
        clockAt('03-20');
        const r = await callRoute(proformaInvoicesRouter, 'get', '/:id', { userId: w.userId, params: { id: pf.id } });
        vi.useRealTimers();
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        return r.body as { displayStatus: string; payment: { paid: number; remaining: number; paidPct: number } };
      };
      expect(await read()).toMatchObject({ displayStatus: 'Paid', payment: { paid: 20 * JT, paidPct: 100 } });

      await refundCash(tx, w, dp.id, 15 * JT, '03-10');
      expect(await read()).toMatchObject({ displayStatus: 'PartiallyPaid', payment: { paid: 5 * JT, remaining: 15 * JT, paidPct: 25 } });
      return [w.customerA.id];
    });
  });

  it('proforma 20 jt, DP 20 jt: cancel refused while 5 jt is left, passes once the DP is fully refunded', async () => {
    await inTx(async (tx, w) => {
      const pf = await tx.proformaInvoice.create({
        data: {
          proformaNumber: `PRO-IT-SC-${Date.now().toString(36)}`, date: new Date(day('03-01')), validUntil: new Date(day('12-31')),
          partyId: w.customerA.id, status: 'Sent', subtotal: 20 * JT, grandTotal: 20 * JT, fiscalYearId: w.fyId, createdBy: w.userId,
        },
      });
      const { payment: dp } = await submitPaymentInTx(tx, {
        date: day('03-02'), partyId: w.customerA.id, paymentType: 'CustomerDeposit', accountId: w.accounts.cash.id,
        amount: 20 * JT, proformaInvoiceId: pf.id,
      }, w.userId);
      const canceller = await createCapUser(tx, ['doc.cancel']);
      const cancel = () => callRoute(proformaInvoicesRouter, 'patch', '/:id/cancel', { ...canceller, params: { id: pf.id }, body: {} });

      await refundCash(tx, w, dp.id, 15 * JT, '03-10');
      const refused = await cancel();
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({
        error: 'Masih ada 1 uang muka aktif tertaut. Batalkan uang muka itu dulu lewat menu Uang Muka Customer.',
      });
      expect((await tx.proformaInvoice.findUniqueOrThrow({ where: { id: pf.id } })).status).toBe('Sent');

      const { refundPaymentId } = await refundCash(tx, w, dp.id, 5 * JT, '03-11');
      const passed = await cancel();
      expect(passed.status, JSON.stringify(passed.body)).toBe(200);
      expect((await tx.proformaInvoice.findUniqueOrThrow({ where: { id: pf.id } })).status).toBe('Cancelled');
      // The refunded DP stays as it is: still Submitted, fully refunded, its journals untouched.
      const after = await tx.payment.findUniqueOrThrow({ where: { id: dp.id } });
      expect(after.status).toBe('Submitted');
      expect(money(after.refundedAmount.toString())).toBe(money(20 * JT));

      // Cancelling a refund afterwards would make an active DP on the cancelled proforma: refused.
      const counterBefore = await counter(tx, w.customerA.id);
      clockAt('03-12');
      const undo = await callRoute(customerDepositsRouter, 'post', '/refunds/:id/cancel', {
        ...canceller, params: { id: refundPaymentId }, body: { reason: 'Salah refund' },
      });
      vi.useRealTimers();
      expect(undo.status).toBe(400);
      expect(undo.body).toMatchObject({
        code: DEPOSIT_REFUND_PROFORMA_CANCELLED,
        error: `Uang muka ${dp.paymentNumber} tertaut ke Proforma Invoice ${pf.proformaNumber} yang sudah dibatalkan, jadi refund-nya tidak bisa dibatalkan. Bila uangnya kembali diterima, catat sebagai uang muka baru.`,
      });
      expect((await tx.payment.findUniqueOrThrow({ where: { id: refundPaymentId } })).status).toBe('Submitted');
      expect(money((await tx.payment.findUniqueOrThrow({ where: { id: dp.id } })).refundedAmount.toString())).toBe(money(20 * JT));
      expect(await counter(tx, w.customerA.id)).toBe(counterBefore);
      return [w.customerA.id];
    });
  });
});

d('legacy deposit without a journal (owner decision #22)', () => {
  it.each([
    ['Customer', 'CustomerDeposit', customerDepositsRouter],
    ['Supplier', 'VendorDeposit', vendorDepositsRouter],
  ] as const)('the %s deposit menu refuses it with DEPOSIT_LEGACY_NO_JOURNAL and touches nothing', async (_side, paymentType, router) => {
    await inTx(async (tx, w) => {
      const equity = await mappedAccount(tx, 'OPENING_EQUITY');
      const partyId = paymentType === 'CustomerDeposit' ? w.customerB.id : w.supplierB.id;
      // The old deposit screen's opening branch: counter account opening equity, no journal at all.
      const legacy = await tx.payment.create({
        data: {
          paymentNumber: `PAY-IT2324-${Date.now().toString(36)}`, date: new Date(day('01-15')), partyId, paymentType,
          accountId: equity.id, amount: JT, status: 'Submitted', fiscalYearId: w.fyId, createdBy: w.userId,
        },
      });
      const before = await tx.account.findUniqueOrThrow({ where: { id: equity.id } });

      const canceller = await createCapUser(tx, ['doc.cancel']);
      const r = await callRoute(router, 'patch', '/:id/cancel', { ...canceller, params: { id: legacy.id }, body: {} });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({
        code: DEPOSIT_LEGACY_NO_JOURNAL,
        error: `Uang Muka ${legacy.paymentNumber} adalah data lama tanpa jurnal, jadi tidak bisa dibatalkan dari menu. Perbaiki lewat Saldo Awal pihaknya.`,
      });
      expect((await tx.payment.findUniqueOrThrow({ where: { id: legacy.id } })).status).toBe('Submitted');
      expect(money((await tx.account.findUniqueOrThrow({ where: { id: equity.id } })).balance.toString())).toBe(money(before.balance.toString()));
      // The legacy deposit has no ledger rows by its nature, so only Customer A is checked clean here.
      return [w.customerA.id];
    });
  });
});

d('Customer deposit counter check', () => {
  it('reports a stored balance off from what is left of the deposits', async () => {
    await inTx(async (tx, w) => {
      await customerDeposit(tx, w, { day: day('03-01'), amount: 3 * JT });
      const scope = { partyIds: [w.customerA.id] };
      expect(await findCustomerDepositCounterDiffs(tx, scope)).toEqual([]);

      await tx.party.update({ where: { id: w.customerA.id }, data: { customerDepositBalance: { increment: 500_000 } } });
      const [row, ...rest] = await findCustomerDepositCounterDiffs(tx, scope);
      expect(rest).toEqual([]);
      expect({ party: row.partyId, stored: money(row.stored.toString()), expected: money(row.expected.toString()), difference: money(row.difference.toString()) })
        .toEqual({ party: w.customerA.id, stored: '3500000.00', expected: '3000000.00', difference: '500000.00' });
      // A Supplier deposit never counts here.
      await vendorDeposit(tx, w, { day: day('03-01'), amount: JT });
      expect(await findCustomerDepositCounterDiffs(tx, { partyIds: [w.supplierA.id] })).toEqual([]);

      await tx.party.update({ where: { id: w.customerA.id }, data: { customerDepositBalance: { decrement: 500_000 } } });
      return [w.customerA.id, w.supplierA.id];
    });
  });
});

// ── Race: apply of a return credit vs the return cancel (committed fixtures) ──

type Outcome = { ok: true } | { ok: false; code?: string; message: string };

const outcome = (p: Promise<unknown>): Promise<Outcome> => p.then(
  () => ({ ok: true as const }),
  (e: { code?: string; message: string }) => ({ ok: false as const, code: e.code, message: e.message }),
);

/** Reports whether `p` is still pending after `ms`: the second transaction must be waiting. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

const INVOICE_LOCK = /FROM sales_invoices[\s\S]*FOR UPDATE/;

/** Starts `first`, pauses it right after its first sales invoice lock, starts `second` (which must wait), then lets `first` go on. */
async function race(first: () => Promise<Outcome>, second: () => Promise<Outcome>): Promise<[Outcome, Outcome]> {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let reachedNow!: () => void;
  const reached = new Promise<void>((r) => { reachedNow = r; });
  state.pause = { pattern: INVOICE_LOCK, hook: async () => { reachedNow(); await held; } };
  const a = first();
  const early = await Promise.race([reached.then(() => null), a]);
  if (early) {
    state.pause = null;
    throw new Error(`race: the first transaction ended before its pause: ${JSON.stringify(early)}`);
  }
  const b = second();
  expect(await stillPending(b)).toBe(true);
  release();
  return Promise.all([a, b]);
}

/** Roles the fixture maps to its own leaf accounts; the previous rows are put back at cleanup. */
const MAPPED_ROLES = ['CUSTOMER_DEPOSIT', 'COGS'];

/**
 * Committed fixture, year 2324: a Customer, leaf CUSTOMER_DEPOSIT and COGS accounts, Invoice A of
 * 10 x 1 jt (2 Mar) fully received (3 Mar), 3 units returned (10 Mar): a 3 jt credit; Invoice B of
 * 5 jt (11 Mar). The previous mappings and the stored balance of every shared account a fixture
 * journal touched are restored at cleanup, also when a delete fails.
 */
async function committedSetup() {
  const db = prisma as unknown as Tx;
  const ar = await systemAccounts.getAccount('AR');
  const cash = await prisma.account.findFirst({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
  if (!cash) throw new Error('No cash account (1.1.x) configured.');
  const balances = new Map((await prisma.account.findMany({ select: { id: true, balance: true } })).map((a) => [a.id, a.balance]));
  const mappings: SystemAccountMapping[] = await prisma.systemAccountMapping.findMany({ where: { role: { in: MAPPED_ROLES } } });
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const fy = await createFiscalYear(db, { year: YEAR });
  const t = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const depositAccount = await prisma.account.create({
    data: { name: `IT-SC UM ${t}`, accountNumber: `IT-SC-UM-${t}`, accountType: 'LIABILITY', rootType: 'LIABILITY' },
  });
  const cogsAccount = await prisma.account.create({
    data: { name: `IT-SC HPP ${t}`, accountNumber: `IT-SC-COGS-${t}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
  });
  const customer = await prisma.party.create({ data: { name: `IT-SC Customer ${t}`, partyType: 'Customer', isActive: true } });

  /** Deletes by the Customer, the fiscal year and the fixture accounts; runs as well when the setup fails halfway. */
  const cleanup = async () => {
    state.pause = null;
    const partyId = customer.id;
    const fixtureAccountIds = [depositAccount.id, cogsAccount.id];
    const journalWhere = { OR: [{ fiscalYearId: fy.id }, { items: { some: { partyId } } }, { items: { some: { accountId: { in: fixtureAccountIds } } } }] };
    const journalIds = (await prisma.journalEntry.findMany({ where: journalWhere, select: { id: true } })).map((j) => j.id);
    const touched = await prisma.journalItem.findMany({ where: { journalEntryId: { in: journalIds } }, select: { accountId: true }, distinct: ['accountId'] });
    const shared = [...new Set([ar.id, cash.id, ...touched.map((i) => i.accountId)])].filter((id) => balances.has(id));
    try {
      await prisma.customerDepositApplication.deleteMany({ where: { depositPayment: { partyId } } });
      await prisma.salesReturnItem.deleteMany({ where: { salesReturn: { partyId } } });
      await prisma.salesReturn.deleteMany({ where: { partyId } });
      // payment_allocations is append-only (PR-8.P2): the purge helper deletes them with the payments.
      await prisma.paymentSplit.deleteMany({ where: { payment: { partyId } } });
      await purgePayments(prisma, { partyId });
      await prisma.salesInvoiceItem.deleteMany({ where: { salesInvoice: { partyId } } });
      await prisma.salesInvoice.deleteMany({ where: { partyId } });
      await prisma.accountingLedgerEntry.deleteMany({
        where: { OR: [{ fiscalYearId: fy.id }, { partyId }, { accountId: { in: fixtureAccountIds } }, { referenceId: { in: journalIds } }] },
      });
      await prisma.journalItem.deleteMany({ where: { journalEntryId: { in: journalIds } } });
      await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    } finally {
      // The shared mappings and stored balances go back even when a delete above fails.
      await prisma.systemAccountMapping.deleteMany({ where: { role: { in: MAPPED_ROLES } } });
      for (const m of mappings) await prisma.systemAccountMapping.create({ data: m });
      for (const id of shared) await prisma.account.update({ where: { id }, data: { balance: balances.get(id) } });
      systemAccounts.invalidateCache();
    }
    await prisma.account.deleteMany({ where: { id: { in: fixtureAccountIds } } });
    await prisma.party.delete({ where: { id: partyId } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
  };

  const committed = <T>(fn: (tx: Tx) => Promise<T>) => prisma.$transaction((tx) => fn(tx as Tx), { timeout: 30000 });
  const build = async () => {
    await prisma.systemAccountMapping.deleteMany({ where: { role: { in: MAPPED_ROLES } } });
    await prisma.systemAccountMapping.create({ data: { role: 'CUSTOMER_DEPOSIT', accountId: depositAccount.id } });
    await prisma.systemAccountMapping.create({ data: { role: 'COGS', accountId: cogsAccount.id } });
    systemAccounts.invalidateCache();
    const invoice = (date: string, quantity: number) => committed((tx) => submitSalesInvoiceInTx(tx, {
      date, partyId: customer.id, items: [{ itemName: 'IT-SC jasa', itemType: 'service', quantity, rate: JT }],
    }, user.id));
    const invoiceA = await invoice(day('03-02'), 10);
    await committed((tx) => submitPaymentInTx(tx, {
      date: day('03-03'), partyId: customer.id, paymentType: 'Receive', accountId: cash.id, amount: 10 * JT,
    }, user.id));
    const line = await prisma.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: invoiceA.id } });
    const rn = await committed((tx) => submitSalesReturnInTx(tx, {
      salesInvoiceId: invoiceA.id, date: day('03-10'), items: [{ salesInvoiceItemId: line.id, quantity: 3, restock: false }],
    }, user.id));
    if (!rn?.customerDepositId) throw new Error('sales return credit not created');
    const invoiceB = await invoice(day('03-11'), 5);
    return { rn, creditId: rn.customerDepositId, invoiceB };
  };

  let built: Awaited<ReturnType<typeof build>>;
  try {
    built = await build();
  } catch (e) {
    await cleanup();
    throw e;
  }
  const { rn, creditId, invoiceB } = built;

  const applyCredit = () => outcome(appPrisma.$transaction((tx: Tx) => applyDepositInTx(tx, {
    side: 'CUSTOMER', depositId: creditId, invoiceId: invoiceB.id, amount: JT, date: day('03-12'), userId: user.id,
  }), { timeout: 30000 }));
  const cancelReturn = () => outcome(appPrisma.$transaction(
    (tx: Tx) => cancelSalesReturnInTx(tx, rn.id, cancelTrail(user.id, 'uji urutan kunci')),
    { timeout: 30000 },
  ));
  const read = async () => ({
    returnStatus: (await prisma.salesReturn.findUniqueOrThrow({ where: { id: rn.id } })).status,
    creditStatus: (await prisma.payment.findUniqueOrThrow({ where: { id: creditId } })).status,
    outstandingB: money((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: invoiceB.id } })).outstanding.toString()),
    counter: money((await prisma.party.findUniqueOrThrow({ where: { id: customer.id } })).customerDepositBalance.toString()),
  });
  const assertClean = () => assertArApClean(db, [customer.id]);
  return { applyCredit, cancelReturn, read, assertClean, cleanup };
}

/** Runs `fn` on a fresh committed fixture with only the Date clock in the fixture year, then deletes it. */
async function withFixture(fn: (f: Awaited<ReturnType<typeof committedSetup>>) => Promise<void>) {
  state.client = prisma;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day('06-30')}T12:00:00+07:00`));
  try {
    const f = await committedSetup();
    try {
      await fn(f);
      await f.assertClean();
    } finally {
      await f.cleanup();
    }
  } finally {
    vi.useRealTimers();
    state.client = null;
  }
}

d('return credit apply vs return cancel (committed fixtures, plan §2.2)', () => {
  it('return cancel first, then the apply of its credit: the cancel passes, the apply is refused, no 40P01', async () => {
    await withFixture(async (f) => {
      const [cancel, apply] = await race(f.cancelReturn, f.applyCredit);
      expect(cancel).toEqual({ ok: true });
      expect(apply).toEqual({ ok: false, code: undefined, message: 'Uang muka sudah dibatalkan.' });
      expect(await f.read()).toEqual({ returnStatus: 'Cancelled', creditStatus: 'Cancelled', outstandingB: '5000000.00', counter: '0.00' });
    });
  });

  it('apply of the credit first, then the return cancel: the apply passes, the cancel is refused, no 40P01', async () => {
    await withFixture(async (f) => {
      const [apply, cancel] = await race(f.applyCredit, f.cancelReturn);
      expect(apply).toEqual({ ok: true });
      expect(cancel).toMatchObject({ ok: false, code: CUSTOMER_CREDIT_APPLIED });
      expect(await f.read()).toEqual({ returnStatus: 'Submitted', creditStatus: 'Submitted', outstandingB: '4000000.00', counter: '2000000.00' });
    });
  });
});
