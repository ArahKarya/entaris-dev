/**
 * Integration test: sourced payment refunds that can be cancelled (PR-8.P5, plan step 8 §2.6, E4-R10,
 * decisions #13/#14; services/paymentRefund.ts, routes/payments.ts cancel).
 *
 * Fixture year 2309 (unique to this file). The rollback cases use __tests__/helpers/paymentFlowFixture.ts
 * and end with assertArApClean.
 * - E4-R10: invoice 10 jt, Receive 10 jt, refund 3 jt: cancelling the Receive is 400
 *   PAYMENT_HAS_ACTIVE_REFUND; cancelling the refund, then the Receive: AR in the GL = outstanding =
 *   10 jt. The same on the Supplier side.
 * - A refund without a source: 400 REFUND_SOURCE_REQUIRED (both types).
 * - An old overpayment (Receive 10 jt, 8 jt allocated, a 2 jt rest without a row): a 2 jt refund gives
 *   the rest back without reopening the invoice and AR in the GL = the subledger; more than the source
 *   holds (invoice 8 jt + rest 2 jt) is 400 REFUND_EXCEEDS_SOURCE. A deposit credit of an overpaid
 *   rest (PR-8.P4) is not refundable again here.
 * - A refund cancel whose reopened invoice was settled again: 400 REFUND_INVOICE_RESETTLED; whose
 *   given-back opening another Receive took: 400 REFUND_OPENING_CONSUMED.
 * - No tolerance on the limit: a cent above what the source holds is 400.
 * - Legacy shapes the rest formula would misread are capped at the party's AR credit: a Receive whose
 *   remainder cut the opening before PR-5.13 with no Opening* row, and a refund from before PR-8.P2
 *   that cut the source row in place without a source link (its cancel: 400 REFUND_UNSOURCED_MANUAL).
 * - Committed races: a refund against a Receive vs that Receive's cancel, both orders, and a refund
 *   cancel vs another refund of the same source; no 40P01.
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
import { createCapUser } from '../helpers/rbacFixture';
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
          const name = `pay_refund_${++state.seq}`;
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
import { sourceUnallocatedInTx } from '../../services/paymentAllocation';
import {
  PAYMENT_HAS_ACTIVE_REFUND, REFUND_EXCEEDS_SOURCE, REFUND_INVOICE_RESETTLED, REFUND_OPENING_CONSUMED, REFUND_SOURCE_REQUIRED,
  REFUND_UNSOURCED_MANUAL,
} from '../../services/paymentRefund';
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

async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld, actor: { userId: string; role: string }) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      try {
        const w = await createPaymentFlowWorld(tx, Y);
        await fn(tx, w, await createCapUser(tx, ['doc.cancel']));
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

const Y = 2309;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;

type RefundType = 'CustomerRefund' | 'VendorRefund';

const refundBody = (w: PaymentFlowWorld, type: RefundType, md: string, amount: number, sourceId?: string): SubmitPaymentInput => ({
  date: day(md), partyId: type === 'CustomerRefund' ? w.customerA.id : w.supplierA.id, paymentType: type,
  accountId: w.accounts.cash.id, amount, refundSourcePaymentId: sourceId,
});

const refundRoute = (w: PaymentFlowWorld, type: RefundType, md: string, amount: number, sourceId?: string) =>
  callRoute(paymentsRouter, 'post', '/', { body: refundBody(w, type, md, amount, sourceId), userId: w.userId });

const cancelPayment = (actor: { userId: string; role: string }, id: string) =>
  callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id }, body: { reason: 'IT2309' }, ...actor });

const siState = async (tx: Tx, id: string) => {
  const si = await tx.salesInvoice.findUniqueOrThrow({ where: { id } });
  return { status: si.status, outstanding: si.outstanding.toNumber() };
};
const piState = async (tx: Tx, id: string) => {
  const pi = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id } });
  return { status: pi.status, outstanding: pi.outstanding.toNumber() };
};

/** Rewrites allocation rows into a pre-PR-8.P2 shape; the append-only trigger lets a purge through. */
async function asLegacyRows(tx: Tx, fn: () => Promise<unknown>) {
  await tx.$executeRaw`SELECT set_config('entaris.audit_purge', 'on', true)`;
  try {
    await fn();
  } finally {
    await tx.$executeRaw`SELECT set_config('entaris.audit_purge', 'off', true)`;
  }
}

