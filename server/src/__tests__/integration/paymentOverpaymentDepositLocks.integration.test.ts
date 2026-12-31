/**
 * Integration test: lock order of a Receive / Pay that makes its overpaid rest a deposit (PR-8.P4,
 * plan step 8 §2.2 step 4) against the deposit writers, on committed fixtures of fiscal year 2368 that
 * the test deletes again.
 *
 * A deposit-mode Receive / Pay posts the side's deposit account in the same journal as the cash and
 * AR / AP lines. Every writer of those account rows takes them in account id order (applyAccountImpacts,
 * the journal void included), and the Customer apply and apply cancel take AR before the deposit
 * account. Before that, the Receive / Pay posted cash, then AR / AP, then the deposit account, while a
 * deposit refund, deposit submit or deposit cancel posted the deposit account before cash, and the
 * Customer apply / apply cancel posted the deposit account before AR: one of the two got 40P01.
 *
 * Every race holds a gate on one account row (cash or AR), queues the deposit-mode Receive / Pay on it,
 * then the other writer, and releases the gate: both must pass. Each case runs with the deposit
 * account's id below and above every other account id (the Customer case of the plan, cancel of a
 * deposit application vs a Receive in deposit mode, is among them; plan §6.3 puts it in
 * customerLockOrder, which PR-8.D1b creates).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { PrismaClient, type SystemAccountMapping } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, type Tx } from '../helpers/routeHarness';
import { assertArApClean } from '../helpers/paymentFlowFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { purgePayments } from '../helpers/paymentPurge';
import { piServiceLine } from '../helpers/purchaseFlowFixture';

const state = vi.hoisted(() => ({ client: null as PrismaClient | null }));

/** The app's prisma: committed transactions on the test client. */
vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const client = state.client;
      if (!client) throw new Error('paymentOverpaymentDepositLocks test: no client');
      const value = (client as unknown as Record<string, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value;
    },
  }),
}));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { submitPaymentInTx, type SubmitPaymentInput } from '../../services/paymentSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { submitPurchaseInvoiceInTx } from '../../services/purchaseInvoiceSubmit';
import { cancelDepositPaymentInTx } from '../../services/depositCancel';
import { cancelTrail } from '../../utils/cancelClaim';
import customerDepositsRouter from '../../routes/customerDeposits';
import paymentsRouter from '../../routes/payments';
import { PAYMENT_REST_NONE } from '../../services/paymentRest';
import { overpaidPayment } from '../helpers/repairFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

/** Unique fixture year of this file (plan step 8 §6.3 reserve). */
const Y = 2368;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;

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

type Edge = 'low' | 'high';

/** A UUID that sorts before (low) or after (high) every other account id. */
const edgeId = (edge: Edge) => {
  const tail = randomBytes(6).toString('hex');
  return edge === 'low' ? `00000000-0000-4000-8000-${tail}` : `ffffffff-ffff-4fff-bfff-${tail}`;
};

/** Roles the fixture maps to its own leaf accounts; the previous rows are put back at cleanup. */
const MAPPED_ROLES = ['CUSTOMER_DEPOSIT', 'VENDOR_DEPOSIT', 'COGS'];

