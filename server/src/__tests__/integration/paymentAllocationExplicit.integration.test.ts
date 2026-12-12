/**
 * Integration test: one payment allocation helper, chosen allocations and the Receive lock order
 * (E4-R9, E5-R5 allocation part, PR-8.P3a, plan step 8 §2.2/§2.3; services/paymentAllocation.ts).
 *
 * Fixture year 2307 (unique to this file). The cases run in a rollback transaction built by
 * __tests__/helpers/paymentFlowFixture.ts and end with assertArApClean.
 * - E4-R9: INV-A 1 Oct 5 jt, INV-B 10 Oct 5 jt. A 5 jt Receive with allocations [INV-B] settles
 *   INV-B only; an 8 jt Receive on 5 Oct without allocations settles INV-A only and puts the rest on
 *   the opening (FIFO skips an invoice dated after the payment).
 * - E5-R5: PI-A (Sept) and PI-B (Oct) 5 jt each, a 5 jt Pay with allocations [PI-B]: PI-B Paid, PI-A
 *   still 5 jt.
 * - A Receive larger than the chosen INV-B: INV-A is not touched, the rest takes the opening; sent
 *   but empty allocations run no FIFO either.
 * - Chosen allocations refused with 400 PAYMENT_ALLOCATION_*: another Customer's invoice, a Draft
 *   invoice, more than the outstanding, Σ above the amount, a Paid purchase invoice, an invoice dated
 *   after the payment, an invoice twice, the wrong invoice type, allocations on a deposit.
 * - FIFO gives no Rp 0 allocation to a purchase invoice left open with nothing outstanding.
 * - The route passes allocations and overpayment through to the service.
 * - Committed race (own rows, deleted after): two Receives of the same Customer at once lock AR then
 *   the invoices in id order; the second waits, then settles the next invoice, no 40P01.
 * - Committed lock-order guards: a Receive waits on AR before it takes any invoice or the PAY number
 *   (a writer that holds AR and then takes both does not deadlock against it); a Receive and a
 *   CustomerRefund queued behind AR in the same month both pass (the refund locks its source and AR
 *   before its PAY number), no 40P01.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { callRoute, type Tx } from '../helpers/routeHarness';
import {
  assertArApClean, createPaymentFlowWorld, pay, purchaseInvoice, receive, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { purgePayments } from '../helpers/paymentPurge';

const state = vi.hoisted(() => ({
  client: null as PrismaClient | null,
  /** Set: route transactions run in this rollback transaction (savepoint per route). */
  tx: null as Tx | null,
  seq: 0,
}));

vi.mock('../../lib/prisma', () => ({
  prisma: new Proxy({} as PrismaClient, {
    get: (_target, key: string) => {
      const tx = state.tx;
      if (tx) {
        if (key !== '$transaction') return (tx as unknown as Record<string, unknown>)[key];
        return async (fn: (t: Tx) => Promise<unknown>) => {
          const name = `pay_explicit_${++state.seq}`;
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
      if (!client) throw new Error('no database client');
      return (client as unknown as Record<string, unknown>)[key];
    },
  }),
}));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { submitPaymentInTx, type SubmitPaymentInput } from '../../services/paymentSubmit';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { setOpeningBalanceInTx } from '../../services/ledger/openingBalance';
import { generateDocumentNumber } from '../../utils/documentNumber';
import paymentsRouter from '../../routes/payments';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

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

async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld) => Promise<void>) {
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
  }
}

const Y = 2307;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;

const siState = async (tx: Tx, id: string) => {
  const si = await tx.salesInvoice.findUniqueOrThrow({ where: { id } });
  return { status: si.status, outstanding: si.outstanding.toNumber() };
};
const piState = async (tx: Tx, id: string) => {
  const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id } });
  return { status: pi.status, outstanding: pi.outstanding.toNumber() };
};
const rowsOf = async (tx: Tx, paymentId: string) =>
  (await tx.paymentAllocation.findMany({ where: { paymentId }, orderBy: { allocatedAmount: 'desc' } }))
    .map((r) => [r.invoiceType, r.invoiceId, r.allocatedAmount.toNumber()]);

