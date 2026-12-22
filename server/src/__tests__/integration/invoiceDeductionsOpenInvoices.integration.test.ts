/**
 * Integration test: proportional payment deductions and the open-invoice list (E4-R13, PR-8.P6,
 * plan step 8 §4 PR-8.P6; S-27, S-34).
 *
 * Fixture year 2310 (unique to this file). Everything runs in a rollback transaction built by
 * __tests__/helpers/paymentFlowFixture.ts.
 * - Acceptance E4-R13: a 100 jt Receive with a 1 jt commission split settles 60 jt + 40 jt; the sales
 *   invoice list shows deductions of 600 rb and 400 rb, not 1 jt on both. The invoice detail marks the
 *   cash split isCash and the commission not.
 * - Cash is the CASH role, not the 1.1 number: a split to an account mapped to CASH outside 1.1 is no
 *   deduction.
 * - A partial refund scales the deduction by what the payment still settles there.
 * - Acceptance E4-R13: a Customer with 60 open invoices gets all 60 from GET /parties/:id/open-invoices,
 *   the 55th included, oldest first; paid and cancelled invoices and other parties' are left out;
 *   side=purchase lists a Supplier's purchase invoices.
 * - The route gates itself: side is validated, an unknown party is 404, a role without invoice or
 *   payment view is refused, payment view alone passes.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertArApClean, createPaymentFlowWorld, pay, purchaseInvoice, receive, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { cancelTrail } from '../../utils/cancelClaim';
import salesRouter from '../../routes/sales';
import partiesRouter from '../../routes/parties';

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
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const Y = 2310;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
/** The n-th day of the fixture year (0 = 1 Jan) as YYYY-MM-DD. */
const nthDay = (n: number) => new Date(Date.UTC(Y, 0, 1 + n)).toISOString().slice(0, 10);

const receiveWithSplits = (tx: Tx, w: PaymentFlowWorld, md: string, amount: number, splits: Array<{ accountId: string; amount: number }>) =>
  submitPaymentInTx(tx, {
    date: day(md), partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount, splits,
  }, w.userId);

const deductions = async (actor: { userId: string; role: string }, w: PaymentFlowWorld) => {
  const list = await callRoute(salesRouter, 'get', '/', { query: { partyId: w.customerA.id }, ...actor });
  expect(list.status, JSON.stringify(list.body)).toBe(200);
  return Object.fromEntries(list.body.data.map((i: { id: string; deductionTotal: number }) => [i.id, i.deductionTotal]));
};

const openInvoices = (actor: { userId: string; role: string }, partyId: string, side: string) =>
  callRoute(partiesRouter, 'get', '/:id/open-invoices', { params: { id: partyId }, query: { side }, ...actor });