/** The party's balance on a system account in the active ledger (debit − credit). */
async function glBalance(tx: Tx, partyId: string, role: 'AR' | 'AP') {
  const account = await systemAccounts.getAccount(role);
  const agg = await tx.accountingLedgerEntry.aggregate({
    where: { partyId, accountId: account.id, isCancelled: false },
    _sum: { debit: true, credit: true },
  });
  return (agg._sum.debit?.toNumber() ?? 0) - (agg._sum.credit?.toNumber() ?? 0);
}

d('sourced payment refund (PR-8.P5)', () => {
  it('E4-R10: refund 3 jt of a 10 jt Receive blocks its cancel; cancelling the refund then the Receive leaves AR 10 jt = outstanding', async () => {
    await inRollback(async (tx, w, actor) => {
      const si = await salesInvoice(tx, w, { day: day('02-10'), amount: 10 * JT });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 10 * JT });
      const refund = await refundRoute(w, 'CustomerRefund', '04-05', 3 * JT, payment.id);
      expect(refund.status, JSON.stringify(refund.body)).toBe(201);
      expect(await siState(tx, si.id)).toEqual({ status: 'PartiallyPaid', outstanding: 3 * JT });

      const blocked = await cancelPayment(actor, payment.id);
      expect(blocked.status).toBe(400);
      expect(blocked.body.code).toBe(PAYMENT_HAS_ACTIVE_REFUND);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('Submitted');

      const undone = await cancelPayment(actor, refund.body.id);
      expect(undone.status, JSON.stringify(undone.body)).toBe(200);
      expect(await siState(tx, si.id)).toEqual({ status: 'Paid', outstanding: 0 });
      const refundRows = await tx.paymentAllocation.findMany({ where: { paymentId: refund.body.id } });
      expect(refundRows.map((r) => [r.allocatedAmount.toNumber(), r.isCancelled])).toEqual([[-3 * JT, true]]);
      const { journalEntryId } = await tx.payment.findUniqueOrThrow({ where: { id: refund.body.id } });
      const refundJournal = await tx.journalEntry.findUniqueOrThrow({ where: { id: journalEntryId! } });
      expect(refundJournal.status).toBe('Cancelled');
      await assertArApClean(tx, [w.customerA.id]);

      expect((await cancelPayment(actor, payment.id)).status).toBe(200);
      expect(await siState(tx, si.id)).toEqual({ status: 'Submitted', outstanding: 10 * JT });
      expect(await glBalance(tx, w.customerA.id, 'AR')).toBe(10 * JT);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('the Supplier side: refund 3 jt of a 10 jt Pay blocks its cancel; refund then Pay cancelled leaves AP 10 jt = outstanding', async () => {
    await inRollback(async (tx, w, actor) => {
      const pi = await purchaseInvoice(tx, w, { day: day('02-10'), amount: 10 * JT });
      const { payment } = await pay(tx, w, { day: day('03-01'), amount: 10 * JT });
      const refund = await refundRoute(w, 'VendorRefund', '04-05', 3 * JT, payment.id);
      expect(refund.status, JSON.stringify(refund.body)).toBe(201);
      expect(await piState(tx, pi.id)).toEqual({ status: 'PartiallyPaid', outstanding: 3 * JT });
      await assertArApClean(tx, [w.supplierA.id]);

      const blocked = await cancelPayment(actor, payment.id);
      expect(blocked.status).toBe(400);
      expect(blocked.body.code).toBe(PAYMENT_HAS_ACTIVE_REFUND);

      expect((await cancelPayment(actor, refund.body.id)).status).toBe(200);
      expect(await piState(tx, pi.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect((await cancelPayment(actor, payment.id)).status).toBe(200);
      expect(await piState(tx, pi.id)).toEqual({ status: 'Submitted', outstanding: 10 * JT });
      expect(await glBalance(tx, w.supplierA.id, 'AP')).toBe(-10 * JT);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a refund without a source is refused on both sides', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: day('02-10'), amount: 10 * JT });
      await receive(tx, w, { day: day('03-01'), amount: 10 * JT });
      for (const type of ['CustomerRefund', 'VendorRefund'] as const) {
        const res = await refundRoute(w, type, '04-05', 1 * JT);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe(REFUND_SOURCE_REQUIRED);
      }
      expect(await tx.payment.count({ where: { paymentType: { in: ['CustomerRefund', 'VendorRefund'] }, partyId: { in: [w.customerA.id, w.supplierA.id] } } })).toBe(0);
      await assertArApClean(tx, [w.customerA.id, w.supplierA.id]);
    });
  });

  it('an old overpayment: Receive 10 jt, 8 jt allocated, 2 jt rest without a row; a 2 jt refund closes AR, the invoice stays paid', async () => {
    await inRollback(async (tx, w, actor) => {
      // Built as an old Receive would be: 8 jt on invoice A, the 2 jt rest left in AR with no row
      // (before PR-8.P3b it was only logged). Invoice B takes the 2 jt now, then its row is marked
      // cancelled and B cancelled, which leaves the same AR as the old rest.
      const a = await salesInvoice(tx, w, { day: day('02-10'), amount: 8 * JT });
      const b = await salesInvoice(tx, w, { day: day('02-11'), amount: 2 * JT });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 10 * JT });
      await tx.paymentAllocation.updateMany({
        where: { paymentId: payment.id, invoiceId: b.id }, data: { isCancelled: true, cancelledAt: new Date(), cancelledById: w.userId },
      });
      await tx.salesInvoice.update({ where: { id: b.id }, data: { outstanding: 2 * JT, status: 'Submitted' } });
      await cancelSalesInvoiceInTx(tx, b.id);
      expect(await glBalance(tx, w.customerA.id, 'AR')).toBe(-2 * JT);
      expect((await sourceUnallocatedInTx(tx, payment.id)).toNumber()).toBe(2 * JT);

      // More than the source holds (8 jt invoice + 2 jt rest) is refused, nothing written.
      const over = await refundRoute(w, 'CustomerRefund', '04-05', 10 * JT + 0.01 * JT, payment.id);
      expect(over.status).toBe(400);
      expect(over.body.code).toBe(REFUND_EXCEEDS_SOURCE);

      const rest = await refundRoute(w, 'CustomerRefund', '04-05', 2 * JT, payment.id);
      expect(rest.status, JSON.stringify(rest.body)).toBe(201);
      expect(await tx.paymentAllocation.count({ where: { paymentId: rest.body.id } })).toBe(0);
      expect(await siState(tx, a.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await glBalance(tx, w.customerA.id, 'AR')).toBe(0);
      expect((await sourceUnallocatedInTx(tx, payment.id)).toNumber()).toBe(0);
      await assertArApClean(tx, [w.customerA.id]);

      // The rest is spent: 8.01 jt more is refused; 8 jt reopens invoice A.
      const again = await refundRoute(w, 'CustomerRefund', '04-06', 8.01 * JT, payment.id);
      expect(again.status).toBe(400);
      expect(again.body.code).toBe(REFUND_EXCEEDS_SOURCE);
      expect((await refundRoute(w, 'CustomerRefund', '04-06', 8 * JT, payment.id)).status).toBe(201);
      expect(await siState(tx, a.id)).toEqual({ status: 'Submitted', outstanding: 8 * JT });
      await assertArApClean(tx, [w.customerA.id]);

      // Cancelling the rest refund puts the 2 jt back in AR as it was; the source stays refundable by it.
      expect((await cancelPayment(actor, rest.body.id)).status).toBe(200);
      expect(await glBalance(tx, w.customerA.id, 'AR')).toBe(6 * JT);
      expect((await sourceUnallocatedInTx(tx, payment.id)).toNumber()).toBe(2 * JT);
    });
  });

  it('the payment detail shows the refund limit per part: the unallocated rest and the invoices, net of refunds', async () => {
    await inRollback(async (tx, w) => {
      const a = await salesInvoice(tx, w, { day: day('02-10'), amount: 8 * JT });
      const b = await salesInvoice(tx, w, { day: day('02-11'), amount: 2 * JT });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 10 * JT });
      await tx.paymentAllocation.updateMany({
        where: { paymentId: payment.id, invoiceId: b.id }, data: { isCancelled: true, cancelledAt: new Date(), cancelledById: w.userId },
      });
      await tx.salesInvoice.update({ where: { id: b.id }, data: { outstanding: 2 * JT, status: 'Submitted' } });
      await cancelSalesInvoiceInTx(tx, b.id);
      const detail = (id: string) => callRoute(paymentsRouter, 'get', '/:id', { params: { id }, userId: w.userId });

      const before = await detail(payment.id);
      expect(before.status, JSON.stringify(before.body)).toBe(200);
      expect(before.body.refundable).toEqual({
        unallocated: '2000000.00',
        invoices: [{ invoiceType: 'SalesInvoice', invoiceId: a.id, invoiceNumber: a.invoiceNumber, amount: '8000000.00' }],
        openings: [],
        total: '10000000.00',
      });

      const refund = await refundRoute(w, 'CustomerRefund', '04-05', 3 * JT, payment.id);
      expect(refund.status, JSON.stringify(refund.body)).toBe(201);
      const after = await detail(payment.id);
      expect(after.body.refundable).toEqual({
        unallocated: '0.00',
        invoices: [{ invoiceType: 'SalesInvoice', invoiceId: a.id, invoiceNumber: a.invoiceNumber, amount: '7000000.00' }],
        openings: [],
        total: '7000000.00',
      });
      // A refund has no refund limit of its own.
      expect((await detail(refund.body.id)).body.refundable).toBeNull();
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a deposit credit of an overpaid rest is not refundable again from its source', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: day('02-10'), amount: 8 * JT });
      const res = await callRoute(paymentsRouter, 'post', '/', {
        body: {
          paymentType: 'Receive', date: day('03-01'), amount: 10 * JT, accountId: w.accounts.cash.id,
          partyId: w.customerA.id, overpayment: 'deposit',
        },
        userId: w.userId,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect((await sourceUnallocatedInTx(tx, res.body.id)).toNumber()).toBe(0);
      const over = await refundRoute(w, 'CustomerRefund', '04-05', 8 * JT + 0.02, res.body.id);
      expect(over.status).toBe(400);
      expect(over.body.code).toBe(REFUND_EXCEEDS_SOURCE);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a refund cancel is refused when its invoice was settled again, until that settlement is cancelled', async () => {
    await inRollback(async (tx, w, actor) => {
      const si = await salesInvoice(tx, w, { day: day('02-10'), amount: 10 * JT });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 10 * JT });
      const refund = await refundRoute(w, 'CustomerRefund', '04-05', 3 * JT, payment.id);
      const again = await receive(tx, w, { day: day('04-10'), amount: 3 * JT });
      expect(await siState(tx, si.id)).toEqual({ status: 'Paid', outstanding: 0 });

      const blocked = await cancelPayment(actor, refund.body.id);
      expect(blocked.status).toBe(400);
      expect(blocked.body.code).toBe(REFUND_INVOICE_RESETTLED);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: refund.body.id } })).status).toBe('Submitted');

      expect((await cancelPayment(actor, again.payment.id)).status).toBe(200);
      expect((await cancelPayment(actor, refund.body.id)).status).toBe(200);
      expect(await siState(tx, si.id)).toEqual({ status: 'Paid', outstanding: 0 });
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a refund cancel that would take back an opening another Receive used: 400 REFUND_OPENING_CONSUMED', async () => {
    await inRollback(async (tx, w, actor) => {
      await tx.companySettings.upsert({ where: { slug: 'default' }, update: {}, create: { slug: 'default', companyName: '' } });
      await tx.$executeRaw`UPDATE company_settings SET cutover_date = ${day('01-01')}::date WHERE slug = 'default'`;
      const c = w.customerA.id;
      await setOpeningBalanceInTx(tx, { target: { kind: 'PARTY', partyId: c, subledger: 'AR' }, amount: String(10 * JT), userId: w.userId });

      // The Receive takes the 10 jt opening; the refund gives 4 jt back; another Receive takes it.
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 10 * JT });
      const refund = await refundRoute(w, 'CustomerRefund', '04-05', 4 * JT, payment.id);
      expect(refund.status, JSON.stringify(refund.body)).toBe(201);
      const other = await receive(tx, w, { day: day('04-10'), amount: 4 * JT });
      await assertArApClean(tx, [c]);

      const blocked = await cancelPayment(actor, refund.body.id);
      expect(blocked.status).toBe(400);
      expect(blocked.body.code).toBe(REFUND_OPENING_CONSUMED);
      expect((await tx.party.findUniqueOrThrow({ where: { id: c } })).openingReceivable.toNumber()).toBe(0);

      expect((await cancelPayment(actor, other.payment.id)).status).toBe(200);
      expect((await cancelPayment(actor, refund.body.id)).status).toBe(200);
      expect((await tx.party.findUniqueOrThrow({ where: { id: c } })).openingReceivable.toNumber()).toBe(0);
      expect((await cancelPayment(actor, payment.id)).status).toBe(200);
      expect((await tx.party.findUniqueOrThrow({ where: { id: c } })).openingReceivable.toNumber()).toBe(10 * JT);
      await assertArApClean(tx, [c]);
    });
  });

  it('a refund may not exceed what the source holds by a cent: the whole amount is posted', async () => {
    await inRollback(async (tx, w) => {
      const si = await salesInvoice(tx, w, { day: day('02-10'), amount: 10 * JT });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 10 * JT });
      const over = await refundRoute(w, 'CustomerRefund', '04-05', 10 * JT + 0.01, payment.id);
      expect(over.status).toBe(400);
      expect(over.body.code).toBe(REFUND_EXCEEDS_SOURCE);
      expect(await siState(tx, si.id)).toEqual({ status: 'Paid', outstanding: 0 });
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a Receive whose remainder cut the opening before PR-5.13 (no Opening* row) has no rest to refund', async () => {
    await inRollback(async (tx, w) => {
      await tx.companySettings.upsert({ where: { slug: 'default' }, update: {}, create: { slug: 'default', companyName: '' } });
      await tx.$executeRaw`UPDATE company_settings SET cutover_date = ${day('01-01')}::date WHERE slug = 'default'`;
      const c = w.customerA.id;
      await setOpeningBalanceInTx(tx, { target: { kind: 'PARTY', partyId: c, subledger: 'AR' }, amount: String(5 * JT), userId: w.userId });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 5 * JT });
      // The old shape: opening_outstanding cut, no Opening* row behind it.
      await asLegacyRows(tx, () => tx.paymentAllocation.deleteMany({ where: { paymentId: payment.id } }));
      expect((await tx.party.findUniqueOrThrow({ where: { id: c } })).openingReceivable.toNumber()).toBe(0);
      await assertArApClean(tx, [c]);
      expect((await sourceUnallocatedInTx(tx, payment.id)).toNumber()).toBe(0);

      const res = await refundRoute(w, 'CustomerRefund', '04-05', 5 * JT, payment.id);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(REFUND_EXCEEDS_SOURCE);
      expect(await glBalance(tx, c, 'AR')).toBe(0);
      await assertArApClean(tx, [c]);
    });
  });

  it('a refund from before PR-8.P2 (source row cut in place, no link): no second payout of it, and its cancel is refused', async () => {
    await inRollback(async (tx, w, actor) => {
      const si = await salesInvoice(tx, w, { day: day('02-10'), amount: 10 * JT });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 10 * JT });
      // Built as an old refund was: its 3 jt cut the source row to 7 jt in place, no row of its own, no source.
      const legacy = await refundRoute(w, 'CustomerRefund', '04-05', 3 * JT, payment.id);
      expect(legacy.status, JSON.stringify(legacy.body)).toBe(201);
      await asLegacyRows(tx, async () => {
        await tx.paymentAllocation.deleteMany({ where: { paymentId: legacy.body.id } });
        await tx.paymentAllocation.updateMany({ where: { paymentId: payment.id }, data: { allocatedAmount: 7 * JT } });
      });
      await tx.payment.update({ where: { id: legacy.body.id }, data: { sourcePaymentId: null } });
      expect(await siState(tx, si.id)).toEqual({ status: 'PartiallyPaid', outstanding: 3 * JT });
      await assertArApClean(tx, [w.customerA.id]);
      expect((await sourceUnallocatedInTx(tx, payment.id)).toNumber()).toBe(0);

      // Only the 7 jt the source still settles is refundable, and it reopens the invoice.
      const over = await refundRoute(w, 'CustomerRefund', '04-06', 7 * JT + 0.01, payment.id);
      expect(over.status).toBe(400);
      expect(over.body.code).toBe(REFUND_EXCEEDS_SOURCE);
      const again = await refundRoute(w, 'CustomerRefund', '04-06', 3 * JT, payment.id);
      expect(again.status, JSON.stringify(again.body)).toBe(201);
      expect(await siState(tx, si.id)).toEqual({ status: 'PartiallyPaid', outstanding: 6 * JT });
      await assertArApClean(tx, [w.customerA.id]);

      const blocked = await cancelPayment(actor, legacy.body.id);
      expect(blocked.status).toBe(400);
      expect(blocked.body.code).toBe(REFUND_UNSOURCED_MANUAL);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: legacy.body.id } })).status).toBe('Submitted');
      expect(await siState(tx, si.id)).toEqual({ status: 'PartiallyPaid', outstanding: 6 * JT });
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

