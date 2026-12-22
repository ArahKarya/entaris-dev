/**
 * Integration test: the finance blocks of GET /reports/daily as of the report day from the ledger
 * (E2-R24, G-67, plan step 9 PR-9.D2, services/reports/dailyFinance.ts).
 * - Acceptance E2-R24: the report of 5 March opened on 20 March shows 5 March: the cash balance =
 *   the balance sheet of 5 March; an invoice of DPP 10 jt + PPN 11% is revenue 10 jt; a 20 jt opening
 *   Supplier deposit is not cash out (owner defaults #6, #11); later payments do not move it.
 * - Cash in / out = the cash accounts' ledger rows of the day without OPENING journals and without
 *   cash-to-cash transfers; what no listed payment carries (a manual journal) is the "other" row;
 *   receivables, payables, both deposits and what was left on the day's invoices are as of the day.
 * - Revenue takes back a return's DPP only: a legacy invoice with header PPN returned in full the
 *   same day nets to 0 (the return rule of /reports/hpp, PR-9.H1).
 * - Volume: 5,000 ledger lines on cash on one day come back in full.
 *
 * Fixture year 2416 (unique to this file), cut-over 5 March 2416, business day "today" pinned to
 * 20 March 2416. Everything runs in a rollback transaction through the real services; the route sees
 * it through the lib/prisma proxy. The report reads every row of the day, so the day's figures are
 * compared as before/after deltas; per party rows are the fixture's own parties.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { txPrismaProxy, callRoute, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import operationalRouter from '../../routes/reports/operational';
import reportsRouter from '../../routes/reports';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { submitSalesInvoiceInTx } from '../../services/salesInvoiceSubmit';
import { submitPaymentInTx } from '../../services/paymentSubmit';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { postJournal } from '../../services/ledger/postJournal';
import { DOCUMENT_RULE, manualJournalRule } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { roleAccountIds } from '../../services/ledger/partyRules';
import {
  assertArApClean, createPaymentFlowWorld, customerDeposit, pay, purchaseInvoice, receive, salesInvoice, vendorDeposit, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2416;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const MAR5 = day('03-05');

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
}, 60_000);

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface Leaves { equity: { id: string }; income: { id: string } }

async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld, l: Leaves) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${day('03-20')}T05:00:00Z`));
      try {
        await setCutoverDay(tx, MAR5);
        const w = await createPaymentFlowWorld(tx, Y);
        const leaf = (label: string, rootType: 'EQUITY' | 'REVENUE') => tx.account.create({
          data: { name: `IT-DR ${label}`, accountNumber: `IT-DR-${label}-${Date.now().toString(36)}`, accountType: rootType, rootType },
        });
        await fn(tx, w, { equity: await leaf('MODAL', 'EQUITY'), income: await leaf('LAIN', 'REVENUE') });
        const clean = [w.customerA.id, w.customerB.id, w.supplierA.id];
        await assertArApClean(tx, clean);
        await assertReportsAgree(tx, { day: MAR5, fyStart: day('01-01'), agingParties: clean });
        await assertReportsAgree(tx, { day: day('03-20'), fyStart: day('01-01'), agingParties: clean });
      } finally {
        vi.useRealTimers();
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 240_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const c = (v: Decimal.Value) => new Decimal(v).toFixed(2);
const m = (n: number) => n.toFixed(2);

async function daily(date: string) {
  const r = await callRoute(operationalRouter, 'get', '/daily', { query: { date } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

/** A balanced cash journal through the real poster: DR cash / CR `creditId`. */
function cashJournal(tx: Tx, w: PaymentFlowWorld, input: { day: string; amount: number; creditId: string; sourceType: 'MANUAL' | 'OPENING' }) {
  const amount = c(input.amount);
  return postJournal(tx, {
    date: new Date(`${input.day}T10:00:00.000+07:00`), narration: `IT-DR ${input.sourceType}`,
    lines: [{ accountId: w.accounts.cash.id, debit: amount, credit: '0.00' }, { accountId: input.creditId, debit: '0.00', credit: amount }],
    sourceType: input.sourceType, createdBy: w.userId, accountRule: manualJournalRule(true), partyRule: 'off',
  });
}

interface BsNode { id: string; balance: number; children: BsNode[] }
const findNode = (nodes: readonly BsNode[], id: string): BsNode | null => {
  for (const n of nodes) {
    if (n.id === id) return n;
    const inner = findNode(n.children, id);
    if (inner) return inner;
  }
  return null;
};