type Overrides = Partial<SubmitPaymentInput> & Pick<SubmitPaymentInput, 'date' | 'amount'>;
const receiveWith = (tx: Tx, w: PaymentFlowWorld, o: Overrides) => submitPaymentInTx(tx, {
  partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, ...o,
}, w.userId);
const payWith = (tx: Tx, w: PaymentFlowWorld, o: Overrides) => submitPaymentInTx(tx, {
  partyId: w.supplierA.id, paymentType: 'Pay', accountId: w.accounts.cash.id, ...o,
}, w.userId);
const si = (id: string, amount: number) => ({ invoiceType: 'SalesInvoice', invoiceId: id, amount });
const pi = (id: string, amount: number) => ({ invoiceType: 'PurchaseInvoice', invoiceId: id, amount });

let savepointSeq = 0;
/** Runs `fn` in a savepoint that is always rolled back; returns the error code it threw, if any. */
async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<string | undefined> {
  const sp = `pay_explicit_try_${++savepointSeq}`;
  await tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
  try {
    await fn();
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e));
  } finally {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
  }
}

const receivableOpening = (tx: Tx, w: PaymentFlowWorld, partyId: string, amount: number) =>
  setOpeningBalanceInTx(tx, { target: { kind: 'PARTY', partyId, subledger: 'AR' }, amount: String(amount), userId: w.userId });

