/**
 * Integration test: receivable adjustments, "tutup sisa kecil" (E4-R15, plan step 8 PR-8.P8).
 *
 * Fixture year 2311 (unique to this file). Everything runs in a rollback transaction built by
 * __tests__/helpers/paymentFlowFixture.ts; the business day is pinned inside the year.
 * - Acceptance E4-R15: an invoice of 100.000 paid 93.500 closes its 6.500 remainder: Paid, journal
 *   JV-ARJ DR Pembulatan / CR Piutang (Customer); a 15.000 remainder is refused above the default
 *   limit of 10.000 (and closes once the company limit is raised); cancelling the adjustment brings
 *   the outstanding back to 6.500 and voids the journal.
 * - Pay -> close -> cancel the payment -> cancel the invoice: 400 INVOICE_HAS_AR_ADJUSTMENT (else the
 *   invoice journal is voided while the adjustment's AR credit stays).
 * - A return on a closed invoice: 400 SALES_RETURN_HAS_AR_ADJUSTMENT; after the adjustment is
 *   cancelled the return goes through.
 * - The sales invoice audit (invoice-status) reports no outstanding mismatch for a closed invoice.
 * - Refusals: amount changed, date outside [invoice date, today] or before the last settlement,
 *   rounding shared with inventory variance, cancel without doc.cancel, a second cancel.
 * - Approval gate: a role without approval.bypass only queues the close (202,
 *   SalesInvoiceCloseRemainder, one Pending per invoice); the approval closes the stored outstanding
 *   as the requester, and is refused (still Pending) when a payment moved the outstanding.
 * - "Hapus data uji coba" still empties the data tables after an adjustment exists.
 * Every money scenario ends with assertArApClean.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertArApClean, createPaymentFlowWorld, receive, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { auditSalesInvoices } from '../../services/salesInvoiceAudit';
import { wipeDemoData } from '../../services/demoData/wipe';
import { decideApproval } from '../../services/approvalDecision';
import salesRouter from '../../routes/sales';
import paymentsRouter from '../../routes/payments';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2311;
const day = (md: string) => `${Y}-${md}`;
/** Business day "today" for the whole file: 30 June of the fixture year, noon WIB. */
const TODAY = day('06-30');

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

interface Actors {
  /** sales_invoice edit + approval.bypass: closes directly. */
  clerk: { userId: string; role: string };
  canceller: { userId: string; role: string };
  /** sales_invoice edit without approval.bypass: only queues the close. */
  requester: { userId: string; role: string };
}