async function glOf(tx: Tx, role: 'AR' | 'AP', asOf: string): Promise<Decimal> {
  const balances = await accountBalancesAsOf(tx, asOf, { accountIds: await roleAccountIds(tx, role, { includeFormer: true }) });
  return [...balances.values()].reduce((s, b) => s.add(b.balance.toString()), new Decimal(0));
}

const delta = (after: number, before: number) => c(new Decimal(after).sub(before));
const cashRow = (body: any, accountId: string) => body.finance.cashBankBalances.find((b: any) => b.accountId === accountId);

d('GET /reports/daily finance as of the report day from the ledger (PR-9.D2)', () => {
  it('acceptance E2-R24: 5 March opened on 20 March = balance sheet of 5 March; revenue = DPP; opening deposit is not cash out', async () => {
    await inRollback(async (tx, w, l) => {
      const before = await daily(MAR5);

      // 5 March: opening cash 7 jt (OPENING journal) and an opening Supplier deposit 20 jt.
      await cashJournal(tx, w, { day: MAR5, amount: 7 * JT, creditId: l.equity.id, sourceType: 'OPENING' });
      const opening = await submitPaymentInTx(tx, {
        date: MAR5, partyId: w.supplierA.id, paymentType: 'VendorDeposit', accountId: w.accounts.cash.id, amount: 20 * JT, isOpeningBalance: true,
      }, w.userId);
      // 5 March: invoice DPP 10 jt + PPN 11%, 4 jt received; Customer deposit 2 jt; Supplier deposit 5 jt;
      // purchase 3 jt; other income 1 jt by a manual journal on cash.
      const invoice = await submitSalesInvoiceInTx(tx, {
        date: MAR5, partyId: w.customerA.id,
        items: [{ itemName: 'IT-DR beras', itemType: 'service', quantity: 1, rate: 10 * JT, taxPct: 11 }],
      }, w.userId);
      const received = await receive(tx, w, { day: MAR5, amount: 4 * JT });
      const cdep = await customerDeposit(tx, w, { day: MAR5, amount: 2 * JT });
      const vdep = await vendorDeposit(tx, w, { day: MAR5, amount: 5 * JT });
      const purchase = await purchaseInvoice(tx, w, { day: MAR5, amount: 3 * JT });
      await cashJournal(tx, w, { day: MAR5, amount: 1 * JT, creditId: l.income.id, sourceType: 'MANUAL' });
      // After 5 March: the rest of the invoice received, the purchase paid, a new invoice.
      await receive(tx, w, { day: day('03-10'), amount: 7.1 * JT });
      await pay(tx, w, { day: day('03-10'), amount: 3 * JT });
      await salesInvoice(tx, w, { day: day('03-10'), amount: 2 * JT });

      const r = await daily(MAR5);
      expect(r.date).toBe(MAR5);

      // Cash: the balance of 5 March, equal to the balance sheet of 5 March; +7 +4 +2 +1 −5.
      const bs = await callRoute(reportsRouter, 'get', '/balance-sheet', { query: { date: MAR5 } });
      expect(bs.status).toBe(200);
      const cash = cashRow(r, w.accounts.cash.id);
      expect(c(cash.balance)).toBe(c(findNode(bs.body.assets, w.accounts.cash.id)!.balance));
      expect(delta(cash.balance, cashRow(before, w.accounts.cash.id)?.balance ?? 0)).toBe(m(9 * JT));
      // In: 4 + 2 + 1 (not the 7 jt opening); out: 5 (not the 20 jt opening deposit).
      const s = r.finance.summary;
      const s0 = before.finance.summary;
      expect([delta(s.totalIn, s0.totalIn), delta(s.totalOut, s0.totalOut), delta(s.netCashFlow, s0.netCashFlow)]).toEqual([m(7 * JT), m(5 * JT), m(2 * JT)]);
      expect([delta(s.otherIn, s0.otherIn), delta(s.otherOut, s0.otherOut)]).toEqual([m(1 * JT), m(0)]);
      const numbers = (rows: any[]) => rows.map((p) => p.paymentNumber);
      expect(numbers(r.finance.paymentsIn)).toEqual(expect.arrayContaining([received.payment.paymentNumber, cdep.payment.paymentNumber]));
      expect(numbers(r.finance.paymentsOut)).toContain(vdep.payment.paymentNumber);
      expect([...numbers(r.finance.paymentsIn), ...numbers(r.finance.paymentsOut)]).not.toContain(opening.payment.paymentNumber);

      // Revenue = DPP 10 jt, not the 11.1 jt grand total; left on the invoice at the end of 5 March:
      // 7.1 jt, although it is paid by 20 March (the receivables block's figure).
      expect(r.sales.invoices.find((i: any) => i.invoiceNumber === invoice.invoiceNumber)).toMatchObject({ dpp: 10 * JT, grandTotal: 11.1 * JT, outstanding: 7.1 * JT });
      expect(delta(r.sales.summary.totalRevenue, before.sales.summary.totalRevenue)).toBe(m(10 * JT));
      expect(delta(r.sales.summary.totalNewReceivables, before.sales.summary.totalNewReceivables)).toBe(m(7.1 * JT));
      expect(r.purchases.invoices.find((i: any) => i.invoiceNumber === purchase.invoiceNumber)).toMatchObject({ grandTotal: 3 * JT, outstanding: 3 * JT });
      expect(delta(r.purchases.summary.totalNewPayables, before.purchases.summary.totalNewPayables)).toBe(m(3 * JT));

      // Receivables and payables as of 5 March (both settled by 20 March), totals = GL.
      expect(r.receivables.byCustomer.find((x: any) => x.partyId === w.customerA.id)).toMatchObject({ customerName: w.customerA.name, current: 7.1 * JT, unaged: 0, total: 7.1 * JT });
      expect(r.payables.bySupplier.find((x: any) => x.partyId === w.supplierA.id)).toMatchObject({ current: 3 * JT, total: 3 * JT });
      expect(c(r.receivables.summary.totalOutstanding)).toBe(c(await glOf(tx, 'AR', MAR5)));
      expect(c(r.payables.summary.totalOutstanding)).toBe(c(await glOf(tx, 'AP', MAR5)));

      // Deposits per party as of 5 March: the opening counts as a deposit, never as cash.
      expect(r.vendorDeposits.deposits.find((x: any) => x.partyId === w.supplierA.id)).toEqual({ partyId: w.supplierA.id, supplierName: w.supplierA.name, remaining: 25 * JT });
      expect(r.customerDeposits.deposits.find((x: any) => x.partyId === w.customerA.id)).toEqual({ partyId: w.customerA.id, customerName: w.customerA.name, remaining: 2 * JT });
      const v = r.vendorDeposits.summary;
      const v0 = before.vendorDeposits.summary;
      expect([delta(v.totalDeposits, v0.totalDeposits), delta(v.totalApplied, v0.totalApplied), delta(v.totalRemaining, v0.totalRemaining)]).toEqual([m(25 * JT), m(0), m(25 * JT)]);

      // The report of 10 March moves on: the invoice settled, the new one open, the purchase paid.
      const later = await daily(day('03-10'));
      expect(later.receivables.byCustomer.find((x: any) => x.partyId === w.customerA.id)).toMatchObject({ total: 2 * JT });
      expect(later.payables.bySupplier.find((x: any) => x.partyId === w.supplierA.id)).toBeUndefined();
    });
  });

  it('a transfer between two cash accounts is neither cash in nor cash out; both balances move', async () => {
    await inRollback(async (tx, w) => {
      const petty = await tx.account.create({
        data: { name: 'IT-DR Kas Kecil', accountNumber: `IT-DR-KAS-${Date.now().toString(36)}`, accountType: 'ASSET', rootType: 'ASSET' },
      });
      await tx.systemAccountMapping.create({ data: { role: 'CASH', accountId: petty.id, sortOrder: 99 } });
      systemAccounts.invalidateCache();
      const before = await daily(MAR5);
      await postJournal(tx, {
        date: new Date(`${MAR5}T10:00:00.000+07:00`), narration: 'IT-DR transfer',
        lines: [{ accountId: petty.id, debit: c(50 * JT), credit: '0.00' }, { accountId: w.accounts.cash.id, debit: '0.00', credit: c(50 * JT) }],
        sourceType: 'MANUAL', createdBy: w.userId, accountRule: manualJournalRule(true), partyRule: 'off',
      });
      const r = await daily(MAR5);
      const s = r.finance.summary;
      const s0 = before.finance.summary;
      expect([s.totalIn, s.totalOut, s.otherIn, s.otherOut].map((v, i) => delta(v, [s0.totalIn, s0.totalOut, s0.otherIn, s0.otherOut][i]))).toEqual([m(0), m(0), m(0), m(0)]);
      expect(delta(cashRow(r, petty.id).balance, 0)).toBe(m(50 * JT));
      expect(delta(cashRow(r, w.accounts.cash.id).balance, cashRow(before, w.accounts.cash.id)?.balance ?? 0)).toBe(m(-50 * JT));
      expect(delta(s.totalCash, s0.totalCash)).toBe(m(0));
    });
  });

  it('a return of a legacy invoice with header PPN takes back its DPP only (the /reports/hpp return rule)', async () => {
    await inRollback(async (tx, w) => {
      const before5 = await daily(MAR5);
      const before6 = await daily(day('03-06'));
      // Two invoices from before per-line PPN: lines at 0%, header 11%, the 11% posted as revenue.
      const legacy = async (qty: number) => {
        const inv = await submitSalesInvoiceInTx(tx, {
          date: MAR5, partyId: w.customerB.id, items: [{ itemName: 'IT-DR jasa lama', itemType: 'service', quantity: qty, rate: 5 * JT }],
        }, w.userId);
        const tax = qty * 5 * JT * 0.11;
        await tx.salesInvoice.update({ where: { id: inv.id }, data: { taxPct: 11, grandTotal: qty * 5 * JT + tax, outstanding: qty * 5 * JT + tax } });
        await postJournal(tx, {
          date: new Date(`${MAR5}T10:00:00.000+07:00`), narration: `IT-DR header PPN ${inv.invoiceNumber}`,
          lines: [
            { accountId: (await systemAccounts.getAccount('AR')).id, debit: c(tax), credit: '0.00', partyId: w.customerB.id },
            { accountId: (await systemAccounts.getAccount('SALES')).id, debit: '0.00', credit: c(tax) },
          ],
          sourceType: 'SYSTEM_DOC', createdBy: w.userId, accountRule: DOCUMENT_RULE, partyRule: 'strict',
        });
        const line = await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: inv.id } });
        return { inv, line };
      };
      const full = await legacy(2);
      const half = await legacy(2);
      const back = (x: typeof full, on: string, quantity: number) => submitSalesReturnInTx(tx, {
        salesInvoiceId: x.inv.id, date: on, items: [{ salesInvoiceItemId: x.line.id, quantity, restock: false }],
      }, w.userId);
      await back(full, MAR5, 2);
      await back(half, day('03-06'), 1);
      const returned = await tx.salesReturnItem.aggregate({ where: { salesInvoiceItemId: full.line.id }, _sum: { netAmount: true } });
      expect(c(returned._sum.netAmount!.toString())).toBe(m(11.1 * JT)); // net_amount carries the header PPN

      // 5 March: DPP 10 + 10 jt invoiced, 10 jt returned (not 11.1 jt): the full return nets to 0.
      const r5 = await daily(MAR5);
      expect(delta(r5.sales.summary.returnRevenue, before5.sales.summary.returnRevenue)).toBe(m(10 * JT));
      expect(delta(r5.sales.summary.totalRevenue, before5.sales.summary.totalRevenue)).toBe(m(10 * JT));
      // 6 March: half of the other one back, DPP 5 jt (its net_amount is 5.55 jt).
      const r6 = await daily(day('03-06'));
      expect(delta(r6.sales.summary.returnRevenue, before6.sales.summary.returnRevenue)).toBe(m(5 * JT));
      expect(delta(r6.sales.summary.totalRevenue, before6.sales.summary.totalRevenue)).toBe(m(-5 * JT));
    });
  });

  it('a bad date is a 400', async () => {
    const r = await callRoute(operationalRouter, 'get', '/daily', { query: { date: `${Y}-13-40` } });
    expect(r.status).toBe(400);
  });

  it('volume: 5,000 ledger lines on cash on one day are counted in full', async () => {
    await inRollback(async (tx, w, l) => {
      const asOf = day('06-15');
      const start = await daily(asOf);
      let total = new Decimal(0);
      for (let j = 0; j < 25; j += 1) {
        const lines = [];
        for (let i = 0; i < 100; i += 1) {
          const amount = new Decimal(1000 + j * 100 + i).div(100).toFixed(2);
          total = total.add(amount);
          lines.push({ accountId: w.accounts.cash.id, debit: amount, credit: '0.00' }, { accountId: l.income.id, debit: '0.00', credit: amount });
        }
        await postJournal(tx, {
          date: new Date(`${asOf}T10:00:00.000+07:00`), narration: `IT-DR volume ${j}`, lines,
          sourceType: 'MANUAL', createdBy: w.userId, accountRule: manualJournalRule(true), partyRule: 'off',
        });
      }
      const end = await daily(asOf);
      expect([
        delta(end.finance.summary.totalIn, start.finance.summary.totalIn),
        delta(end.finance.summary.otherIn, start.finance.summary.otherIn),
        delta(cashRow(end, w.accounts.cash.id).balance, cashRow(start, w.accounts.cash.id)?.balance ?? 0),
      ]).toEqual([c(total), c(total), c(total)]);
    });
  }, 240_000);
});
