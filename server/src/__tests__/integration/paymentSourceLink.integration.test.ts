/**
 * Integration test: the Payment parent link and the deposit refund payment types (PR-8.F1, plan
 * step 8 §2.6; migrations 20261201000000_payment_type_deposit_refund and
 * 20261201010000_payment_source_link). No behaviour changes yet: nothing writes the new types.
 *
 * Fixture year 2303 (unique to this file). Everything runs in a rollback transaction built by
 * __tests__/helpers/paymentFlowFixture.ts; statements Postgres must refuse run in a savepoint.
 * - The CHECK refuses a VendorDepositRefund / CustomerDepositRefund without source_payment_id and
 *   accepts one that names its deposit; other types keep an optional link.
 * - The foreign key (NO ACTION) refuses deleting a parent alone; parent and child deleted in one
 *   statement pass.
 * - POST /payments/:id/cancel refuses a deposit refund (DEPOSIT_REFUND_USE_DEPOSIT_MODULE) and
 *   leaves it Submitted.
 * - Receive / Pay / deposits through the real services keep AR, AP and deposits equal to the GL
 *   (assertArApClean).
 * - GET /reports/daily and GET /dashboard/cash-flow count every payment type: in per
 *   INFLOW_PAYMENT_TYPES (a Supplier deposit refund is in), every other type out (a Customer deposit
 *   refund is out). The daily totals are the ledger's (PR-9.D2): these rows have no journal, so the
 *   difference row (otherIn / otherOut) carries them back out.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type PaymentType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertArApClean, createPaymentFlowWorld, customerDeposit, pay, purchaseInvoice, receive, salesInvoice, vendorDeposit,
  type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import paymentsRouter from '../../routes/payments';
import operationalRouter from '../../routes/reports/operational';
import dashboardRouter from '../../routes/dashboard';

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

const Y = 2303;
const day = (md: string) => `${Y}-${md}`;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

let savepointSeq = 0;
/** Runs `fn` in a savepoint that is always rolled back; reports the error Postgres raised, if any. */
async function attempt(tx: Tx, fn: () => Promise<unknown>): Promise<{ refused: boolean; message: string }> {
  const sp = `pay_link_it_${++savepointSeq}`;
  await tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
  try {
    await fn();
    return { refused: false, message: '' };
  } catch (e) {
    return { refused: true, message: e instanceof Error ? e.message : String(e) };
  } finally {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
  }
}

/** A bare Submitted payment row (no journal): only the table's own rules are exercised. */
function paymentRow(tx: Tx, w: PaymentFlowWorld, paymentType: PaymentType, partyId: string, sourcePaymentId: string | null = null) {
  return tx.payment.create({
    data: {
      paymentNumber: `IT-PL-${tag()}`, date: new Date(`${day('03-10')}T03:00:00Z`), paymentType, partyId,
      accountId: w.accounts.cash.id, amount: 100_000, status: 'Submitted', createdBy: w.userId, fiscalYearId: w.fyId,
      sourcePaymentId,
    },
  });
}