async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld, actors: Actors) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${TODAY}T05:00:00Z`));
      try {
        const w = await createPaymentFlowWorld(tx, Y);
        // The clerk also decides the requester's close: deciding needs approvals edit + approval.decide (PR-8.C1).
        const clerk = await createCapUser(tx, ['approval.bypass', 'approval.decide'], { perms: { sales_invoice: 'edit', approvals: 'edit' } });
        const canceller = await createCapUser(tx, ['doc.cancel', 'approval.bypass'], { perms: { sales_invoice: 'edit', payment: 'edit' } });
        const requester = await createCapUser(tx, [], { perms: { sales_invoice: 'edit' } });
        await fn(tx, w, { clerk, canceller, requester });
      } finally {
        vi.useRealTimers();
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

const closeRemainder = (actor: Actors['clerk'], invoiceId: string, body: Record<string, unknown> = {}) =>
  callRoute(salesRouter, 'post', '/:id/close-remainder', { params: { id: invoiceId }, body, ...actor });

const cancelAdjustment = (actor: Actors['clerk'], invoiceId: string, adjustmentId: string) =>
  callRoute(salesRouter, 'post', '/:id/close-remainder/:adjustmentId/cancel', { params: { id: invoiceId, adjustmentId }, body: { reason: 'uji' }, ...actor });

/** An invoice of `total` on Customer A paid `paid` by one Receive. */
async function paidInvoice(tx: Tx, w: PaymentFlowWorld, total: number, paid: number) {
  const si = await salesInvoice(tx, w, { day: day('03-01'), amount: total });
  const { payment } = await receive(tx, w, { day: day('03-10'), amount: paid });
  return { si, payment };
}

const invoiceRow = (tx: Tx, id: string) =>
  tx.salesInvoice.findUniqueOrThrow({ where: { id }, select: { status: true, outstanding: true } });

d('receivable adjustments: close small remainder (PR-8.P8)', () => {
  it('acceptance E4-R15: closes 6.500 to Paid with DR rounding / CR AR, refuses 15.000, cancel reopens 6.500', async () => {
    await inRollback(async (tx, w, { clerk, canceller }) => {
      const { si } = await paidInvoice(tx, w, 100_000, 93_500);
      expect(await invoiceRow(tx, si.id)).toMatchObject({ status: 'PartiallyPaid' });

      const closed = await closeRemainder(clerk, si.id, { amount: 6_500 });
      expect(closed.status, JSON.stringify(closed.body)).toBe(201);
      expect(closed.body.invoice).toMatchObject({ outstanding: '0.00', status: 'Paid' });
      const row = await invoiceRow(tx, si.id);
      expect(row.status).toBe('Paid');
      expect(row.outstanding.toString()).toBe('0');

      const adjustment = await tx.arAdjustment.findUniqueOrThrow({ where: { id: closed.body.adjustment.id }, include: { journalEntry: { include: { items: true } } } });
      expect(adjustment).toMatchObject({ kind: 'SmallBalance', status: 'Submitted', salesInvoiceId: si.id, partyId: w.customerA.id, accountId: w.accounts.rounding.id });
      expect(adjustment.adjustmentNumber).toMatch(new RegExp(`^ARJ-${Y}06-\\d{4}$`));
      expect(adjustment.amount.toString()).toBe('6500');
      expect(adjustment.journalEntry).toMatchObject({ entryNumber: `JV-${adjustment.adjustmentNumber}`, sourceType: 'SYSTEM_DOC', sourceKey: `AR_ADJUSTMENT:${adjustment.id}`, status: 'Submitted' });
      const ar = await systemAccounts.getAccount('AR');
      const lines = adjustment.journalEntry.items.map((i) => ({ accountId: i.accountId, partyId: i.partyId, debit: i.debit.toString(), credit: i.credit.toString() }));
      expect(lines).toEqual(expect.arrayContaining([
        { accountId: w.accounts.rounding.id, partyId: null, debit: '6500', credit: '0' },
        { accountId: ar.id, partyId: w.customerA.id, debit: '0', credit: '6500' },
      ]));
      expect(lines).toHaveLength(2);
      await assertArApClean(tx, [w.customerA.id]);

      // 15.000 open on another invoice: above the default limit of 10.000.
      const big = await salesInvoice(tx, w, { day: day('04-01'), amount: 100_000, partyId: w.customerB.id });
      await receive(tx, w, { day: day('04-10'), amount: 85_000, partyId: w.customerB.id });
      await tx.companySettings.updateMany({ data: { smallBalanceLimit: 10_000 } });
      const refused = await closeRemainder(clerk, big.id);
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('AR_ADJUSTMENT_ABOVE_LIMIT');
      expect((await invoiceRow(tx, big.id)).outstanding.toString()).toBe('15000');

      // The cancel needs doc.cancel, then reopens the remainder and voids the journal.
      expect((await cancelAdjustment(clerk, si.id, adjustment.id)).status).toBe(403);
      const cancelled = await cancelAdjustment(canceller, si.id, adjustment.id);
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(cancelled.body.invoice).toMatchObject({ outstanding: '6500.00', status: 'PartiallyPaid' });
      expect((await invoiceRow(tx, si.id)).outstanding.toString()).toBe('6500');
      expect(await tx.arAdjustment.findUniqueOrThrow({ where: { id: adjustment.id } })).toMatchObject({ status: 'Cancelled', cancelledById: canceller.userId, cancelReason: 'uji' });
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: adjustment.journalEntryId } })).toMatchObject({ status: 'Cancelled' });
      const again = await cancelAdjustment(canceller, si.id, adjustment.id);
      expect(again.status).toBe(400);
      expect(again.body.code).toBe('STALE_STATUS');
      await assertArApClean(tx, [w.customerA.id, w.customerB.id]);
    });
  });

  it('takes the company limit: 15.000 closes once the limit is 20.000', async () => {
    await inRollback(async (tx, w, { clerk }) => {
      const { si } = await paidInvoice(tx, w, 100_000, 85_000);
      const settings = await tx.companySettings.findUnique({ where: { slug: 'default' } });
      if (settings) await tx.companySettings.update({ where: { slug: 'default' }, data: { smallBalanceLimit: 20_000 } });
      else await tx.companySettings.create({ data: { slug: 'default', companyName: 'IT-8.P8', smallBalanceLimit: 20_000 } });
      const closed = await closeRemainder(clerk, si.id);
      expect(closed.status, JSON.stringify(closed.body)).toBe(201);
      expect(closed.body.adjustment.amount.toString()).toBe('15000');
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('pay -> close -> cancel the payment -> cancel the invoice: 400 INVOICE_HAS_AR_ADJUSTMENT', async () => {
    await inRollback(async (tx, w, { clerk, canceller }) => {
      const { si, payment } = await paidInvoice(tx, w, 100_000, 93_500);
      expect((await closeRemainder(clerk, si.id)).status).toBe(201);
      const payCancel = await callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id: payment.id }, body: {}, ...canceller });
      expect(payCancel.status, JSON.stringify(payCancel.body)).toBe(200);
      expect((await invoiceRow(tx, si.id)).outstanding.toString()).toBe('93500');

      const refused = await callRoute(salesRouter, 'post', '/:id/cancel', { params: { id: si.id }, body: {}, ...canceller });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('INVOICE_HAS_AR_ADJUSTMENT');
      expect(await invoiceRow(tx, si.id)).toMatchObject({ status: 'PartiallyPaid' });
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a return on a closed invoice is refused; after the adjustment is cancelled it goes through', async () => {
    await inRollback(async (tx, w, { clerk, canceller }) => {
      const { si } = await paidInvoice(tx, w, 100_000, 93_500);
      const closed = await closeRemainder(clerk, si.id);
      expect(closed.status).toBe(201);
      const line = await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: si.id } });
      const returnBody = { salesInvoiceId: si.id, date: day('06-15'), items: [{ salesInvoiceItemId: line.id, quantity: 1, restock: false }] };

      await expect(submitSalesReturnInTx(tx, returnBody, w.userId)).rejects.toMatchObject({ code: 'SALES_RETURN_HAS_AR_ADJUSTMENT' });
      expect(await tx.salesReturn.count({ where: { salesInvoiceId: si.id } })).toBe(0);

      expect((await cancelAdjustment(canceller, si.id, closed.body.adjustment.id)).status).toBe(200);
      const ret = await submitSalesReturnInTx(tx, returnBody, w.userId);
      expect(ret).toBeTruthy();
      expect(await tx.salesReturn.count({ where: { salesInvoiceId: si.id, status: { not: 'Cancelled' } } })).toBe(1);
      expect((await invoiceRow(tx, si.id)).outstanding.toString()).toBe('0');
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('the sales invoice audit reports no outstanding mismatch for a closed invoice', async () => {
    await inRollback(async (tx, w, { clerk }) => {
      const { si } = await paidInvoice(tx, w, 100_000, 93_500);
      expect((await closeRemainder(clerk, si.id)).status).toBe(201);
      expect(await auditSalesInvoices(tx, { invoiceIds: [si.id] })).toEqual([]);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('refuses a changed amount, a date outside the invoice date and today, nothing open, and a shared rounding account', async () => {
    await inRollback(async (tx, w, { clerk }) => {
      const { si } = await paidInvoice(tx, w, 100_000, 93_500);
      const expectCode = async (body: Record<string, unknown>, code: string, id = si.id) => {
        const r = await closeRemainder(clerk, id, body);
        expect(r.status, JSON.stringify(r.body)).toBe(400);
        expect(r.body.code).toBe(code);
      };
      await expectCode({ amount: 5_000 }, 'AR_ADJUSTMENT_AMOUNT_CHANGED');
      await expectCode({ date: day('02-28') }, 'AR_ADJUSTMENT_DATE_RANGE');
      await expectCode({ date: day('07-01') }, 'AR_ADJUSTMENT_DATE_RANGE');
      // After the invoice (03-01) but before the payment (03-10) that left the remainder.
      await expectCode({ date: day('03-05') }, 'AR_ADJUSTMENT_DATE_RANGE');

      await tx.systemAccountMapping.deleteMany({ where: { role: 'INVENTORY_VARIANCE' } });
      await tx.systemAccountMapping.create({ data: { role: 'INVENTORY_VARIANCE', accountId: w.accounts.rounding.id } });
      systemAccounts.invalidateCache();
      await expectCode({}, 'AR_ADJUSTMENT_ROUNDING_SHARED');
      expect(await tx.arAdjustment.count({ where: { salesInvoiceId: si.id } })).toBe(0);

      const settled = await salesInvoice(tx, w, { day: day('03-02'), amount: 50_000, partyId: w.customerB.id });
      await receive(tx, w, { day: day('03-12'), amount: 50_000, partyId: w.customerB.id });
      await expectCode({}, 'AR_ADJUSTMENT_NOTHING_OPEN', settled.id);
      await assertArApClean(tx, [w.customerA.id, w.customerB.id]);
    });
  });

  it('dates the close no earlier than the last settlement: the payment day closes, the day before is refused', async () => {
    await inRollback(async (tx, w, { clerk }) => {
      const { si } = await paidInvoice(tx, w, 106_500, 100_000);
      const before = await closeRemainder(clerk, si.id, { date: day('03-09') });
      expect(before.status).toBe(400);
      expect(before.body.code).toBe('AR_ADJUSTMENT_DATE_RANGE');
      expect(await tx.arAdjustment.count({ where: { salesInvoiceId: si.id } })).toBe(0);

      const closed = await closeRemainder(clerk, si.id, { date: day('03-10') });
      expect(closed.status, JSON.stringify(closed.body)).toBe(201);
      const adjustment = await tx.arAdjustment.findUniqueOrThrow({ where: { id: closed.body.adjustment.id } });
      expect(adjustment.date.toISOString().slice(0, 10)).toBe(day('03-10'));
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a role without approval.bypass queues the close; the approval closes it as the requester', async () => {
    await inRollback(async (tx, w, { clerk, requester }) => {
      const { si } = await paidInvoice(tx, w, 100_000, 93_500);
      const queued = await closeRemainder(requester, si.id, { reason: 'selisih transfer' });
      expect(queued.status, JSON.stringify(queued.body)).toBe(202);
      expect(queued.body.pendingApproval).toBe(true);
      expect(await tx.arAdjustment.count({ where: { salesInvoiceId: si.id } })).toBe(0);
      expect(await invoiceRow(tx, si.id)).toMatchObject({ status: 'PartiallyPaid' });
      const request = await tx.approvalRequest.findFirstOrThrow({
        where: { documentType: 'SalesInvoiceCloseRemainder', documentId: si.id, status: 'Pending' },
      });
      expect(request).toMatchObject({ requestedBy: requester.userId, documentNumber: si.invoiceNumber });
      expect(Number(request.amount)).toBe(6_500);
      expect(request.payload).toMatchObject({ amount: '6500.00', reason: 'selisih transfer' });

      // One Pending request per invoice; a request bound to fail never enters the queue.
      expect((await closeRemainder(requester, si.id)).status).toBe(409);
      const refused = await closeRemainder(requester, si.id, { date: day('03-05') });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('AR_ADJUSTMENT_DATE_RANGE');

      const decided = await decideApproval({ requestId: request.id, action: 'approve', actorUserId: clerk.userId });
      expect(decided, JSON.stringify(decided)).toMatchObject({ ok: true, status: 'Approved', docNumber: si.invoiceNumber });
      const adjustment = await tx.arAdjustment.findFirstOrThrow({ where: { salesInvoiceId: si.id } });
      expect(adjustment).toMatchObject({ status: 'Submitted', createdBy: requester.userId, reason: 'selisih transfer' });
      expect(adjustment.amount.toString()).toBe('6500');
      expect(await invoiceRow(tx, si.id)).toMatchObject({ status: 'Paid' });
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('the approval is refused while a payment moved the outstanding; the request stays Pending', async () => {
    await inRollback(async (tx, w, { clerk, requester }) => {
      const { si } = await paidInvoice(tx, w, 100_000, 93_500);
      expect((await closeRemainder(requester, si.id)).status).toBe(202);
      const request = await tx.approvalRequest.findFirstOrThrow({ where: { documentType: 'SalesInvoiceCloseRemainder', documentId: si.id } });
      await receive(tx, w, { day: day('03-20'), amount: 1_000 });
      expect((await invoiceRow(tx, si.id)).outstanding.toString()).toBe('5500');

      const decided = await decideApproval({ requestId: request.id, action: 'approve', actorUserId: clerk.userId });
      expect(decided).toMatchObject({ ok: false, code: 'AR_ADJUSTMENT_AMOUNT_CHANGED' });
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).status).toBe('Pending');
      expect(await tx.arAdjustment.count({ where: { salesInvoiceId: si.id } })).toBe(0);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('"Hapus data uji coba" still empties the data tables after an adjustment exists', async () => {
    await inRollback(async (tx, w, { clerk }) => {
      const { si } = await paidInvoice(tx, w, 100_000, 93_500);
      expect((await closeRemainder(clerk, si.id)).status).toBe(201);
      await assertArApClean(tx, [w.customerA.id]);

      // In the app the posting committed long before the wipe; in this one rollback transaction its
      // deferred ledger checks are still pending, and TRUNCATE refuses a table with pending events.
      await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
      // Known separate defect: crm_activities (kept) has a foreign key to inquiries (a data table),
      // so the wipe's TRUNCATE without CASCADE is refused on any database with the CRM loose SQL.
      // Dropped inside this rollback only, so the wipe itself runs here.
      await tx.$executeRawUnsafe('ALTER TABLE crm_activities DROP CONSTRAINT IF EXISTS crm_activities_inquiry_id_fkey');
      const result = await wipeDemoData();
      expect(result.dataTables).toBeGreaterThan(0);
      expect(await tx.arAdjustment.count()).toBe(0);
      expect(await tx.salesInvoice.count()).toBe(0);
    });
  });
});
