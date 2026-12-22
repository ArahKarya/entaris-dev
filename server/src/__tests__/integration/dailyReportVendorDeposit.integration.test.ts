/**
 * Integration test (E5-R2, E2-R24): supplier deposit block of GET /reports/daily, per Supplier as of
 * the report day from the ledger (plan step 9 PR-9.D2, services/reports/dailyFinance.ts).
 * - remaining = the Supplier's deposit balance at the end of the day: UM 100 jt, 10 jt applied on
 *   5 Feb, 20 jt refunded on 8 Feb -> 100 jt as of 4 Feb, 70 jt as of 10 Feb;
 * - a fully refunded deposit leaves nothing to list;
 * - the summary splits the same accounts into deposited, applied and refunded; the refund is cash in
 *   on its day.
 *
 * Fixture year 2182 (unique per file, plan §5.2), business day "today" pinned to 1 March 2182. The
 * report reads every deposit account row, so the summary is compared as before/after deltas.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { assertArApClean, createPaymentFlowWorld, purchaseInvoice, vendorDeposit } from '../helpers/paymentFlowFixture';
import { assertReportsAgree } from '../helpers/reportFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { applyDepositInTx, refundDepositInTx } from '../../services/depositSettlement';
import operationalRouter from '../../routes/reports/operational';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const YEAR = 2182;
const JT = 1_000_000;
const day = (md: string) => `${YEAR}-${md}`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${day('03-01')}T05:00:00Z`));
      try {
        await fn(tx);
      } finally {
        vi.useRealTimers();
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 120_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

async function daily(date: string) {
  const r = await callRoute(operationalRouter, 'get', '/daily', { query: { date } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

const m = (n: number) => n.toFixed(2);
const delta = (after: number, before: number) => new Decimal(after).sub(before).toFixed(2);
type Summary = { totalDeposits: number; totalApplied: number; totalRefunded: number; totalRemaining: number };
const deltas = (a: Summary, b: Summary) => [
  delta(a.totalDeposits, b.totalDeposits), delta(a.totalApplied, b.totalApplied), delta(a.totalRefunded, b.totalRefunded), delta(a.totalRemaining, b.totalRemaining),
];

d('GET /reports/daily supplier deposits as of the report day', () => {
  it('per Supplier from the ledger: applications and refunds count from their own date', async () => {
    await inRollback(async (tx) => {
      const w = await createPaymentFlowWorld(tx, YEAR);
      const [feb4Before, feb10Before] = [await daily(day('02-04')), await daily(day('02-10'))];

      const partial = await vendorDeposit(tx, w, { day: day('02-01'), amount: 100 * JT });
      const refunded = await vendorDeposit(tx, w, { day: day('02-01'), amount: 5 * JT });
      await refundDepositInTx(tx, { side: 'VENDOR', depositId: refunded.payment.id, date: day('02-03'), cashAccountId: w.accounts.cash.id, amount: 5 * JT, userId: w.userId });
      const invoice = await purchaseInvoice(tx, w, { day: day('02-02'), amount: 10 * JT });
      await applyDepositInTx(tx, { side: 'VENDOR', depositId: partial.payment.id, invoiceId: invoice.id, amount: 10 * JT, date: day('02-05'), userId: w.userId });
      const refund = await refundDepositInTx(tx, { side: 'VENDOR', depositId: partial.payment.id, date: day('02-08'), cashAccountId: w.accounts.cash.id, amount: 20 * JT, userId: w.userId });

      const row = (body: any) => body.vendorDeposits.deposits.find((r: any) => r.partyId === w.supplierA.id);
      const feb4 = await daily(day('02-04'));
      expect(row(feb4)).toEqual({ partyId: w.supplierA.id, supplierName: w.supplierA.name, remaining: 100 * JT });
      expect(deltas(feb4.vendorDeposits.summary, feb4Before.vendorDeposits.summary)).toEqual([m(105 * JT), m(0), m(5 * JT), m(100 * JT)]);

      const feb10 = await daily(day('02-10'));
      expect(row(feb10)).toEqual({ partyId: w.supplierA.id, supplierName: w.supplierA.name, remaining: 70 * JT });
      expect(deltas(feb10.vendorDeposits.summary, feb10Before.vendorDeposits.summary)).toEqual([m(105 * JT), m(10 * JT), m(25 * JT), m(70 * JT)]);
      const listed = (feb10.vendorDeposits.deposits as Array<{ remaining: number }>).reduce((s, r) => s.add(r.remaining), new Decimal(0));
      expect(listed.toFixed(2)).toBe(new Decimal(feb10.vendorDeposits.summary.totalRemaining).toFixed(2));

      // The refund is cash in on 8 February, as a listed payment.
      const feb8 = await daily(day('02-08'));
      expect(feb8.finance.paymentsIn.map((p: any) => p.paymentNumber)).toContain(refund.paymentNumber);

      await assertArApClean(tx, [w.supplierA.id]);
      await assertReportsAgree(tx, { day: day('02-10'), fyStart: day('01-01'), agingParties: [w.supplierA.id] });
    });
  });
});