d('payments.source_payment_id and deposit refund types (PR-8.F1)', () => {
  it('requires a deposit refund to name its deposit; other types keep the link optional', async () => {
    await inRollback(async (tx, w) => {
      const deposit = await paymentRow(tx, w, 'CustomerDeposit', w.customerA.id);
      const vdeposit = await paymentRow(tx, w, 'VendorDeposit', w.supplierA.id);

      for (const [type, partyId] of [['CustomerDepositRefund', w.customerA.id], ['VendorDepositRefund', w.supplierA.id]] as const) {
        const orphan = await attempt(tx, () => paymentRow(tx, w, type, partyId));
        expect(orphan.refused).toBe(true);
        expect(orphan.message).toContain('payments_deposit_refund_source_check');
      }

      const cref = await paymentRow(tx, w, 'CustomerDepositRefund', w.customerA.id, deposit.id);
      const vref = await paymentRow(tx, w, 'VendorDepositRefund', w.supplierA.id, vdeposit.id);
      const linked = await tx.payment.findUniqueOrThrow({ where: { id: deposit.id }, include: { derivedPayments: true } });
      expect(linked.derivedPayments.map((p) => p.id)).toEqual([cref.id]);
      expect((await tx.payment.findUniqueOrThrow({ where: { id: vref.id }, include: { sourcePayment: true } })).sourcePayment?.id).toBe(vdeposit.id);

      // A refund or a deposit without a parent stays valid (older refunds have none, decision #13).
      for (const type of ['CustomerRefund', 'VendorRefund', 'Receive', 'CustomerDeposit'] as const) {
        expect((await attempt(tx, () => paymentRow(tx, w, type, w.customerA.id))).refused).toBe(false);
      }
      const unknownParent = await attempt(tx, () => paymentRow(tx, w, 'CustomerDepositRefund', w.customerA.id, 'no-such-payment'));
      expect(unknownParent.refused).toBe(true);
    });
  });

  it('refuses deleting a parent alone and deletes parent and child together in one statement', async () => {
    await inRollback(async (tx, w) => {
      const deposit = await paymentRow(tx, w, 'CustomerDeposit', w.customerA.id);
      const refund = await paymentRow(tx, w, 'CustomerDepositRefund', w.customerA.id, deposit.id);

      const alone = await attempt(tx, () => tx.$executeRaw`DELETE FROM payments WHERE id = ${deposit.id}`);
      expect(alone.refused).toBe(true);
      expect(alone.message).toContain('payments_source_payment_id_fkey');
      expect(await tx.payment.count({ where: { id: { in: [deposit.id, refund.id] } } })).toBe(2);

      const both = await tx.$executeRaw`DELETE FROM payments WHERE id IN (${deposit.id}, ${refund.id})`;
      expect(both).toBe(2);
      expect(await tx.payment.count({ where: { id: { in: [deposit.id, refund.id] } } })).toBe(0);
    });
  });

  it('refuses cancelling a deposit refund through /payments and leaves it Submitted', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const cdep = await paymentRow(tx, w, 'CustomerDeposit', w.customerA.id);
      const vdep = await paymentRow(tx, w, 'VendorDeposit', w.supplierA.id);
      const refunds = [
        await paymentRow(tx, w, 'CustomerDepositRefund', w.customerA.id, cdep.id),
        await paymentRow(tx, w, 'VendorDepositRefund', w.supplierA.id, vdep.id),
      ];
      for (const refund of refunds) {
        const res = await callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: refund.id }, body: {}, ...actor });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('DEPOSIT_REFUND_USE_DEPOSIT_MODULE');
        const after = await tx.payment.findUniqueOrThrow({ where: { id: refund.id } });
        expect(after.status).toBe('Submitted');
        expect(after.cancelledAt).toBeNull();
      }
    });
  });

  it('counts deposit refunds and refunds in the daily report and the dashboard cash flow by direction', async () => {
    await inRollback(async (tx, w) => {
      const user = await createCapUser(tx, []);
      const when = new Date(`${day('03-20')}T03:00:00Z`);
      const row = (paymentType: PaymentType, partyId: string, amount: number, sourcePaymentId: string | null = null) =>
        tx.payment.create({
          data: {
            paymentNumber: `IT-PL-${tag()}`, date: when, paymentType, partyId, accountId: w.accounts.cash.id, amount,
            status: 'Submitted', createdBy: w.userId, fiscalYearId: w.fyId, sourcePaymentId,
          },
        });
      const cdep = await row('CustomerDeposit', w.customerA.id, 2_000_000);
      const vdep = await row('VendorDeposit', w.supplierA.id, 600_000);
      await row('Receive', w.customerA.id, 1_000_000);
      await row('Pay', w.supplierA.id, 500_000);
      await row('VendorRefund', w.supplierA.id, 300_000);
      await row('CustomerRefund', w.customerA.id, 70_000);
      const vref = await row('VendorDepositRefund', w.supplierA.id, 400_000, vdep.id);
      const cref = await row('CustomerDepositRefund', w.customerA.id, 80_000, cdep.id);

      const daily = await callRoute(operationalRouter, 'get', '/daily', { query: { date: day('03-20') }, ...user });
      expect(daily.status).toBe(200);
      const numbers = (rows: Array<{ paymentNumber: string }>) => rows.map((p) => p.paymentNumber);
      expect(numbers(daily.body.finance.paymentsIn)).toContain(vref.paymentNumber);
      expect(numbers(daily.body.finance.paymentsOut)).toContain(cref.paymentNumber);
      expect(daily.body.finance.paymentsIn).toHaveLength(4);
      expect(daily.body.finance.paymentsOut).toHaveLength(4);
      const listed = (rows: Array<{ amount: number }>) => rows.reduce((sum, p) => sum + p.amount, 0);
      expect([listed(daily.body.finance.paymentsIn), listed(daily.body.finance.paymentsOut)]).toEqual([3_700_000, 1_250_000]);
      expect(daily.body.finance.summary).toMatchObject({ totalIn: 0, totalOut: 0, netCashFlow: 0, otherIn: -3_700_000, otherOut: -1_250_000 });

      const flow = await callRoute(dashboardRouter, 'get', '/cash-flow', {
        query: { startDate: day('03-20'), endDate: day('03-20') }, ...user,
      });
      expect(flow.status).toBe(200);
      expect(flow.body.days).toEqual([{ date: day('03-20'), cashIn: 3_700_000, cashOut: 1_250_000 }]);
      expect(flow.body.net).toBe(2_450_000);
    });
  });

  it('keeps AR, AP and deposits equal to the GL for Receive, Pay and deposits (assertArApClean)', async () => {
    await inRollback(async (tx, w) => {
      const si = await salesInvoice(tx, w, { day: day('02-01'), amount: 1_500_000 });
      await salesInvoice(tx, w, { day: day('02-02'), amount: 700_000, partyId: w.customerB.id });
      const pi = await purchaseInvoice(tx, w, { day: day('02-03'), amount: 2_000_000 });
      await purchaseInvoice(tx, w, { day: day('02-04'), amount: 300_000, partyId: w.supplierB.id });

      const rec = await receive(tx, w, { day: day('02-10'), amount: 1_000_000 });
      const pp = await pay(tx, w, { day: day('02-11'), amount: 2_000_000 });
      await customerDeposit(tx, w, { day: day('02-12'), amount: 400_000, partyId: w.customerB.id });
      await vendorDeposit(tx, w, { day: day('02-13'), amount: 250_000, partyId: w.supplierB.id });

      expect(rec.payment.sourcePaymentId).toBeNull();
      expect(pp.payment.sourcePaymentId).toBeNull();
      expect(Number((await tx.salesInvoice.findUniqueOrThrow({ where: { id: si.id } })).outstanding)).toBe(500_000);
      expect((await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } })).status).toBe('Paid');

      await assertArApClean(tx, [w.customerA.id, w.customerB.id, w.supplierA.id, w.supplierB.id]);
    });
  });
});
