/**
 * One cash definition by id (E2-R19, plan step 9 PR-9.F2, owner decision #3). An account is cash or
 * bank when it is mapped to the CASH role, matched by id; 1.1.10 Bank BNI is not cash because 1.1.1 is.
 * - unmapped BNI: payment, payment request pay, cash book draft, bank reconciliation, project guarantee
 *   and deposit refund refuse it (CASH_ACCOUNT_NOT_MAPPED; the payment keeps PAYMENT_ACCOUNT_NOT_CASH);
 *   mapped: all accepted;
 * - Buku Kas & Bank, the daily report and the cash flow report show a 50 jt Receive on BNI once it is
 *   mapped; a 100 jt transfer BCA -> BNI is a Transfer on both sides and no operating flow;
 * - volume: 2,500 transfers (5,000 lines and ledger rows) through the cash ledger list and summary.
 * Fixture year 2403, rollback transactions, the clock in that year (refunds may not be after today).
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertArApClean, createPaymentFlowWorld, customerDeposit, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import reconciliationRouter from '../../routes/reconciliation';
import projectGuaranteesRouter from '../../routes/projectGuarantees';
import cashBookDraftsRouter from '../../routes/cashBookDrafts';
import paymentRequestsRouter from '../../routes/paymentRequests';
import reportsRouter from '../../routes/reports';
import operationalReportsRouter from '../../routes/reports/operational';
import { CASH_ACCOUNT_NOT_MAPPED, systemAccounts } from '../../services/systemAccounts';
import { PAYMENT_ACCOUNT_NOT_CASH, submitPaymentInTx } from '../../services/paymentSubmit';
import { refundDepositInTx } from '../../services/depositSettlement';
import { postJournal } from '../../services/ledger/postJournal';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import {
  buildCashLedgerFilter, DEFAULT_CASH_LEDGER_SORT, listCashLedger, summarizeCashLedgerQuery, type CashLedgerFilter,
} from '../../services/paymentList';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2403;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});

afterAll(async () => {
  state.tx = null;
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends PaymentFlowWorld {
  /** The world's CASH account, the BCA side of the transfer. */
  bca: { id: string; accountNumber: string };
  /** A leaf under the cash group sharing the BCA number prefix (1.1.10 next to 1.1.1), not mapped to CASH. */
  bni: { id: string; accountNumber: string; name: string };
}