d('payment allocation: chosen invoices and FIFO (PR-8.P3a)', () => {
  it('E4-R9: a Receive with allocations [INV-B] settles INV-B only; on 5 Oct without allocations only INV-A', async () => {
    await inRollback(async (tx, w) => {
      const a = await salesInvoice(tx, w, { day: day('10-01'), amount: 5 * JT });
      const b = await salesInvoice(tx, w, { day: day('10-10'), amount: 5 * JT });
      const chosen = await receiveWith(tx, w, { date: day('10-12'), amount: 5 * JT, allocations: [si(b.id, 5 * JT)] });
      expect(await siState(tx, b.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await siState(tx, a.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });
      expect(await rowsOf(tx, chosen.payment.id)).toEqual([['SalesInvoice', b.id, 5 * JT]]);
      expect([chosen.openingTakenAmount, chosen.unallocatedAmount]).toEqual([0, 0]);
      await assertArApClean(tx, [w.customerA.id]);

      // Another Customer, the same two invoices: an 8 jt Receive on 5 Oct without allocations takes
      // INV-A, skips INV-B (dated after the payment) and puts the 3 jt left on the opening.
      const c = w.customerB.id;
      await receivableOpening(tx, w, c, 3 * JT);
      const a2 = await salesInvoice(tx, w, { day: day('10-01'), amount: 5 * JT, partyId: c });
      const b2 = await salesInvoice(tx, w, { day: day('10-10'), amount: 5 * JT, partyId: c });
      const fifo = await receive(tx, w, { day: day('10-05'), amount: 8 * JT, partyId: c });
      expect(await siState(tx, a2.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await siState(tx, b2.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });
      expect(await rowsOf(tx, fifo.payment.id)).toEqual([['SalesInvoice', a2.id, 5 * JT], ['OpeningReceivable', c, 3 * JT]]);
      expect([fifo.openingTakenAmount, fifo.unallocatedAmount]).toEqual([3 * JT, 0]);
      await assertArApClean(tx, [w.customerA.id, c]);
    });
  });

  it('FIFO follows the invoice date, then the due date, then the number', async () => {
    await inRollback(async (tx, w) => {
      const late = await salesInvoice(tx, w, { day: day('10-03'), amount: 2 * JT });
      const early = await salesInvoice(tx, w, { day: day('10-02'), amount: 2 * JT });
      const sameDayFirst = await salesInvoice(tx, w, { day: day('10-03'), amount: 2 * JT });
      await tx.salesInvoice.update({ where: { id: sameDayFirst.id }, data: { dueDate: new Date(`${day('10-04')}T00:00:00.000Z`) } });
      await tx.salesInvoice.update({ where: { id: late.id }, data: { dueDate: new Date(`${day('10-20')}T00:00:00.000Z`) } });
      const { payment } = await receive(tx, w, { day: day('10-05'), amount: 5 * JT });
      expect(await siState(tx, early.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await siState(tx, sameDayFirst.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await siState(tx, late.id)).toEqual({ status: 'PartiallyPaid', outstanding: 1 * JT });
      expect((await rowsOf(tx, payment.id)).map((r) => r[2])).toEqual([2 * JT, 2 * JT, 1 * JT]);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('E5-R5: a 5 jt Pay with allocations [PI-B] settles PI-B, PI-A stays 5 jt', async () => {
    await inRollback(async (tx, w) => {
      const a = await purchaseInvoice(tx, w, { day: day('09-10'), amount: 5 * JT });
      const b = await purchaseInvoice(tx, w, { day: day('10-10'), amount: 5 * JT });
      const { payment } = await payWith(tx, w, { date: day('10-15'), amount: 5 * JT, allocations: [pi(b.id, 5 * JT)] });
      expect(await piState(tx, b.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await piState(tx, a.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });
      expect(await rowsOf(tx, payment.id)).toEqual([['PurchaseInvoice', b.id, 5 * JT]]);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a Receive larger than the chosen INV-B leaves INV-A alone; the rest takes the opening, and [] runs no FIFO', async () => {
    await inRollback(async (tx, w) => {
      await receivableOpening(tx, w, w.customerA.id, 10 * JT);
      const a = await salesInvoice(tx, w, { day: day('10-01'), amount: 5 * JT });
      const b = await salesInvoice(tx, w, { day: day('10-10'), amount: 5 * JT });
      const { payment, openingTakenAmount, unallocatedAmount } = await receiveWith(tx, w, { date: day('10-12'), amount: 8 * JT, allocations: [si(b.id, 5 * JT)] });
      expect(await siState(tx, b.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await siState(tx, a.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });
      expect(await rowsOf(tx, payment.id)).toEqual([['SalesInvoice', b.id, 5 * JT], ['OpeningReceivable', w.customerA.id, 3 * JT]]);
      expect([openingTakenAmount, unallocatedAmount]).toEqual([3 * JT, 0]);
      await assertArApClean(tx, [w.customerA.id]);

      const empty = await receiveWith(tx, w, { date: day('10-12'), amount: 2 * JT, allocations: [] });
      expect(await siState(tx, a.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });
      expect(await rowsOf(tx, empty.payment.id)).toEqual([['OpeningReceivable', w.customerA.id, 2 * JT]]);
      const party = await tx.party.findUniqueOrThrow({ where: { id: w.customerA.id } });
      expect(party.openingReceivable.toNumber()).toBe(5 * JT);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('refuses chosen allocations that do not fit, before anything is written', async () => {
    await inRollback(async (tx, w) => {
      const a = await salesInvoice(tx, w, { day: day('10-01'), amount: 5 * JT });
      const b = await salesInvoice(tx, w, { day: day('10-10'), amount: 5 * JT });
      const other = await salesInvoice(tx, w, { day: day('10-01'), amount: 5 * JT, partyId: w.customerB.id });
      const draft = await tx.salesInvoice.create({
        data: {
          invoiceNumber: `IT-PY-DRAFT-${Date.now()}`, date: new Date(`${day('10-01')}T00:00:00.000Z`), partyId: w.customerA.id,
          status: 'Draft', grandTotal: 5 * JT, outstanding: 5 * JT, fiscalYearId: w.fyId, createdBy: w.userId,
        },
      });
      const piPaid = await purchaseInvoice(tx, w, { day: day('10-01'), amount: 3 * JT });
      await pay(tx, w, { day: day('10-02'), amount: 3 * JT });
      expect(await piState(tx, piPaid.id)).toEqual({ status: 'Paid', outstanding: 0 });
      const paymentsBefore = await tx.payment.count({ where: { partyId: { in: [w.customerA.id, w.supplierA.id] } } });

      const at = day('10-12');
      expect(await refusal(tx, () => receiveWith(tx, w, { date: at, amount: 5 * JT, allocations: [si(other.id, 5 * JT)] })))
        .toBe('PAYMENT_ALLOCATION_PARTY_MISMATCH');
      expect(await refusal(tx, () => receiveWith(tx, w, { date: at, amount: 5 * JT, allocations: [si(draft.id, 5 * JT)] })))
        .toBe('PAYMENT_ALLOCATION_INVOICE_NOT_OPEN');
      expect(await refusal(tx, () => receiveWith(tx, w, { date: at, amount: 6 * JT, allocations: [si(b.id, 6 * JT)] })))
        .toBe('PAYMENT_ALLOCATION_EXCEEDS_OUTSTANDING');
      expect(await refusal(tx, () => receiveWith(tx, w, { date: at, amount: 8 * JT, allocations: [si(a.id, 5 * JT), si(b.id, 4 * JT)] })))
        .toBe('PAYMENT_ALLOCATION_EXCEEDS_AMOUNT');
      expect(await refusal(tx, () => receiveWith(tx, w, { date: day('10-05'), amount: 5 * JT, allocations: [si(b.id, 5 * JT)] })))
        .toBe('PAYMENT_ALLOCATION_AFTER_PAYMENT');
      expect(await refusal(tx, () => receiveWith(tx, w, { date: at, amount: 4 * JT, allocations: [si(a.id, 2 * JT), si(a.id, 2 * JT)] })))
        .toBe('PAYMENT_ALLOCATION_DUPLICATE');
      expect(await refusal(tx, () => receiveWith(tx, w, { date: at, amount: 3 * JT, allocations: [pi(piPaid.id, 3 * JT)] })))
        .toBe('PAYMENT_ALLOCATION_INVALID');
      expect(await refusal(tx, () => receiveWith(tx, w, { date: at, amount: 1 * JT, allocations: [si('00000000-0000-0000-0000-000000000000', 1 * JT)] })))
        .toBe('PAYMENT_ALLOCATION_INVOICE_NOT_FOUND');
      // A Paid purchase invoice takes no allocation, Rp 0 or more.
      expect(await refusal(tx, () => payWith(tx, w, { date: at, amount: 1 * JT, allocations: [pi(piPaid.id, 0)] })))
        .toBe('PAYMENT_ALLOCATION_INVALID');
      expect(await refusal(tx, () => payWith(tx, w, { date: at, amount: 1 * JT, allocations: [pi(piPaid.id, 1 * JT)] })))
        .toBe('PAYMENT_ALLOCATION_INVOICE_NOT_OPEN');
      expect(await refusal(tx, () => submitPaymentInTx(tx, {
        date: at, partyId: w.customerA.id, paymentType: 'CustomerDeposit', accountId: w.accounts.cash.id, amount: 1 * JT,
        allocations: [si(a.id, 1 * JT)],
      }, w.userId))).toBe('PAYMENT_ALLOCATION_NOT_ALLOWED');

      // A cancelled invoice is not open either.
      await cancelSalesInvoiceInTx(tx, a.id);
      expect(await refusal(tx, () => receiveWith(tx, w, { date: at, amount: 5 * JT, allocations: [si(a.id, 5 * JT)] })))
        .toBe('PAYMENT_ALLOCATION_INVOICE_NOT_OPEN');

      expect(await tx.payment.count({ where: { partyId: { in: [w.customerA.id, w.supplierA.id] } } })).toBe(paymentsBefore);
      expect(await siState(tx, b.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });
      await assertArApClean(tx, [w.customerA.id, w.customerB.id, w.supplierA.id]);
    });
  });

  it('FIFO gives no Rp 0 allocation to a purchase invoice left open with nothing outstanding', async () => {
    await inRollback(async (tx, w) => {
      const empty = await purchaseInvoice(tx, w, { day: day('10-01'), amount: 2 * JT });
      const open = await purchaseInvoice(tx, w, { day: day('10-02'), amount: 2 * JT });
      // Legacy shape: settled outside the payment allocations but still Submitted.
      await pay(tx, w, { day: day('10-03'), amount: 2 * JT });
      await tx.purchaseInvoice.update({ where: { id: empty.id }, data: { status: 'Submitted' } });
      const { payment } = await pay(tx, w, { day: day('10-04'), amount: 2 * JT });
      expect(await rowsOf(tx, payment.id)).toEqual([['PurchaseInvoice', open.id, 2 * JT]]);
      expect(await piState(tx, open.id)).toEqual({ status: 'Paid', outstanding: 0 });
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('the route passes allocations and overpayment to the service; a refusal is a coded 400', async () => {
    await inRollback(async (tx, w) => {
      const a = await salesInvoice(tx, w, { day: day('10-01'), amount: 5 * JT });
      const b = await salesInvoice(tx, w, { day: day('10-10'), amount: 5 * JT });
      const body = {
        date: day('10-12'), partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount: 5 * JT,
        allocations: [si(b.id, 5 * JT)], overpayment: 'reject',
      };
      const ok = await callRoute(paymentsRouter, 'post', '/', { body, userId: w.userId });
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(await siState(tx, b.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await siState(tx, a.id)).toEqual({ status: 'Submitted', outstanding: 5 * JT });

      const refused = await callRoute(paymentsRouter, 'post', '/', { body: { ...body, allocations: [si(a.id, 6 * JT)], amount: 6 * JT }, userId: w.userId });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('PAYMENT_ALLOCATION_EXCEEDS_OUTSTANDING');
      const badMode = await callRoute(paymentsRouter, 'post', '/', { body: { ...body, overpayment: 'credit' }, userId: w.userId });
      expect(badMode.status).toBe(400);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });
});

// ── Race (committed) ──

/** Starts `p` and reports whether it is still pending after `ms`; the racing request must be waiting. */
async function stillPending(p: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false;
  void p.finally(() => { settled = true; }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

/**
 * Waits for every racing transaction before it reports the first failure: a cleanup that ran while
 * one was still open would miss the rows it commits after.
 */
async function settleAll<T extends readonly unknown[]>(ps: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const out = await Promise.allSettled(ps);
  const failed = out.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
  return out.map((r) => (r as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/**
 * Committed fixture, year 2307: a Customer with two 5 jt invoices (1 and 2 Oct), on a cash account of
 * its own. Deletes its rows and restores the balances of the shared accounts (AR and the revenue
 * accounts the invoices post to) at cleanup.
 */
async function committedSetup() {
  const db = prisma as unknown as Tx;
  const shared = await Promise.all((['AR', 'SALES', 'SERVICE_REVENUE'] as const).map((r) => systemAccounts.getAccount(r)));
  const balances = await prisma.account.findMany({ where: { id: { in: shared.map((a) => a.id) } }, select: { id: true, balance: true } });
  const t = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const fy = await createFiscalYear(db, { year: Y });
  const cashGroup = await prisma.account.findFirst({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
  if (!cashGroup) throw new Error('No cash account (1.1.x) configured.');
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const customer = await prisma.party.create({ data: { name: `IT-PY3A Customer ${t}`, partyType: 'Customer', isActive: true } });
  const cashBalance = (await prisma.account.findUniqueOrThrow({ where: { id: cashGroup.id } })).balance;

  const cleanup = async () => {
    const partyId = customer.id;
    const journalWhere = { OR: [{ fiscalYearId: fy.id }, { items: { some: { partyId } } }] };
    const journalIds = (await prisma.journalEntry.findMany({ where: journalWhere, select: { id: true } })).map((j) => j.id);
    await purgePayments(prisma, { partyId });
    await prisma.salesInvoiceItem.deleteMany({ where: { salesInvoice: { partyId } } });
    await prisma.salesInvoice.deleteMany({ where: { partyId } });
    await prisma.accountingLedgerEntry.deleteMany({ where: { OR: [{ fiscalYearId: fy.id }, { partyId }, { referenceId: { in: journalIds } }] } });
    await prisma.journalItem.deleteMany({ where: { journalEntryId: { in: journalIds } } });
    await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    await prisma.party.delete({ where: { id: partyId } });
    for (const b of balances) await prisma.account.update({ where: { id: b.id }, data: { balance: b.balance } });
    await prisma.account.update({ where: { id: cashGroup.id }, data: { balance: cashBalance } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
    systemAccounts.invalidateCache();
  };

  try {
    // The database may map COGS to a group account, which the invoice submit refuses even for a
    // service line: map a leaf for this one transaction only and put the old mapping back before it
    // commits (lib/prisma follows the transaction meanwhile, so the role cache reads it too).
    const [first, second] = await prisma.$transaction(async (tx) => {
      state.tx = tx as Tx;
      systemAccounts.invalidateCache();
      try {
        const before = await tx.systemAccountMapping.findMany({ where: { role: 'COGS' } });
        const leaf = await tx.account.create({
          data: { name: `IT-PY3A COGS ${t}`, accountNumber: `IT-PY3A-COGS-${t}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
        });
        await tx.systemAccountMapping.deleteMany({ where: { role: 'COGS' } });
        await tx.systemAccountMapping.create({ data: { role: 'COGS', accountId: leaf.id } });
        systemAccounts.invalidateCache();
        const invoice = (md: string) => submitSalesInvoiceInTx(tx as Tx, {
          date: day(md), partyId: customer.id, items: [{ itemName: 'IT-PY3A jasa', itemType: 'service', quantity: 1, rate: 5 * JT }],
        }, user.id);
        const out = [await invoice('10-01'), await invoice('10-02')] as const;
        await tx.systemAccountMapping.deleteMany({ where: { role: 'COGS' } });
        for (const m of before) {
          await tx.systemAccountMapping.create({ data: { id: m.id, role: m.role, accountId: m.accountId, sortOrder: m.sortOrder, createdAt: m.createdAt } });
        }
        await tx.account.delete({ where: { id: leaf.id } });
        return out;
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
    }, { timeout: 30000 });
    return { db, customer, cash: cashGroup.id, user, fy, first, second, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

d('payment allocation: Receive lock order (committed race, PR-8.P3a)', () => {
  it('two Receives of the same Customer at once: the second waits on AR, then settles the next invoice, no 40P01', async () => {
    const f = await committedSetup();
    try {
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let reachedNow!: () => void;
      const reached = new Promise<void>((r) => { reachedNow = r; });
      const body = { date: day('10-05'), partyId: f.customer.id, paymentType: 'Receive' as const, accountId: f.cash, amount: 5 * JT };

      const firstReceive = prisma.$transaction(async (tx) => {
        const out = await submitPaymentInTx(tx as Tx, body, f.user.id);
        reachedNow();
        await held;
        return out;
      }, { timeout: 30000 });
      await reached;
      const secondReceive = prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, body, f.user.id), { timeout: 30000 });
      expect(await stillPending(secondReceive)).toBe(true);
      release();
      const [a, b] = await settleAll([firstReceive, secondReceive] as const);

      const rows = await prisma.paymentAllocation.findMany({ where: { paymentId: { in: [a.payment.id, b.payment.id] } } });
      expect(rows.map((r) => [r.paymentId, r.invoiceId, r.allocatedAmount.toNumber()]).sort())
        .toEqual([[a.payment.id, f.first.id, 5 * JT], [b.payment.id, f.second.id, 5 * JT]].sort());
      for (const id of [f.first.id, f.second.id]) {
        const inv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id } });
        expect([inv.status, new Decimal(inv.outstanding.toString()).toNumber()]).toEqual(['Paid', 0]);
      }
      await assertArApClean(f.db, [f.customer.id]);
    } finally {
      await f.cleanup();
    }
  });

  it('a Receive waits on AR before any invoice or the PAY number: a writer holding AR that then takes both does not deadlock', async () => {
    const f = await committedSetup();
    try {
      const ar = await systemAccounts.getAccount('AR');
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let lockedNow!: () => void;
      const locked = new Promise<void>((r) => { lockedNow = r; });

      // An AR -> SI writer (return, invoice cancel, deposit apply) that also takes a PAY number of the
      // month. Had the Receive locked an invoice or the PAY number before AR, the writer's later
      // requests would close a cycle with it and Postgres would abort one of them (40P01).
      const writer = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${ar.id} FOR UPDATE`;
        lockedNow();
        await held;
        await tx.$queryRaw`SELECT id FROM sales_invoices WHERE id IN (${f.first.id}, ${f.second.id}) ORDER BY id FOR UPDATE`;
        await generateDocumentNumber(tx as Tx, 'PAY', new Date(day('10-05')), f.fy.id);
        throw new RollbackSentinel();
      }, { timeout: 30000 }).catch((e: unknown) => { if (!(e instanceof RollbackSentinel)) throw e; });
      await locked;
      const receive = prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, {
        date: day('10-05'), partyId: f.customer.id, paymentType: 'Receive', accountId: f.cash, amount: 5 * JT,
      }, f.user.id), { timeout: 30000 });
      expect(await stillPending(receive)).toBe(true);
      release();
      const [, r] = await settleAll([writer, receive] as const);

      const rows = await prisma.paymentAllocation.findMany({ where: { paymentId: r.payment.id } });
      expect(rows.map((x) => [x.invoiceId, x.allocatedAmount.toNumber()])).toEqual([[f.first.id, 5 * JT]]);
      await assertArApClean(f.db, [f.customer.id]);
    } finally {
      await f.cleanup();
    }
  });

  it('a Receive and a CustomerRefund queued behind AR in the same month both pass, no 40P01', async () => {
    const f = await committedSetup();
    try {
      const ar = await systemAccounts.getAccount('AR');
      const receiveBody = { date: day('10-05'), partyId: f.customer.id, paymentType: 'Receive' as const, accountId: f.cash, amount: 5 * JT };
      const source = await prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, receiveBody, f.user.id), { timeout: 30000 });

      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let lockedNow!: () => void;
      const locked = new Promise<void>((r) => { lockedNow = r; });
      const gate = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${ar.id} FOR UPDATE`;
        lockedNow();
        await held;
      }, { timeout: 30000 });
      await locked;

      // AR is one row for every Customer. The Receive queues on it first; a refund that took the
      // PAY number of the month before AR would then hold what the Receive needs next while it waits
      // on AR behind the Receive.
      const receive = prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, receiveBody, f.user.id), { timeout: 30000 });
      expect(await stillPending(receive)).toBe(true);
      const refund = prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, {
        date: day('10-06'), partyId: f.customer.id, paymentType: 'CustomerRefund', accountId: f.cash, amount: 2 * JT,
        refundSourcePaymentId: source.payment.id,
      }, f.user.id), { timeout: 30000 });
      expect(await stillPending(refund)).toBe(true);
      release();
      const [, r, refunded] = await settleAll([gate, receive, refund] as const);

      const rows = await prisma.paymentAllocation.findMany({ where: { paymentId: { in: [r.payment.id, refunded.payment.id] } } });
      expect(rows.map((x) => [x.paymentId, x.invoiceId, x.allocatedAmount.toNumber()]).sort())
        .toEqual([[r.payment.id, f.second.id, 5 * JT], [refunded.payment.id, f.first.id, -2 * JT]].sort());
      const first = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: f.first.id } });
      expect([first.status, new Decimal(first.outstanding.toString()).toNumber()]).toEqual(['PartiallyPaid', 2 * JT]);
      await assertArApClean(f.db, [f.customer.id]);
    } finally {
      await f.cleanup();
    }
  });
});