/** Waits for every racing transaction before it reports the first failure. */
async function settleAll<T extends readonly unknown[]>(ps: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const out = await Promise.allSettled(ps);
  const failed = out.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
  return out.map((r) => (r as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/**
 * Committed fixture, year 2309: a Customer with a 5 jt invoice (1 Oct) settled by a committed 5 jt
 * Receive (5 Oct) on a cash account, and a user holding doc.cancel. Deletes its rows and restores the
 * balances of the shared accounts (AR, the revenue accounts, the cash account) at cleanup.
 */
async function committedSetup() {
  const db = prisma as unknown as Tx;
  const shared = await Promise.all((['AR', 'SALES', 'SERVICE_REVENUE'] as const).map((r) => systemAccounts.getAccount(r)));
  const balances = await prisma.account.findMany({ where: { id: { in: shared.map((a) => a.id) } }, select: { id: true, balance: true } });
  const t = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const fy = await createFiscalYear(db, { year: Y });
  const cash = await prisma.account.findFirst({ where: { accountNumber: { startsWith: '1.1.' }, isGroup: false, isActive: true } });
  if (!cash) throw new Error('No cash account (1.1.x) configured.');
  const cashBalance = cash.balance;
  const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, orderBy: { createdAt: 'asc' } });
  const customer = await prisma.party.create({ data: { name: `IT-PY5 Customer ${t}`, partyType: 'Customer', isActive: true } });
  const canceller = await createCapUser(db, ['doc.cancel']);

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
    await prisma.account.update({ where: { id: cash.id }, data: { balance: cashBalance } });
    await prisma.fiscalYear.delete({ where: { id: fy.id } });
    await prisma.user.delete({ where: { id: canceller.userId } });
    await prisma.role.delete({ where: { key: canceller.role } });
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  };

  try {
    // The database may map COGS to a group account, which the invoice submit refuses even for a
    // service line: map a leaf for this one transaction only and put the old mapping back before it commits.
    const invoice = await prisma.$transaction(async (tx) => {
      state.tx = tx as Tx;
      systemAccounts.invalidateCache();
      try {
        const before = await tx.systemAccountMapping.findMany({ where: { role: 'COGS' } });
        const leaf = await tx.account.create({
          data: { name: `IT-PY5 COGS ${t}`, accountNumber: `IT-PY5-COGS-${t}`, accountType: 'EXPENSE', rootType: 'EXPENSE' },
        });
        await tx.systemAccountMapping.deleteMany({ where: { role: 'COGS' } });
        await tx.systemAccountMapping.create({ data: { role: 'COGS', accountId: leaf.id } });
        systemAccounts.invalidateCache();
        const out = await submitSalesInvoiceInTx(tx as Tx, {
          date: day('10-01'), partyId: customer.id, items: [{ itemName: 'IT-PY5 jasa', itemType: 'service', quantity: 1, rate: 5 * JT }],
        }, user.id);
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
    const source = await prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, {
      date: day('10-05'), partyId: customer.id, paymentType: 'Receive', accountId: cash.id, amount: 5 * JT,
    }, user.id), { timeout: 30000 });
    const refundOf = (amount: number): SubmitPaymentInput => ({
      date: day('10-06'), partyId: customer.id, paymentType: 'CustomerRefund', accountId: cash.id, amount, refundSourcePaymentId: source.payment.id,
    });
    return { db, customer, user, canceller, invoice, source: source.payment, refundOf, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

/** Holds AR in a committed transaction until `release` is called. */
async function holdAr() {
  const ar = await systemAccounts.getAccount('AR');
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
  return { gate, release };
}

const outstandingOf = async (id: string) =>
  new Decimal((await prisma.salesInvoice.findUniqueOrThrow({ where: { id } })).outstanding.toString()).toNumber();

d('sourced refund lock order (committed race, PR-8.P5)', () => {
  it('a refund holding its source: the source cancel waits, then is refused for the active refund; no 40P01', async () => {
    const f = await committedSetup();
    try {
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let reachedNow!: () => void;
      const reached = new Promise<void>((r) => { reachedNow = r; });
      const refunding = prisma.$transaction(async (tx) => {
        const out = await submitPaymentInTx(tx as Tx, f.refundOf(2 * JT), f.user.id);
        reachedNow();
        await held;
        return out;
      }, { timeout: 30000 });
      await reached;
      const cancel = callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: f.source.id }, body: { reason: 'IT2309' }, ...f.canceller });
      const waited = await stillPending(cancel);
      release();
      const [refund, c] = await settleAll([refunding, cancel] as const);
      expect(waited).toBe(true);
      expect(c.status).toBe(400);
      expect(c.body.code).toBe(PAYMENT_HAS_ACTIVE_REFUND);
      expect(await outstandingOf(f.invoice.id)).toBe(2 * JT);
      await assertArApClean(f.db, [f.customer.id]);

      // Undone in order: the refund, then its source.
      const undo = await callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: refund.payment.id }, body: {}, ...f.canceller });
      expect(undo.status, JSON.stringify(undo.body)).toBe(200);
      expect((await callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: f.source.id }, body: {}, ...f.canceller })).status).toBe(200);
      expect(await outstandingOf(f.invoice.id)).toBe(5 * JT);
      await assertArApClean(f.db, [f.customer.id]);
    } finally {
      await f.cleanup();
    }
  });

  it('a source cancel queued behind AR first: the refund waits on the source and is refused once it is cancelled; no 40P01', async () => {
    const f = await committedSetup();
    try {
      const { gate, release } = await holdAr();
      const cancel = callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: f.source.id }, body: { reason: 'IT2309' }, ...f.canceller });
      const cancelWaited = await stillPending(cancel);
      const refunding = prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, f.refundOf(2 * JT), f.user.id), { timeout: 30000 })
        .then(() => 'posted', (e: unknown) => (e instanceof Error ? e.message : String(e)));
      const refundWaited = await stillPending(refunding);
      release();
      const [, c, refund] = await settleAll([gate, cancel, refunding] as const);
      expect([cancelWaited, refundWaited]).toEqual([true, true]);
      expect(c.status, JSON.stringify(c.body)).toBe(200);
      expect(refund).toBe('Pembayaran asal sudah dibatalkan.');
      expect(await outstandingOf(f.invoice.id)).toBe(5 * JT);
      await assertArApClean(f.db, [f.customer.id]);
    } finally {
      await f.cleanup();
    }
  });

  it('a refund cancel and a second refund of the same source queued behind AR both pass; no 40P01', async () => {
    const f = await committedSetup();
    try {
      const first = await prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, f.refundOf(2 * JT), f.user.id), { timeout: 30000 });
      const { gate, release } = await holdAr();
      const cancel = callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: first.payment.id }, body: { reason: 'IT2309' }, ...f.canceller });
      const cancelWaited = await stillPending(cancel);
      const refunding = prisma.$transaction((tx) => submitPaymentInTx(tx as Tx, f.refundOf(3 * JT), f.user.id), { timeout: 30000 });
      const refundWaited = await stillPending(refunding);
      release();
      const [, c] = await settleAll([gate, cancel, refunding] as const);
      expect([cancelWaited, refundWaited]).toEqual([true, true]);
      expect(c.status, JSON.stringify(c.body)).toBe(200);
      expect(await outstandingOf(f.invoice.id)).toBe(3 * JT);
      await assertArApClean(f.db, [f.customer.id]);
    } finally {
      await f.cleanup();
    }
  });
});