/** Reports whether `p` is still pending after `ms`: the request must be waiting on a lock. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

/** Waits for every racing transaction before it reports the first failure, so cleanup sees all rows. */
async function settleAll<T extends readonly unknown[]>(ps: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const out = await Promise.allSettled(ps);
  const failed = out.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
  return out.map((r) => (r as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/**
 * Holds the lock a balance update takes on account `accountId` (FOR NO KEY UPDATE, so the foreign-key
 * checks of new payment and journal rows still pass) in a committed transaction until `release`.
 */
async function gateOnAccount(accountId: string) {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let lockedNow!: () => void;
  const locked = new Promise<void>((r) => { lockedNow = r; });
  const done = prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${accountId} FOR NO KEY UPDATE`;
    lockedNow();
    await held;
  }, { timeout: 30000 });
  await locked;
  return { release, done };
}

/**
 * Committed fixture, year 2368: Customer and deposit accounts whose ids sort `edge` of every other
 * account (mapped to CUSTOMER_DEPOSIT / VENDOR_DEPOSIT for the test), a leaf COGS and a purchase line
 * account, a Customer with two Invoices of 10 jt (1 and 2 Mar), Supplier A with a purchase invoice of
 * 10 jt (1 Mar), Supplier B, a user holding doc.cancel and one who may refund (a new database has no
 * rights for the built-in roles until the app has started once). The previous mappings and the balances of
 * the shared accounts (AR, AP, cash) are restored at cleanup.
 */
async function committedSetup(edge: Edge) {
  const db = prisma as unknown as Tx;
  const ar = await systemAccounts.getAccount('AR');
  const ap = await systemAccounts.getAccount('AP');
  const cash = await prisma.account.findFirst({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
  if (!cash) throw new Error('No cash account (1.1.x) configured.');
  const balances = await prisma.account.findMany({ where: { id: { in: [ar.id, ap.id, cash.id] } }, select: { id: true, balance: true } });
  const mappings: SystemAccountMapping[] = await prisma.systemAccountMapping.findMany({ where: { role: { in: MAPPED_ROLES } } });
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const fy = await createFiscalYear(db, { year: Y });
  const t = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const leaf = (label: string, type: 'ASSET' | 'LIABILITY' | 'EXPENSE', id?: string) => prisma.account.create({
    data: { ...(id ? { id } : {}), name: `IT-OPD ${label} ${t}`, accountNumber: `IT-OPD-${label}-${t}`, accountType: type, rootType: type },
  });
  const customerDeposit = await leaf('CDEP', 'LIABILITY', edgeId(edge));
  const vendorDeposit = await leaf('VDEP', 'ASSET', edgeId(edge));
  for (const other of [ar.id, ap.id, cash.id]) {
    expect(edge === 'low' ? customerDeposit.id < other && vendorDeposit.id < other : customerDeposit.id > other && vendorDeposit.id > other).toBe(true);
  }
  // A database may map COGS to a group account, which the sales invoice submit refuses.
  const cogs = await leaf('COGS', 'EXPENSE');
  const expense = await leaf('EXP', 'EXPENSE');
  const party = (label: string, partyType: 'Customer' | 'Supplier') =>
    prisma.party.create({ data: { name: `IT-OPD ${label} ${t}`, partyType, isActive: true } });
  const customer = await party('Customer', 'Customer');
  const supplierA = await party('Supplier A', 'Supplier');
  const supplierB = await party('Supplier B', 'Supplier');
  const partyIds = [customer.id, supplierA.id, supplierB.id];
  const canceller = await createCapUser(db, ['doc.cancel']);
  const refunder = await createCapUser(db, ['deposit.refund'], { perms: { payment: 'edit' } });
  const capUsers = [canceller, refunder];

  /** Deletes by the parties, the fiscal year and the fixture accounts; runs as well when the setup fails halfway. */
  const cleanup = async () => {
    const accountIds = [customerDeposit.id, vendorDeposit.id, cogs.id, expense.id];
    const journalWhere = {
      OR: [{ fiscalYearId: fy.id }, { items: { some: { partyId: { in: partyIds } } } }, { items: { some: { accountId: { in: accountIds } } } }],
    };
    const journalIds = (await prisma.journalEntry.findMany({ where: journalWhere, select: { id: true } })).map((j) => j.id);
    await prisma.customerDepositApplication.deleteMany({ where: { depositPayment: { partyId: { in: partyIds } } } });
    await prisma.vendorDepositApplication.deleteMany({ where: { depositPayment: { partyId: { in: partyIds } } } });
    await prisma.paymentRestDecision.deleteMany({ where: { payment: { partyId: { in: partyIds } } } });
    await purgePayments(prisma, { partyId: { in: partyIds } });
    await prisma.salesInvoiceItem.deleteMany({ where: { salesInvoice: { partyId: customer.id } } });
    await prisma.salesInvoice.deleteMany({ where: { partyId: customer.id } });
    await prisma.purchaseInvoiceItem.deleteMany({ where: { purchaseInvoice: { partyId: { in: partyIds } } } });
    await prisma.purchaseInvoice.deleteMany({ where: { partyId: { in: partyIds } } });
    await prisma.accountingLedgerEntry.deleteMany({
      where: { OR: [{ fiscalYearId: fy.id }, { partyId: { in: partyIds } }, { accountId: { in: accountIds } }, { referenceId: { in: journalIds } }] },
    });
    await prisma.journalItem.deleteMany({ where: { journalEntryId: { in: journalIds } } });
    await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    await prisma.systemAccountMapping.deleteMany({ where: { role: { in: MAPPED_ROLES } } });
    for (const m of mappings) await prisma.systemAccountMapping.create({ data: m });
    await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
    await prisma.party.deleteMany({ where: { id: { in: partyIds } } });
    for (const b of balances) await prisma.account.update({ where: { id: b.id }, data: { balance: b.balance } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
    await prisma.$transaction(async (t2) => {
      await t2.$executeRaw`SELECT set_config('entaris.audit_purge', 'on', true)`;
      await t2.auditLog.deleteMany({ where: { userId: { in: capUsers.map((u) => u.userId) } } });
    });
    await prisma.user.deleteMany({ where: { id: { in: capUsers.map((u) => u.userId) } } });
    await prisma.role.deleteMany({ where: { key: { in: capUsers.map((u) => u.role) } } });
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  };

  try {
    await prisma.systemAccountMapping.deleteMany({ where: { role: { in: MAPPED_ROLES } } });
    await prisma.systemAccountMapping.createMany({
      data: [
        { role: 'CUSTOMER_DEPOSIT', accountId: customerDeposit.id },
        { role: 'VENDOR_DEPOSIT', accountId: vendorDeposit.id },
        { role: 'COGS', accountId: cogs.id },
      ],
    });
    systemAccounts.invalidateCache();
    const committed = <T>(fn: (tx: Tx) => Promise<T>) => prisma.$transaction((tx) => fn(tx as Tx), { timeout: 30000 });
    const invoice = (md: string) => committed((tx) => submitSalesInvoiceInTx(tx, {
      date: day(md), partyId: customer.id, items: [{ itemName: 'IT-OPD jasa', itemType: 'service', quantity: 1, rate: 10 * JT }],
    }, user.id));
    const first = await invoice('03-01');
    const second = await invoice('03-02');
    const purchase = await committed((tx) => submitPurchaseInvoiceInTx(tx, {
      date: day('03-01'), partyId: supplierA.id,
      items: [piServiceLine(expense.id, { itemName: 'IT-OPD jasa', rate: 10 * JT, timbanganDiterima: 1 })],
    }, user.id));
    const payment = (body: Omit<SubmitPaymentInput, 'accountId'>) => committed((tx) => submitPaymentInTx(tx, { accountId: cash.id, ...body }, user.id));
    return {
      db, ar, ap, cash, fy, user, canceller, refunder, customer, supplierA, supplierB, first, second, purchase, payment, partyIds, cleanup,
      admin: { userId: user.id, role: 'Admin' },
    };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

type Committed = Awaited<ReturnType<typeof committedSetup>>;

/** A Receive of 12 jt for the first Invoice (10 jt) whose 2 jt rest becomes a Customer deposit. */
const receiveInDepositMode = (f: Committed) => f.payment({
  date: day('03-05'), partyId: f.customer.id, paymentType: 'Receive', amount: 12 * JT,
  allocations: [{ invoiceId: f.first.id, amount: 10 * JT }], overpayment: 'deposit',
});

/** A Pay of 12 jt to Supplier A (purchase invoice of 10 jt) whose 2 jt rest becomes a Supplier deposit. */
const payInDepositMode = (f: Committed) => f.payment({
  date: day('03-05'), partyId: f.supplierA.id, paymentType: 'Pay', amount: 12 * JT, overpayment: 'deposit',
});

/**
 * Gate on `gateAccountId`, queue the deposit-mode payment, then `other`; both must wait on the gate
 * and pass once it is released (no 40P01). Returns the other writer's result.
 */
async function raceAfterGate<T>(gateAccountId: string, payment: () => Promise<unknown>, other: () => Promise<T>): Promise<T> {
  const gate = await gateOnAccount(gateAccountId);
  const paying = payment();
  const paymentWaited = await stillPending(paying);
  const second = other();
  const otherWaited = await stillPending(second);
  gate.release();
  const [, , out] = await settleAll([gate.done, paying, second] as const);
  expect([paymentWaited, otherWaited]).toEqual([true, true]);
  return out;
}

d.each(['low', 'high'] as const)('deposit-mode Receive / Pay lock order, deposit account id %s (committed race, PR-8.P4)', (edge) => {
  // Dated applies and refunds may not be after today (PR-8.D1b, owner decision #21): Date sits at the
  // end of the fixture year; timers stay real for the lock gates.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${day('12-28')}T10:00:00+07:00`));
  });
  afterEach(() => vi.useRealTimers());

  it('a Receive in deposit mode and a cash-only refund of another Customer deposit both pass, no 40P01', async () => {
    const f = await committedSetup(edge);
    try {
      const deposit = await f.payment({ date: day('03-03'), partyId: f.customer.id, paymentType: 'CustomerDeposit', amount: 5 * JT });
      const refund = await raceAfterGate(f.cash.id, () => receiveInDepositMode(f), () => callRoute(customerDepositsRouter, 'post', '/:id/refund', {
        params: { id: deposit.payment.id }, body: { date: day('03-06'), offsetAmount: 0, cashAmount: 1 * JT, cashAccountId: f.cash.id }, ...f.refunder,
      }));
      expect(refund.status, JSON.stringify(refund.body)).toBe(200);
      await assertArApClean(f.db, f.partyIds);
    } finally {
      await f.cleanup();
    }
  });

  it('a Receive in deposit mode and the cancel of a deposit application on the other Invoice both pass, no 40P01', async () => {
    const f = await committedSetup(edge);
    try {
      const deposit = await f.payment({ date: day('03-03'), partyId: f.customer.id, paymentType: 'CustomerDeposit', amount: 5 * JT });
      const applied = await callRoute(customerDepositsRouter, 'post', '/apply', {
        body: { depositPaymentId: deposit.payment.id, salesInvoiceId: f.second.id, amount: 3 * JT, date: day('03-06') }, ...f.admin,
      });
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      const cancel = await raceAfterGate(f.ar.id, () => receiveInDepositMode(f), () => callRoute(customerDepositsRouter, 'post', '/apply/:id/cancel', {
        params: { id: applied.body.id }, body: { reason: 'IT2368' }, ...f.canceller,
      }));
      expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
      const second = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: f.second.id } });
      expect(second.outstanding.toNumber()).toBe(10 * JT);
      await assertArApClean(f.db, f.partyIds);
    } finally {
      await f.cleanup();
    }
  });

  it('a Receive in deposit mode and a deposit apply on the other Invoice both pass, no 40P01', async () => {
    const f = await committedSetup(edge);
    try {
      const deposit = await f.payment({ date: day('03-03'), partyId: f.customer.id, paymentType: 'CustomerDeposit', amount: 5 * JT });
      const applied = await raceAfterGate(f.ar.id, () => receiveInDepositMode(f), () => callRoute(customerDepositsRouter, 'post', '/apply', {
        body: { depositPaymentId: deposit.payment.id, salesInvoiceId: f.second.id, amount: 3 * JT, date: day('03-06') }, ...f.admin,
      }));
      expect(applied.status, JSON.stringify(applied.body)).toBe(201);
      const second = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: f.second.id } });
      expect(second.outstanding.toNumber()).toBe(7 * JT);
      await assertArApClean(f.db, f.partyIds);
    } finally {
      await f.cleanup();
    }
  });

  it('a Pay in deposit mode and a Supplier deposit of another Supplier in another month both pass, no 40P01', async () => {
    const f = await committedSetup(edge);
    try {
      const out = await raceAfterGate(f.cash.id, () => payInDepositMode(f), () => f.payment({
        date: day('04-05'), partyId: f.supplierB.id, paymentType: 'VendorDeposit', amount: 4 * JT,
      }));
      expect(out.payment.status).toBe('Submitted');
      await assertArApClean(f.db, f.partyIds);
    } finally {
      await f.cleanup();
    }
  });

  it('a Pay in deposit mode and the cancel of another Supplier deposit both pass, no 40P01', async () => {
    const f = await committedSetup(edge);
    try {
      const deposit = await f.payment({ date: day('03-03'), partyId: f.supplierB.id, paymentType: 'VendorDeposit', amount: 4 * JT });
      await raceAfterGate(f.cash.id, () => payInDepositMode(f), () => prisma.$transaction(
        (tx) => cancelDepositPaymentInTx(tx as Tx, deposit.payment.id, 'VENDOR', cancelTrail(f.canceller.userId, 'IT2368')),
        { timeout: 30000 },
      ));
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: deposit.payment.id } })).status).toBe('Cancelled');
      await assertArApClean(f.db, f.partyIds);
    } finally {
      await f.cleanup();
    }
  });
});