d('invoice deductions and open invoices (PR-8.P6)', () => {
  it('acceptance E4-R13: 100 jt with a 1 jt commission over 60/40 jt shows 600 rb and 400 rb; the detail flags cash by role', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, [], { perms: { sales_invoice: 'view' } });
      const a = await salesInvoice(tx, w, { day: day('03-01'), amount: 60 * JT });
      const b = await salesInvoice(tx, w, { day: day('03-02'), amount: 40 * JT });
      await receiveWithSplits(tx, w, '03-10', 100 * JT, [
        { accountId: w.accounts.cash.id, amount: 99 * JT },
        { accountId: w.accounts.rounding.id, amount: 1 * JT },
      ]);

      const byId = await deductions(actor, w);
      expect(byId[a.id]).toBe(600_000);
      expect(byId[b.id]).toBe(400_000);

      const detail = await callRoute(salesRouter, 'get', '/:id', { params: { id: a.id }, ...actor });
      expect(detail.status).toBe(200);
      const [alloc] = detail.body.paymentAllocations;
      expect(alloc.payment.account.isCash).toBe(true);
      expect(alloc.payment.splits.map((s: { amount: string; account: { isCash: boolean } }) => [Number(s.amount), s.account.isCash]))
        .toEqual(expect.arrayContaining([[99 * JT, true], [1 * JT, false]]));
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('cash is the CASH role: a split to an account mapped to CASH outside 1.1 is no deduction', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, [], { perms: { sales_invoice: 'view' } });
      const otherCash = await tx.account.create({
        data: { name: 'IT-PY CASH9', accountNumber: `IT-PY-CASH9-${Date.now()}`, accountType: 'ASSET', rootType: 'ASSET' },
      });
      await tx.systemAccountMapping.create({ data: { role: 'CASH', accountId: otherCash.id } });
      systemAccounts.invalidateCache();
      const si = await salesInvoice(tx, w, { day: day('04-01'), amount: 10 * JT });
      await receiveWithSplits(tx, w, '04-05', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 6 * JT },
        { accountId: otherCash.id, amount: 3.5 * JT },
        { accountId: w.accounts.rounding.id, amount: 0.5 * JT },
      ]);
      expect((await deductions(actor, w))[si.id]).toBe(0.5 * JT);

      const detail = await callRoute(salesRouter, 'get', '/:id', { params: { id: si.id }, ...actor });
      const flags = Object.fromEntries(detail.body.paymentAllocations[0].payment.splits
        .map((s: { account: { id: string; isCash: boolean } }) => [s.account.id, s.account.isCash]));
      expect(flags).toEqual({ [w.accounts.cash.id]: true, [otherCash.id]: true, [w.accounts.rounding.id]: false });
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a partial refund scales the deduction by what the payment still settles; a third invoice paid in cash has none', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, [], { perms: { sales_invoice: 'view' } });
      const si = await salesInvoice(tx, w, { day: day('05-01'), amount: 10 * JT });
      const plain = await salesInvoice(tx, w, { day: day('05-02'), amount: 2 * JT });
      const { payment } = await receiveWithSplits(tx, w, '05-10', 10 * JT, [
        { accountId: w.accounts.cash.id, amount: 9 * JT },
        { accountId: w.accounts.rounding.id, amount: 1 * JT },
      ]);
      await receive(tx, w, { day: day('05-11'), amount: 2 * JT });
      expect(await deductions(actor, w)).toMatchObject({ [si.id]: 1 * JT, [plain.id]: 0 });

      await submitPaymentInTx(tx, {
        date: day('05-15'), partyId: w.customerA.id, paymentType: 'CustomerRefund', accountId: w.accounts.cash.id,
        amount: 4 * JT, refundSourcePaymentId: payment.id,
      }, w.userId);
      expect((await deductions(actor, w))[si.id]).toBe(0.6 * JT);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('acceptance E4-R13: 60 open invoices all come back, the 55th included, oldest first', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, [], { perms: { sales_invoice: 'view' } });
      const created = [];
      for (let i = 0; i < 62; i++) created.push(await salesInvoice(tx, w, { day: nthDay(i), amount: (i + 1) * 1000 }));
      // The first is paid in full and the last cancelled: 60 stay open. Another Customer's invoice stays out.
      await receive(tx, w, { day: nthDay(70), amount: 1000 });
      await cancelSalesInvoiceInTx(tx, created[61].id, cancelTrail(w.userId, 'IT2310'));
      await salesInvoice(tx, w, { day: nthDay(3), amount: 5000, partyId: w.customerB.id });

      const res = await openInvoices(actor, w.customerA.id, 'sales');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.total).toBe(60);
      expect(res.body.data.map((i: { id: string }) => i.id)).toEqual(created.slice(1, 61).map((i) => i.id));
      const fiftyFifth = res.body.data[54];
      expect(fiftyFifth).toMatchObject({ id: created[55].id, invoiceNumber: created[55].invoiceNumber, status: 'Submitted' });
      expect(Number(fiftyFifth.outstanding)).toBe(56_000);
      expect(Number(fiftyFifth.grandTotal)).toBe(56_000);
      await assertArApClean(tx, [w.customerA.id, w.customerB.id]);
    });
  });

  it('side=purchase lists the Supplier open purchase invoices; a part-paid one shows its outstanding', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, [], { perms: { purchase_invoice: 'view' } });
      const p1 = await purchaseInvoice(tx, w, { day: day('06-01'), amount: 5 * JT });
      const p2 = await purchaseInvoice(tx, w, { day: day('06-02'), amount: 3 * JT });
      await pay(tx, w, { day: day('06-05'), amount: 6 * JT });
      const res = await openInvoices(actor, w.supplierA.id, 'purchase');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data.map((i: { id: string; outstanding: string; status: string }) => [i.id, Number(i.outstanding), i.status]))
        .toEqual([[p2.id, 2 * JT, 'PartiallyPaid']]);
      expect(p1.id).not.toBe(p2.id);
      expect((await openInvoices(actor, w.supplierA.id, 'sales')).status).toBe(403);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('the route gates itself: bad side 400, unknown party 404, no invoice or payment view 403, payment view alone 200', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: day('07-01'), amount: 1 * JT });
      const salesViewer = await createCapUser(tx, [], { perms: { sales_invoice: 'view' } });
      const paymentViewer = await createCapUser(tx, [], { perms: { payment: 'view' } });
      const nobody = await createCapUser(tx, [], { perms: { quotation: 'view' } });

      const bad = await openInvoices(salesViewer, w.customerA.id, 'both');
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe('OPEN_INVOICES_SIDE');
      expect((await openInvoices(salesViewer, '00000000-0000-0000-0000-000000000000', 'sales')).status).toBe(404);
      expect((await openInvoices(nobody, w.customerA.id, 'sales')).status).toBe(403);
      expect((await openInvoices(nobody, w.supplierA.id, 'purchase')).status).toBe(403);
      const viaPayment = await openInvoices(paymentViewer, w.customerA.id, 'sales');
      expect(viaPayment.status).toBe(200);
      expect(viaPayment.body.total).toBe(1);
      expect((await openInvoices(paymentViewer, w.supplierA.id, 'purchase')).status).toBe(200);
    });
  });
});
