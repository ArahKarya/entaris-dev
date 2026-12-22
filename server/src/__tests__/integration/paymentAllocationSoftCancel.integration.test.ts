/**
 * Integration test: payment allocations keep their history (E7-R14 allocation part, PR-8.P2, plan
 * step 8 §2.6/§2.7; migration 20261201100000_payment_allocation_soft_cancel).
 *
 * Fixture year 2306 (unique to this file). Everything runs in a rollback transaction built by
 * __tests__/helpers/paymentFlowFixture.ts; statements Postgres must refuse run in a savepoint.
 * - Cancelling a 25 jt Receive that settled two invoices keeps both rows, marked is_cancelled with
 *   who and when; the outstanding goes back; the invoices (and a purchase invoice whose Pay was
 *   cancelled) can then be cancelled.
 * - The trigger refuses UPDATE of allocated_amount, DELETE and un-cancelling; with
 *   entaris.audit_purge set (data reset, dummy delete, test cleanup) DELETE passes.
 * - A refund against its source reopens the invoice as before, but as a negative row of the refund
 *   dated the refund's date; the source row stays whole and the refund names it in source_payment_id.
 *   The limit counts earlier refunds; cancelling the source reverses the net only.
 * - A refund that leaves one cent settled still blocks the invoice cancel (the payment cancel would
 *   push that cent back onto a cancelled invoice); the invoice detail lists each payment's net.
 * - A refund that gives the opening back: the party opening audit stays match with the net consumed,
 *   and a party type change no longer sees the undirected opening as used by a payment.
 * - A refund may not be dated before its source payment (REFUND_BEFORE_SOURCE).
 * - A Receive with a commission split: the payment detail and the sales invoice list's deductionTotal
 *   follow its net settlement, as the invoice detail does (the deduction by the share still settled,
 *   PR-8.P6); a full refund drops it from both.
 * - The allocation_date backfill keeps UTC midnight on its day, reads any other time at
 *   entaris.app_utc_offset (a 21:00 WIB payment stays on its day) and, with no zone set, refuses a
 *   whole hour that could be another zone's midnight.
 * - The required-trigger health check turns red when an allocation trigger is dropped.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { BusinessError } from '../../utils/errors';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertArApClean, createPaymentFlowWorld, pay, purchaseInvoice, receive, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import { invalidatePermissionCache } from '../../services/permissionService';
import { mappedAccount, systemAccounts } from '../../services/systemAccounts';
import { REFUND_BEFORE_SOURCE, submitPaymentInTx } from '../../services/paymentSubmit';
import { cancelPurchaseInvoiceInTx, cancelSalesInvoiceInTx } from '../../services/invoiceCancellation';
import { setOpeningBalanceInTx } from '../../services/ledger/openingBalance';
import { planPartyOpeningAudit } from '../../services/ledger/partyOpeningAudit';
import { partyTypeChangeProblems } from '../../services/ledger/partySides';
import { checkRequiredTriggers } from '../../routes/health/schemaGuards';
import { updateAccountBalance } from '../../utils/accountBalance';
import paymentsRouter from '../../routes/payments';
import salesRouter from '../../routes/sales';
import purchaseRouter from '../../routes/purchase';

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

const Y = 2306;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const dateOnly = (md: string) => new Date(`${day(md)}T00:00:00.000Z`);

let savepointSeq = 0;
/** Runs `fn` in a savepoint that is always rolled back; reports the error Postgres raised, if any. */
async function attempt(tx: Tx, fn: () => Promise<unknown>): Promise<{ refused: boolean; message: string }> {
  const sp = `pay_alloc_it_${++savepointSeq}`;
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

const rowsOf = (tx: Tx, where: { paymentId?: string; invoiceId?: string }) =>
  tx.paymentAllocation.findMany({ where, orderBy: [{ allocationDate: 'asc' }, { allocatedAmount: 'desc' }] });

const outstandingSI = async (tx: Tx, id: string) => {
  const si = await tx.salesInvoice.findUniqueOrThrow({ where: { id } });
  return { status: si.status, outstanding: si.outstanding.toNumber() };
};

const cancelPayment = (actor: { userId: string; role: string }, id: string) =>
  callRoute(paymentsRouter, 'post', '/:id/cancel', { params: { id }, body: { reason: 'IT2306' }, ...actor });

const refund = (tx: Tx, w: PaymentFlowWorld, type: 'CustomerRefund' | 'VendorRefund', md: string, amount: number, sourceId: string, partyId?: string) =>
  submitPaymentInTx(tx, {
    date: day(md), partyId: partyId ?? (type === 'CustomerRefund' ? w.customerA.id : w.supplierA.id), paymentType: type,
    accountId: w.accounts.cash.id, amount, refundSourcePaymentId: sourceId,
  }, w.userId);

d('payment allocation soft cancel (PR-8.P2)', () => {
  it('cancelling a 25 jt Receive over two invoices keeps both rows marked; the outstanding returns and the invoices can be cancelled', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const a = await salesInvoice(tx, w, { day: day('02-10'), amount: 10 * JT });
      const b = await salesInvoice(tx, w, { day: day('02-11'), amount: 15 * JT });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 25 * JT });
      expect(await outstandingSI(tx, a.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await outstandingSI(tx, b.id)).toEqual({ status: 'Paid', outstanding: 0 });
      const before = await rowsOf(tx, { paymentId: payment.id });
      expect(before.map((r) => [r.invoiceId, r.allocatedAmount.toNumber(), r.allocationDate.toISOString().slice(0, 10), r.isCancelled]))
        .toEqual([[b.id, 15 * JT, day('03-01'), false], [a.id, 10 * JT, day('03-01'), false]]);

      const res = await cancelPayment(actor, payment.id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const after = await rowsOf(tx, { paymentId: payment.id });
      expect(after).toHaveLength(2);
      for (const row of after) {
        expect(row).toMatchObject({ isCancelled: true, cancelledById: actor.userId });
        expect(row.cancelledAt).toBeInstanceOf(Date);
      }
      expect(after.map((r) => r.allocatedAmount.toNumber()).sort()).toEqual([10 * JT, 15 * JT]);
      expect(await outstandingSI(tx, a.id)).toEqual({ status: 'Submitted', outstanding: 10 * JT });
      expect(await outstandingSI(tx, b.id)).toEqual({ status: 'Submitted', outstanding: 15 * JT });

      // The detail of the cancelled payment lists no active allocation, as before.
      const detail = await callRoute(paymentsRouter, 'get', '/:id', { params: { id: payment.id }, ...actor });
      expect(detail.body.allocations).toEqual([]);
      await assertArApClean(tx, [w.customerA.id]);

      // invoiceCancellation.ts no longer sees the marked rows as a settlement.
      await expect(cancelSalesInvoiceInTx(tx, a.id)).resolves.toMatchObject({ status: 'Cancelled' });
      await expect(cancelSalesInvoiceInTx(tx, b.id)).resolves.toMatchObject({ status: 'Cancelled' });
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a purchase invoice whose Pay was cancelled can be cancelled', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const pi = await purchaseInvoice(tx, w, { day: day('02-10'), amount: 6 * JT });
      const { payment } = await pay(tx, w, { day: day('03-01'), amount: 6 * JT });
      // Still settled: refused. In a savepoint: the cancel claims the row before its checks, and the
      // caller rolls back (the Pay cancel below refuses to move a Cancelled invoice).
      const blocked = await attempt(tx, () => cancelPurchaseInvoiceInTx(tx, pi.id));
      expect(blocked.message).toMatch(/pembayaran teralokasi|lunas/);
      expect((await cancelPayment(actor, payment.id)).status).toBe(200);
      expect((await rowsOf(tx, { paymentId: payment.id })).map((r) => r.isCancelled)).toEqual([true]);
      await expect(cancelPurchaseInvoiceInTx(tx, pi.id)).resolves.toMatchObject({ status: 'Cancelled' });
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('the trigger refuses changing or deleting a row and un-cancelling; entaris.audit_purge lets the reset delete', async () => {
    await inRollback(async (tx, w) => {
      await salesInvoice(tx, w, { day: day('02-10'), amount: 5 * JT });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 5 * JT });
      const [row] = await rowsOf(tx, { paymentId: payment.id });
      const id = row!.id;

      for (const sql of [
        `UPDATE payment_allocations SET allocated_amount = 1 WHERE id = '${id}'`,
        `UPDATE payment_allocations SET allocation_date = DATE '${day('03-02')}' WHERE id = '${id}'`,
        `UPDATE payment_allocations SET invoice_id = 'other' WHERE id = '${id}'`,
        `DELETE FROM payment_allocations WHERE id = '${id}'`,
        `DELETE FROM payments WHERE id = '${payment.id}'`,
      ]) {
        const r = await attempt(tx, () => tx.$executeRawUnsafe(sql));
        expect(r.refused, sql).toBe(true);
        expect(r.message, sql).toContain('payment_allocations is append-only');
      }

      // The cancel mark goes false -> true once, and never back.
      await tx.$executeRawUnsafe(`UPDATE payment_allocations SET is_cancelled = true, cancelled_at = now() WHERE id = '${id}'`);
      const back = await attempt(tx, () => tx.$executeRawUnsafe(`UPDATE payment_allocations SET is_cancelled = false WHERE id = '${id}'`));
      expect(back.refused).toBe(true);
      const restamp = await attempt(tx, () => tx.$executeRawUnsafe(`UPDATE payment_allocations SET cancelled_by_id = 'x' WHERE id = '${id}'`));
      expect(restamp.refused).toBe(true);

      // The data reset / dummy delete / test cleanup exception, transaction-local.
      const purged = await attempt(tx, async () => {
        await tx.$executeRawUnsafe(`SELECT set_config('entaris.audit_purge', 'on', true)`);
        expect(await tx.$executeRawUnsafe(`DELETE FROM payment_allocations WHERE id = '${id}'`)).toBe(1);
      });
      expect(purged).toEqual({ refused: false, message: '' });
    });
  });

  it('a refund reopens the invoice as before with a negative row of its own, dated the refund; the source row stays whole', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const si = await salesInvoice(tx, w, { day: day('02-10'), amount: 10 * JT });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 10 * JT });
      const first = await refund(tx, w, 'CustomerRefund', '04-05', 3 * JT, payment.id);

      expect(await outstandingSI(tx, si.id)).toEqual({ status: 'PartiallyPaid', outstanding: 3 * JT });
      expect((await tx.payment.findUniqueOrThrow({ where: { id: first.payment.id } })).sourcePaymentId).toBe(payment.id);
      const rows = await rowsOf(tx, { invoiceId: si.id });
      expect(rows.map((r) => [r.paymentId, r.allocatedAmount.toNumber(), r.allocationDate, r.isCancelled])).toEqual([
        [payment.id, 10 * JT, dateOnly('03-01'), false],
        [first.payment.id, -3 * JT, dateOnly('04-05'), false],
      ]);

      // The limit is what the source still settles after earlier refunds: 7 jt.
      const over = await attempt(tx, () => refund(tx, w, 'CustomerRefund', '04-06', 8 * JT, payment.id));
      expect(over.refused).toBe(true);
      expect(over.message).toMatch(/melebihi/);
      const second = await refund(tx, w, 'CustomerRefund', '04-06', 2 * JT, payment.id);
      expect(await outstandingSI(tx, si.id)).toEqual({ status: 'PartiallyPaid', outstanding: 5 * JT });

      // The source cancel waits for its refunds (PR-8.P5); each refund cancel marks its own row and
      // settles the invoice again, then the source cancel reverses the rest and marks its row.
      expect((await cancelPayment(actor, payment.id)).body.code).toBe('PAYMENT_HAS_ACTIVE_REFUND');
      for (const r of [second, first]) expect((await cancelPayment(actor, r.payment.id)).status).toBe(200);
      expect((await cancelPayment(actor, payment.id)).status).toBe(200);
      expect(await outstandingSI(tx, si.id)).toEqual({ status: 'Submitted', outstanding: 10 * JT });
      expect((await rowsOf(tx, { invoiceId: si.id })).map((r) => r.isCancelled)).toEqual([true, true, true]);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a Supplier refund reopens the purchase invoice with a negative row; AP stays clean', async () => {
    await inRollback(async (tx, w) => {
      const pi = await purchaseInvoice(tx, w, { day: day('02-10'), amount: 10 * JT });
      const { payment } = await pay(tx, w, { day: day('03-01'), amount: 10 * JT });
      const r = await refund(tx, w, 'VendorRefund', '04-05', 4 * JT, payment.id);
      const after = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([after.status, after.outstanding.toNumber()]).toEqual(['PartiallyPaid', 4 * JT]);
      expect((await rowsOf(tx, { invoiceId: pi.id })).map((x) => [x.paymentId, x.allocatedAmount.toNumber(), x.allocationDate])).toEqual([
        [payment.id, 10 * JT, dateOnly('03-01')],
        [r.payment.id, -4 * JT, dateOnly('04-05')],
      ]);
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a 99.99 refund on a 100.00 Receive leaves 0.01 settled: the sales invoice cannot be cancelled; the detail shows the net', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const si = await salesInvoice(tx, w, { day: day('02-10'), amount: 100 });
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 100 });
      const r = await refund(tx, w, 'CustomerRefund', '04-05', 99.99, payment.id);
      expect(await outstandingSI(tx, si.id)).toEqual({ status: 'PartiallyPaid', outstanding: 99.99 });

      const detail = await callRoute(salesRouter, 'get', '/:id', { params: { id: si.id }, ...actor });
      expect(detail.status).toBe(200);
      expect(detail.body.paymentAllocations.map((a: { paymentId: string; allocatedAmount: string }) => [a.paymentId, Number(a.allocatedAmount)]))
        .toEqual([[payment.id, 0.01]]);

      // In a savepoint: the cancel claims the row before its checks, and the caller rolls back.
      const blocked = await attempt(tx, () => cancelSalesInvoiceInTx(tx, si.id));
      expect(blocked.message).toMatch(/pembayaran teralokasi/);
      await assertArApClean(tx, [w.customerA.id]);
      // Cancelling the refund, then the Receive, puts the invoice back whole; then the invoice cancels.
      expect((await cancelPayment(actor, r.payment.id)).status).toBe(200);
      const cancelled = await cancelPayment(actor, payment.id);
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(await outstandingSI(tx, si.id)).toEqual({ status: 'Submitted', outstanding: 100 });
      await expect(cancelSalesInvoiceInTx(tx, si.id)).resolves.toMatchObject({ status: 'Cancelled' });
      expect((await rowsOf(tx, { paymentId: r.payment.id })).map((x) => x.isCancelled)).toEqual([true]);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a 99.99 refund on a 100.00 Pay leaves 0.01 settled: the purchase invoice cannot be cancelled; a full refund nets out of the detail', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const pi = await purchaseInvoice(tx, w, { day: day('02-10'), amount: 100 });
      const { payment } = await pay(tx, w, { day: day('03-01'), amount: 100 });
      await refund(tx, w, 'VendorRefund', '04-05', 99.99, payment.id);
      const after = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id: pi.id } });
      expect([after.status, after.outstanding.toNumber()]).toEqual(['PartiallyPaid', 99.99]);
      const blocked = await attempt(tx, () => cancelPurchaseInvoiceInTx(tx, pi.id));
      expect(blocked.message).toMatch(/pembayaran teralokasi/);

      // The last cent refunded: the net is 0, the detail lists no payment and the invoice cancels.
      await refund(tx, w, 'VendorRefund', '04-06', 0.01, payment.id);
      const detail = await callRoute(purchaseRouter, 'get', '/:id', { params: { id: pi.id }, ...actor });
      expect(detail.status).toBe(200);
      expect(detail.body.paymentAllocations).toEqual([]);
      await expect(cancelPurchaseInvoiceInTx(tx, pi.id)).resolves.toMatchObject({ status: 'Cancelled' });
      await assertArApClean(tx, [w.supplierA.id]);
    });
  });

  it('a refund giving the opening back: the opening audit stays match, a type change sees the net 0', async () => {
    await inRollback(async (tx, w) => {
      await tx.companySettings.upsert({ where: { slug: 'default' }, update: {}, create: { slug: 'default', companyName: '' } });
      await tx.$executeRaw`UPDATE company_settings SET cutover_date = ${day('01-01')}::date WHERE slug = 'default'`;
      const opening = (partyId: string, amount: number) =>
        setOpeningBalanceInTx(tx, { target: { kind: 'PARTY', partyId, subledger: 'AR' }, amount: String(amount), userId: w.userId });

      // Receivable opening 50 jt, Receive 10 jt takes it, refund 4 jt gives 4 jt back: 6 jt consumed.
      const c = w.customerA.id;
      await opening(c, 50 * JT);
      const { payment } = await receive(tx, w, { day: day('03-01'), amount: 10 * JT });
      const back = await refund(tx, w, 'CustomerRefund', '04-05', 4 * JT, payment.id);
      expect((await rowsOf(tx, { paymentId: back.payment.id })).map((r) => [r.invoiceType, r.allocatedAmount.toNumber(), r.allocationDate]))
        .toEqual([['OpeningReceivable', -4 * JT, dateOnly('04-05')]]);
      const [audit] = await planPartyOpeningAudit(tx, [c]);
      expect(audit!.verdict.cls).toBe('match');
      expect(audit!.figures.receivable.consumed.toNumber()).toBe(6 * JT);
      await assertArApClean(tx, [c]);

      // An undirected opening fully taken by a Receive and fully refunded: nothing left in payments.
      const u = await tx.party.create({ data: { name: `IT2306 undirected ${Date.now()}`, partyType: 'Customer', openingOutstanding: 8 * JT } });
      const ar = await mappedAccount(tx, 'AR');
      const eq = await mappedAccount(tx, 'OPENING_EQUITY');
      const description = 'Saldo awal piutang: IT2306';
      const je = await tx.journalEntry.create({
        data: {
          entryNumber: `OB-IT2306-${Date.now()}`, date: new Date(`${day('01-01')}T05:00:00.000Z`), narration: description,
          status: 'Submitted', fiscalYearId: w.fyId, createdBy: w.userId, sourceType: 'OPENING',
          items: { create: [{ accountId: ar.id, partyId: u.id, debit: 8 * JT, credit: 0, description }, { accountId: eq.id, debit: 0, credit: 8 * JT, description }] },
        },
      });
      await tx.accountingLedgerEntry.createMany({
        data: [
          { date: je.date, accountId: ar.id, partyId: u.id, debit: 8 * JT, credit: 0, referenceType: 'JournalEntry', referenceId: je.id, description, fiscalYearId: w.fyId },
          { date: je.date, accountId: eq.id, debit: 0, credit: 8 * JT, referenceType: 'JournalEntry', referenceId: je.id, description, fiscalYearId: w.fyId },
        ],
      });
      await updateAccountBalance(tx, ar.id, 8 * JT, 0);
      await updateAccountBalance(tx, eq.id, 0, 8 * JT);
      const taken = await receive(tx, w, { day: day('03-01'), amount: 8 * JT, partyId: u.id });
      const usedHold = 'pembayaran yang memakai saldo awal yang belum diarahkan';
      const holds = async () => (await partyTypeChangeProblems(tx, u.id, 'Supplier')).flatMap((p) => p.holds);
      expect(await holds()).toContain(usedHold);
      await refund(tx, w, 'CustomerRefund', '04-05', 8 * JT, taken.payment.id, u.id);
      expect(await holds()).not.toContain(usedHold);
    });
  });

  it('a refund dated before its source payment is refused; one on the same day passes', async () => {
    await inRollback(async (tx, w) => {
      const si = await salesInvoice(tx, w, { day: day('10-01'), amount: 10 * JT });
      const { payment } = await receive(tx, w, { day: day('10-10'), amount: 10 * JT });
      let code: string | undefined;
      const early = await attempt(tx, () => refund(tx, w, 'CustomerRefund', '10-05', 3 * JT, payment.id)
        .catch((e: unknown) => { code = e instanceof BusinessError ? e.code : undefined; throw e; }));
      expect(early.refused).toBe(true);
      expect(code).toBe(REFUND_BEFORE_SOURCE);
      expect(early.message).toContain(`sebelum tanggal pembayaran asal ${payment.paymentNumber} (${day('10-10')})`);
      expect(await outstandingSI(tx, si.id)).toEqual({ status: 'Paid', outstanding: 0 });
      expect(await rowsOf(tx, { invoiceId: si.id })).toHaveLength(1);

      const sameDay = await refund(tx, w, 'CustomerRefund', '10-10', 3 * JT, payment.id);
      expect((await rowsOf(tx, { paymentId: sameDay.payment.id })).map((r) => [r.allocatedAmount.toNumber(), r.allocationDate]))
        .toEqual([[-3 * JT, dateOnly('10-10')]]);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('a Receive with a commission split: the payment detail and the list deduction follow its net settlement', async () => {
    await inRollback(async (tx, w) => {
      const actor = await createCapUser(tx, ['doc.cancel']);
      const si = await salesInvoice(tx, w, { day: day('05-01'), amount: 10 * JT });
      const { payment } = await submitPaymentInTx(tx, {
        date: day('05-10'), partyId: w.customerA.id, paymentType: 'Receive', accountId: w.accounts.cash.id, amount: 10 * JT,
        splits: [{ accountId: w.accounts.cash.id, amount: 9.5 * JT }, { accountId: w.accounts.rounding.id, amount: 0.5 * JT, notes: 'komisi' }],
      }, w.userId);
      const deduction = async () => {
        const list = await callRoute(salesRouter, 'get', '/', { query: { partyId: w.customerA.id }, ...actor });
        expect(list.status, JSON.stringify(list.body)).toBe(200);
        return list.body.data.find((i: { id: string }) => i.id === si.id).deductionTotal;
      };
      const detailOf = async (id: string) => {
        const res = await callRoute(paymentsRouter, 'get', '/:id', { params: { id }, ...actor });
        expect(res.status).toBe(200);
        return res.body.allocations.map((a: { invoiceId: string; allocatedAmount: string; invoiceNumber: string }) =>
          [a.invoiceId, Number(a.allocatedAmount), a.invoiceNumber]);
      };
      expect(await deduction()).toBe(0.5 * JT);

      // A partial refund: the source detail shows its net, as the invoice detail does; the refund
      // lists its own negative row; the split counts by the share still settling the invoice
      // (PR-8.P6, E4-R13): 0.5 jt x 7/10.
      const part = await refund(tx, w, 'CustomerRefund', '05-15', 3 * JT, payment.id);
      expect(await detailOf(payment.id)).toEqual([[si.id, 7 * JT, si.invoiceNumber]]);
      expect(await detailOf(part.payment.id)).toEqual([[si.id, -3 * JT, si.invoiceNumber]]);
      expect(await deduction()).toBe(0.35 * JT);

      // Refunded in full: the payment settles nothing, in the list, the payment detail and the invoice detail.
      await refund(tx, w, 'CustomerRefund', '05-16', 7 * JT, payment.id);
      expect(await outstandingSI(tx, si.id)).toEqual({ status: 'Submitted', outstanding: 10 * JT });
      expect(await detailOf(payment.id)).toEqual([]);
      expect(await deduction()).toBe(0);
      const invoice = await callRoute(salesRouter, 'get', '/:id', { params: { id: si.id }, ...actor });
      expect(invoice.body.paymentAllocations).toEqual([]);
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('the allocation_date backfill reads a time of day at the install offset and refuses ambiguous whole hours without one', async () => {
    await inRollback(async (tx, w) => {
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        await salesInvoice(tx, w, { day: day('03-01'), amount: JT });
        ids.push((await receive(tx, w, { day: day('03-31'), amount: JT })).payment.id);
      }
      const [evening, utcMidnight, wibMidnight, witaMidnight] = ids;
      const stamps: [string, string][] = [
        [evening!, `${day('03-31')} 14:00:00`], // 21:00 WIB, a real time on the hour
        [utcMidnight!, `${day('03-31')} 00:00:00`],
        [wibMidnight!, `${day('03-30')} 17:00:00`],
        [witaMidnight!, `${day('03-30')} 16:00:00`],
      ];
      for (const [id, ts] of stamps) await tx.$executeRawUnsafe(`UPDATE payments SET date = TIMESTAMP '${ts}' WHERE id = '${id}'`);

      await tx.$executeRawUnsafe(`SELECT set_config('entaris.audit_purge', 'on', true)`);
      await tx.$executeRawUnsafe(`ALTER TABLE payment_allocations ALTER COLUMN allocation_date DROP NOT NULL`);
      const blocks = readFileSync(join(__dirname, '../../../prisma/migrations/20261201100000_payment_allocation_soft_cancel/migration.sql'), 'utf8')
        .match(/DO \$\$[\s\S]*?END \$\$;/g) ?? [];
      const backfill = blocks.find((b) => b.includes('SET "allocation_date"'));
      expect(backfill).toBeDefined();
      const run = async (offset: string, paymentIds: string[]) => {
        await tx.$executeRawUnsafe(`UPDATE payment_allocations SET allocation_date = NULL WHERE payment_id IN (${paymentIds.map((id) => `'${id}'`).join(', ')})`);
        await tx.$executeRawUnsafe(`SELECT set_config('entaris.app_utc_offset', '${offset}', true)`);
        return attempt(tx, async () => {
          await tx.$executeRawUnsafe(backfill!);
          const rows = await tx.paymentAllocation.findMany({ where: { paymentId: { in: paymentIds } } });
          expect(rows.map((r) => r.allocationDate), offset).toEqual(paymentIds.map(() => dateOnly('03-31')));
        });
      };

      // UTC midnight and WIB local midnight need no configured zone.
      expect(await run('', [utcMidnight!, wibMidnight!])).toEqual({ refused: false, message: '' });
      // 14:00 UTC is 21:00 WIB on 31 Mar, not local midnight: unset it is ambiguous, at +07:00 it stays on its day.
      const unset = await run('', [evening!]);
      expect(unset.refused).toBe(true);
      expect(unset.message).toContain('set entaris.app_utc_offset');
      expect(await run('+07:00', [evening!, utcMidnight!, wibMidnight!])).toEqual({ refused: false, message: '' });
      // WITA local midnight lands on its day once the install names its zone.
      expect(await run('+08:00', [witaMidnight!, utcMidnight!])).toEqual({ refused: false, message: '' });
    });
  });

  it('the required-trigger health check is red when an allocation trigger is dropped', async () => {
    await inRollback(async (tx) => {
      expect((await checkRequiredTriggers()).status).toBe('ok');
      const sp = `pay_alloc_it_drop_${++savepointSeq}`;
      await tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
      try {
        await tx.$executeRawUnsafe(`DROP TRIGGER payment_allocations_append_only_delete ON payment_allocations`);
        const r = await checkRequiredTriggers();
        expect(r.status).toBe('error');
        expect(r.details).toEqual([{ table: 'payment_allocations', name: 'payment_allocations_append_only_delete', problem: 'missing' }]);
        expect(r.message).toContain('riwayat alokasi pembayaran bisa diubah');
      } finally {
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
      }
      expect((await checkRequiredTriggers()).status).toBe('ok');
    });
  });
});