d('two decisions about one overpayment at once (step 12 number 27)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${day('12-28')}T10:00:00+07:00`));
  });
  afterEach(() => vi.useRealTimers());

  it.each(['Receive', 'Pay'] as const)('%s: a deposit and a move of the same rest: the second one finds nothing left', async (type) => {
    const f = await committedSetup('high');
    try {
      const customer = type === 'Receive';
      const { paymentId } = await prisma.$transaction((tx) => overpaidPayment(tx as Tx, { fyId: f.fy.id, userId: f.user.id }, {
        type, partyId: customer ? f.customer.id : f.supplierA.id, accountId: f.cash.id, controlAccountId: (customer ? f.ar : f.ap).id, day: day('03-05'), amount: 2 * JT,
      }));
      const target = customer ? f.second : f.purchase;
      const decide = (body: object) => callRoute(paymentsRouter, 'post', '/:id/rest-decisions', { params: { id: paymentId }, body: { amount: 2 * JT, ...body }, ...f.admin });
      const results = await settleAll([
        decide({ decision: 'deposit' }), decide({ decision: 'move', targetInvoiceId: target.id, bankMutationDate: day('03-05'), bankReference: 'M-1' }),
      ] as const);
      expect(results.map((r) => r.status).sort(), JSON.stringify(results.map((r) => r.body))).toEqual([201, 400]);
      expect(results.find((r) => r.status === 400)?.body).toMatchObject({ code: PAYMENT_REST_NONE });
      expect(await prisma.paymentRestDecision.count({ where: { paymentId, cancelledAt: null } })).toBe(1);
      await assertArApClean(f.db, f.partyIds);
    } finally {
      await f.cleanup();
    }
  });
});