async function inRollback(fn: (tx: Tx, w: World) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${Y}-06-30T12:00:00+07:00`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      const base = await createPaymentFlowWorld(tx, Y);
      const bca = await tx.account.findUniqueOrThrow({ where: { id: base.accounts.cash.id } });
      const free = async (n: string) => (await tx.account.count({ where: { accountNumber: n } })) === 0;
      const number = (await free(`${bca.accountNumber}0`)) ? `${bca.accountNumber}0` : `${bca.accountNumber}0${Y}${tag()}`;
      const bni = await tx.account.create({
        data: { accountNumber: number, name: `IT-KAS Bank BNI ${Y}`, accountType: 'ASSET', rootType: 'ASSET', parentId: bca.parentId },
      });
      systemAccounts.invalidateCache();
      await fn(tx, { ...base, bca, bni });
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    systemAccounts.invalidateCache();
  }
}

/** Maps `accountId` to CASH next to the accounts mapped already (the Settings > System Accounts effect). */
async function mapToCash(tx: Tx, accountId: string): Promise<void> {
  await tx.systemAccountMapping.create({ data: { role: 'CASH', accountId, sortOrder: 99 } });
  systemAccounts.invalidateCache();
}

/** An APPROVED payment request of 2 jt on the world's expense account. */
async function approvedRequest(tx: Tx, w: World) {
  const type = await tx.paymentRequestType.create({
    data: { code: `IT${Y}-${tag()}`, name: `IT Pembayaran ${Y}`, kind: 'VENDOR_PAYMENT' },
  });
  return tx.paymentRequest.create({
    data: {
      number: `IT-PP-${Y}-${tag()}`, requesterId: w.userId, typeId: type.id, payeeName: `IT Penerima ${Y}`, purpose: `IT bayar ${Y}`,
      status: 'APPROVED', totalAmount: '2000000',
      lines: { create: [{ lineNo: 1, description: 'Biaya', amount: '2000000', expenseAccountId: w.accounts.expense.id }] },
    },
  });
}

/** Every cash check that takes a cash/bank account, run with `cashId`; returns each outcome. */
async function cashChecks(tx: Tx, w: World, cashId: string) {
  const finance = await createCapUser(tx, [], { perms: { payment_request: 'edit' } });
  const request = await approvedRequest(tx, w);
  const deposit = await customerDeposit(tx, w, { day: day('03-01'), amount: 10 * JT });
  const refused = (e: unknown) => ({ status: 400, body: { code: (e as { code?: string }).code, error: (e as Error).message } });
  const ok = (status: number) => ({ status, body: { code: undefined, error: undefined } });
  const attempt = async (fn: () => Promise<unknown>, status: number) => {
    await tx.$executeRawUnsafe('SAVEPOINT cash_check');
    try {
      await fn();
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT cash_check');
      return ok(status);
    } catch (e) {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT cash_check');
      return refused(e);
    }
  };
  const route = async (res: Promise<{ status: number; body: any }>) => {
    const r = await res;
    return { status: r.status, body: { code: r.body?.code, error: r.status >= 400 ? r.body?.error : undefined } };
  };
  return {
    payment: await attempt(() => submitPaymentInTx(tx, {
      date: day('03-02'), partyId: w.customerA.id, paymentType: 'CustomerDeposit', accountId: cashId, amount: 1 * JT,
    }, w.userId), 201),
    paymentRequest: await route(callRoute(paymentRequestsRouter, 'post', '/:id/pay', {
      ...finance, params: { id: request.id }, body: { cashAccountId: cashId, paymentDate: day('03-03') },
    })),
    cashBook: await route(callRoute(cashBookDraftsRouter, 'post', '/', {
      userId: w.userId, body: { entryDate: day('03-04'), cashAccountId: cashId, rows: [{ description: `IT-KAS ATK ${tag()}`, keluar: 125000, txnType: 'pengeluaran' }] },
    })),
    reconciliation: await route(callRoute(reconciliationRouter, 'post', '/', {
      userId: w.userId, body: { accountId: cashId, statementDate: day('03-31'), statementBalance: 0 },
    })),
    guarantee: await route(callRoute(projectGuaranteesRouter, 'post', '/', {
      userId: w.userId,
      body: { date: day('03-05'), partyId: w.customerA.id, guaranteeType: 'Pelaksanaan', projectName: `IT-KAS Proyek ${Y}`, amount: 3 * JT, accountId: cashId },
    })),
    depositRefund: await attempt(() => refundDepositInTx(tx, {
      side: 'CUSTOMER', depositId: deposit.payment.id, date: day('03-06'), cashAccountId: cashId, amount: 1 * JT, userId: w.userId,
    }), 200),
  };
}

const ledgerFilter = (accountId: string): CashLedgerFilter => {
  const parsed = buildCashLedgerFilter({ startDate: day('01-01'), endDate: day('12-31'), accountId });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.filter;
};

/** A 100 jt transfer BCA -> BNI: DR BNI / CR BCA, a journal with no Payment. */
function transfer(tx: Tx, w: World, date: string) {
  return postJournal(tx, {
    date: new Date(`${date}T00:00:00.000Z`), narration: `IT-KAS pindah buku BCA ke BNI ${tag()}`, sourceType: 'MANUAL', createdBy: w.userId,
    accountRule: DOCUMENT_RULE, partyRule: 'off',
    lines: [
      { accountId: w.bni.id, debit: 100 * JT, credit: 0, description: 'Pindah buku' },
      { accountId: w.bca.id, debit: 0, credit: 100 * JT, description: 'Pindah buku' },
    ],
  });
}

d('one cash definition by id (E2-R19)', () => {
  it('an unmapped 1.1.10 Bank BNI is refused by every cash check with a clear code, and accepted once mapped to CASH', async () => {
    await inRollback(async (tx, w) => {
      expect(w.bni.accountNumber.startsWith(w.bca.accountNumber)).toBe(true);
      const message = `Akun ${w.bni.accountNumber} ${w.bni.name} belum dipetakan sebagai Kas & Bank. Petakan di Pengaturan > Akun Sistem.`;
      const notMapped = { status: 400, body: { code: CASH_ACCOUNT_NOT_MAPPED, error: message } };
      const before = await cashChecks(tx, w, w.bni.id);
      expect(before).toEqual({
        payment: { status: 400, body: { code: PAYMENT_ACCOUNT_NOT_CASH, error: 'Akun yang dipilih bukan akun kas/bank.' } },
        paymentRequest: notMapped,
        cashBook: notMapped,
        reconciliation: notMapped,
        guarantee: notMapped,
        depositRefund: notMapped,
      });
      expect(await tx.accountingLedgerEntry.count({ where: { accountId: w.bni.id } })).toBe(0);

      await mapToCash(tx, w.bni.id);
      const after = await cashChecks(tx, w, w.bni.id);
      expect(after).toEqual({
        payment: { status: 201, body: { code: undefined, error: undefined } },
        paymentRequest: { status: 200, body: { code: undefined, error: undefined } },
        cashBook: { status: 201, body: { code: undefined, error: undefined } },
        reconciliation: { status: 201, body: { code: undefined, error: undefined } },
        guarantee: { status: 201, body: { code: undefined, error: undefined } },
        depositRefund: { status: 200, body: { code: undefined, error: undefined } },
      });
      // Payment +1, payment request -2, guarantee -3, refund -1 on BNI; the cash book draft posts nothing.
      const bni = await tx.accountingLedgerEntry.aggregate({ where: { accountId: w.bni.id, isCancelled: false }, _sum: { debit: true, credit: true } });
      expect({ debit: bni._sum.debit?.toNumber(), credit: bni._sum.credit?.toNumber() }).toEqual({ debit: 1 * JT, credit: 6 * JT });
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('Buku Kas & Bank, the daily report and the cash flow show the BNI Receive once mapped; a transfer BCA -> BNI is no flow', async () => {
    await inRollback(async (tx, w) => {
      const rangeQuery = { startDate: day('04-01'), endDate: day('04-30') };
      await transfer(tx, w, day('04-10'));
      const bcaLeg = (await listCashLedger(tx, ledgerFilter(w.bca.id), DEFAULT_CASH_LEDGER_SORT, { skip: 0, take: 50 })).rows
        .filter((r) => r.source === 'journal');
      // Unmapped: the BNI side is not cash, so the BCA side reads as money out and the cash flow shows it.
      expect(bcaLeg.map((r) => [r.kind, r.direction, r.amount])).toEqual([['Expense', 'out', 100 * JT]]);
      expect((await listCashLedger(tx, ledgerFilter(w.bni.id), DEFAULT_CASH_LEDGER_SORT, { skip: 0, take: 50 })).total).toBe(0);
      const flowBefore = await callRoute(reportsRouter, 'get', '/cash-flow', { query: rangeQuery });
      expect(flowBefore.body.operating).toBe(-100 * JT);

      await mapToCash(tx, w.bni.id);
      await salesInvoiceAndReceive(tx, w);

      const bniRows = (await listCashLedger(tx, ledgerFilter(w.bni.id), DEFAULT_CASH_LEDGER_SORT, { skip: 0, take: 50 })).rows;
      expect(bniRows.map((r) => [r.source, r.kind, r.direction, r.amount]).sort()).toEqual([
        ['journal', 'Transfer', 'in', 100 * JT],
        ['payment', 'Receive', 'in', 50 * JT],
      ]);
      const bcaAfter = (await listCashLedger(tx, ledgerFilter(w.bca.id), DEFAULT_CASH_LEDGER_SORT, { skip: 0, take: 50 })).rows;
      expect(bcaAfter.filter((r) => r.source === 'journal').map((r) => [r.kind, r.direction])).toEqual([['Transfer', 'out']]);
      const transfers = await summarizeCashLedgerQuery(tx, { ...ledgerFilter(w.bni.id), accountId: undefined, kind: 'Transfer' });
      expect({ in: transfers.inTotal, out: transfers.outTotal, net: transfers.net }).toEqual({ in: 100 * JT, out: 100 * JT, net: 0 });

      const daily = await callRoute(operationalReportsRouter, 'get', '/daily', { query: { date: day('04-20') } });
      expect(daily.status).toBe(200);
      expect(daily.body.finance.paymentsIn).toEqual([expect.objectContaining({ amount: 50 * JT, accountName: w.bni.name })]);

      const flowAfter = await callRoute(reportsRouter, 'get', '/cash-flow', { query: rangeQuery });
      expect({ operating: flowAfter.body.operating, investing: flowAfter.body.investing, financing: flowAfter.body.financing })
        .toEqual({ operating: 50 * JT, investing: 0, financing: 0 });
      await assertArApClean(tx, [w.customerA.id]);
    });
  });

  it('volume: 2,500 transfers BCA -> BNI (5,000 lines and ledger rows) page and sum in the cash ledger', async () => {
    await inRollback(async (tx, w) => {
      await mapToCash(tx, w.bni.id);
      const n = 2_500;
      const entries = Array.from({ length: n }, (_, i) => ({
        id: randomUUID(), entryNumber: `IT-KAS-${Y}-${tag()}-${i}`, date: new Date(`${day('09-')}${String(1 + (i % 28)).padStart(2, '0')}T00:00:00.000Z`),
        status: 'Submitted' as const, narration: `IT-KAS volume ${i}`, fiscalYearId: w.fyId, createdBy: w.userId, sourceType: 'MANUAL' as const,
      }));
      await tx.journalEntry.createMany({ data: entries });
      const lines = entries.flatMap((e) => [
        { journalEntryId: e.id, accountId: w.bni.id, debit: 1000, credit: 0 },
        { journalEntryId: e.id, accountId: w.bca.id, debit: 0, credit: 1000 },
      ]);
      await tx.journalItem.createMany({ data: lines });
      await tx.accountingLedgerEntry.createMany({
        data: entries.flatMap((e) => [
          { date: e.date, accountId: w.bni.id, debit: 1000, credit: 0, referenceType: 'JournalEntry', referenceId: e.id, fiscalYearId: w.fyId },
          { date: e.date, accountId: w.bca.id, debit: 0, credit: 1000, referenceType: 'JournalEntry', referenceId: e.id, fiscalYearId: w.fyId },
        ]),
      });

      const september = buildCashLedgerFilter({ startDate: day('09-01'), endDate: day('09-30') });
      if (!september.ok) throw new Error(september.error);
      const summary = await summarizeCashLedgerQuery(tx, september.filter);
      expect(summary).toMatchObject({ count: 2 * n, inCount: n, outCount: n, inTotal: n * 1000, outTotal: n * 1000, net: 0 });
      const page = await listCashLedger(tx, { ...september.filter, accountId: w.bni.id }, DEFAULT_CASH_LEDGER_SORT, { skip: 2_400, take: 200 });
      expect(page.total).toBe(n);
      expect(page.rows).toHaveLength(100);
      expect(page.rows.every((r) => r.kind === 'Transfer' && r.direction === 'in' && r.amount === 1000)).toBe(true);
    });
  });
});

/** A 50 jt service invoice dated 15 Apr, settled in full by a Receive on BNI on 20 Apr. */
async function salesInvoiceAndReceive(tx: Tx, w: World) {
  await salesInvoice(tx, w, { day: day('04-15'), amount: 50 * JT });
  await submitPaymentInTx(tx, {
    date: day('04-20'), partyId: w.customerA.id, paymentType: 'Receive', accountId: w.bni.id, amount: 50 * JT,
  }, w.userId);
}
